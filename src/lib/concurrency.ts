import { monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";
import { envBoundedInt, envInt, envNonNegative, envNumber } from "./env";
import { logEvent } from "./logger";
import { incr } from "./metrics";
import { registerDrainHook } from "./lifecycle";
import { getRedisClient } from "./redis";
import { skipPerIpRules } from "./ratelimit";
import { getFleetInstanceId } from "./model";

/**
 * 准入控制——租约式并发上限（第 5 轮 R2/F2）。
 *
 * 三条限流规则全部是速率维度（每分钟/每天），没有并发维度：全局 60 次/分钟意味着
 * 1 秒内放行 60 个请求完全合法（单 IP 5 次/分钟 × 12 个 IP 即可凑满），每个在途请求
 * 内存驻留 ≥30MB（解码 Buffer ≤10MB + base64 字符串 ≈13.3MB + 供应商请求体 data URL
 * ≈13.3MB），60 并发在途 ≈ 2.1GB——典型 1GB 内存配额的容器直接 OOM。
 * 本模块给「同时在途的分析请求」设硬顶（对标 Envoy max_connections / 准入控制）：
 * 全局默认 12 = PRD 9.1 稳态推算 6 路 × 2 余量；单 IP 默认 2。
 *
 * 红线（ZCODE 第 5 轮「凡授予必有租期」）：
 * - 并发槽必须带租约 TTL：进程崩溃后靠 ZSET score（到期时间戳）在下次 acquire 时被
 *   ZREMRANGEBYSCORE 清扫，自动回收——不依赖调用方自觉，无 TTL 的永久计数禁止存在
 * - 授予与释放位于同一 try/finally 保护域（route.ts 集成保证；对照第 4 轮 F1 教训自查）
 * - release() 幂等：重复调用无副作用
 * - Redis 故障 → 内存降级（单实例语义），授予/释放语义不变
 * - 超限（OVERLOAD）属零成本失败：不进用量统计（调用方红线）
 *
 * Redis 实现：两个 ZSET（全局 + 单 IP），member=requestId，score=租约到期时间戳。
 * acquire 单 Lua 脚本原子完成「清扫过期 + 双容量判定 + 双写 + 续键 TTL」，
 * 全局与单 IP 两道判定必须同脚本原子——先占全局再被单 IP 拒绝会泄漏全局槽。
 */

export interface ConcurrencyGrant {
  /** 归还槽位；幂等，任何错误静默吞掉（best-effort，租约到期兜底） */
  release(): Promise<void>;
}

export const GLOBAL_SCOPE_KEY = "cc:global";
export const ipScopeKey = (ip: string): string => `cc:ip:${ip}`;

export const DEFAULT_MAX_CONCURRENT_ANALYZE = 12;
export const DEFAULT_MAX_CONCURRENT_PER_IP = 2;
export const DEFAULT_CONCURRENCY_LEASE_MS = 60_000;

/** 「租约过短」告警限频（第 6 轮 R6/F7）：每分钟最多 1 条（对齐 logger.ts 的限频模式） */
let lastLeaseWarnAt = 0;

function logLeaseTooShort(raw: number, floor: number): void {
  const now = Date.now();
  if (now - lastLeaseWarnAt < 60_000) return;
  lastLeaseWarnAt = now;
  logEvent("warn", "concurrency", {
    msg: "CONCURRENCY_LEASE_MS too short: clamped to ROUTE_TIMEOUT_MS + 5s, otherwise the concurrency cap silently fails",
    configured: raw,
    clampedTo: floor,
  });
}

/**
 * 租约时长必须显著大于接口整体超时（ROUTE_TIMEOUT_MS，默认 55s），否则租约会在请求
 * 仍在途时到期被清扫 → 并发上限静默失效（第 6 轮 R6/F7 实测：上限 1 时被两个在途请求
 * 同时突破，且快照与 gauge 都显示正常值，零告警）。
 * 不用 envBoundedInt 直接钳回默认值：运维显式配错时必须让他看见告警，而不是被静默改写。
 * 钳制方向取舍：偏长的代价是进程崩溃后槽位多占一会儿（可观测、可解释、租约到期自愈），
 * 偏短的代价是准入控制整体失效（静默、且打开 ~2.1GB 内存攻击面）——两害相权取其轻。
 */
function resolveLeaseMs(): number {
  const raw = envInt("CONCURRENCY_LEASE_MS", DEFAULT_CONCURRENCY_LEASE_MS);
  // Math.max 防御小数毫秒被 round 成 0（与 route.ts routeTimeoutMs 同一防御）
  const routeTimeout = Math.max(1, Math.round(envNumber("ROUTE_TIMEOUT_MS", 55_000)));
  const floor = routeTimeout + 5_000;
  if (raw < floor) {
    logLeaseTooShort(raw, floor);
    return floor; // 钳到安全下界
  }
  return raw;
}

const ACQUIRE_SCRIPT = `
local now = tonumber(ARGV[1])
local lease = tonumber(ARGV[2])
local gmax = tonumber(ARGV[3])
local imax = tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
-- 跨实例公平序（第 13 轮 R3；第 15 轮 R3 修复参数错位）：ARGV[8]（fairKey）非空时
-- 激活。序判定与授予必须在同一脚本内原子完成——先判定后授予的两段式存在「判定
-- 通过、授予被插队」的窗口，跨实例序的成立条件就是这两步的原子性（新到见队列
-- 非空不得插队；持票者非队首不得授予，回去等自己的轮次）。第 15 轮 R3 定位的
-- 错位：脚本曾读 ARGV[8]/[9]/[10] 且门为 #ARGV>=10，而调用方只传 8 个参数
--（ticket=ARGV[6]、member=ARGV[7]、fairKey=ARGV[8]）——公平分支在生产中从不
-- 激活（伪 Redis 按调用方位置实现了预期语义，掩盖了错位；真实 Lua 永远走不进）
if #ARGV >= 8 and ARGV[8] ~= '' then
  -- 过期票据前缀清扫：member 编码「过期时刻:requestId」，退出时 ZREM 丢失的僵尸
  -- 票据不得占据队首。扫描有界（128）：只需队首区域鲜活即可保序，队中的过期条目
  -- 在成为前缀时再被清
  local scan = redis.call('ZRANGE', ARGV[8], 0, 127)
  for i = 1, #scan do
    local m = scan[i]
    local sep = string.find(m, ':')
    if sep and tonumber(string.sub(m, 1, sep - 1)) <= now then
      redis.call('ZREM', ARGV[8], m)
    else
      break
    end
  end
  -- 分层让位（第 15 轮 R3）：过载收缩窗口内 rank ≥ yieldCap（ARGV[9]，0=不判定）
  -- 的在队票据立即让位——过载收缩收旧不只拒新（在队者继续轮询到预算耗尽只兑现了
  -- 「队列是纯负债」的一半）；先到者权益保留（rank < yieldCap 照常等授予）。
  -- 让位判定必须在队首判定之前：让位对象（rank≥1 的非队首者）若先过队首判定会
  -- 永远吃到 {0,3} 等待信号、让位分支不可达（实现期实证定位的排序缺陷）。
  -- {0,3}=继续等（非队首）与 {0,4}=让位（超收缩上限）两值域分离
  local yieldCap = tonumber(ARGV[9]) or 0
  if yieldCap > 0 and ARGV[6] ~= '-1' then
    local rank = redis.call('ZRANK', ARGV[8], ARGV[7])
    if rank then
      if rank >= yieldCap then
        return {0, 4}
      end
      -- 位置解析式预算让位（第 17 轮 R4）：非队首（rank≥1）且 member 前缀（过期时刻，
      -- 含宽限）距 now 不足 宽限 + rank×轮询上界（ARGV[10]=轮询上界，宽限=ARGV[11]——
      -- 期望授予 ≥ r×轮询上界，剩余预算不足者解析地必然等不到）→ 让位。
      -- 队首豁免：本轮容量空闲即授予，保留最后一搏
      local sep = string.find(ARGV[7], ':')
      local pollUpper = tonumber(ARGV[10]) or 0
      local graceMs = tonumber(ARGV[11]) or 0
      if sep and pollUpper > 0 and rank >= 1 then
        local budgetPrefix = tonumber(string.sub(ARGV[7], 1, sep - 1)) or 0
        local horizon = graceMs + rank * pollUpper
        if budgetPrefix - now < horizon then
          return {0, 4}
        end
      end
    end
  end
  local head = redis.call('ZRANGE', ARGV[8], 0, 0, 'WITHSCORES')
  if #head >= 2 then
    local ticket = tonumber(ARGV[6])
    if ticket < 0 or ticket > tonumber(head[2]) then
      return {0, 3}
    end
  end
end
if redis.call('ZCARD', KEYS[1]) >= gmax then return {0, 1} end
if redis.call('ZCARD', KEYS[2]) >= imax then return {0, 2} end
redis.call('ZADD', KEYS[1], now + lease, ARGV[5])
redis.call('ZADD', KEYS[2], now + lease, ARGV[5])
if #ARGV >= 8 and ARGV[8] ~= '' and ARGV[6] ~= '-1' then
  redis.call('ZREM', ARGV[8], ARGV[7])
end
redis.call('PEXPIRE', KEYS[1], lease + 60000)
redis.call('PEXPIRE', KEYS[2], lease + 60000)
return {1, 0}
`;

const RELEASE_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
return 1
`;

// ---------- 跨实例公平准入（第 13 轮 R3，CONCURRENCY_QUEUE_FAIR_CROSS 默认 false=关） ----------

/** 全局序号发生器（INCR）与全局序 ZSET（score=票号，member=「过期时刻:requestId」） */
export const FAIR_SEQ_KEY = "cc:fair:seq";
export const FAIR_ORDER_KEY = "cc:fair:order";

/**
 * 取号脚本：INCR 全局序号 + 入全局序 ZSET。member 编码过期时刻——退出时 ZREM
 * 丢失（进程亡/连接断）的僵尸票据由 ACQUIRE 判定前的前缀清扫兜底回收，搁置上界
 * = 票据宽限期。seq 键 TTL 24h（每次取号续期）：等待者最长等 CONCURRENCY_WAIT_MS
 *（秒级），24h 无取号意味着队列早已空——TTL 过期后票号从 1 重启，此时序 ZSET
 * 里不可能还有活票据（其 member 过期时刻远早于此），重启无碰撞。
 * 跨实例队列软上限（第 14 轮 R4，ARGV[3]=cap）：判定与取号同一脚本原子、判定先于
 * INCR——拒绝的到达不烧序号；先判定后取号的两段式存在「判定通过、取号被插队」的
 * 窗口（与第 13 轮 R3 序原子性同构）。cap=0（默认）不判定
 */
const FAIR_ENTER_SCRIPT = `
local cap = tonumber(ARGV[3])
if cap > 0 and redis.call('ZCARD', KEYS[2]) >= cap then
  return -1
end
local t = redis.call('INCR', KEYS[1])
redis.call('ZADD', KEYS[2], t, ARGV[1])
redis.call('PEXPIRE', KEYS[1], 86400000)
redis.call('PEXPIRE', KEYS[2], tonumber(ARGV[2]))
return t
`;

/** 退票脚本（best-effort；失败由 member 过期编码 + 前缀清扫兜底） */
const FAIR_EXIT_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
return 1
`;

/** 票据宽限期：member 过期时刻 = 等待预算截止 + 一个轮询周期 + 调度余量 */
const FAIR_TICKET_GRACE_MS = 1_000;

/**
 * 跨实例公平序激活条件：FAIR（进程内公平链表与即时交接的既有开关）+ CROSS 显式
 * 同开——CROSS 把「序」从进程内升级为共享存储全局序；单开 CROSS 无链表 machinery
 * 可依托，等价关（组合域纪律，与 SHED 依赖 ADAPTIVE 同款）
 */
function fairCrossQueueEnabled(): boolean {
  return (
    process.env.CONCURRENCY_QUEUE_FAIR === "true" &&
    process.env.CONCURRENCY_QUEUE_FAIR_CROSS === "true"
  );
}

/**
 * 跨实例队列软上限（第 14 轮 R4，CONCURRENCY_QUEUE_CROSS_MAX 默认 0=关，仅 CROSS
 * 激活时生效）：fair ZSET 的 ZCARD 就是跨实例在等队列的真值（第 13 轮 R3 建立的
 * 结构，本项开始消费它）——CONCURRENCY_QUEUE_MAX 的「跨实例上界=实例数×上限」
 * 近似自此有了全局形态。AIMD 收缩联动（第 13 轮预习方向原文「过载收缩期新票据
 * 直接拒绝的软上限」）：过载窗口内软上限减半（钳 1）——过载证据下全局等待队列先收，
 * 新票据的拒绝门槛提前一半。信号源同 SHED：仅 CONCURRENCY_ADAPTIVE=true 时
 * overloadShedding 有值（缺省 false=不减半）；与 SHED 正交——SHED 拒本实例新到
 *（无上限概念），本项收全局深度上界，两者可同开
 */
function crossQueueCap(): number {
  const base = envNonNegative("CONCURRENCY_QUEUE_CROSS_MAX", 0);
  if (base <= 0) return 0;
  return overloadShedding ? Math.max(1, Math.ceil(base / 2)) : base;
}

/**
 * 让位门槛（第 15 轮 R3，预习方向 3「过载收缩期保留长请求票据的让位协议」）：
 * 仅过载窗口内激活（= 减半后的软上限）——rank ≥ 此值的在队票据在 ACQUIRE 判定时
 * 收到 {0,4} 让位信号立即退出；非过载期恒 0（健康期的在队者不让位——准入侧动作
 * 不清场健康期队列）。复用 CROSS_MAX 与 AIMD 信号，零新变量
 */
function crossQueueYieldCap(): number {
  return overloadShedding ? crossQueueCap() : 0;
}

/**
 * 位置解析式预算让位（第 17 轮 R4，预习方向 3「票据 rank 之外的等待时长维度」）：
 * rank r 的票据前面有 r 张票、每张推进 ≤ 轮询上界（WAIT_POLL_BASE_MS + WAIT_POLL_SPREAD_MS
 * = 250ms）——它的期望授予时刻 ≥ now + r×250ms；剩余预算 < r×250ms 的票据**解析地必然
 * 等不到**。地平线 = 宽限 + rank × 250ms（Lua 内 rank 已在册——JS 侧只传轮询上界常量，
 * 宽限与乘法都在 Lua 单点，零新参数零新环境变量；第 16 轮的固定 500ms 是 r=2 的特例——
 * r 越大让位越早（更准），r=1 放宽到 250ms（少误杀一张即将轮到的票）；队首豁免不变
 * （rank 0 保留最后一搏：本轮容量空闲即授予）
 */
function crossYieldPollUpperMs(): number {
  return WAIT_POLL_BASE_MS + WAIT_POLL_SPREAD_MS; // 100+150=250（轮询上界——声明序在后，函数体内引用安全）
}

// ---------- 在途释放登记表（第 6 轮 R2/F4：排水退出前冲刷） ----------

/**
 * route.ts 的 finally 用 void release()（不等待——等待会延迟响应返回），而优雅停机
 * 排水只看 lifecycle 的同步计数 inFlight：计数归零时 release 的 ZREM 可能连发出都没
 * 发出，此刻 process.exit 会把租约残留给新实例（幽灵槽），最长 CONCURRENCY_LEASE_MS
 * 内新实例全部请求 50301/OVERLOAD。本登记表让排水退出前能等待这些在途释放落地。
 */
const pendingReleases = new Set<Promise<void>>();

/** 登记一次异步释放：完成（无论成败）即从登记表移除 */
function trackRelease(p: Promise<void>): void {
  const wrapped = p.catch(() => undefined); // 吞掉拒绝态：登记表只关心「是否落地」
  pendingReleases.add(wrapped);
  void wrapped.then(() => pendingReleases.delete(wrapped));
}

/**
 * 等待所有在途释放完成（优雅停机排水用，第 6 轮 R2/F4）。
 * 必须带超时：Redis 不可达时不得让排水卡死到被 SIGKILL——租约 TTL 是最终兜底。
 * 返回未完成的释放数（>0 说明有租约会残留至到期，调用方应记 warn）。
 */
export async function flushPendingReleases(timeoutMs: number): Promise<number> {
  if (pendingReleases.size === 0) return 0;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.allSettled([...pendingReleases]), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return pendingReleases.size;
}

// 依赖倒置（见 lifecycle.ts registerDrainHook 注释）：本模块加载时注册冲刷函数，
// 排水退出前由 drainAndExit 统一调用。RELEASE_FLUSH_TIMEOUT_MS 必须小于
// stop_grace_period(20s) − DRAIN_TIMEOUT_MS(10s) 的余量（compose 注释中有算式）。
registerDrainHook(() => flushPendingReleases(envNumber("RELEASE_FLUSH_TIMEOUT_MS", 2_000)));

// ---------- 票据退出 ZREM 的冲刷登记表（第 17 轮 R0/F1：fire-and-forget 形状收编） ----------
// 红线字面「全部」不留豁免：ZREM 丢失有 member 过期编码兜底（搁置 ≤ 宽限 1s，损失有界）
// ——但按形状收编（退出即让位语义在停机窗口内同样值得冲刷；与 pendingReleases 同构）

const pendingFairExits = new Set<Promise<unknown>>();

function trackFairExit<T>(p: Promise<T>): Promise<T> {
  const wrapped = p.catch(() => undefined);
  pendingFairExits.add(wrapped);
  void wrapped.then(() => pendingFairExits.delete(wrapped));
  return p;
}

async function flushPendingFairExits(timeoutMs: number): Promise<number> {
  if (pendingFairExits.size === 0) return 0;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.allSettled([...pendingFairExits]), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return pendingFairExits.size;
}

registerDrainHook(() => flushPendingFairExits(envNumber("RELEASE_FLUSH_TIMEOUT_MS", 2_000)));

// ---------- 内存降级实现（Redis 未配置 / 故障：单实例语义） ----------

/** scope → member(requestId) → 租约到期时间戳 */
const memorySlots = new Map<string, Map<string, number>>();

function memoryPrune(scope: string, now: number): void {
  const entries = memorySlots.get(scope);
  if (!entries) return;
  for (const [member, expiresAt] of entries) {
    if (expiresAt <= now) entries.delete(member);
  }
  // 空作用域即时回收（第 6 轮 R5/F5）：只清 member 不删空 scope 的话，每个来过一次的
  // IP 都会留下一个空 Map——无 Redis 部署下长期运行单调增长（admin.ts:28-30 记录过
  // 同一教训），同仓 admin/ratelimit/cache 三处同类结构均已配定期清理器
  if (entries.size === 0) memorySlots.delete(scope);
}

function memoryCount(scope: string, now: number): number {
  memoryPrune(scope, now);
  return memorySlots.get(scope)?.size ?? 0;
}

function memoryAdd(scope: string, member: string, expiresAt: number): void {
  let entries = memorySlots.get(scope);
  if (!entries) {
    entries = new Map();
    memorySlots.set(scope, entries);
  }
  entries.set(member, expiresAt);
}

// 定期清理（第 6 轮 R5/F5）：与 admin.ts / ratelimit.ts / cache.ts 同一模式。
// 仅靠「访问时顺带清理」不够——某个 IP 只来过一次，其 scope 条目永远不会再被访问，
// 空容器会无限累积（正常 Nginx 部署下每个真实客户端 IP 一个 scope）。
// unref 不阻止进程退出（对齐 cache.ts:51 的 cleaner 语义）。
const memoryCleaner = setInterval(() => {
  const now = Date.now();
  for (const scope of [...memorySlots.keys()]) memoryPrune(scope, now);
}, 60_000);
memoryCleaner.unref?.();

// ---------- AIMD 自适应并发上限（第 6 轮 R8b，默认关闭） ----------

/**
 * 把 MAX_CONCURRENT_ANALYZE 从「静态推算」（PRD 9.1 稳态 6 路 × 2 余量）升级为
 * 「测量驱动的动态容量」，对标 Netflix concurrency-limits（Gradient）与 Envoy
 * adaptive concurrency 的 AIMD 变体。
 *
 * 信号源必须是本机事件循环延迟（node:perf_hooks 的 monitorEventLoopDelay），
 * 不是模型 RTT——单次请求 95% 以上耗时在等付费模型 API（MODEL_TIMEOUT_MS 45s），
 * 模型变慢反映的是供应商状态而非本机容量；照搬 RTT 梯度法，一次供应商抖动就会把
 * 上限 collapsing 到最小值，把供应商问题放大成全站拒绝服务。事件循环延迟上升才真正
 * 意味着本机 CPU 饱和 / GC 压力 / 内存吃紧。histogram 开销约 1% CPU，可接受。
 *
 * 静态 MAX_CONCURRENT_ANALYZE 保持为天花板：自适应只能在其之下收缩，不得突破——
 * 它是显式的内存容量推导（每个在途请求驻留 ≥30MB），是安全边界而非性能调优参数。
 * 默认 CONCURRENCY_ADAPTIVE=false，关闭时 resolveGlobalLimit 与现状逐字节等价。
 */

type EventLoopHistogram = ReturnType<typeof monitorEventLoopDelay>;

const DEFAULT_ADAPTIVE_MIN = 4;
const DEFAULT_ADAPTIVE_INTERVAL_MS = 5_000;

let elDelay: EventLoopHistogram | null = null;
/** 事件循环延迟基线：历史最小 p99（空载水位）——不同机型无需不同配置 */
let baselineNs: number | null = null;
let currentLimit = DEFAULT_MAX_CONCURRENT_ANALYZE;
let adaptiveTimer: NodeJS.Timeout | null = null;
/**
 * 最近一次采样的过载判定（第 12 轮 R5）：AIMD 信号联动队列准入的开关量。
 * 仅 sampleAndAdjust 维护（即仅 CONCURRENCY_ADAPTIVE=true 时有信号源），
 * 缺省 false——SHED 单独开启时无信号，逐字节等价
 */
let overloadShedding = false;

/**
 * 恢复侧过载记忆（第 13 轮 R4，CONCURRENCY_ADAPTIVE_RECOVERY_SAMPLES 默认 1=现状）：
 * 乘性减把连续平稳计数清零，此后需连续 N 个平稳采样才恢复加性增——过载刚过、
 * 系统仍在排水时立即 +1 试探扩容，p99 尚未回落就再触发乘性减，锯齿振荡不收敛
 *（Netflix Gradient2 的 limiter 对恢复期有同款考量）。N=1（默认）时首个平稳采样
 * 即 +1，与历史行为逐字节等价；推荐 3
 */
let calmSamplesStreak = 0;

/**
 * 恢复期梯度感知加性增（第 14 轮 R5，CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES
 * 默认 0=关）：连续强梯度采样（gradient ≥0.95——p99 与空载基线差 <5%，机器真闲下来
 * 了）计数；计满 K 后加性增步长 +2（加速恢复——第 13 轮 R4 的恢复记忆防锯齿的代价
 * 是真健康期也慢爬，本项按梯度分档：强平稳快爬、弱平稳慢爬）。弱平稳（0.8≤g<0.95）
 * 打断强计数回到 +1；过载清零重计（与 calmSamplesStreak 同点位）
 */
let strongGradientStreak = 0;

function recoverySampleThreshold(): number {
  return Math.max(1, envInt("CONCURRENCY_ADAPTIVE_RECOVERY_SAMPLES", 1));
}

/** 强梯度步长门槛：0=关（恒 +1，与历史逐字节等价）；推荐 2 */
function strongGradientThreshold(): number {
  return Math.max(0, envInt("CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES", 0));
}

// ---------- 内存水位信号（第 15 轮 R4，CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB 默认 0=关） ----------

/** 回稳迟滞：越界判过载后须回落到 max×0.9 以下才算平稳——防越界边缘抖动翻转窗口 */
const MEMORY_SIGNAL_HYSTERESIS = 0.9;
let memoryOverloaded = false;
/**
 * 融合分数（第 17 轮 R5，预习方向 4「三信号的加权融合」）：三子分数各归一到「1=阈值」
 * （事件循环 0.8/gradient、内存 rss/limit、GC percent/limit），score = max——最坏维度
 * 主导（RSS 180% 与 105% 在布尔面相同，深度不可见）。分级收缩：1 ≤ score < 1.5 常度
 * ×0.7（现状）；score ≥ 1.5 重度 ×0.5（重度过载浅收缩是浪费 OOM 前的收缩窗口）。
 * 过载窗口开关量（SHED/让位域）维持 score ≥ 1 的既有并联语义不分级——准入侧动作
 * 不分级，分级只作用于收缩强度。1.5 常量零 env（注释在册）
 */
const ADAPTIVE_SEVERE_FUSION = 1.5;
let lastFusionScore = 0;
/**
 * 最近一次融合采样的时刻（0=从未采样）——归因在场性的锚（第 22 轮 R0/F1）：生产路径下
 * 样本只在 CONCURRENCY_ADAPTIVE=true 的采样周期内产生，0 意味着归因源从未运行
 */
let lastFusionSampleAt = 0;
/** 融合主导维（第 19 轮 R3，预习方向 3「维度缺失鲁棒/归属」）：最近一次采样的最坏维度
 * 标签（loop/memory/gc；全平稳为 null）——1.8 分不该靠猜是内存还是 GC */
let lastFusionDominant: "loop" | "memory" | "gc" | null = null;
/**
 * 全部越界维集合（第 20 轮 R4，预习方向 3「多维联合归属」）：dominant 只答「谁最坏」，
 * 多维同越界时第二病源隐匿——overloaded 集合答「谁在坏」（每维一个样本的 gauge 出口）
 */
let lastOverloadedDims: Array<{ dim: "loop" | "memory" | "gc"; score: number }> = [];
/**
 * 重档状态迟滞（第 18 轮 R4，预习方向 4「分级边界自身的迟滞」）：score 在 1.5 边界
 * 附近抖动（1.49↔1.51）时收缩强度在 ×0.7/×0.5 间翻转——乘性减的离散跳变放大振荡。
 * 进入用原门槛（水位 1.5×/梯度 2.0），退出统一为水位维分数 < 1.5×0.9 = 1.35
 *（迟滞带 1.35-1.5 内维持既有档位；对齐内存/GC 信号迟滞 0.9 的仓内形态）
 */
let severeActive = false;
const ADAPTIVE_SEVERE_EXIT_SCORE = ADAPTIVE_SEVERE_FUSION * MEMORY_SIGNAL_HYSTERESIS; // 1.35

function memorySignalLimitBytes(): number {
  return envNonNegative("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", 0) * 1024 * 1024;
}

// ---------- GC 暂停占比信号（第 16 轮 R5，CONCURRENCY_ADAPTIVE_GC_PERCENT 默认 0=关） ----------

/**
 * 第三信号（第 15 轮预习方向 4）：RSS 补了容量压力，GC 压力是独立维度——RSS 平稳时
 * 频繁 major GC 仍会把事件循环锯齿化（p99 之外的时间被 GC 吃掉，梯度稀疏采样可能漏看）。
 * 占比 = 采样窗口内 GC 事件总时长 / 墙钟时长（PerformanceObserver('gc') 累计，惰性启动）；
 * 超阈值判过载（三信号并联：事件循环 OR 内存 OR GC）；回稳迟滞对齐内存形态（回落
 * 阈值 ×0.9 以下才平稳）。平台不支持 gc 条目时信号缺席不残留。零成本默认关
 */
let gcPausedNsTotal = 0;
let lastGcSampleAt = 0;
let lastGcPauseNs = 0;
let lastGcPausePercent = 0;
let gcOverloaded = false;
let gcObserver: PerformanceObserver | null = null;

function gcSignalLimitPercent(): number {
  return envNonNegative("CONCURRENCY_ADAPTIVE_GC_PERCENT", 0);
}

function ensureGcObserver(): void {
  if (gcObserver) return;
  try {
    gcObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) gcPausedNsTotal += entry.duration * 1e6;
    });
    gcObserver.observe({ entryTypes: ["gc"] });
  } catch {
    gcObserver = null; // 平台不支持 GC 条目：信号缺席
  }
}

/** 最近一次采样的 GC 暂停占比（0-100；信号未启用或尚无窗口时为 0）——gauge 出口 */
export function getGcPausePercent(): number {
  return lastGcPausePercent;
}

/** 最近一次采样的融合分数（三信号归一取最坏；1=阈值、1.5=重档）——gauge/测试出口 */
export function getAdaptiveFusionScore(): number {
  return lastFusionScore;
}

/**
 * 融合归因的在场性（第 22 轮 R0/F1）：至少一个融合样本存在。CROSS 与 ADAPTIVE 是
 * 独立开关——ADAPTIVE 关闭时采样器从未运行，lastFusionScore 恒 0 是「从未测量」不是
 * 「测量过且平稳」：阴性结论需要阴性证据，缺席不是证据（归因字段不得冒充阴性——
 * 否则一跳归因把运维指向未测量的暗区）
 */
export function fusionAttributionAvailable(): boolean {
  return lastFusionSampleAt > 0;
}

/** 最近一次采样的融合主导维（全平稳为 null——不冒充观测）——gauge 出口 */
export function getAdaptiveFusionDominant(): string | null {
  return lastFusionDominant;
}

/** 全部越界维（每维一个样本含归一分数；全平稳空数组）——gauge 出口 */
export function getAdaptiveOverloadedDims(): Array<{
  dim: "loop" | "memory" | "gc";
  score: number;
}> {
  return lastOverloadedDims;
}

/** 测试隔离钩子：注入一个「已暂停 pausedMs、窗口墙钟 wallMs」的观测前置态 */
export function forceGcPauseForTests(pausedMs: number, wallMs: number): void {
  lastGcPauseNs = gcPausedNsTotal;
  gcPausedNsTotal += pausedMs * 1e6;
  lastGcSampleAt = Date.now() - wallMs;
}

function eventLoopHistogram(): EventLoopHistogram {
  if (!elDelay) {
    elDelay = monitorEventLoopDelay({ resolution: 20 });
    elDelay.enable();
  }
  return elDelay;
}

/** 自适应开启后惰性启动周期采样（unref 不阻止进程退出；interval 有值域防误配） */
function ensureAdaptiveSampler(): void {
  if (adaptiveTimer) return;
  const interval = envBoundedInt(
    "CONCURRENCY_ADAPTIVE_INTERVAL_MS",
    DEFAULT_ADAPTIVE_INTERVAL_MS,
    1_000,
    3_600_000,
  );
  adaptiveTimer = setInterval(() => {
    sampleAndAdjust();
  }, interval);
  adaptiveTimer.unref?.();
}

/** 当前生效的全局上限：自适应关闭时与 envInt(MAX_CONCURRENT_ANALYZE) 完全等价 */
export function resolveGlobalLimit(): number {
  if (process.env.CONCURRENCY_ADAPTIVE !== "true") {
    return envInt("MAX_CONCURRENT_ANALYZE", DEFAULT_MAX_CONCURRENT_ANALYZE); // 关闭：原语义
  }
  ensureAdaptiveSampler();
  // 首个采样周期前 currentLimit 可能高于运维显式配置的天花板——收敛前也不得突破
  return Math.min(currentLimit, envInt("MAX_CONCURRENT_ANALYZE", DEFAULT_MAX_CONCURRENT_ANALYZE));
}

/**
 * 每个采样周期调用一次（setInterval 驱动；测试直接调用以假数据驱动）：
 * - 基线 = 历史最小 p99（空载水位），随机型负载自适应，无需配置
 * - gradient = baseline/p99（上限 1）：<0.8 表示 p99 比空载基线高出 25% 以上，判本机过载
 * - 乘性减 ×0.7 / 加性增 +1 是 AIMD 的标准不对称（快速退让、缓慢试探，
 *   与 TCP 拥塞控制、Netflix Gradient2 同思路），双向 clamp 在
 *   [CONCURRENCY_ADAPTIVE_MIN, MAX_CONCURRENT_ANALYZE]
 * - 每周期 reset()：不重置的话百分位是进程全程累积值，无法反映当前压力
 */
export function sampleAndAdjust(): number {
  const h = eventLoopHistogram();
  const p99 = h.percentile(99);
  h.reset();
  if (baselineNs === null || p99 < baselineNs) baselineNs = p99;
  const ceiling = envInt("MAX_CONCURRENT_ANALYZE", DEFAULT_MAX_CONCURRENT_ANALYZE);
  const floor = Math.min(envBoundedInt("CONCURRENCY_ADAPTIVE_MIN", DEFAULT_ADAPTIVE_MIN, 1, ceiling), ceiling);
  // p99/baseline 任一为 0（无样本或空载无延迟）→ 无信号，按平稳处理，不误收缩
  const gradient = baselineNs !== null && baselineNs > 0 && p99 > 0 ? Math.min(1, baselineNs / p99) : 1;
  // 内存水位信号（第 15 轮 R4，预习方向 4「AIMD 多信号源联合梯度」）：RSS 硬边界
  // 二元信号与事件循环梯度信号**并联**（overload = 事件循环过载 OR 内存越界）——
  // 事件循环看不到内存压力（大对象分配/GC 前的堆堆积下事件循环可以平稳）；RSS
  // 逼近容器限额时先收并发（每个在途请求驻留 ≥30MB——并发上限就是内存占用上限
  // 的调节器），把 OOM kill 变成可控的准入收缩。回稳带迟滞（越界 max 判过载、
  // 回落 max×0.9 以下才算平稳）；形状如实命名：连续梯度信号 × 有界二元信号的联合
  // 判定，不是「内存梯度」——强梯度（+2）仍只看事件循环（二元信号没有梯度可言）；
  // 信号不在场（0=默认）不残留旧值
  const memMaxBytes = memorySignalLimitBytes();
  if (memMaxBytes > 0) {
    const rss = process.memoryUsage().rss;
    if (rss > memMaxBytes) memoryOverloaded = true;
    else if (rss < memMaxBytes * MEMORY_SIGNAL_HYSTERESIS) memoryOverloaded = false;
  } else {
    memoryOverloaded = false;
  }
  // GC 暂停占比（第 16 轮 R5）：窗口差分（首采样无窗口 → 0% 平稳）；迟滞对齐内存形态
  const gcLimit = gcSignalLimitPercent();
  if (gcLimit > 0) {
    ensureGcObserver();
    const nowMs = Date.now();
    const wallMs = lastGcSampleAt > 0 ? Math.max(1, nowMs - lastGcSampleAt) : 0;
    lastGcPausePercent = wallMs > 0 ? Math.min(100, ((gcPausedNsTotal - lastGcPauseNs) / 1e6 / wallMs) * 100) : 0;
    lastGcSampleAt = nowMs;
    lastGcPauseNs = gcPausedNsTotal;
    if (lastGcPausePercent > gcLimit) gcOverloaded = true;
    else if (lastGcPausePercent < gcLimit * MEMORY_SIGNAL_HYSTERESIS) gcOverloaded = false;
  } else {
    gcOverloaded = false;
    lastGcPausePercent = 0;
  }
  // 融合分数（第 17 轮 R5）：三子分数归一后取最坏—— rss/limit、gc%/limit、事件循环
  // 0.8/gradient（无信号维计 0）。过载窗口开关量（SHED/让位域）维持 score ≥ 1 的既有
  // 并联语义（第 12 轮 R5 起两作用面、第 15/16 轮双/三信号并联——准入侧不分级）
  const rss = process.memoryUsage().rss;
  const memScore = memMaxBytes > 0 ? rss / memMaxBytes : 0;
  const gcScore = gcLimit > 0 ? lastGcPausePercent / gcLimit : 0;
  const loopScore = gradient > 0 ? 0.8 / gradient : 0; // gradient ≤ 1；0.8/1=0.8 平稳，0.8/0.5=1.6 过载两倍深
  lastFusionScore = Math.max(memScore, gcScore, loopScore);
  lastFusionSampleAt = Date.now(); // 归因在场性锚（第 22 轮 R0）：首个样本起归因字段有效
  // 主导维归属（第 19 轮 R3）：最坏维即主导（并列取首遇——loop > memory > gc 的稳定序）；
  // 分数 < 1（未过载）时无主导——平稳期的 0.8 事件循环基线不是「主导」
  if (lastFusionScore < 1) lastFusionDominant = null;
  else if (loopScore >= lastFusionScore) lastFusionDominant = "loop";
  else if (memScore >= lastFusionScore) lastFusionDominant = "memory";
  else lastFusionDominant = "gc";
  // 越界维集合（第 20 轮 R4）：每维独立判 ≥1——多维同越界全部可见
  const dimScores: Array<{ dim: "loop" | "memory" | "gc"; score: number }> = [
    { dim: "loop", score: loopScore },
    { dim: "memory", score: memScore },
    { dim: "gc", score: gcScore },
  ];
  lastOverloadedDims = dimScores.filter((d) => d.score >= 1);
  // 重档判定按维度分立（第 17 轮 R5 校准）：水位类（内存/GC）1.5× 阈值即重度；
  // 梯度类（事件循环）需 2.0（p99 ≥ 2.5× 基线）——历史「2× p99 常度过载」语义保持
  //（乘性减 12→8→5→4 的既有轨迹不因分级改变），更深才进重档
  // 重档迟滞更新（第 18 轮 R4）：进入用原分维门槛、退出统一水位基（分数掉出 1.35 才回常档）
  if (
    memScore >= ADAPTIVE_SEVERE_FUSION ||
    gcScore >= ADAPTIVE_SEVERE_FUSION ||
    loopScore >= 2.0
  ) {
    severeActive = true;
  } else if (lastFusionScore < ADAPTIVE_SEVERE_EXIT_SCORE) {
    severeActive = false; // 迟滞带内（1.35-1.5）维持既有档位
  }
  const severe = severeActive;
  // 过载门仍是布尔 OR（迟滞活在 memoryOverloaded/gcOverloaded 布尔状态里——融合分数
  // 只增强分级与可观测，不得替换门：迟滞带内（如 rss=0.95×limit）分数 <1 但仍过载）。
  // SHED/让位域沿用此门（准入侧不分级）
  overloadShedding = gradient < 0.8 || memoryOverloaded || gcOverloaded;
  if (gradient < 0.8 || memoryOverloaded || gcOverloaded) {
    // 分级收缩（第 17 轮 R5）：常度 ×0.7（现状）/ 重度（融合分数 ≥ 1.5——瞬时最坏维度
    // 深度过载）×0.5——过载深度跟随最坏维度，重度过载的浅收缩是在浪费收缩窗口
    const shrink = severe ? 0.5 : 0.7;
    currentLimit = Math.max(floor, Math.floor(currentLimit * shrink)); // 乘性减：本机过载
    calmSamplesStreak = 0; // 恢复记忆清零：减后重新计满 N 个平稳采样才恢复加性增
    strongGradientStreak = 0; // 强梯度计数同点位清零：过载证据使此前的「健康」证据作废
  } else {
    calmSamplesStreak += 1;
    if (gradient >= 0.95) strongGradientStreak += 1;
    else strongGradientStreak = 0; // 弱平稳打断：0.8≤g<0.95 仍是平稳，但不够「强」
    if (calmSamplesStreak >= recoverySampleThreshold()) {
      const strong = strongGradientThreshold();
      // 梯度感知步长（第 14 轮 R5）：连续 K 个强梯度 → +2（真健康期快爬），否则 +1。
      // 双向 clamp 不变：+2 同样被 ceiling 收口（静态上限是内存容量的安全边界）
      const step = strong > 0 && strongGradientStreak >= strong ? 2 : 1;
      currentLimit = Math.min(ceiling, currentLimit + step); // 加性增：平稳则试探扩容
    }
  }
  return currentLimit;
}

/** 事件循环延迟 p99（秒）——AIMD 信号源的可观测出口；自适应未启用（无采样）时为 0 */
export function getEventLoopDelayP99Seconds(): number {
  if (!elDelay) return 0;
  return elDelay.percentile(99) / 1e9;
}

/** 测试隔离观测：取得事件循环延迟 histogram（惰性创建，供 vi.spyOn 注入假样本） */
export function getEventLoopDelayHistogramForTests(): EventLoopHistogram {
  return eventLoopHistogram();
}

// ---------- 入口 ----------

// ---------- 准入排队（第 8 轮 R1：满载从「立即拒」升级为「预算内等槽」，默认关） ----------

/**
 * CONCURRENCY_WAIT_MS（默认 0 = 关闭，满即拒的历史语义逐字节等价；推荐开启值 2500）。
 * 对标 Envoy max_connection_queue / gRPC WAIT_FOR_CAPACITY：现有 50301+Retry-After: 2
 * 让用户自己当重试队列，开启后这 ~2s 在服务端内部消化——短突发从「失败」变成「稍慢的成功」。
 *
 * 语义约束：
 * - 等待期不占租约、不读包体：槽在包体读取之前获取，排队请求内存驻留 ≈ 0
 * - 近似 FIFO（轮询 + 随机抖动防同步惊群），不称严格公平队列——如实文档化
 * - signal（客户端断开/整体预算超时，第 8 轮 R0 贯穿）在等待中收到即放弃返回 null；
 *   首次尝试前的中止不短路（授予后 release 幂等，路径无害）
 * - 口径：analyze_concurrency_queued_total{outcome=served|rejected} 只在真的等待过
 *  （首次尝试失败）后打点；首次即成功/零等待被拒不打点（后者是既有
 *   analyze_concurrency_rejected_total 的值域，不重复计）
 * - 排队耗时计入请求的整体 55s 预算（route.ts 的预算域从准入前起算）
 */
export const DEFAULT_CONCURRENCY_WAIT_MS = 0;
const WAIT_POLL_BASE_MS = 100;
const WAIT_POLL_SPREAD_MS = 150;

// ---------- 公平准入（第 12 轮 R6，CONCURRENCY_QUEUE_FAIR 默认 false=关） ----------

/**
 * 带序号的公平准入：现实现自称「近似 FIFO（轮询 + 抖动）」——后到者可能先得槽
 *（抖动序），且同实例槽位释放后等待者要等下一轮 100-250ms 轮询才发现。FAIR 开启后：
 * 等待者入队即取得队列序（FIFO 链表），同实例槽位释放时只唤醒队首一个（一次释放
 * 对应一个空位：严格 FIFO + 防惊群，ticket handoff 的通行形态）；被唤醒者立即重试
 * 获取，未抢到（跨实例竞争）则回睡并保持队首位置（下一次释放仍先唤醒它）。
 * 轮询保留为兜底：跨实例释放的槽位本地无从感知——公平性是进程内的，跨实例仍近似
 *（如实文档化）。口径与票据语义不变：唤醒只是提前了轮询醒来，queued/depth/overflow
 * 的值域照旧；默认关 = 不登记、不唤醒，轮询行为逐字节等价
 *
 * 跨实例升级（第 13 轮 R3，CONCURRENCY_QUEUE_FAIR_CROSS 默认 false=关，需 FAIR
 * 同开）：「序」升级为共享存储全局序——等待者在 cc:fair:seq INCR 取全局票号、
 * 入 cc:fair:order ZSET（score=票号，member 编码「过期时刻:requestId」）；序判定
 * 与槽位授予在 ACQUIRE 脚本内原子完成（非队首不得授予、新到见队列非空不得插队）
 * ——跨实例序的成立条件就是这两步的原子性；授予时原子移除自身票据；退出时
 * best-effort ZREM，丢失的僵尸票据由过期编码 + 判定前缀清扫兜底（搁置 ≤ 宽限期）。
 * 单 IP 受限者不取全局票（IP 维度与全局公平序正交）。跨实例交接时延 ≤ 一个轮询
 * 周期（100-250ms 轮询兜底保留），本地即时唤醒（R6）保留——公平性（序）是跨实例
 * 的、交接即时性是进程内的，如实文档化。滚动更新混部期间旧实例不知序，公平性
 * 降级近似；Redis 故障/未配置回落进程内公平序；CONCURRENCY_QUEUE_MAX 的 queueDepth
 * 维持进程内近似口径不变
 */
interface FairWaiter {
  /** 等待结束（任意出口）→ 链表惰性清理 */
  done: boolean;
  /** 当前挂起的可唤醒回调；null = 未挂起（正在尝试中）或已被唤醒 */
  wake: (() => void) | null;
}
const fairWaiters: FairWaiter[] = [];

function fairQueueEnabled(): boolean {
  return process.env.CONCURRENCY_QUEUE_FAIR === "true";
}

/**
 * 同实例槽位释放后唤醒队首第一个可唤醒的等待者：跳过已退出（done）的；队首正在
 * 尝试中（wake=null）的也无需唤醒——它自己会重试。只唤醒一个：一次释放对应一个
 * 空位，多唤是惊群。FAIR 关时链表恒空，本调用零效果
 */
function wakeHeadWaiter(): void {
  for (const w of fairWaiters) {
    if (w.done) continue;
    if (w.wake) {
      const cb = w.wake;
      w.wake = null;
      cb();
    }
    return;
  }
}

/**
 * 轮询等待：与中止信号赛跑（第 10 轮 R1/F2，与 model.ts 退避赛跑同构）。
 * sleep 到点或信号中止，先到先醒——等待外部条件的循环不得空等剩余间隔；
 * 信号已中止时立即返回，由调用方在下一轮顶部判定放弃
 */
function waitPollMs(sig: AbortSignal | undefined, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (sig?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      sig?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    sig?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface AcquireSlotOptions {
  /** 中止信号（客户端断开 / 整体预算超时）：排队中收到即放弃，返回 null */
  signal?: AbortSignal;
}

// ---------- 排队准入上限（第 11 轮 R5，CONCURRENCY_QUEUE_MAX 默认 0=关） ----------

/**
 * 等待者数的进程级硬顶（对标 Envoy max_connection_queue / gRPC 服务器队列深度）：
 * 排队本身也是资源——满载后每个到达请求都进入轮询循环（各带 100-250ms 抖动的
 * eval 轮询），过载越重等待者越多，对共享存储的轮询压力与过载程度成正比（正反馈）。
 * 超顶的到达立即按既有零等待拒绝路径返回（50301/OVERLOAD + Retry-After 2），
 * 不再陪轮询。进程内近似（与重试预算同款如实文档化）：跨实例上界 = 实例数 × 上限。
 */
let queueDepth = 0;

/** 当前等待者数（供 /api/metrics gauge：CONCURRENCY_QUEUE_MAX 的信号源） */
export function getQueueDepth(): number {
  return queueDepth;
}

export async function acquireConcurrencySlot(
  ip: string,
  requestId: string,
  opts?: AcquireSlotOptions,
): Promise<ConcurrencyGrant | null> {
  const waitMs = envNonNegative("CONCURRENCY_WAIT_MS", DEFAULT_CONCURRENCY_WAIT_MS);
  const sig = opts?.signal;
  if (sig?.aborted) return null; // 入口即查中止：已中止的请求不再被授予资源（第 10 轮 R1 红线的入口形态）
  const deadline = Date.now() + waitMs;
  let waited = false;
  // 队列名额（第 11 轮 R5）：首次尝试失败、即将进入等待时占用，任何退出路径归还。
  // 满则立即拒——从未等待过的请求不打 queued 口径（served/rejected 只属于真的等待
  // 过的请求，第 10 轮 R1 的口径纪律），调用方照既有 OVERLOAD 路径返回
  let heldQueueTicket = false;
  let fairWaiter: FairWaiter | null = null;
  // 跨实例公平票（第 13 轮 R3）：首个等待点取号（INCR 全局序 + ZSET），授予时由
  // ACQUIRE 脚本原子移除，退出时 best-effort ZREM、丢失由 member 过期编码兜底
  let crossTicket: number | null = null;
  let crossMember = "";
  const crossFair = fairCrossQueueEnabled();
  try {
    for (;;) {
      const attempt = await tryAcquireSlot(
        ip,
        requestId,
        sig,
        crossTicket !== null ? { ticket: crossTicket, member: crossMember } : undefined,
      );
      const grant = attempt.grant;
      if (grant) {
        if (waited) incr("analyze_concurrency_queued_total", { outcome: "served" });
        return grant;
      }
      if (sig?.aborted) return null; // eval 赛跑中止（第 12 轮 R2/F3）：不进入等待与票据判定
      // 分层让位（第 15 轮 R3）：过载收缩期 rank ≥ 收缩上限的在队票据立即退出——
      // finally 的 best-effort ZREM 让出队列位置（幸存者的序前移），单独计 yield
      //（与拒新的 overflow 两个动作面两个值域）；从未真正等到槽，不打 queued 口径
      if (attempt.yieldSignal) {
        incr("analyze_concurrency_queue_cross_yield_total");
        return null;
      }
      if (Date.now() >= deadline) {
        if (waited) incr("analyze_concurrency_queued_total", { outcome: "rejected" });
        return null;
      }
      if (!waited) {
        waited = true;
        // 过载联动卸载（第 12 轮 R5，CONCURRENCY_QUEUE_SHED 默认 false）：AIMD 判本机
        // 过载的窗口内，满载新到请求立即按零等待路径返回——排队者在过载时是纯负债
        //（轮询压力恰在最缺 CPU 时最大、期望等待随上限收缩恶化、到手时 55s 预算已
        // 耗大半），边缘立即卸载（既有 50301 + Retry-After: 2）让错峰重试发生在客户
        // 端。过载时先收队列还是先收并发的答案：队列先收——并发收缩只影响新授予，
        // 对已排队者的期望等待反而恶化。联动条件三重：ADAPTIVE（信号源存在）+ SHED
        //（显式开启）+ 当前过载窗口；缺任一逐字节等价。已在队的等待者不驱逐
        //（准入侧动作不是清场动作，有界性由 CONCURRENCY_QUEUE_MAX 兜底）；被卸载者
        // 从未等待过，不打 queued 口径（第 10 轮 R1 纪律），单独计 shed 计数
        if (
          waitMs > 0 &&
          process.env.CONCURRENCY_ADAPTIVE === "true" &&
          process.env.CONCURRENCY_QUEUE_SHED === "true" &&
          overloadShedding
        ) {
          incr("analyze_concurrency_queue_shed_total");
          return null;
        }
        const queueMax = waitMs > 0 ? envNonNegative("CONCURRENCY_QUEUE_MAX", 0) : 0;
        if (queueMax > 0) {
          if (queueDepth >= queueMax) {
            incr("analyze_concurrency_queue_overflow_total");
            return null;
          }
          queueDepth += 1;
          heldQueueTicket = true;
        }
        // 公平准入登记（第 12 轮 R6）：首个等待点入队取序（尾部），惰性清理已退出条目
        if (fairQueueEnabled()) {
          fairWaiter = { done: false, wake: null };
          for (let i = fairWaiters.length - 1; i >= 0; i--) {
            if (fairWaiters[i]!.done) fairWaiters.splice(i, 1);
          }
          fairWaiters.push(fairWaiter);
        }
        // 滞留诊断业务路径拉起（第 21 轮 R1/F2）：有等待者才有滞留可言——CROSS 等待点
        // 正是病征的可能现场。第 20 轮 R1 的惰性启动在 snapshot 内（其外部调用方只有
        // scrape）：Prometheus 从不抓取 → 定时器从不启动——自驱的启动依赖它要替代的
        // 东西（自举悖论）；业务路径拉起 + snapshot 拉起双启动点幂等（ensure 命中即返）
        ensureFairStallMonitor();
        // 跨实例取号（第 13 轮 R3）：单 IP 受限者不取全局票（IP 维度与全局公平序
        // 正交——取了票却永不可授予，等价搁置全局序直至预算耗尽）；取号 eval 与
        // 中止信号赛跑（预算域红线：新增阻塞点必须可被打断）；失败（Redis 故障）
        // 回落进程内公平序——best-effort，如实文档化
        if (crossFair && !attempt.ipCapped && crossTicket === null) {
          const client = await getRedisClient();
          if (client) {
            try {
              const member = `${deadline + FAIR_TICKET_GRACE_MS}:${requestId}`;
              const ticket = (await raceCommandWithSignal(
                client.eval(
                  FAIR_ENTER_SCRIPT,
                  2,
                  FAIR_SEQ_KEY,
                  FAIR_ORDER_KEY,
                  member,
                  resolveLeaseMs() + 60_000,
                  crossQueueCap(),
                ),
                sig,
              )) as number | null;
              if (ticket === -1) {
                // 跨实例队列软上限（第 14 轮 R4）：全局在等深度已达 cap——按既有零等待
                // 拒绝路径返回（调用方 50301/OVERLOAD），单独计 overflow（与 QUEUE_MAX
                // 的进程内值域分离，口径纪律同第 11 轮 R5）；票据从未取得，无 ZREM 负担
                incr("analyze_concurrency_queue_cross_overflow_total");
                return null;
              }
              if (ticket !== null) {
                crossTicket = ticket;
                crossMember = member;
              }
            } catch {
              // 回落进程内公平序
            }
          }
        }
      }
      // 等待与信号赛跑 + 醒来先查中止（第 10 轮 R1/F2）：修复前 sleep 不看信号，醒来
      // 第一件事是再 tryAcquireSlot——已中止的请求可能真的拿到槽（route 走到包体读取
      // 才被 50401 拦下，白付 ZADD/ZREM 两趟往返），且误打 queued{served/rejected}。
      // 已中止直接返回 null：客户端已离开，served/rejected 两个值域都不属于它，
      // 调用方照既有 OVERLOAD 路径返回（无人接收，无害）。
      // FAIR 开启时本地唤醒与兜底轮询赛跑（第 12 轮 R6）：先到先醒，唤醒后立即重试
      if (fairWaiter) {
        await new Promise<void>((resolve) => {
          fairWaiter!.wake = () => {
            fairWaiter!.wake = null;
            resolve();
          };
          void waitPollMs(sig, WAIT_POLL_BASE_MS + Math.random() * WAIT_POLL_SPREAD_MS).then(
            () => {
              if (fairWaiter!.wake) {
                fairWaiter!.wake = null;
                resolve();
              }
            },
          );
        });
      } else {
        await waitPollMs(sig, WAIT_POLL_BASE_MS + Math.random() * WAIT_POLL_SPREAD_MS);
      }
      if (sig?.aborted) return null;
    }
  } finally {
    if (fairWaiter) fairWaiter.done = true; // 公平链表退出标记（惰性清理）
    if (heldQueueTicket) queueDepth -= 1; // 拿到槽/超时/中止全部出口都归还（try/finally）
    if (crossTicket !== null) {
      // 退出让位（第 13 轮 R3）：best-effort ZREM——成功获槽者的票据已被 ACQUIRE
      // 脚本原子移除（此处幂等无操作），中止/超时退出者立即放掉队首位置；ZREM
      // 丢失（连接断/进程亡）由 member 过期编码 + 前缀清扫兜底（搁置 ≤ 宽限期）。
      // fire-and-forget：退出路径（尤其中止）不得再被共享存储往返阻塞
      const member = crossMember;
      void trackFairExit(
        (async () => {
          try {
            const client = await getRedisClient();
            if (client) await client.eval(FAIR_EXIT_SCRIPT, 1, FAIR_ORDER_KEY, member);
          } catch {
            // 过期编码兜底
          }
        })(),
      );
    }
  }
}

/**
 * 单次尝试获取一个并发槽：成功返回 grant（调用方必须在同一 try/finally 里 release），
 * 超限返回 null（调用方返回 50301/OVERLOAD）。
 * ip === "unknown" 且 UNKNOWN_IP_STRATEGY=permissive 时跳过单 IP 规则（与限流同策略）。
 *
 * eval 与请求中止信号赛跑（第 12 轮 R2/F3）：连接层黑洞（TCP 已建但对端静默）下
 * 裸 eval 无限挂起时，acquireConcurrencySlot 的循环停在本函数内、到不了任何中止
 * 检查——「预算域覆盖排队」的声明在每个阻塞点都能被中止打断时才成立。中止 →
 * 以 null 视为「未获取」（调用方按中止分类出口，50401）；eval 的拒绝照常传播
 * （保留既有内存降级路径——故障与被中止是两种语义，不得合并）。
 * 竞态语义如实文档化：中止后 eval 可能已在服务端执行（ZADD 已落）——与进程崩溃
 * 同类的幽灵租约形态，租约 TTL 兜底回收，方向保守。快照/释放路径不入域
 * （admin 与 fire-and-forget，非请求关键路径）
 */
function raceCommandWithSignal<T>(p: Promise<T>, sig: AbortSignal | undefined): Promise<T | null> {
  if (!sig) return p;
  return new Promise<T | null>((resolve, reject) => {
    if (sig.aborted) {
      resolve(null);
      return;
    }
    const onAbort = () => {
      sig.removeEventListener("abort", onAbort);
      resolve(null);
    };
    sig.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        sig.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        sig.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** 槽位获取尝试结果：ipCapped 供等待方决定是否取全局公平票（第 13 轮 R3——单 IP
 * 维度与全局公平序正交：IP 受限者取票会占据队首却永不可授予，等价搁置全局序） */
interface SlotAttempt {
  grant: ConcurrencyGrant | null;
  ipCapped: boolean;
  /** {0,4} 让位信号（第 15 轮 R3）：过载收缩期 rank ≥ 收缩上限的在队票据立即退出 */
  yieldSignal: boolean;
}

async function tryAcquireSlot(
  ip: string,
  requestId: string,
  sig?: AbortSignal,
  fair?: { ticket: number; member: string },
): Promise<SlotAttempt> {
  const gmax = resolveGlobalLimit();
  const imax = envInt("MAX_CONCURRENT_PER_IP", DEFAULT_MAX_CONCURRENT_PER_IP);
  const leaseMs = resolveLeaseMs();
  const skipIp = skipPerIpRules(ip);
  const ipKey = ipScopeKey(ip);
  const now = Date.now();
  // 跨实例公平序的票据上下文：CROSS 关（或等待未开启——序判定对满即拒语义无意义，
  // 反而会让 waitMs=0 的实例把「不插队」误读成容量拒绝）时 fairKey 传空串——
  // ACQUIRE 脚本的序判定分支整体跳过，默认路径与历史逐字节等价；CROSS 开但尚未
  // 持票（新到）传 -1——脚本据「队列非空 + 无票」判其不得插队
  const crossActive =
    fairCrossQueueEnabled() && envNonNegative("CONCURRENCY_WAIT_MS", DEFAULT_CONCURRENCY_WAIT_MS) > 0;
  const fairTicket = fair?.ticket ?? -1;
  const fairMember = fair?.member ?? "";
  const fairKey = crossActive ? FAIR_ORDER_KEY : "";

  const client = await getRedisClient();
  if (client) {
    try {
      const result = (await raceCommandWithSignal(
        client.eval(
          ACQUIRE_SCRIPT,
          2,
          GLOBAL_SCOPE_KEY,
          ipKey,
          now,
          leaseMs,
          gmax,
          skipIp ? Number.MAX_SAFE_INTEGER : imax,
          requestId,
          String(fairTicket),
          fairMember,
          fairKey,
          crossQueueYieldCap(),
          crossYieldPollUpperMs(),
          FAIR_TICKET_GRACE_MS,
        ),
        sig,
      )) as [number, number] | null;
      if (result === null) return { grant: null, ipCapped: false, yieldSignal: false }; // 请求已中止：视为未获取（调用方按 50401 分类）
      if (result[0] === 1) {
        let released = false;
        return {
          grant: {
            release: async () => {
              if (released) return;
              released = true;
              // 登记在途释放（第 6 轮 R2/F4）后仍原地 await：release() 对调用方的语义不变
              //——resolve 即代表 ZREM 已执行完毕（既有测试依赖该时序）
              const p = client.eval(RELEASE_SCRIPT, 2, GLOBAL_SCOPE_KEY, ipKey, requestId).then(
                () => undefined,
                () => undefined, // best-effort：租约到期自动回收
              );
              trackRelease(p);
              await p;
              wakeHeadWaiter(); // 公平交接（第 12 轮 R6）：本地释放完成的即刻唤醒队首等待者
            },
          },
          ipCapped: false,
          yieldSignal: false,
        };
      }
      // {0,3}=非队首/新到不插队（公平序等待）、{0,1}=全局满：对调用方同为「等待」；
      // {0,2}=单 IP 满：ipCapped 供取号判定；{0,4}=过载收缩期让位（第 15 轮 R3）
      return { grant: null, ipCapped: result[1] === 2, yieldSignal: result[1] === 4 };
    } catch {
      // 落入内存降级
    }
  }

  if (memoryCount(GLOBAL_SCOPE_KEY, now) >= gmax) {
    return { grant: null, ipCapped: false, yieldSignal: false };
  }
  if (!skipIp && memoryCount(ipKey, now) >= imax) {
    return { grant: null, ipCapped: true, yieldSignal: false };
  }
  memoryAdd(GLOBAL_SCOPE_KEY, requestId, now + leaseMs);
  if (!skipIp) memoryAdd(ipKey, requestId, now + leaseMs);
  let released = false;
  return {
    grant: {
      release: async () => {
        if (released) return;
        released = true;
        // 内存分支的删除在 async 函数体内同步完成（首个 await 之前），
        // void release() 返回时槽位已归还——不存在「计数归零但释放未落地」的窗口，无需登记
        const now = Date.now();
        memorySlots.get(GLOBAL_SCOPE_KEY)?.delete(requestId);
        memorySlots.get(ipKey)?.delete(requestId);
        // 顺手回收空作用域（第 6 轮 R5/F5）：归还后立即清掉空 scope 容器，
        // 不等 60s cleaner——高频小流量下也能保持容器数有界
        memoryPrune(GLOBAL_SCOPE_KEY, now);
        memoryPrune(ipKey, now);
        wakeHeadWaiter(); // 公平交接（第 12 轮 R6）：本地释放完成的即刻唤醒队首等待者
      },
    },
    ipCapped: false,
    yieldSignal: false,
  };
}

/** 当前全局在途数与生效上限（供 /api/metrics gauge 与 admin 快照；先清扫过期租约再计数） */
export async function getConcurrencySnapshot(): Promise<{ globalInFlight: number; limit: number }> {
  const now = Date.now();
  const client = await getRedisClient();
  if (client) {
    try {
      await client.zremrangebyscore(GLOBAL_SCOPE_KEY, "-inf", now);
      return { globalInFlight: await client.zcard(GLOBAL_SCOPE_KEY), limit: resolveGlobalLimit() };
    } catch {
      // 落入内存降级
    }
  }
  return { globalInFlight: memoryCount(GLOBAL_SCOPE_KEY, now), limit: resolveGlobalLimit() };
}

// ---------- 跨实例公平队列的全局可观测（第 18 轮 R3，预习方向 3「全局公平视图」） ----------

/**
 * fair ZSET 是全局序的真值，但可观测面只有进程内 queueDepth gauge——跨实例在等深度、
 * 队首滞留（Lag）全盲：队首剩余存续持续贴近宽限期 = 容量恢复不足或授予路径阻塞（轮询
 * 兜底失效），运维无从察觉公平性的运行时健康。快照顺带读（挂在既有 Redis 往返语义内）：
 * ZCARD 全局深度 + ZRANGE 队首 member 前缀（编码过期时刻）→ 剩余存续。CROSS 关闭时
 * 双值为 0（信号不在场不冒充）；故障回落 0（best-effort）
 */
export interface FairQueueSnapshot {
  depth: number;
  /** 队首票据 member 前缀（过期时刻）距 now 的剩余毫秒；空队列/不在场为 0 */
  headRemainingMs: number;
}

/**
 * 队首滞留的限频诊断（第 19 轮 R3，预习方向 2「滞留自动处置」）：活头剩余 < 一个
 * 轮询上界（250ms）且 depth ≥ 2（非孤立——单票等待不是病征）时写 warn（60s 限频，
 * 对齐仓内限频形态）——运维被动收到病征（容量恢复不足/轮询兜底失效）而不是盯盘
 */
const FAIR_STALL_WARN_INTERVAL_MS = 60_000;
let lastFairStallWarnAt = 0;
/**
 * 连续滞留计数（第 20 轮 R2，预习方向 1「滞留处置升级」）：每次检查滞留 +1、缓解清零；
 * 连续 ≥3 个自驱周期（30s）日志升格 error——单次滞留是弱证据（一次容量抖动），连续
 * 滞留才是结构性病征（容量恢复持续不足/授予路径持续阻塞）。streak 计数不受日志限频
 * 影响（计数每次推进，限频只管日志通道）。诚实文档化：不自动降 readiness——LB 摘除
 * 是容量动作不是诊断动作，滞留真因未定前自动摘除可能放大故障
 */
let fairStallStreak = 0;
/**
 * 滞留发作的 episode 追踪（第 23 轮 R0/F1）：升格事件必须有对称的缓解事件——被
 * error 级点燃的值班通道需要显式 resolved（订阅者不靠静默超时猜恢复）。峰值与点燃
 * 时刻在滞留拍推进；缓解拍（streak 归零）收口——仅点燃过（peak ≥ error 阈值）的
 * episode 发缓解（warn 级短暂滞留不发：info 噪声纪律——只有点燃过的才需要熄灭）
 */
let stallEpisodePeakStreak = 0;
let stallEpisodeEscalatedAt = 0;
/** 末次滞留处置建议（第 23 轮 R2，预习方向 1）：缓解回执携带——值班回看「当时给的建议」
 * 不用翻历史日志（事件的结束要交代事件的全程） */
let stallEpisodeLastRemediation = "";
/**
 * 事件身份（第 24 轮 R0/F1）：episodeId = 发作序号@起始时刻——escalated 与 resolved
 * 共享。订阅端两个现实需求：配对（AlertManager 类系统按 fingerprint 把 resolved 关联
 * 到 firing——缺身份则 resolved 是孤儿、firing 靠超时猜）与去重（同一发作的多次限频
 * 重复升格按 id 聚合为一条告警）。发作首拍分配、episode 全程稳定、新发作换新 id；
 * 内容（peakStreak/时长）会重，身份必须唯一
 */
let stallEpisodeSeq = 0;
let stallEpisodeId = "";
/**
 * 本 episode 至少送达过一条 escalated 载荷（第 24 轮 R1/F2）——webhook 通道的
 * resolved 门：送达过必有缓解（与外送门同扇——分级打开哪档缓解跟到哪档；error
 * 档下与 error 升格门重合，默认语义等价）。日志通道的门独立（error 升格标志）：
 * 日志从未对 warn 档「升格」，warn 档无日志缓解——各通道对称各自成立
 */
let stallEpisodeDelivered = false;
/**
 * 末次建议的方向分类（第 24 轮 R2，预习方向 4）：remediation 三值域的枚举形态——
 * 缓解时按此分类计数（analyze_stall_resolution_total{remediation}）。关联不是因果：
 * 缓解可能自然发生，分布只标记缓解时刻的归因形态（如实文档化）
 */
let stallEpisodeRemediationKind: "local-resource" | "shared-store" | "attribution-absent" =
  "attribution-absent";
/**
 * 升格阈值（第 21 轮 R3 变量化，FAIR_STALL_ERROR_THRESHOLD 默认 3 值域 2-10）：
 * 运维按值班敏感度调整——保守团队要 5（更确定才升格）、激进要 2（早发现）。
 * envBoundedInt 钳制（配错不静默失效——值域校验是第 6 轮 F7 立的尺子）
 */
function fairStallErrorThreshold(): number {
  return envBoundedInt("FAIR_STALL_ERROR_THRESHOLD", 3, 2, 10);
}

// ---------- 诊断 error 级外送（第 22 轮 R2，预习方向 3：DIAG_WEBHOOK_URL 默认空=关） ----------

/**
 * 外送订阅的边界（常量在册——通知语义不需要运维微调）：3s 超时防慢 webhook 挂住发送
 * 方；在途上界 2 防 webhook 故障期的事件无限堆积（在途满即 drop，drop 有计数——丢弃
 * 可见）。诚实文档化：通知类副作用**不进**排水冲刷登记表——与状态类写（账目/租约/
 * 缓存）的「不可截断」语义不同源：日志仍在、新实例会再升级再通知，丢失有界可容忍
 */
const DIAG_WEBHOOK_TIMEOUT_MS = 3_000;
const DIAG_WEBHOOK_MAX_IN_FLIGHT = 2;
let diagWebhookInFlight = 0;
/**
 * 通道健康（第 23 轮 R1/F2）：连续失败计数与最近成功时刻——失败告警的载荷。
 * lastSuccessAt=0（从未成功——配置即坏，查 typo）与「刚坏」（recent success——
 * 通道劣化，查网络/端点）是两种不同排障方向。限频 60s 对齐仓内告警限频形态；
 * dropped 是流控不是通道失败（在途上界的既定语义），保持纯计数
 */
let diagWebhookConsecutiveFails = 0;
let lastDiagWebhookSuccessAt = 0;
let lastDiagWebhookFailWarnAt = 0;

function warnDiagWebhookChannel(): void {
  const now = Date.now();
  if (now - lastDiagWebhookFailWarnAt < 60_000) return;
  lastDiagWebhookFailWarnAt = now;
  // 通道契约破裂要一跳出声（对照第 6 轮 R0/F1「写失败必须上报真实结果并告警」——
  // 外送失败只进计数器是被动通道缺席：计数器要有人画图才是信号，日志才是给值班的人的）
  logEvent("warn", "concurrency", {
    msg: "diag webhook delivery failing: channel contract broken (check DIAG_WEBHOOK_URL reachability / endpoint health)",
    consecutiveFails: diagWebhookConsecutiveFails,
    lastSuccessAt: lastDiagWebhookSuccessAt,
  });
}

/**
 * 外送分级（第 23 轮 R2，预习方向 2：DIAG_WEBHOOK_LEVEL 默认 error=现状逐字节等价；
 * warn 把 warn 级滞留也外送——激进值班想更早知道）。外送域与日志域同源分档
 * （第 20 轮「日志通道随证据强度升格」的外送侧延伸）；非法值回落 error（不猜）
 */
function diagWebhookLevel(): "error" | "warn" {
  return process.env.DIAG_WEBHOOK_LEVEL === "warn" ? "warn" : "error";
}

function deliverDiagWebhook(payload: Record<string, unknown>): boolean {
  const url = process.env.DIAG_WEBHOOK_URL ?? "";
  if (!url) return false;
  if (diagWebhookInFlight >= DIAG_WEBHOOK_MAX_IN_FLIGHT) {
    incr("analyze_diag_webhook_total", { outcome: "dropped" });
    return false; // 流控丢弃不算送达（resolved 门对 dropped 发作不欠缓解——从未送达过）
  }
  diagWebhookInFlight += 1;
  void (async () => {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(DIAG_WEBHOOK_TIMEOUT_MS),
      });
      if (res.ok) {
        diagWebhookConsecutiveFails = 0;
        lastDiagWebhookSuccessAt = Date.now();
        incr("analyze_diag_webhook_total", { outcome: "sent" });
      } else {
        diagWebhookConsecutiveFails += 1;
        warnDiagWebhookChannel();
        incr("analyze_diag_webhook_total", { outcome: "failed" });
      }
    } catch {
      diagWebhookConsecutiveFails += 1;
      warnDiagWebhookChannel();
      incr("analyze_diag_webhook_total", { outcome: "failed" });
    } finally {
      diagWebhookInFlight -= 1;
    }
  })();
  return true; // 已交给传输层（成败由 outcome 计数与通道告警承载——送达语义=发出）
}

function maybeWarnFairStall(depth: number, headRemainingMs: number): void {
  const stalling = depth >= 2 && headRemainingMs < crossYieldPollUpperMs();
  fairStallStreak = stalling ? fairStallStreak + 1 : 0; // 计数每次推进（与限频正交）
  if (stalling) {
    if (stallEpisodeId === "") {
      stallEpisodeSeq = stallEpisodeSeq + 1; // 赋值形态（同 fairStallStreak 惯用——守卫 4 的 CQS 增量形态扫描域）
      // 生产者维度前缀（第 25 轮 R0/F1）：seq 是进程级、startedAt 是墙钟——多实例
      // 同 seq 同毫秒会碰撞（订阅端把 A 的 firing 配到 B 的 resolved——错配比无 id
      // 更糟）。唯一性的作用域必须等于消费的作用域：fleet 消费的身份带实例前缀
      stallEpisodeId = `${getFleetInstanceId()}-${stallEpisodeSeq}@${Date.now()}`; // 本 episode 全程稳定
    }
    if (fairStallStreak > stallEpisodePeakStreak) stallEpisodePeakStreak = fairStallStreak;
    if (stallEpisodeEscalatedAt === 0 && fairStallStreak >= fairStallErrorThreshold()) {
      stallEpisodeEscalatedAt = Date.now(); // 点燃时刻（缓解回执的时长基准）
    }
  }
  if (!stalling) {
    // 缓解事件（第 23 轮 R0/F1）：升格的对称出口——对照仓内其余升格通道（熔断
    // open→closed 有 info、冷却恢复有 info），唯滞留升格此前无解除；被 page 的
    // 值班者（与 webhook 订阅者）需要显式「熄灭」，恢复不靠静默超时猜
    const resolved = {
      msg: "fair queue stall resolved: head recovered after escalation",
      event: "resolved",
      episodeId: stallEpisodeId, // 与 escalated 共享的身份（订阅端配对键）
      peakStreak: stallEpisodePeakStreak,
      ...(stallEpisodeEscalatedAt > 0
        ? { escalatedForMs: Date.now() - stallEpisodeEscalatedAt }
        : {}),
      // 发作回执（第 23 轮 R2，预习方向 1）：事件的结束交代事件的全程——峰值/时长
      // 之外附末次建议，值班回看「当时给的是什么」不用翻历史日志
      ...(stallEpisodeLastRemediation ? { remediation: stallEpisodeLastRemediation } : {}),
    };
    // 日志通道的对称门（第 24 轮 R1/F2 分立）：error 升格过的发作发 info——日志通道
    // 从未对 warn 档「升格」，warn 档无日志缓解（info 噪声纪律）
    if (stallEpisodePeakStreak >= fairStallErrorThreshold()) {
      logEvent("info", "concurrency", resolved);
    }
    // webhook 通道的对称门：送达过 escalated 的发作必有 resolved——与外送门同扇
    //（LEVEL=warn 时 warn 档也送达也缓解；dropped 不算送达——从未送达不欠缓解）
    if (stallEpisodeDelivered) {
      deliverDiagWebhook(resolved); // 订阅者的生命周期闭合（URL 空=关时零路径）
    }
    // 建议-缓解关联统计（第 24 轮 R2）：任一通道发了缓解（升格或送达）的发作计一次，
    // 按末次建议方向分类——运维由此看到「缓解发生时生效的建议方向分布」。判定与分类
    // 必须先于清零（清零后读到的是空 episode）
    if (stallEpisodePeakStreak >= fairStallErrorThreshold() || stallEpisodeDelivered) {
      incr("analyze_stall_resolution_total", { remediation: stallEpisodeRemediationKind });
    }
    stallEpisodePeakStreak = 0;
    stallEpisodeEscalatedAt = 0;
    stallEpisodeLastRemediation = "";
    stallEpisodeId = ""; // episode 收口——下一发作换新 id
    stallEpisodeDelivered = false;
    stallEpisodeRemediationKind = "attribution-absent";
    return;
  }
  const now = Date.now();
  // 升格时刻不受限频压制（第 20 轮 R2）：streak 恰好到达 error 阈值的那一拍必须出声
  // ——限频管重复，不管升格（warn→error 的通道切换是信息增量，不是噪声）
  const threshold = fairStallErrorThreshold();
  const escalating = fairStallStreak === threshold;
  if (!escalating && now - lastFairStallWarnAt < FAIR_STALL_WARN_INTERVAL_MS) return;
  lastFairStallWarnAt = now;
  // 升格（第 20 轮 R2）：连续 ≥3 周期 error（值班通道分离），首两次 warn
  const level = fairStallStreak >= threshold ? "error" : "warn";
  // 联合归因（第 21 轮 R2，预习方向 1）：滞留日志附当前融合快照——stall@memory+gc
  // 直指本机资源过载拖慢授予路径；stall@无越界直指共享存储/轮询路径。诊断的一跳归因：
  // 运维的下一步动作由归因字段直接指引，不用跨系统拼图（读既有状态零新采集）
  // 归因在场性（第 22 轮 R0/F1）：附载条件 = 归因源的采集在场（至少一个融合样本）——
  // CROSS 与 ADAPTIVE 独立开关，ADAPTIVE 关闭时采样器从未运行，fusionScore=0 是
  // 「从未测量」不是「测量过且平稳」：无条件附加会把一跳归因指向未测量的暗区（本机
  // 资源过载的真病征被缺席冒充的阴性掩盖成共享存储问题）。缺席显式声明 unavailable
  const overloadedDimNames = lastOverloadedDims.map((d) => d.dim);
  const attribution = fusionAttributionAvailable();
  // 自动化处置建议（第 22 轮 R2，预习方向 1）：归因 → 下一步动作的一跳直译——error 级
  // 日志是值班 pager 的入口，运维收到后不该再人肉翻译归因。三值域：越界 → 查/扩本机
  //（附越界维清单）；测量过且平稳 → 查共享存储时延与轮询兜底；缺席 → 先开 ADAPTIVE
  // 补归因（「没测过」与「测过没问题」的下一步不同——缺席方向与平稳方向分流）
  const remediation = !attribution
    ? "enable CONCURRENCY_ADAPTIVE for machine-resource attribution, meanwhile check redis latency & poll fallback"
    : overloadedDimNames.length > 0
      ? `inspect/scale this instance: grant path slowed by local resource pressure (${overloadedDimNames.join("+")})`
      : "check shared store latency & poll fallback (redis slow / poll ineffective)";
  stallEpisodeLastRemediation = remediation; // 回执登记（缓解事件携带——第 23 轮 R2）
  stallEpisodeRemediationKind = !attribution
    ? "attribution-absent"
    : overloadedDimNames.length > 0
      ? "local-resource"
      : "shared-store"; // 方向分类（关联统计的 label 源）
  const entry = {
    msg: "fair queue head stalling: capacity recovery or grant path may be degraded (poll fallback ineffective?)",
    event: "escalated", // 与缓解载荷的 event:"resolved" 对称（订阅者的生命周期词汇）
    episodeId: stallEpisodeId, // 本 episode 全程稳定——重复升格可去重、resolved 可配对
    level,
    depth,
    headRemainingMs,
    streak: fairStallStreak,
    remediation,
    ...(attribution
      ? {
          fusionScore: Math.round(lastFusionScore * 100) / 100,
          ...(overloadedDimNames.length > 0 ? { overloadedDims: overloadedDimNames.join("+") } : {}),
        }
      : { fusionSignal: "unavailable" }),
  };
  logEvent(level, "concurrency", entry);
  // 发作侧分类计数（第 25 轮 R4，预习方向 4）：error 级日志是值班事件——按当次建议
  // 方向计入分母（analyze_stall_escalation_total——与缓解侧值域对齐：平息率 =
  // rate(resolution)/rate(escalation) per 方向；低平息率方向 = 重复报警不缓解的结构性问题）
  if (level === "error") {
    incr("analyze_stall_escalation_total", { remediation: stallEpisodeRemediationKind });
  }
  // error 级外送（第 22 轮 R2，预习方向 3）：实际发出的 error 日志行就是事件（升格时刻
  // + 限频放行的重复），webhook 是它的传输层——外送域与日志域同域，不另立触发条件。
  // 分级订阅（第 23 轮 R2，预习方向 2）：DIAG_WEBHOOK_LEVEL=warn 把 warn 级也外送
  //（激进值班更早知道）——默认 error 与既有语义逐字节等价
  if (level === "error" || diagWebhookLevel() === "warn") {
    if (deliverDiagWebhook(entry)) stallEpisodeDelivered = true; // 送达标志（resolved 的门）
  }
}

/** 滞留 streak 的可观测出口（运维可告警化：streak ≥5 触发 pager） */
export function getFairStallStreak(): number {
  return fairStallStreak;
}

/** 测试隔离观测：滞留自驱定时器是否在运行（幂等启动的单实例断言用） */
export function isFairStallMonitorActiveForTests(): boolean {
  return fairStallTimer !== null;
}

/**
 * 滞留诊断自驱周期（第 20 轮 R1/F2）：诊断不得唯一挂在观测采集路径（gauge/scrape）
 * 上——Prometheus 故障/降配/未部署时诊断完全静默，恰是最需要病征的时刻。「被动病征」
 * 的被动是不盯盘，不是等 Prometheus 来问。CROSS 在场时惰性启动 10s unref 定时器
 * （与 latencyHistTimer 同形态）；snapshot 内的既有触发保留（scrape 来了也查——
 * 双驱动幂等：60s 限频本来就是全局的）
 */
let fairStallTimer: NodeJS.Timeout | null = null;

function ensureFairStallMonitor(): void {
  if (fairStallTimer) return;
  if (!fairCrossQueueEnabled()) return;
  fairStallTimer = setInterval(() => {
    void getFairQueueSnapshot();
  }, 10_000);
  fairStallTimer.unref?.();
}

/** 快照微缓存（第 20 轮 R0/F1）：同 render 双 fair gauge 共享一次快照——消除每次
 * 抓取的两遍全清扫重复劳动；TTL 1s（比抓取间隔短两个量级，新鲜度语义不变） */
let fairSnapshotCache: { at: number; value: FairQueueSnapshot } | null = null;

export async function getFairQueueSnapshot(): Promise<FairQueueSnapshot> {
  if (!fairCrossQueueEnabled()) return { depth: 0, headRemainingMs: 0 };
  ensureFairStallMonitor(); // 自驱诊断惰性启动（第 20 轮 R1：首个观测/同步点拉起）
  if (fairSnapshotCache && Date.now() - fairSnapshotCache.at < 1_000) {
    return fairSnapshotCache.value;
  }
  const now = Date.now();
  const client = await getRedisClient();
  if (!client) return { depth: 0, headRemainingMs: 0 };
  // 读前前缀清扫（第 19 轮 R0/F1；第 20 轮 R0 失败域分离）：与 ACQUIRE 同款的有界
  // 维护——僵尸队首（prefix ≤ now）的 Math.max(0, prefix-now)=0 恰是「队首滞留」告警
  // 签名。**独立 try/catch**：维护是 best-effort，其失败（只读副本/写权限降级）只
  // 退化维护本身（跳过清扫继续 unswept 读）——不得把观测一起拖瞎归零：观测不依赖
  // 维护的成功（两个可失败域各自退化）
  try {
    const scan = (await client.zrange(FAIR_ORDER_KEY, 0, 127)) as string[];
    for (const m of scan) {
      const sep = m.indexOf(":");
      if (sep > 0 && Number(m.slice(0, sep)) <= now) {
        await client.zrem(FAIR_ORDER_KEY, m);
      } else {
        break; // 遇活即止（与 ACQUIRE 同——过期者只可能构成前缀）
      }
    }
  } catch {
    // 清扫失败：跳过（unswept 读——僵尸计入 depth 是已知的腐化容忍，比零值诚实）
  }
  try {
    const depth = await client.zcard(FAIR_ORDER_KEY);
    if (depth === 0) {
      // 空态检查（第 21 轮 R0/F1）：空队列是滞留的终极缓解（所有等待者都被服务了）——
      // 早退前必须喂检查（streak 清零），否则 streak 在最健康时刻保持旧值（狼来了的
      // 反向形态：pager 报滞留而队列是空的）；空值入缓存（空队期间自驱检查走缓存零 Redis）
      maybeWarnFairStall(0, 0);
      const empty = { depth: 0, headRemainingMs: 0 };
      fairSnapshotCache = { at: Date.now(), value: empty };
      return empty;
    }
    const head = (await client.zrange(FAIR_ORDER_KEY, 0, 0)) as string[];
    const member = head[0] ?? "";
    const sep = member.indexOf(":");
    const prefix = sep > 0 ? Number(member.slice(0, sep)) : 0;
    const headRemainingMs = Number.isFinite(prefix) ? Math.max(0, prefix - now) : 0;
    maybeWarnFairStall(depth, headRemainingMs); // 滞留诊断（第 19 轮 R3）——scrape 触发点（R1 起非唯一）
    const value = { depth, headRemainingMs };
    fairSnapshotCache = { at: Date.now(), value };
    return value;
  } catch {
    return { depth: 0, headRemainingMs: 0 };
  }
}

/** 测试隔离钩子（PRD 12.3：模块级单例） */
export function resetConcurrencyForTests(): void {
  memorySlots.clear();
  pendingReleases.clear();
  lastLeaseWarnAt = 0;
  queueDepth = 0;
  overloadShedding = false;
  memoryOverloaded = false;
  lastFairStallWarnAt = 0;
  fairSnapshotCache = null;
  fairStallStreak = 0;
  stallEpisodePeakStreak = 0; // episode 状态不跨测试渗漏
  stallEpisodeEscalatedAt = 0;
  stallEpisodeLastRemediation = "";
  stallEpisodeSeq = 0;
  stallEpisodeId = "";
  stallEpisodeDelivered = false;
  stallEpisodeRemediationKind = "attribution-absent";
  diagWebhookInFlight = 0; // 在途外送归零（悬挂的测试 fetch 不渗入下一用例）
  diagWebhookConsecutiveFails = 0;
  lastDiagWebhookSuccessAt = 0;
  lastDiagWebhookFailWarnAt = 0;
  if (fairStallTimer) {
    clearInterval(fairStallTimer);
    fairStallTimer = null;
  }
  gcOverloaded = false;
  lastGcPausePercent = 0;
  lastFusionScore = 0;
  lastFusionSampleAt = 0; // 归因在场性重置：本测试的归因缺席断言不受上测试采样渗入
  severeActive = false;
  lastFusionDominant = null;
  lastOverloadedDims = [];
  lastGcSampleAt = 0; // 采样水位重置：上测试注入的未消费暂停量不得渗入本测试窗口
  lastGcPauseNs = gcPausedNsTotal;
  calmSamplesStreak = 0;
  strongGradientStreak = 0;
  fairWaiters.length = 0;
  if (adaptiveTimer) {
    clearInterval(adaptiveTimer);
    adaptiveTimer = null;
  }
  baselineNs = null;
  currentLimit = DEFAULT_MAX_CONCURRENT_ANALYZE;
}

/** 测试隔离观测：在途（未落地）释放的登记数（第 6 轮 R2） */
export function getPendingReleaseCountForTests(): number {
  return pendingReleases.size;
}

/** 测试隔离观测：内存降级路径的 scope 容器数（第 6 轮 R5——只导出计数不导出容器） */
export function getMemoryScopeCountForTests(): number {
  return memorySlots.size;
}

/** 测试隔离观测：公平等待者链表长度（FAIR 关时恒 0——零登记的等价断言用） */
export function getFairQueueDepthForTests(): number {
  return fairWaiters.length;
}
