import { randomUUID } from "node:crypto";
import { envNonNegative, envNumber } from "./env";
import { AnalysisError } from "./errors";
import { loadSystemPrompt } from "./prompt";
import { registerDrainHook } from "./lifecycle";
import { incr } from "./metrics";
import { getRedisClient } from "./redis";
import { SchemaParseError, parseAndValidateModelOutput } from "./schema";
import type { PetAnalysisResult } from "./types";
import { logEvent } from "./logger";
import {
  acquireCircuitPermission,
  releaseCircuitProbe,
  type ProbeOutcome,
} from "./model/circuit";
import {
  createFailoverProviderFromEnv,
  createProviderFromEnv,
  ProviderError,
  type ProviderFailureKind,
  type TokenUsage,
  type VisionModelProvider,
} from "./model/provider";

/**
 * 分析编排层：提示词加载 → 熔断检查 → 供应商链选择 → 供应商调用（45s 超时）
 * → 输出解析（部分成功语义）→ 失败重试 ≤2 次（指数退避 1s/3s）。真实 fetch 在 model/provider.ts。
 *
 * 供应商故障转移（第 4 轮 R2）：配置了备用供应商时，重试预算内自动切换——
 * - 服务层失败（timeout/server_error/network）：当次请求内排除该供应商并进入模块级冷却，
 *   后续请求直接跳过冷却中的供应商（避免每个请求都先烧一遍主供应商的 45s 超时）；
 *   全部供应商都在冷却时，放行冷却最早到期的一个（半开探测语义，与熔断器同构）——
 *   故障转移不得把「主供应商故障」升级成「全站 50301」
 * - 解析失败（50201/PARSE_FAILED）：可转移（不同供应商输出格式稳定性不同），但不计熔断（红线不变）
 * - MODEL_REJECTED / aborted：立即失败不转移——4xx 换一家大概率同样拒绝；客户端已断开。
 *   例外（第 9 轮 R4）：429（rate_limited）在 PROVIDER_RATELIMIT_FAILOVER=true 且配置了
 *   备用时转移下一家（不同供应商限额独立）并按 Retry-After 冷却，不计熔断；默认关
 * - 成本口径红线：链上每次真实调用都计入 attempts 与用量统计，供应商级冷却不得绕过
 *   全局熔断与成本护栏
 * - 熔断记账口径：全局 consecutiveFailures 仍按「每次 attempt 的服务层成败」记账
 *  （attempt 1 主超时 +1，attempt 2 备成功归零）——链整体可用即视为服务可用，
 *   链整体持续故障时熔断照常开启
 * - 现实约束：超时类失败的同请求转移受接口整体 55s 预算约束（45s + 退避后所剩无几），
 *   实际同请求转移多见于快速失败（网络错误/连接拒绝/5xx）；慢失败后的转移主要由
 *   冷却机制在后续请求完成（第一个请求付学费，后续请求 attempts=1 直达备用）
 */

const MAX_ATTEMPTS = 3; // 首次调用 + 最多 2 次重试（PRD 5.2）
const DEFAULT_BACKOFF_MS: readonly number[] = [1000, 3000];
export const DEFAULT_PROVIDER_COOLDOWN_MS = 60_000;
/** EWMA 平滑系数（第 5 轮 R6b）：新样本权重 0.3，历史权重 0.7 */
const EWMA_ALPHA = 0.3;
/**
 * 截尾样本的更新强度（第 11 轮 R4）：证据强度与更新强度挂钩——单次截尾是弱证据
 * （一次网络抖动、一次调度停顿都可能是一次超时），持续截尾才是强证据。EWMA 5s 的
 * 供应商在 alpha=0.3 下，一次 45s 截尾就把自适应超时从 15s 直接推到 ceiling
 *（EWMA=17s → ×3=51 → clamp 45s）；阻尼到 0.1 后单次推高幅度缩为约三分之一，
 * 持续截尾照样单调收敛（阻尼只改速率、不改方向——第 10 轮 R3「单向保守、防向下
 * 棘轮」的语义保持）。
 * 反向结论（防后人好心加回）：不要引入偏差通道（mean + k·dev 的 RFC 6298 形态）
 * ——推演中 dev 通道会被单次截尾的 |45-5|=40 撑大，mean+4·dev 比纯 mean 更激进，
 * 与「阻尼突发」的目标相反。截尾阻尼是置信度加权，偏差通道对截尾样本是不确定性
 * 放大，适得其反
 */
const CENSORED_EWMA_ALPHA = 0.1;
export const DEFAULT_EWMA_TIMEOUT_MIN_MS = 8_000;

// ---------- 供应商延迟 EWMA（第 5 轮 R6b） ----------

/**
 * 各供应商最近成功调用的耗时 EWMA（毫秒）。两个用途：
 * 1. MODEL_TIMEOUT_ADAPTIVE=true 时按 EWMA×3 自适应单次调用超时（clamp 在
 *    [MODEL_TIMEOUT_MIN_MS, MODEL_TIMEOUT_MS]）——快速供应商不再烧满 45s，
 *    55s 接口预算内容得下第二次尝试/故障转移（第 4 轮 R2 自认的「慢失败转移
 *    受预算约束」局限的直接解法）；慢供应商仍受上限约束，PRD 15.3 契约不破。
 * 2. /api/metrics 的 model_call_ewma_ms gauge（运营可观测）。
 * 采样口径：成功样本始终计入（含 gauge 观测）；超时 attempt 在**任一估计器消费者**
 * 开启时以 timeoutMs 作为截尾样本计入（第 10 轮 R3/F4 引入时门是 MODEL_TIMEOUT_ADAPTIVE
 * 字面——当时 EWMA 只有超时求解一个消费者；第 12 轮 R4 加了对冲派生这第二个消费者后，
 * 门域收窄成缺陷：HEDGE_ADAPTIVE 单开时对冲派生消费的是只含成功样本的 EWMA，供应商
 * 契约内变慢 → 全部超时 → 永无成功样本 → EWMA 冻结低位 → 派生阈值停低位 → 每请求
 * 双调用——「向下棘轮」病理经消费者切换复发，第 13 轮 R0/F1 改为消费者全集判定
 * latencySamplesActive()）——真实耗时 ≥ timeoutMs
 *（生存分析的右删失语义，对标 TCP RTT 估计器对超时样本的处理）。只采成功样本会让
 * 估计器在供应商变慢（契约内）时冻结旧低位：超时钉死 → 永无成功样本 → 向下棘轮的
 * 病理。截尾样本只会抬高超时（单向保守，不违背「失败时长不代表健康水位」的防污染
 * 原意），真实成功样本恢复后自然回落。
 */
const providerEwmaMs = new Map<string, number>();

// ---------- 供应商延迟窗口（第 13 轮 R2，分布感知对冲 MODEL_HEDGE_QUANTILE） ----------

/**
 * 各供应商最近延迟观测的有界窗口（容量 256，滑出即遗忘）。第 12 轮 R4 用
 * EWMA×factor 近似「延迟到目标分位再发对冲」——形状假设（factor 是「均值→分位」
 * 系数）。窗口存原始观测（成功样本精确毫秒 + 截尾样本按 timeoutMs 右删失下界），
 * 按 nearest-rank 直接求经验分位数——不做形状假设，也不冒充 HDR 插值精度。
 * 形状假设如实命名：这是「最近 N 个观测」的经验分布——窗口滑出即遗忘（EWMA 是
 * 指数遗忘，窗口是容量遗忘），不是全历史分布。截尾样本以 timeoutMs 计入对两个
 * 消费者同向保守：抬高超时求解（多等）+ 抬高对冲派生（少发对冲 = 成本保守）。
 * 入册点与 EWMA 同源（recordProviderLatency 单点）——共享估计器的采集域纪律
 *（第 13 轮 R0：入册门 = 消费者全集）
 */
const HEDGE_SAMPLE_WINDOW = 256;
const providerLatencyWindows = new Map<string, number[]>();

/** nearest-rank 经验分位数（升序第 ⌈q·N⌉ 个）：无插值——经验分布的如实读数 */
function windowQuantileMs(name: string, q: number): number | null {
  const window = providerLatencyWindows.get(name);
  if (!window || window.length === 0) return null;
  const sorted = [...window].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  return sorted[rank - 1]!;
}

/** 对冲分位数配置：0=关；>1 钳制到 1（分位数值域 (0,1]） */
function hedgeQuantile(): number {
  return Math.min(1, envNumber("MODEL_HEDGE_QUANTILE", 0));
}

export function getProviderLatencySnapshot(): Array<{ name: string; ewmaMs: number }> {
  return [...providerEwmaMs.entries()].map(([name, ewmaMs]) => ({ name, ewmaMs }));
}

/**
 * 窗口分位数快照（供 /api/metrics 的 model_call_hedge_quantile_ms gauge）：
 * MODEL_HEDGE_QUANTILE 关闭时为空数组（不暴露零值冒充观测）；开启时按供应商
 * 暴露当前 nearest-rank 求解值——对冲派生的可观测出口
 */
export function getProviderLatencyQuantiles(): Array<{ name: string; quantileMs: number }> {
  const q = hedgeQuantile();
  if (q <= 0) return [];
  const out: Array<{ name: string; quantileMs: number }> = [];
  for (const name of providerLatencyWindows.keys()) {
    const quantileMs = windowQuantileMs(name, q);
    if (quantileMs !== null) out.push({ name, quantileMs });
  }
  return out;
}

function recordProviderLatency(name: string, durationMs: number, censored = false): void {
  // 截尾样本走阻尼系数（第 11 轮 R4）：首样本无论是否截尾都直接采用（唯一观测即全部信息）
  const alpha = censored ? CENSORED_EWMA_ALPHA : EWMA_ALPHA;
  const prev = providerEwmaMs.get(name);
  providerEwmaMs.set(
    name,
    prev === undefined ? durationMs : prev * (1 - alpha) + durationMs * alpha,
  );
  // 窗口入册（第 13 轮 R2）：与 EWMA 同点同值——共享估计器的采集域只有一份样本源
  const window = providerLatencyWindows.get(name) ?? [];
  window.push(durationMs);
  if (window.length > HEDGE_SAMPLE_WINDOW) window.splice(0, window.length - HEDGE_SAMPLE_WINDOW);
  providerLatencyWindows.set(name, window);
  // 跨实例合并缓冲（第 14 轮 R2）：观测入本地窗口的同时进未发布批（容量同 256——
  // 未发布批是无界增长结构当且仅当没有裁剪），由周期同步发布到共享直方图
  if (histCrossEnabled()) {
    const pending = unsyncedLatency.get(name) ?? [];
    pending.push(durationMs);
    if (pending.length > HEDGE_SAMPLE_WINDOW) pending.splice(0, pending.length - HEDGE_SAMPLE_WINDOW);
    unsyncedLatency.set(name, pending);
    ensureLatencyHistogramSync();
  }
}

/**
 * 截尾样本的计入门 = 估计器消费者的全集（第 13 轮 R0/F1）：EWMA/窗口的消费者是
 * 自适应超时求解（MODEL_TIMEOUT_ADAPTIVE）、对冲延迟派生（MODEL_HEDGE_ADAPTIVE）
 * 与对冲分位数窗口（MODEL_HEDGE_QUANTILE）——门的域必须跟着消费者全集走，不得
 * 借用某一个消费者的开关当闸门。gauge（model_call_ewma_ms /
 * model_call_hedge_quantile_ms）同受此门影响：关窄了，观察口径跟着失真
 */
function latencySamplesActive(): boolean {
  return (
    process.env.MODEL_TIMEOUT_ADAPTIVE === "true" ||
    process.env.MODEL_HEDGE_ADAPTIVE === "true" ||
    hedgeQuantile() > 0
  );
}

/**
 * 竞速输家的截尾样本（第 12 轮 R0/F1）：输家真实烧穿了自身超时（已落定的 timeout
 * 错误）而请求经另一路成功——截尾观测属于被测调用，不属于请求结局，不得被赢家
 * 的成功吞掉。计入门与 catch 内的截尾路径一致（估计器消费者全集，第 13 轮 R0），
 * 值 = 输家自身求解的 timeoutMs（右删失下界，首样本直采/阻尼系数语义同既有路径）。
 * 被取消的输家不走此处：取消 ≠ 截尾——被砍掉的调用没有烧穿自身超时，零样本是
 * 正确语义
 */
function recordLoserTimeoutSample(name: string, timeoutMs: number): void {
  if (!latencySamplesActive()) return;
  recordProviderLatency(name, timeoutMs, true);
}

/** 本 attempt 的单次调用超时：开关关 = 固定上限（与历史逐字节等价）；开 = EWMA×3 取 clamp */
function resolveTimeoutMs(providerName: string, ceilingMs: number): number {
  if (process.env.MODEL_TIMEOUT_ADAPTIVE !== "true") return ceilingMs;
  const ewma = providerEwmaMs.get(providerName);
  if (ewma === undefined) return ceilingMs; // 无样本：冷启动不猜，用上限
  const floorMs = envNumber("MODEL_TIMEOUT_MIN_MS", DEFAULT_EWMA_TIMEOUT_MIN_MS);
  return Math.min(ceilingMs, Math.max(floorMs, ewma * 3));
}

/**
 * 自适应对冲阈值（第 12 轮 R4，MODEL_HEDGE_ADAPTIVE 默认 false）：Tail at Scale 的
 * hedged requests 语义是「延迟到目标分位（p95）再发对冲」——静态 MODEL_HEDGE_MS 对
 * 8s 均值的供应商太早（几乎每请求双调用、成本翻倍）、对 300ms 均值的太晚（尾部
 * 已经发生）。本仓在册的分布信息是各供应商 EWMA（均值估计），派生 = EWMA ×
 * MODEL_HEDGE_FACTOR。形状假设显式命名：EWMA 是均值、factor 是「均值→目标分位」的
 * 形状系数（默认 2 ≈ 典型 Web 服务的 p95/均值比）——不是精确分位数，不冒充 p95。
 * 语义约束：MODEL_HEDGE_MS 仍是唯一开关（0=关，adaptive 只派生数值不越权开启）；
 * 静态值为成本下限（派生值绝不比配置的更激进）；无样本回落静态值（冷启动不猜）；
 * 派生值 ≥ 本次 timeoutMs 时不启用对冲（既有「hedgeMs ≥ timeoutMs 必然晚于主超时、
 * 无意义」规则同款，由调用方的 < timeoutMs 判定收口）。开关关：原样返回静态值
 *
 * 分布感知派生（第 13 轮 R2，MODEL_HEDGE_QUANTILE 默认 0=关，优先于形状假设）：
 * 窗口 nearest-rank 经验分位数直接求解——精确经验分位 > EWMA×factor 近似；
 * 两者同开时 quantile 生效（组合域显式测试，第七把尺子延续）。语义约束同款：
 * 静态值为成本下限、冷启动回落、派生 ≥ timeoutMs 不启用
 */
function resolveHedgeDelayMs(mainProviderName: string, staticHedgeMs: number): number {
  if (staticHedgeMs <= 0) return staticHedgeMs;
  const q = hedgeQuantile();
  if (q > 0) {
    const quantileMs = windowQuantileMs(mainProviderName, q);
    if (quantileMs === null) return staticHedgeMs; // 冷启动：无样本不猜
    return Math.max(staticHedgeMs, quantileMs);
  }
  if (process.env.MODEL_HEDGE_ADAPTIVE !== "true") return staticHedgeMs;
  const ewma = providerEwmaMs.get(mainProviderName);
  if (ewma === undefined) return staticHedgeMs; // 冷启动：无样本不猜
  const factor = envNumber("MODEL_HEDGE_FACTOR", 2);
  return Math.max(staticHedgeMs, ewma * factor);
}

// ---------- 延迟直方图跨实例合并（第 14 轮 R2，MODEL_HEDGE_QUANTILE_CROSS 默认 false=关） ----------

/**
 * 分位数窗口的跨实例合并（第 13 轮预习方向 1）：窗口是进程内的——N 实例部署下每实例
 * 只见自己那份流量的观测：窗口攒满慢 N 倍、分位数来自有偏子集（本实例的请求恰好都慢/
 * 都快时派生阈值系统性偏移）。合并 = Redis 版延迟直方图：观测按供应商发布到共享列表
 *（RPUSH + LTRIM 容量 + PEXPIRE 新鲜度，单 Lua 原子——容量与新鲜度都落在数据结构上，
 * 第 13 轮守卫 30 容量纪律的共享形态），周期同步（2s unref 定时器）把本地未发布批
 * 发布出去、把合并窗口读回作为派生源。语义边界如实文档化：
 * - 本地窗口仍是即时源：本地观测立即入册（冷启动语义不变），合并视图下一周期到达；
 *   派生读到的合并窗口新鲜度 ≤ 一个同步周期 + 发布时延
 * - 合并域只覆盖分位数窗口（有消费者的估计器）：EWMA 不合并——指数遗忘语义对样本
 *   重放不闭合（合并=重放全部样本），跨实例合并 EWMA 需要样本交换协议，代价与
 *   收益不成比例，不强行
 * - 键域 = 本实例已观测过的供应商（unsynced ∪ 窗口键）：冷实例首次观测后才开始合并
 *   该供应商的共享窗口（不做 SCAN——重协议不接受）
 * - Redis 故障/未配置：同步静默跳过，本地窗口语义照常（不合并）；发布失败的样本回并
 *   未发布批（不丢，下轮重试），未发布批容量有界（同 256）
 */
const LATENCY_HIST_SYNC_MS = 2_000;
const LATENCY_HIST_TTL_MS = 3_600_000;
/**
 * 读回侧按龄过滤界（第 15 轮 R0/F1）：age > TTL/2 的共享样本在读回时丢弃——
 * 键级 TTL 代理不了样本级年龄（低频推送让键永生、LTRIM 只裁量不裁龄），静默期/
 * 慢流量下陈旧多数会淹没新鲜本地观测，合并反而劣化派生。TTL/2 与第 14 轮预习
 * 方向 1 的「读回延迟超过 TTL 一半」对齐；本地新鲜观测永不受此界影响（不因合并失权）
 */
const LATENCY_HIST_MAX_AGE_MS = LATENCY_HIST_TTL_MS / 2;
/**
 * 共享列表的推送侧容量（第 16 轮 R2）：4× 窗口——推送脚本的 LTRIM 若按窗口容量裁剪，
 * 突发实例在读取发生前就把其他实例的观测清出列表（实例配额永远看不到它们）。
 * 列表容量放大 4× 作为驱逐余量，公平裁剪由读回侧的实例配额执行；突发需超过
 * 4× 窗口才会重新出现读取侧观察不到的驱逐（如实文档化的残余边界）
 */
const LATENCY_HIST_LIST_CAP = HEDGE_SAMPLE_WINDOW * 4;
/**
 * 成员注册表（第 17 轮 R2，预习方向 1「动态桶数协议」）：model:latency:members ZSET
 *（score=最后活跃时刻，member=实例 id）。配额分母从「单次读回的幸存桶数」（瞬时观测，
 * 瞬时参与者会扰动）升级为「活跃成员数」（10 分钟活跃窗内的注册者）与桶数取大（桶可能
 * 含未注册的存量编码——保守不放大配额）。读回顺带清扫过期成员；键 PEXPIRE 1h 对齐直方图
 */
const LATENCY_MEMBERS_KEY = "model:latency:members";
const LATENCY_MEMBERS_WINDOW_MS = 10 * 60_000;
/**
 * 最近一次同步的活跃成员数（第 19 轮 R4，预习方向 4「心跳分级」的诚实重构——弱心跳
 * 按请求到达违反热路径纪律，重构为分母中心变量的可观测）：配额分母的枢纽——实例
 * 扩缩容后保护如何变化、某实例掉线后如何收缩，运维不再盲猜。心跳读数每同步刷新，
 * 导出最近值零额外 Redis 往返
 */
let lastActiveMemberCount = 0;

/** fleet 规模（活跃成员注册数；CROSS 关闭时为 0）——gauge 出口 */
export function getActiveMemberCount(): number {
  return histCrossEnabled() ? lastActiveMemberCount : 0;
}

/**
 * winrate hash 的字段数（第 21 轮 R3，预习方向 2 诚实重构为可观测）：清理靠读回顺带
 * （窗外桶/掉线锚 HDEL）——清理健康无观测则静默失效不可知。暴露最近一次读回的
 * 字段总数（持续增长=清理失效告警；稳定/回落=清理健康）。诚实重构声明：预习原文
 * 「稀疏桶压缩」在 ≤2 供应商×≤24 桶（6h 窗）的字段上界（≈100）下 hgetall 成本
 * 可忽略、压缩无收益——重构为该结构的增长可观测
 */
let lastWinrateFieldCount = 0;

/** winrate hash 字段数（读回刷新；WINRATE 关闭时 0）——gauge 出口 */
export function getWinrateFieldCount(): number {
  return hedgeWinrateSampleLimit() > 0 ? lastWinrateFieldCount : 0;
}
/**
 * 心跳脚本（第 19 轮 R1/F2：原子化）：ZADD + PEXPIRE 单 eval——两命令分离在键重建
 * 形态下（members 键 1h 无同步已过期 → zadd 重建新键 → pexpire 未达前连接断裂）留
 * 永不过期键；第 18 轮刚立的「相邻不是原子」尺子在自己的心跳上自违（守卫 48 只锚
 * winrate 单点未泛化形状扫描——新守卫必须立即自扫自己的新代码）
 */
const MEMBERS_HEARTBEAT_SCRIPT = `
redis.call('ZADD', KEYS[1], tonumber(ARGV[1]), ARGV[2])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]))
return 1
`;
const latencyHistKey = (name: string): string => `model:latency:hist:${name}`;

/**
 * 发布脚本：RPUSH 批样本 + LTRIM 保容量 + PEXPIRE 保新鲜——单脚本原子（三命令分裂的
 * 瞬时超容由读侧的窗口裁剪兜底，分裂的 TTL 缺失则没有兜底，必须在此原子）。
 * 样本编码「发布时刻:观测值」（第 15 轮 R0）：发布时刻与观测时刻的偏差 ≤ 一个同步
 * 周期（弃批语义下未发布批至多持有一个周期的样本），对 30 分钟级过滤界可忽略
 */
const LATENCY_HIST_PUSH_SCRIPT = `
-- ARGV[1]=ttl ARGV[2]=cap ARGV[3]=instance ARGV[4]=now，样本自 ARGV[5] 起
for i = 5, #ARGV do
  redis.call('RPUSH', KEYS[1], ARGV[i])
end
redis.call('LTRIM', KEYS[1], -tonumber(ARGV[2]), -1)
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
-- 成员注册（第 17 轮 R2）：KEYS[2]=members ZSET，ARGV[3]=实例 id、ARGV[4]=now——
-- 发布即活跃（score=最后活跃时刻）；过期成员由读回侧顺带清扫
redis.call('ZADD', KEYS[2], tonumber(ARGV[4]), ARGV[3])
redis.call('PEXPIRE', KEYS[2], tonumber(ARGV[1]))
return redis.call('LLEN', KEYS[1])
`;

const unsyncedLatency = new Map<string, number[]>();
let latencyHistTimer: NodeJS.Timeout | null = null;
/** 进程级实例标识（第 16 轮 R2）：共享样本的实例段——动态配额防驱逐的分桶键 */
const LATENCY_HIST_INSTANCE_ID = randomUUID().slice(0, 8);

/** 进程级 fleet 身份（第 25 轮 R0 导出）：episodeId 的生产者前缀——跨实例消费的
 * 身份必须带生产者维度（与 winrate/直方图共用同一身份：一进程一 id） */
export function getFleetInstanceId(): string {
  return LATENCY_HIST_INSTANCE_ID;
}

/** 组合域纪律：CROSS 依附于 QUANTILE（消费者不存在就不发布——与 SHED 依赖 ADAPTIVE 同款） */
function histCrossEnabled(): boolean {
  return process.env.MODEL_HEDGE_QUANTILE_CROSS === "true" && hedgeQuantile() > 0;
}

/**
 * 惰性启动周期同步：同步完成后才排下一轮（自排 setTimeout 而非 setInterval——
 * Redis 慢时同步耗时可能超过周期，setInterval 会堆叠并发读回；自排在落定后续排，
 * 天然不叠轮）。unref 不阻止进程退出。停止语义：reset 清掉挂起定时器即断链，
 * 在途同步的续排见 latencyHistTimer 为 null 后不再自排
 */
function ensureLatencyHistogramSync(): void {
  if (latencyHistTimer) return;
  const tick = (): void => {
    latencyHistTimer = setTimeout(() => {
      void syncLatencyHistogram().finally(() => {
        if (latencyHistTimer !== null) tick();
      });
    }, LATENCY_HIST_SYNC_MS);
    latencyHistTimer.unref?.();
  };
  tick();
}

/**
 * 档位结论的发布（第 23 轮 R4）：进档 SET-with-PX（单命令自带 TTL——一脚本等价，
 * 无分离往返形态）；退档条件 DEL（触发域=本实例发布过 ∨ 远端在册——健康路径零
 * 空写）。独立函数边界：sync 体内出现 client.set 字面量会触发结构守卫的「分离
 * 计数键写」形状扫描，而本写是单命令带 TTL 不属分离形态——形状与语义都成立。
 * best-effort：失败时本地档位照常生效（共享是收敛加速不是正确性依赖），下回合
 * 翻转重试 + TTL 兜底
 */
async function publishHeavyTailConclusion(
  client: NonNullable<Awaited<ReturnType<typeof getRedisClient>>>,
  intents: Array<{ name: string; active: boolean }>,
): Promise<void> {
  for (const intent of intents) {
    try {
      if (intent.active) {
        heavyTailPublished.add(intent.name);
        await client.set(heavyTailKey(intent.name), "1", "PX", HEAVY_TAIL_SHARE_TTL_MS);
        incr("model_heavytail_publish_total", { outcome: "published" });
      } else if (heavyTailPublished.has(intent.name) || (remoteHeavyTail.get(intent.name) ?? false)) {
        await client.del(heavyTailKey(intent.name));
        heavyTailPublished.delete(intent.name);
        incr("model_heavytail_publish_total", { outcome: "cleared" });
      }
      // 其余形态（退档但从未发布且远端不在册）零动作零计数——健康路径不付观测税
    } catch {
      // best-effort 是故障语义不是观测豁免（第 25 轮 R1/F2）：本地档照常生效，但
      // 共享收敛变慢（他实例收不到结论、下限不放大）必须一跳出声——对照第 6 轮
      // R0/F1「写失败必须告警」与第 23 轮 R1/F2 两条在册红线
      incr("model_heavytail_publish_total", { outcome: "failed" });
      warnHeavyTailPublish(intent);
    }
  }
}

/** 发布失败告警限频（60s，对齐仓内告警限频形态） */
let lastHeavyTailPublishWarnAt = 0;

function warnHeavyTailPublish(intent: { name: string; active: boolean }): void {
  const now = Date.now();
  if (now - lastHeavyTailPublishWarnAt < 60_000) return;
  lastHeavyTailPublishWarnAt = now;
  logEvent("warn", "model", {
    msg: "heavytail conclusion publish failed: fleet convergence degraded (other instances keep single floor until TTL/next flip)",
    provider: intent.name,
    direction: intent.active ? "enter" : "exit",
  });
}
/**
 * 一轮同步：对键域内每个供应商——交换取出未发布批（await 期间的新样本进新数组，
 * 不丢不重）→ 有则发布（RPUSH+LTRIM+PEXPIRE 单脚本原子）→ LRANGE 读回合并窗口 →
 * 本地窗口 = 合并 ∪ 交换期间新样本（尾部，尚未发布）→ 容量裁剪。任一步失败：
 * 未发布批回并（含交换期间新样本，容量有界），本地窗口不动——故障语义 = 纯本地
 */
async function syncLatencyHistogram(): Promise<void> {
  // 门在函数本身（第 16 轮 R3 泛化）：直方图域（CROSS+QUANTILE）或挂起共享域（WINRATE）
  // 任一在场即同步——挂起共享复用同一周期，不另起定时器
  const shareWinrate = hedgeWinrateSampleLimit() > 0;
  const histShare = histCrossEnabled();
  if (!histShare && !shareWinrate) return;
  const client = await getRedisClient();
  if (!client) return;
  if (shareWinrate) {
    // 本地胜负增量发布（第 17 轮 R3，所有权分区）：每实例只写自己的 field（w:{instance}/
    // l:{instance}）——不同实例不同 field 天然不双计；批量 flush（一轮同步一趟）
    for (const [name, delta] of [...pendingWinrateDeltas.entries()]) {
      if (delta.wins === 0 && delta.losses === 0) {
        pendingWinrateDeltas.delete(name);
        continue;
      }
      try {
        // 单 eval 原子（第 18 轮 R0/F1）：HINCRBY×2 + HSET 时间锚 + EXPIRE 一脚本——
        // 遗忘由 t 字段承载（R1/F2：TTL 活跃续期永不到期，窗内过滤在读回侧）
        const publishedAtMs = Date.now();
        await client.eval(
          WINRATE_PUBLISH_SCRIPT,
          1,
          hedgeWinrateKey(name),
          delta.wins,
          delta.losses,
          LATENCY_HIST_INSTANCE_ID,
          publishedAtMs,
          Math.ceil(LATENCY_HIST_TTL_MS / 1000),
          FLEET_FORGET_PER_SAMPLE_MS, // ARGV[6]：桶宽（Lua 单点求桶——JS 不复刻防漂移）
        );
        pendingWinrateDeltas.delete(name); // 发布成功才摘除（失败下轮重发——增量语义，幂等于 field 归属）
      } catch {
        // best-effort：增量保留待下轮（本地判定照常——fleetWinrateFor 回落本地窗口）
        break;
      }
    }
    // 挂起结论的读回 + fleet 聚合读回：镜像远端值（键消失=0——胜利 DEL 后缓存可降）
    for (const name of new Set([
      ...hedgeTargetOutcomes.keys(),
      ...hedgeTargetSuppressedUntil.keys(),
      ...remoteHedgeSuppressUntil.keys(),
      ...fleetWinrate.keys(),
      ...pendingWinrateDeltas.keys(),
    ])) {
      try {
        const raw = await client.get(hedgeSuppressKey(name));
        const until = raw === null ? 0 : Number(raw);
        remoteHedgeSuppressUntil.set(name, Number.isFinite(until) ? until : 0);
        // fleet 聚合（第 17 轮 R3；第 18 轮 R1/F2 补遗忘）：只统计 t:{instance} 在窗内
        // 的实例的 w/l——winrate 哈希的 TTL 被活跃发布续期永不到期，遗忘编码在 t 字段；
        // 窗外三元组（w/l/t）读回顺带清理（读路径维护，与成员清扫同模式）
        const fields = (await client.hgetall(hedgeWinrateKey(name))) as Record<string, string>;
        const nowMs = Date.now();
        const staleFields: string[] = [];
        let wins = 0;
        let losses = 0;
        // 场次级聚合（第 20 轮 R3）：bucket field 形如 w:{inst}:{bucket}——按场次自己的
        // 时刻判定进出窗（窗内桶求和；窗外桶清理）。兼容实例级 field（无桶后缀——
        // 滚动更新期旧实例的存量计数，按其实例锚判定——与既有语义一致）
        const minBucket = winrateBucket(nowMs - fleetForgetMs());
        for (const [field, value] of Object.entries(fields)) {
          if (field.startsWith("t:")) continue;
          const isWin = field.startsWith("w:");
          const isLoss = field.startsWith("l:");
          if (!isWin && !isLoss) continue;
          const rest = field.slice(2); // {inst} 或 {inst}:{bucket}
          const colon = rest.lastIndexOf(":");
          if (colon === -1) {
            // 实例级存量 field：按其实例锚 t:{inst} 判定（兼容——滚动更新出清）
            const instance = rest;
            const anchor = Number(fields[`t:${instance}`] ?? 0);
            const inWindow = Number.isFinite(anchor) && nowMs - anchor <= fleetForgetMs();
            const n = Number(value);
            if (inWindow && Number.isFinite(n)) {
              if (isWin) wins += n;
              else losses += n;
            } else {
              staleFields.push(field);
            }
            continue;
          }
          const bucket = Number(rest.slice(colon + 1));
          const n = Number(value);
          if (Number.isFinite(bucket) && bucket >= minBucket) {
            if (Number.isFinite(n)) {
              if (isWin) wins += n;
              else losses += n;
            }
          } else {
            staleFields.push(field); // 窗外桶：清理
          }
        }
        // 实例锚清理：全部桶都出窗的实例其 t 锚一并清（掉线实例的遗留）
        for (const [field, value] of Object.entries(fields)) {
          if (!field.startsWith("t:")) continue;
          const instance = field.slice(2);
          const anchor = Number(value);
          const hasInWindowBucket = Object.keys(fields).some(
            (f) =>
              (f.startsWith(`w:${instance}:`) || f.startsWith(`l:${instance}:`)) &&
              Number(f.slice(f.lastIndexOf(":") + 1)) >= minBucket,
          );
          if (!hasInWindowBucket && (!Number.isFinite(anchor) || nowMs - anchor > fleetForgetMs())) {
            staleFields.push(field);
          }
        }
        if (staleFields.length > 0) {
          await client.hdel(hedgeWinrateKey(name), ...staleFields);
        }
        lastWinrateFieldCount = Object.keys(fields).length;
        // 漂移病征（第 23 轮 R3）：losses 严格增长且 wins=0 的连续读回轮数 ≥3 → 限频
        // warn——水位（挂起判定）之前的斜率前兆；首读回（prev 缺席）不算增长
        const prevFleet = fleetWinrate.get(name);
        const growing = wins === 0 && prevFleet !== undefined && losses > prevFleet.losses;
        const drift = growing ? (fleetLossDriftRounds.get(name) ?? 0) + 1 : 0;
        if (drift === 1) fleetDriftStartLosses.set(name, losses); // 漂移起点（幅度分母）
        fleetLossDriftRounds.set(name, drift);
        // 幅度维（第 25 轮 R2）：起点水位 0（从零增长）时幅度不定——按 0 处理不提前
        //（绝对数小的从零增长不是塌方形态）
        const driftStart = fleetDriftStartLosses.get(name) ?? losses;
        const driftMultiple = driftStart > 0 ? Math.round((losses / driftStart) * 100) / 100 : 0;
        if (drift >= FLEET_DRIFT_WARN_ROUNDS) {
          const warnNow = Date.now();
          // 双维升格（第 24 轮 R3 轮数维 + 第 25 轮 R2 幅度维）：慢性（≥6 轮）或塌方
          //（≥3 轮且 ≥3×）升 error；升格首拍（恰第 6 轮 / 恰第 3 轮且塌方）不受限频
          // 压制（通道切换是信息增量）；其余重复仍 60s 限频（防刷屏）
          const collapse = drift >= FLEET_DRIFT_WARN_ROUNDS && driftMultiple >= FLEET_DRIFT_COLLAPSE_MULTIPLE;
          const errorLevel = drift >= FLEET_DRIFT_ERROR_ROUNDS || collapse;
          const driftEscalating =
            drift === FLEET_DRIFT_ERROR_ROUNDS || (drift === FLEET_DRIFT_WARN_ROUNDS && collapse);
          if (driftEscalating || warnNow - lastFleetDriftWarnAt >= 60_000) {
            lastFleetDriftWarnAt = warnNow;
            logEvent(errorLevel ? "error" : "warn", "model", {
              msg: "hedge target fleet losses drifting: growing with zero wins across syncs (suppression precursor)",
              provider: name,
              driftRounds: drift,
              driftMultiple, // 深度直读（当前/漂移起点）
              losses,
              wins,
            });
          }
        }
        fleetWinrate.set(name, { wins, losses });
      } catch {
        // best-effort：回落本地语义（缓存不更新）
      }
    }
  }
  if (!histShare) return; // 仅挂起共享在场：直方图部分整体跳过
  const publishedAt = Date.now(); // 本批的年龄锚点（发布时刻 ≈ 观测时刻，偏差 ≤ 同步周期）
  // 成员心跳（第 18 轮 R2，预习方向 1「成员失效语义」）：同步周期本身即心跳——与样本
  // 发布解耦。此前仅推送时 ZADD：缓存全命中的存活实例（零模型调用）10 分钟后跌出
  // 活跃窗，其样本（30 分钟龄内鲜活）却还占桶——分母与观测存在性脱钩。心跳语义：
  // 活着=在同步（分区/死亡实例 10 分钟内出局）；ZADD 幂等 + 键 TTL 已由推送脚本维持
  // （plain zadd，guard 2 窗口内含推送脚本的 PEXPIRE 语义说明）
  let memberCount = 0;
  try {
    // 单 eval 原子心跳（第 19 轮 R1/F2）：ZADD + PEXPIRE 一脚本——键重建形态下的
    // 不朽键修复；score 编码活跃时刻、活跃窗清扫回收条目（TTL 是键级兜底）
    await client.eval(
      MEMBERS_HEARTBEAT_SCRIPT,
      1,
      LATENCY_MEMBERS_KEY,
      publishedAt,
      LATENCY_HIST_INSTANCE_ID,
      LATENCY_HIST_TTL_MS,
    );
    // 活跃成员读数 + 顺带清扫（第 18 轮 R2 上提：fleet 全局操作不属 per-provider 域——
    // 此前困在循环内，maps 为空时（新实例冷启动）永不执行）
    const active = (await client.zrangebyscore(
      LATENCY_MEMBERS_KEY,
      `(${publishedAt - LATENCY_MEMBERS_WINDOW_MS}`,
      "+inf",
    )) as string[];
    memberCount = active.length;
    await client.zremrangebyscore(
      LATENCY_MEMBERS_KEY,
      "-inf",
      publishedAt - LATENCY_MEMBERS_WINDOW_MS,
    );
  } catch {
    memberCount = 0; // best-effort：心跳/读数失败不阻断同步（分母回落桶数）
  }
  lastActiveMemberCount = memberCount; // fleet 规模可观测（第 19 轮 R4）
  const names = new Set([...unsyncedLatency.keys(), ...providerLatencyWindows.keys()]);
  for (const name of names) {
    const toPush = unsyncedLatency.get(name) ?? [];
    unsyncedLatency.set(name, []); // 交换取出：await 期间的新样本进新数组
    try {
      if (toPush.length > 0) {
        await client.eval(
          LATENCY_HIST_PUSH_SCRIPT,
          2,
          latencyHistKey(name),
          LATENCY_MEMBERS_KEY,
          LATENCY_HIST_TTL_MS,
          LATENCY_HIST_LIST_CAP,
          LATENCY_HIST_INSTANCE_ID,
          publishedAt,
          ...toPush.map((ms) => `${publishedAt}:${LATENCY_HIST_INSTANCE_ID}:${ms}`),
        );
      }
      const rawList = await client.lrange(latencyHistKey(name), 0, -1);
      // 按龄解析（第 15 轮 R0/F1）：带时间戳的样本超龄丢弃（陈旧多数不得淹没新鲜观测）；
      // 存量裸数字（第 14 轮编码/滚动更新期他实例旧版）不可判龄 → 保留——键 TTL 1h 内
      // 自然出清，过渡语义如实文档化。本地窗口/未发布批仍存纯数值（年龄只活在共享编码层）
      // 实例分桶（第 16 轮 R2，预习方向 1）：编码扩为「ts:instance:value」——按实例分桶后
      // 每桶保留最近 ⌈容量/桶数⌉ 条（动态配额）：单实例 n=1 → 256 = 逐字节等价；突发实例
      // 最多占 ⌈256/n⌉，其他实例的稳态观测不再被整体驱逐。诚实文档化：配额是**防驱逐
      // 下界**不是权重均衡——按流量加权本是全局分布的正确估计，均衡的是「被听到」的
      // 权利而非话语权；桶间全局到达序在合并时丢失（nearest-rank 排序后无关），
      // 桶内最近性保持。桶数在年龄过滤之后统计：全陈旧实例的桶先消失、不稀释配额
      const buckets = new Map<string | null, number[]>();
      for (const raw of rawList) {
        if (raw === "") continue;
        const first = raw.indexOf(":");
        if (first <= 0) {
          // 存量裸数字（第 14 轮）：不可判龄不可判实例 → 未知桶保留
          const value = Number(raw);
          if (!Number.isFinite(value)) continue;
          const bucket = buckets.get(null) ?? [];
          bucket.push(value);
          buckets.set(null, bucket);
          continue;
        }
        const second = raw.indexOf(":", first + 1);
        const ts = Number(raw.slice(0, first));
        if (!Number.isFinite(ts) || publishedAt - ts > LATENCY_HIST_MAX_AGE_MS) continue; // 超龄丢弃（先于分桶）
        if (second === -1) {
          // 第 15 轮编码「ts:value」：有年龄无实例 → 未知桶
          const value = Number(raw.slice(first + 1));
          if (!Number.isFinite(value)) continue;
          const bucket = buckets.get(null) ?? [];
          bucket.push(value);
          buckets.set(null, bucket);
        } else {
          const value = Number(raw.slice(second + 1));
          if (!Number.isFinite(value)) continue;
          const instance = raw.slice(first + 1, second);
          const bucket = buckets.get(instance) ?? [];
          bucket.push(value);
          buckets.set(instance, bucket);
        }
      }
      // 配额分母（第 17 轮 R2；第 18 轮 R2 上提为 fleet 全局读数）：活跃注册数与幸存
      // 桶数取大——注册表给稳态成员稳定分母（心跳解耦后=存活实例数），桶数兜底未注册
      // 的存量编码（保守不放大配额）。下限 perBucketFloorFor（第 21 轮 R4 立动态
      // clamp(2×N,8,32)，第 22 轮 R4 联合尾形乘子——重尾档 ×2 钳 64：尾比 p95/p50
      // 是一阶形状信号，重尾分布的 p95 在同样本量下分辨率更差）——读上一轮窗口
      //（providerLatencyWindows 尚未被本轮覆盖），滞后一拍天然稳定；总量超窗由
      // 既有总裁剪吸收（窗口语义不变）
      // 远端档位读回（第 23 轮 R4）：结论共享的接收侧——先读后用（本回合的 floor 已
      // 合成远端结论）；键缺席=无远端结论（false 不冒充）。**独立失败域**：结论读回是
      // best-effort 增强层，读失败只退化共享（本地档照常生效），不得把直方图合并
      // 主路径一起拖垮（第 20 轮 R0「维护的失败只退化维护本身」同源）
      try {
        const rawHeavy = await client.get(heavyTailKey(name));
        remoteHeavyTail.set(name, rawHeavy === "1");
      } catch {
        remoteHeavyTail.set(name, false);
      }
      const perBucket = Math.max(
        perBucketFloorFor(name),
        Math.ceil(HEDGE_SAMPLE_WINDOW / Math.max(1, buckets.size, memberCount)),
      );
      const merged: number[] = [];
      for (const bucket of buckets.values()) {
        merged.push(...bucket.slice(-perBucket)); // 桶内保留最近（突发旧样本让位）
      }
      const fresh = unsyncedLatency.get(name) ?? []; // 交换期间的本地新样本（尚未发布）
      const window = [...merged, ...fresh];
      if (window.length > HEDGE_SAMPLE_WINDOW) window.splice(0, window.length - HEDGE_SAMPLE_WINDOW);
      providerLatencyWindows.set(name, window);
      incr("model_latency_hist_sync_total", { outcome: "ok" });
    } catch {
      // 发布/读回失败：弃批（at-most-once，第 15 轮 R1/F2）。eval 失败的两种形态在
      // 客户端不可区分——命令未执行（回并重试是正确的无损重试）vs 已执行未答（回并
      // 把同批样本重复推入共享列表——同值双权是相关偏差，实际移动分位点）。「不丢
      // 不重」在后者不成立；估计器窗口取无偏侧：弃批只让样本变薄（被弃样本仍在本地
      // 窗口参与派生直到下一次成功读回，损失只是共享侧可见性），重复则偏分布形状。
      // 账目域（HINCRBY）早已选防重方向——估计器不是账目，但「重复有害」是同一道题。
      // 交换期间的 fresh 不受影响（从未离开未发布批，下轮照常发布）
      incr("model_latency_hist_sync_total", { outcome: "fail" });
    }
  }
  await publishHeavyTailConclusion(client, heavyTailPublishQueue.splice(0));
}


/** 测试隔离钩子：手动驱动一轮同步（周期定时器在测试内不可依赖时序） */
export async function syncLatencyHistogramForTests(): Promise<void> {
  await syncLatencyHistogram();
}

/**
 * 对冲目标分布资格（第 14 轮 R3，MODEL_HEDGE_TARGET_SELECTIVE 默认 false=关）：
 * Tail at Scale 的 hedged requests 假设同质副本池（打谁都一样）；本仓是异构供应商链
 * ——派生阈值 600ms 的对冲打向中位 5s 的备用，几乎必然输掉竞速，纯成本。资格判定：
 * 目标的窗口中位（p50，nearest-rank，与派生同一份窗口——第 13 轮 R0 采集域纪律的
 * 延续）≤ 主的派生阈值才发射——「对冲发出时刻起，目标有一半以上机会先于主的剩余
 * 尾部完成」，p50 对 p95 的可胜性判定，形状假设如实命名。冷启动无样本不猜（放行=
 * 现状行为）；判定不过 = 本次不发射（不加码 ≠ 放弃：attempt 照常走主调用），计
 * model_hedge_target_skipped_total
 */
function hedgeTargetViable(targetName: string, thresholdMs: number): boolean {
  if (process.env.MODEL_HEDGE_TARGET_SELECTIVE !== "true") return true; // 默认关=现状逐字节等价
  // 后验门（第 15 轮 R2）：连输挂起的目标级冷却——挂起期内直接不过；到期即放行一次
  // 探测（半开重探语义：赢则窗口回血、输则重新挂起，永不永久饿死——无时限挂起
  // 是永久饿死结构）。默认 0=关（恒放行）
  if (hedgeWinrateSampleLimit() > 0 && Date.now() < hedgeSuppressEffectiveUntil(targetName)) {
    return false; // 本地+远端任一挂起即生效（第 16 轮 R3）
  }
  // 半开在途约束（第 16 轮 R0/F1）：探测相位里已有一路在途 → 本路不放行
  //（授予在调用点，check 与 grant 之间无 await）
  if (hedgeTargetProbePhase(targetName) && hedgeTargetProbeInFlight.has(targetName)) {
    return false;
  }
  const medianMs = windowQuantileMs(targetName, 0.5);
  if (medianMs === null) return true; // 冷启动：无样本不猜（不因判定缺席改变现状语义）
  return medianMs <= thresholdMs;
}

// ---------- 对冲目标胜负反馈（第 15 轮 R2，MODEL_HEDGE_TARGET_WINRATE_SAMPLES 默认 0=关） ----------

/**
 * 资格判定的后验闭环：第 14 轮 R3 的先验门（窗口中位）与判定后果（实际胜负）之间
 * 此前没有反馈通道——估计说「可胜」的目标准连输 N 场，先验门浑然不觉。按目标维护
 * 最近 N 次**已决出**对冲的胜负窗口：胜 = 对冲决定请求结果（先到或补救成功）；
 * 负 = 对冲已发出且落定失败（先于/晚于主的失败都算——烧了钱没产出）；被取消不计
 * （被砍掉的调用没烧完自身预算，零信息）。窗口满 N 且全负 → 资格挂起（目标级冷却，
 * 与供应商冷却同构：60s 后半开重探）。默认 0=关：不收集、不挂起、恒放行。
 */
const hedgeTargetOutcomes = new Map<string, boolean[]>();
const hedgeTargetSuppressedUntil = new Map<string, number>();
/**
 * 他实例挂起信号的本地镜像（第 16 轮 R3，预习方向 2 的诚实收窄）：共享域只含**判定结论**
 * （挂起截止时刻），不含原始胜负窗口——计数类状态共享需防双计，结论类共享天然幂等。
 * 任一实例的连输判定保护全 fleet（多实例不重复交学费）；新鲜度 ≤ 一个同步周期；
 * Redis 故障回落纯本地语义。键：hedge:suppress:{name}，值为挂起截止时刻（PSETEX 挂起时长）
 */
const remoteHedgeSuppressUntil = new Map<string, number>();
/**
 * 本进程曾发布过挂起键的目标集（第 17 轮 R1/F2：条件副作用的触发域）：DEL 只在
 * 「挂起键可能在册」时发射——本集合命中 ∨ 本地挂起在册 ∨ 远端镜像非零；健康路径的
 * 常态胜利不得为不存在的键付固定往返税
 */
const hedgeSuppressPublished = new Set<string>();
const hedgeSuppressKey = (name: string): string => `hedge:suppress:${name}`;

// ---------- 胜负计数的跨实例聚合（第 17 轮 R3，预习方向 2 的诚实重构） ----------
/**
 * 所有权分区防双计：每实例只发布**自己的**胜负增量（HASH hedge:winrate:{name} 的
 * field=w:{instance}/l:{instance}——不同实例写不同 field，天然不双计）；读回聚合全部
 * field 得 fleet 胜/负总数。挂起判定从「本地窗口满 N 全负」升级为「fleet 负数 ≥ N 且
 * fleet 胜数 = 0」（本地窗口照常记录并作为发布源；Redis 故障回落纯本地判定——既有语义）。
 * 挂起键/探测在途/半开语义全部不变（消费的是聚合计数）。零新变量（依附 WINRATE）
 */
const fleetWinrate = new Map<string, { wins: number; losses: number }>();
/**
 * fleet 计数的遗忘窗（第 18 轮 R1/F2）：实例最近一次发布起 1h 内的 w/l 计入聚合，
 * 窗外忽略且读回顺带清理。对齐直方图键 TTL 的量级（胜负证据的时间价值上限）。
 * 遗忘粒度=实例级（该实例最近一段计数整体进出窗），非逐条样本——计数类状态的
 * 窗口语义如实在册。本地窗口的容量遗忘（容量 N 滑出即忘）在 fleet 侧由时间窗等价兑现
 */
/**
 * 遗忘窗宽（第 19 轮 R2，预习方向 1「遗忘窗与挂起判定联合调优」）：随证据强度 N 缩放
 * ——fleetForgetMs() = clamp(N × 15min, 30min, 6h)。固定 1h 与 N 脱钩：N=8（强连输
 * 证据）时低流量目标 1h 窗可能只含 4 场对冲——证据未攒够就被遗忘，判定永远到不了 N
 *（挂起保护形同虚设）；N=1 时 1h 又过长。形状假设如实命名：15min/场是低流量目标的
 * 保守间隔估计；地板 30min 防瞬时窗、天花板 6h 防陈年证据
 */
const FLEET_FORGET_PER_SAMPLE_MS = 15 * 60_000;
const FLEET_FORGET_FLOOR_MS = 30 * 60_000;
const FLEET_FORGET_CAP_MS = 6 * 3_600_000;

function fleetForgetMs(): number {
  const n = hedgeWinrateSampleLimit();
  return Math.min(
    FLEET_FORGET_CAP_MS,
    Math.max(FLEET_FORGET_FLOOR_MS, n * FLEET_FORGET_PER_SAMPLE_MS),
  );
}
const hedgeWinrateKey = (name: string): string => `hedge:winrate:${name}`;

/**
 * 增量发布脚本（第 18 轮 R0/F1：原子化）：HINCRBY w + HINCRBY l + HSET 时间锚 + EXPIRE
 * 四命令一脚本——三个独立往返的形态下，首 HINCRBY 创建键后 EXPIRE 未达前连接断裂会
 * 留下永不过期键（第 4 轮 F3 同款）；t 字段是遗忘语义的锚（第 18 轮 R1/F2：读回按
 * 实例最近发布时间过滤窗内计数——TTL 会被活跃续期，遗忘必须编码在数据里）。
 * ARGV：[1]=wins 增量 [2]=losses 增量 [3]=instance [4]=now(ms) [5]=ttl(sec)
 */
/**
 * 场次级 bucket（第 20 轮 R3，预习方向 2「遗忘窗实例级→场次级」）：field 追加 15min
 * 时间桶后缀（w:{inst}:{bucket}）——实例级锚在持续活跃实例上永不遗忘早期败迹（其
 * 计数整体随最近发布续命）；桶编码让每场证据按自己的发生时刻进出窗。桶宽与
 * FLEET_FORGET_PER_SAMPLE_MS 同源（15min/场）。诚实文档化：桶内多场同桶（粒度
 * 下界）；跨桶边界的滚动窗部分计入整桶（不扣减——保守方向）；t:{inst} 实例锚保留
 *（实例掉线判定用——场次的发布时间即其所在桶）
 */
function winrateBucket(now: number): number {
  return Math.floor(now / FLEET_FORGET_PER_SAMPLE_MS);
}

// ---------- perBucket 下限的尾形联动（第 22 轮 R4，预习方向 4「下限与窗口方差的联合估计」） ----------

/**
 * 重尾档（per provider，带迟滞）：尾比 p95/p50 ≥ 4.0 进档（下限 ×2）、回落 3.6
 *（= 0.9× 进档门槛）以下退档——迟滞带防边界抖动（对齐内存/GC 信号迟滞 0.9 的仓内形态）。
 * 诚实文档化：第 21 轮 R4 拒绝的「按观测方差自适应」需要方差之方差的二层估计器；
 * 本项是**一阶**尾形信号——p95/p50 直接从既有窗口（上一轮同步产物，零新状态源）
 * 计算：重尾分布的分位数在同样本量下分辨率更差（尾部观测稀疏，p95 由少数极值撑起）
 * ——「重尾需要更多样本」与「证据需求 N 需要更多样本」（第 21 轮 R4 的 clamp(2×N,8,32)）
 * 同向叠加，二者相乘。下限读**上一轮**窗口（滞后一拍，天然稳定）；冷启动窗口
 * 样本 <2 不猜（×1——第 12 轮 R4「冷启动无样本不猜」纪律）
 */
const HEAVY_TAIL_ENTER_RATIO = 4.0;
const HEAVY_TAIL_EXIT_RATIO = 3.6; // 0.9 × 进档门槛（迟滞带）
const heavyTailActive = new Map<string, boolean>();
/**
 * 档位结论的跨实例共享（第 23 轮 R4，预习方向 4「重尾判定 fleet 一致性」）：
 * heavyTailActive 是实例私有状态而它裁剪的是 fleet 共享窗口——边界尾比（≈4.0）下
 * 各实例迟滞相位不同 → 永久档位分歧 → 同一供应商的对冲派生阈值实例间漂移。共享
 * **结论**不共享样本（第 16 轮 R3 结论类共享天然幂等的在册先例——挂起键同构）：
 * 进档 SET "1" PSETEX 10min（掉线实例的陈旧结论由 TTL 出清）；退档条件 DEL
 *（第 17 轮 R1 触发域先例：只在本实例发布过或远端在册时发射——健康路径零空写）；
 * 读回侧 OR（本档 ∨ 远端档——保护性结论取并，与挂起判定 local+remote 取大同构：
 * 任一实例见重尾，全 fleet 的下限都放大）。发布失败 best-effort：本地档位照常生效
 *（共享是收敛加速不是正确性依赖）
 */
const HEAVY_TAIL_SHARE_TTL_MS = 10 * 60_000;
const heavyTailKey = (name: string): string => `model:heavytail:${name}`;
/** 远端档位镜像（最近一次同步读回；键缺席=无远端结论） */
const remoteHeavyTail = new Map<string, boolean>();
/** 本进程曾发布过进档键的目标集（退档 DEL 的触发域——同 hedgeSuppressPublished 形态） */
const heavyTailPublished = new Set<string>();
/** 本轮同步的档位翻转意图（perBucketFloorFor 同步检出、同步循环异步发布） */
const heavyTailPublishQueue: Array<{ name: string; active: boolean }> = [];
/**
 * 生效档位的同源镜像（第 24 轮 R4，预习方向 3「键域清理观测」诚实重构）：键域 ≤ 供应商
 * 数（≈2）且 TTL 10min 自清，键级清理观测无收益——重构为**结论本身**的可观测：
 * perBucketFloorFor 内写入（观测与判定读同一合成，不另采集），origin 回答「谁判的」：
 * local=本实例 / remote=他实例结论 / both=双源 / off=未生效。CROSS 关闭空值域
 */
const lastEffectiveHeavyTail = new Map<string, "local" | "remote" | "both" | "off">();

/** 生效档位视图（perBucketFloorFor 同源镜像；CROSS 关闭空值域）——gauge 出口 */
export function getHeavyTailEffective(): Array<{
  name: string;
  origin: "local" | "remote" | "both" | "off";
}> {
  if (!histCrossEnabled()) return [];
  return [...lastEffectiveHeavyTail.entries()].map(([name, origin]) => ({ name, origin }));
}

/** 升序数组的 nearest-rank 分位数（与 windowQuantileMs 同式——窗口形状信号的单点实现） */
function sortedQuantileMs(sorted: number[], q: number): number {
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  return sorted[rank - 1]!;
}

/**
 * per-bucket 配额下限：clamp(2×N, 8, 32) ×（重尾档 ? 2 : 1），上界 64——证据强度
 *（N）与分布形状（尾比）的联合估计。总量超窗由既有总裁剪吸收（窗口语义不变）
 */
function perBucketFloorFor(name: string): number {
  const base = Math.min(32, Math.max(8, 2 * hedgeWinrateSampleLimit()));
  const prev = providerLatencyWindows.get(name) ?? [];
  let ratio = 0;
  if (prev.length >= 2) {
    const sorted = [...prev].sort((a, b) => a - b);
    const p50 = sortedQuantileMs(sorted, 0.5);
    ratio = p50 > 0 ? sortedQuantileMs(sorted, 0.95) / p50 : 0;
  }
  const active = heavyTailActive.get(name) ?? false;
  if (active) {
    if (ratio < HEAVY_TAIL_EXIT_RATIO) {
      heavyTailActive.set(name, false);
      heavyTailPublishQueue.push({ name, active: false }); // 退档意图（触发域在发布侧判定）
    }
  } else if (ratio >= HEAVY_TAIL_ENTER_RATIO) {
    heavyTailActive.set(name, true);
    heavyTailPublishQueue.push({ name, active: true }); // 进档意图——SET PSETEX
  }
  // 结论 OR 合成（第 23 轮 R4）：本档 ∨ 远端档——保护性结论取并（任一实例见重尾，
  // 全 fleet 下限放大）；单参签名保持（remoteHeavyTail 是模块状态——守卫锚不变）。
  // 同源镜像（第 24 轮 R4）：合成结果写入 lastEffectiveHeavyTail——观测=判定同一形态
  const localActive = heavyTailActive.get(name) ?? false;
  const remoteActive = remoteHeavyTail.get(name) ?? false;
  const effective = localActive || remoteActive;
  lastEffectiveHeavyTail.set(
    name,
    effective ? (localActive && remoteActive ? "both" : localActive ? "local" : "remote") : "off",
  );
  return Math.min(64, base * (effective ? 2 : 1));
}

const WINRATE_PUBLISH_SCRIPT = `
local bucket = math.floor(tonumber(ARGV[4]) / ARGV[6])
if tonumber(ARGV[1]) > 0 then
  redis.call('HINCRBY', KEYS[1], 'w:' .. ARGV[3] .. ':' .. bucket, tonumber(ARGV[1]))
end
if tonumber(ARGV[2]) > 0 then
  redis.call('HINCRBY', KEYS[1], 'l:' .. ARGV[3] .. ':' .. bucket, tonumber(ARGV[2]))
end
redis.call('HSET', KEYS[1], 't:' .. ARGV[3], ARGV[4])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[5]))
return 1
`;
/** 待发布的本地胜负增量（同步周期批量 flush——避免每次胜负一趟 Redis 往返） */
const pendingWinrateDeltas = new Map<string, { wins: number; losses: number }>();

function bumpWinrateDelta(name: string, win: boolean): void {
  const cur = pendingWinrateDeltas.get(name) ?? { wins: 0, losses: 0 };
  if (win) cur.wins += 1;
  else cur.losses += 1;
  pendingWinrateDeltas.set(name, cur);
}

/**
 * fleet 聚合视图：**远端缓存 + 待发布本地增量**的合成（并集不是回退——远端可能滞后
 * 一个同步周期，未发布部分在增量里；发布成功即摘除增量，无双计）。远端与增量都不在
 * （Redis 不可达且从未同步）→ 回落纯本地窗口（既有语义）
 */
function fleetWinrateFor(name: string): { wins: number; losses: number } {
  const remote = fleetWinrate.get(name);
  const pending = pendingWinrateDeltas.get(name);
  if (remote !== undefined || pending !== undefined) {
    return {
      wins: (remote?.wins ?? 0) + (pending?.wins ?? 0),
      losses: (remote?.losses ?? 0) + (pending?.losses ?? 0),
    };
  }
  const outcomes = hedgeTargetOutcomes.get(name) ?? [];
  return { wins: outcomes.filter(Boolean).length, losses: outcomes.filter((w) => !w).length };
}

/**
 * fleet 胜负聚合视图（第 22 轮 R3，预习方向 2「跨供应商聚合视图」）：挂起判定消费的
 * 中心变量（远端缓存 ∪ 待发布增量，Redis 不可达回落本地窗口）的观测出口——**与判定
 * 同源**（fleetWinrateFor 单点）：观测视图与判定视图读同一函数，边界时刻不分歧——
 * 两份各自采集的视图会在读回间隙里打架（告警依据 ≠ 判定依据）。跨供应商一屏：全链
 * 目标的健康水位一次抓取可见（挂起判定的输入不再黑箱——此前只有结构健康
 * （winrate_fields 字段数）与挂起结果（suppress 键）可见，判定的输入不可见）。
 * MODEL_HEDGE_TARGET_WINRATE_SAMPLES 关闭时空数组（空值域不冒充观测）
 */
export function getHedgeFleetOutcomes(): Array<{ name: string; wins: number; losses: number }> {
  if (hedgeWinrateSampleLimit() <= 0) return [];
  const names = new Set([
    ...fleetWinrate.keys(),
    ...pendingWinrateDeltas.keys(),
    ...hedgeTargetOutcomes.keys(),
  ]);
  return [...names].map((name) => ({ name, ...fleetWinrateFor(name) }));
}

/** 本地+远端取大：挂起是保护性判定，两侧任一生效即生效 */
function hedgeSuppressEffectiveUntil(name: string): number {
  return Math.max(
    hedgeTargetSuppressedUntil.get(name) ?? 0,
    remoteHedgeSuppressUntil.get(name) ?? 0,
  );
}

// ---------- 挂起发布的冲刷登记表（第 17 轮 R0/F1：fire-and-forget 形状收编） ----------
// 排水红线（第 10 轮 R2 立、第 11 轮 R2 泛化「全部」）：进入即登记、落定即摘除、排水前
// 冲刷——停机窗口内判定挂起而 PSETEX 未落地 = 其他实例最多 60s 无保护；胜利而 DEL 未
// 落地 = 其他实例被陈旧挂起多挡 60s。与 stats/cache/concurrency 三张表同构（第四张）

const pendingSuppressPublishes = new Set<Promise<unknown>>();

function trackSuppressPublish<T>(p: Promise<T>): Promise<T> {
  const wrapped = p.catch(() => undefined); // 登记表只关心「是否落地」
  pendingSuppressPublishes.add(wrapped);
  void wrapped.then(() => pendingSuppressPublishes.delete(wrapped));
  return p;
}

async function flushPendingSuppressPublishes(timeoutMs: number): Promise<number> {
  if (pendingSuppressPublishes.size === 0) return 0;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.allSettled([...pendingSuppressPublishes]), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return pendingSuppressPublishes.size;
}

// 依赖倒置（见 lifecycle.ts）：冲刷预算复用 RELEASE_FLUSH_TIMEOUT_MS（零新变量）
registerDrainHook(() =>
  flushPendingSuppressPublishes(envNumber("RELEASE_FLUSH_TIMEOUT_MS", 2_000)),
);

/** 测试隔离观测：合并窗口的原始内容（排障/断言用） */
export function getProviderLatencyWindowsForTests(): Map<string, number[]> {
  return providerLatencyWindows;
}

/** 测试隔离观测：在途（未落地）挂起发布数 */
export function getPendingSuppressPublishCountForTests(): number {
  return pendingSuppressPublishes.size;
}

/** 挂起结论的跨实例发布（fire-and-forget best-effort：失败回落本地语义；进入即登记冲刷） */
function publishHedgeSuppress(name: string, ttlMs: number): void {
  void trackSuppressPublish(
    (async () => {
      try {
        const client = await getRedisClient();
        if (!client) return;
        if (ttlMs > 0) {
          hedgeSuppressPublished.add(name); // 触发域登记：此后 DEL 有对象
          await client.set(hedgeSuppressKey(name), String(Date.now() + ttlMs), "PX", ttlMs);
        } else {
          await client.del(hedgeSuppressKey(name)); // 胜利清挂起：连输推断被胜利推翻，全 fleet 同步解除
          hedgeSuppressPublished.delete(name);
        }
      } catch {
        // best-effort
      }
    })(),
  );
}
/**
 * 半开探测的在途约束（第 16 轮 R0/F1）：挂起到期后的探测相位里同一目标同时只放行
 * 一路对冲——到期突发的多路「探测」是对连输目标的成本尖峰（恰在置信最低时刻）。
 * 探测权由资格判定点授予、本 attempt 的 finally 释放（未决出胜负的对冲——未发出/
 * 被取消——也释放：取消的探测没有结论）。熔断器半开有 CIRCUIT_HALF_OPEN_PROBES
 * 上界、冷却半开有最早到期者+在途跳过——同构场景同构约束
 */
const hedgeTargetProbeInFlight = new Set<string>();

/** 探测相位：满窗全负且当前未挂起（挂起刚到期）——胜负窗口处于「需要一路探测定生死」的状态 */
function hedgeTargetProbePhase(name: string): boolean {
  if (hedgeWinrateSampleLimit() <= 0) return false;
  if (Date.now() < hedgeSuppressEffectiveUntil(name)) return false;
  const fleet = fleetWinrateFor(name); // 探测相位与挂起判定同源（第 17 轮 R3：fleet 视图）
  return fleet.losses >= hedgeWinrateSampleLimit() && fleet.wins === 0;
}
/** 挂起时限：到期半开重探——无时限挂起 = 永久饿死结构 */
const HEDGE_TARGET_SUPPRESS_MS = 60_000;

function hedgeWinrateSampleLimit(): number {
  return Math.max(0, Math.floor(envNonNegative("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", 0)));
}

// ---------- fleet 连输漂移病征（第 23 轮 R3，预习方向 3「winrate 斜率而非水位」） ----------

/**
 * 连续增长读回计数（per provider）：losses 严格增长 && wins === 0 的连续同步轮数；
 * 增长停或出现胜场即清零（缓解语义）。≥3 轮时限频 warn（60s）——挂起判定消费的是
 * **水位**（losses ≥ N 且 wins === 0，攒满才动作），漂移信号是**斜率**：低流量目标上
 * 挂起要 N 场才到，连续增长且零胜在第 3 轮就出声（挂起前兆的一跳早期信号——早期
 * 信号的价值在动作窗口）。零新变量（阈值 3 与限频 60s 常量在册）
 */
const fleetLossDriftRounds = new Map<string, number>();
/**
 * 漂移起点水位（第 25 轮 R2，预习方向 2「增长率分档」）：首轮增长时的 losses——
 * 幅度维的分母（driftMultiple = 当前/起点）。轮数是时间维（漂了多久）、幅度是深度维
 *（漂了多深）：5→6→7 的爬行与 5→50 的塌方都是 3 轮，单轮数分档把塌方压平在 warn
 */
const fleetDriftStartLosses = new Map<string, number>();
const FLEET_DRIFT_COLLAPSE_MULTIPLE = 3;
const FLEET_DRIFT_WARN_ROUNDS = 3;
/**
 * 持续恶化档（第 24 轮 R3，预习方向 2「斜率分档而非单阈值」）：≥3 轮 warn（短暂
 * 漂移）与漂到 6 轮（挂起近半程）是不同病情——单阈值把两者压平在同一音量。≥6 轮
 * 升格 error（值班通道分离，对齐滞留 streak 的升格形态）；升格时刻（恰第 6 轮）
 * 不受限频压制（通道切换是信息增量——第 20 轮 R2 同款）。常量在册零 env
 */
const FLEET_DRIFT_ERROR_ROUNDS = 6;
let lastFleetDriftWarnAt = 0;

/** 竞速落点记录一次已决出的对冲胜负（窗口有界：容量 = N） */
function recordHedgeTargetOutcome(name: string, win: boolean): void {
  const limit = hedgeWinrateSampleLimit();
  if (limit <= 0) return; // 反馈门关着不收集（零路径）
  const window = hedgeTargetOutcomes.get(name) ?? [];
  window.push(win);
  if (window.length > limit) window.splice(0, window.length - limit);
  hedgeTargetOutcomes.set(name, window);
  bumpWinrateDelta(name, win); // 跨实例聚合的发布源（第 17 轮 R3，同步周期批量 flush）
  if (win) {
    // 胜利即健康证据：清除挂起——挂起是「连输」的推断，推断被胜利推翻；不清除则
    // 半开探测赢后仍被旧时间戳挡到原 60s 走完（回血延迟一轮冷启动的时长）
    const wasSuppressedLocally = hedgeTargetSuppressedUntil.delete(name);
    // 条件 DEL（第 17 轮 R1/F2）：只在挂起键可能在册时发射——本进程发布过 / 本地挂起
    // 在册 / 远端镜像非零（他实例挂起中，本地胜利推翻它）；健康路径零空写
    if (
      wasSuppressedLocally ||
      hedgeSuppressPublished.has(name) ||
      (remoteHedgeSuppressUntil.get(name) ?? 0) > 0
    ) {
      publishHedgeSuppress(name, 0); // 跨实例解除（第 16 轮 R3）
    }
    return;
  }
  // fleet 聚合判定（第 17 轮 R3）：负数 ≥ N 且胜数 = 0（全 fleet 无一胜绩）——本地窗口
  // 满全负是它的子集；Redis 不可达时 fleetWinrateFor 回落本地窗口（既有语义）
  const fleet = fleetWinrateFor(name);
  if (fleet.losses >= limit && fleet.wins === 0) {
    hedgeTargetSuppressedUntil.set(name, Date.now() + HEDGE_TARGET_SUPPRESS_MS);
    publishHedgeSuppress(name, HEDGE_TARGET_SUPPRESS_MS); // 跨实例保护（第 16 轮 R3）
  }
  ensureLatencyHistogramSync(); // 挂起共享依附的同步周期（胜负反馈在场即启动——见 sync 门）
}

/** 测试隔离钩子（PRD 12.3：模块级单例） */
export function resetProviderLatencyForTests(): void {
  providerEwmaMs.clear();
  providerLatencyWindows.clear();
  unsyncedLatency.clear();
  hedgeTargetOutcomes.clear();
  hedgeTargetSuppressedUntil.clear();
  hedgeTargetProbeInFlight.clear();
  remoteHedgeSuppressUntil.clear();
  lastActiveMemberCount = 0;
  lastWinrateFieldCount = 0;
  hedgeSuppressPublished.clear();
  fleetWinrate.clear();
  pendingWinrateDeltas.clear();
  heavyTailActive.clear();
  remoteHeavyTail.clear();
  lastEffectiveHeavyTail.clear();
  lastHeavyTailPublishWarnAt = 0;
  heavyTailPublished.clear();
  heavyTailPublishQueue.length = 0;
  fleetLossDriftRounds.clear();
  fleetDriftStartLosses.clear();
  lastFleetDriftWarnAt = 0;
  if (latencyHistTimer) {
    clearInterval(latencyHistTimer);
    latencyHistTimer = null;
  }
}

/** 计入熔断的服务层失败类型（解析失败不计入，PRD 5.3 / S3.2） */
const SERVICE_FAILURES: ReadonlySet<ProviderFailureKind> = new Set([
  "timeout",
  "server_error",
  "network",
]);

// ---------- 重试预算（第 10 轮 R5，RETRY_MAX_CONCURRENT 默认 0=关） ----------

/**
 * 在途重试数的进程级硬顶（对标 Envoy retry circuit breaker 的 max_retries / Finagle
 * retry budget）：重试是放大器——供应商褐变时 12 并发槽 × 3 attempts = 36 路并发轰击，
 * RETRY_JITTER（第 9 轮 R6）只去同步不降总量。预算满则跳过该 attempt，直接以
 * lastError 落败——不再烧一次可能注定失败的调用与退避等待。
 * 纯进程内计数、无租约（与并发槽的跨实例租约语义不同，如实文档化）：进程亡即清零，
 * 单实例近似——跨实例总量上界 = 实例数 × RETRY_MAX_CONCURRENT。
 */
let retriesInFlight = 0;

function retryBudgetLimit(): number {
  return envNonNegative("RETRY_MAX_CONCURRENT", 0); // 0 = 关（默认，行为与历史逐字节等价）
}

function retryBudgetExhausted(): boolean {
  const limit = retryBudgetLimit();
  return limit > 0 && retriesInFlight >= limit;
}

/** 测试隔离钩子（PRD 12.3：模块级单例） */
export function resetRetryBudgetForTests(): void {
  retriesInFlight = 0;
}

/** 测试隔离钩子（PRD 12.3）：缩短重试退避，避免测试真实等待 */
export function setRetryBackoffForTests(schedule: readonly number[]): void {
  backoffSchedule = schedule;
}

let backoffSchedule: readonly number[] = DEFAULT_BACKOFF_MS;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- 供应商级冷却（模块级单例；跨请求，与熔断器同构的半开恢复） ----------

const providerCooldowns = new Map<string, number>(); // name → 冷却截止时间戳

/**
 * 连续冷却计数（第 13 轮 R5，PROVIDER_COOLDOWN_BACKOFF 默认 false=关）：每次冷却
 * 到期后再失败（中间无成功）+1，成功清零（clearProviderCooldown）。计数本身就是
 * 「持续故障」证据的运行化——冷却-探测-再失败每循环一次，褐变证据加一级
 */
const providerCooldownStrikes = new Map<string, number>();

/** 退避上界 600s：与 429 Retry-After 的钳制上界 (0,600]s 对齐（同仓既有先例） */
const COOLDOWN_BACKOFF_CAP_MS = 600_000;

/** 测试隔离钩子（PRD 12.3：模块级单例） */
export function resetProviderCooldownsForTests(): void {
  providerCooldowns.clear();
  providerCooldownStrikes.clear();
}

function markProviderCooldown(name: string, retryAfterSecOverride?: number): void {
  const now = Date.now();
  if ((providerCooldowns.get(name) ?? 0) > now) return; // 已在冷却中：不续期、不重复记日志
  // 第 9 轮 R4：429 的冷却时长优先用上游 Retry-After（provider 已钳制在 (0,600]），
  // 缺省回落 PROVIDER_COOLDOWN_MS——「上游亲口说的恢复时间」比静态配置更可信。
  // 双信号优先级（第 13 轮 R5 显式声明）：Retry-After 主导、永不退避放大——上游
  // 亲口说的恢复时间是显式信号，指数放大它等于替上游改口；退避只作用于服务层
  // 失败的静态冷却（无显式信号，靠 strikes 计数累积证据）
  if (retryAfterSecOverride !== undefined && retryAfterSecOverride > 0) {
    providerCooldowns.set(name, now + retryAfterSecOverride * 1000);
    logEvent("warn", "failover", {
      msg: "provider entering cooldown",
      provider: name,
      cooldownMs: retryAfterSecOverride * 1000,
      reason: "rate_limited",
    });
    return;
  }
  const baseMs = envNumber("PROVIDER_COOLDOWN_MS", DEFAULT_PROVIDER_COOLDOWN_MS);
  let cooldownMs = baseMs;
  let strikes: number | undefined;
  if (process.env.PROVIDER_COOLDOWN_BACKOFF === "true") {
    strikes = (providerCooldownStrikes.get(name) ?? 0) + 1;
    providerCooldownStrikes.set(name, strikes);
    // 硬 down 的供应商每 60s 被探测一次、永远 60s（探测本身可能再烧 45s 超时）——
    // 连续失败逐级退避 ×2^(n-1)，钳制 600s；成功即清零（clearProviderCooldown）
    cooldownMs = Math.min(COOLDOWN_BACKOFF_CAP_MS, baseMs * 2 ** (strikes - 1));
  }
  providerCooldowns.set(name, now + cooldownMs);
  logEvent("warn", "failover", {
    msg: "provider entering cooldown",
    provider: name,
    cooldownMs,
    ...(strikes !== undefined ? { strikes } : {}),
    reason: "service_failure",
  });
}

function clearProviderCooldown(name: string): void {
  providerCooldownStrikes.delete(name); // 成功即清零：恢复后冷却时长回到 base
  if (providerCooldowns.delete(name)) {
    logEvent("info", "failover", { msg: "provider recovered, cooldown cleared", provider: name });
  }
}

/** 供应商冷却快照（供 /api/metrics gauge 与 admin 实时快照；remainingMs=0 表示不在冷却） */
export function getProviderCooldownSnapshot(): Array<{ name: string; remainingMs: number }> {
  const now = Date.now();
  return [...providerCooldowns.entries()].map(([name, until]) => ({
    name,
    remainingMs: Math.max(0, until - now),
  }));
}

/**
 * 为本次 attempt 选供应商：从轮转偏移起找第一个「未被本请求排除且不在冷却中」的；
 * 全部在冷却时放行冷却最早到期的（探测）；全部被本请求排除 → null（链耗尽，不空转）。
 * probeCooldown=false（第 12 轮 R1/F2）：跳过「全链冷却时探测最早到期者」的回落——
 * 探测语义是为必选的主选择设计的（故障转移不得把主故障升级成全站 50301，总得有人
 * 服务）；对冲是机会性调用，目标全在冷却时宁可不发，不得借探测把额外调用打向
 * 故障供应商（放大其负载、白烧重试预算与成本口径）
 */
function selectProvider(
  chain: readonly VisionModelProvider[],
  excluded: ReadonlySet<string>,
  rot: number,
  opts?: { probeCooldown?: boolean },
): { provider: VisionModelProvider; nextRot: number } | null {
  const now = Date.now();
  for (let i = 0; i < chain.length; i++) {
    const cand = chain[(rot + i) % chain.length];
    if (!excluded.has(cand.name) && (providerCooldowns.get(cand.name) ?? 0) <= now) {
      return { provider: cand, nextRot: (rot + i + 1) % chain.length };
    }
  }
  if (opts?.probeCooldown === false) return null;
  let earliest: VisionModelProvider | null = null;
  let earliestUntil = Number.POSITIVE_INFINITY;
  for (const cand of chain) {
    if (excluded.has(cand.name)) continue;
    const until = providerCooldowns.get(cand.name) ?? 0;
    if (until < earliestUntil) {
      earliestUntil = until;
      earliest = cand;
    }
  }
  return earliest ? { provider: earliest, nextRot: rot } : null;
}

/** 供应商失败 → 业务错误码；服务层失败由调用方计入熔断。均源自真实调用，modelInvoked=true。
 *  tokens（第 5 轮 R0/F1）：把本次请求已知的累计用量带出去，失败路径据此精确记账 */
function mapProviderError(err: ProviderError, tokens?: number): AnalysisError {
  switch (err.kind) {
    case "timeout":
      return new AnalysisError(50401, undefined, undefined, true, tokens);
    // 调用方中止（接口整体超时 / 客户端断开）：用户侧超时语义，且客户端已离开，
    // 重试无意义还浪费额度——立即失败（R4.3）
    case "aborted":
      return new AnalysisError(50401, undefined, undefined, true, tokens);
    case "server_error":
    case "network":
      return new AnalysisError(50301, undefined, undefined, true, tokens);
    case "rejected":
      return new AnalysisError(50201, "MODEL_REJECTED", undefined, true, tokens);
    case "rate_limited":
      // 供应商限流（第 9 轮 R4）：默认与 rejected 同语义（50201 立即失败，不重试同一家
      // ——立即重试只会加剧限流）；PROVIDER_RATELIMIT_FAILOVER 开启时编排层先转移，
      // 全链 429 才落到这里
      return new AnalysisError(50201, "MODEL_REJECTED", undefined, true, tokens);
    case "empty":
      return new AnalysisError(50201, "PARSE_FAILED", undefined, true, tokens);
  }
}

export interface AnalyzeImageParams {
  /** 不含 data: 前缀 */
  imageBase64: string;
  mimeType: string;
  /** 接口整体 55s 超时中止信号（PRD 15.3），中止后不再重试 */
  signal?: AbortSignal;
}

export interface AnalyzeOutcome {
  result: PetAnalysisResult;
  /** 实际服务的供应商模型名（故障转移时为备用） */
  model: string;
  tokens: number;
  /** 实际发起的供应商调用次数（R2.2：供日志与成本口径核对；转移时一次请求可含多家供应商） */
  attempts: number;
}

export async function analyzePetImage(params: AnalyzeImageParams): Promise<AnalyzeOutcome> {
  const apiKey = process.env.MODEL_API_KEY;
  if (!apiKey) {
    throw new AnalysisError(50001, "MISSING_API_KEY");
  }
  const systemPrompt = await loadSystemPrompt();
  const failover = createFailoverProviderFromEnv();
  const chain: readonly VisionModelProvider[] = failover
    ? [createProviderFromEnv(), failover]
    : [createProviderFromEnv()];
  const temperature = envNumber("MODEL_TEMPERATURE", 0.3);
  const maxTokens = envNumber("MODEL_MAX_TOKENS", 3072);
  const timeoutCeilingMs = envNumber("MODEL_TIMEOUT_MS", 45_000);

  let lastError: AnalysisError | null = null;
  // 本次请求已知的累计用量（第 5 轮 R0/F1）：每次返回 usage 的供应商调用都累加，
  // 成功路径与失败路径共用同一口径——解析失败重试烧掉的 token 不再从统计里消失
  let billedTokens = 0;
  let attempts = 0;
  let rot = 0;
  const excluded = new Set<string>();
  /** 已知用量 >0 时作为 AnalysisError.tokens 携带，否则省略（保持 undefined 语义） */
  const tokensArg = (): number | undefined => (billedTokens > 0 ? billedTokens : undefined);
  // 错误反馈自愈重试（第 9 轮 R5，默认关）：记录最近一次解析失败的原因，重试 attempt
  // 经 extraUserHint 注回请求（self-refine / error-feedback loop 的最小工程化子集）。
  // 调用次数不变（解析失败本来就重试），默认关时请求载荷逐字节等价
  let parseFeedback: string | null = null;
  // 排除/冷却仅在多供应商链上启用：单供应商时排除唯一供应商会扼杀
  // 「重试 ≤2 次」的历史语义（T7 口径），冷却也会推迟熔断触发——无备可切时二者都无意义
  const failoverEnabled = chain.length > 1;
  // 429 感知转移（第 9 轮 R4，默认关）：主供应商限流时同请求内转移下一家
  // （不同供应商限额独立，429 对「重试同一家」不成立、对「转移另一家」成立），
  // 并按上游 Retry-After 标记冷却。默认关闭时 429 行为与历史逐字节等价
  const rateLimitFailover =
    failoverEnabled && process.env.PROVIDER_RATELIMIT_FAILOVER === "true";
  // 对冲延迟（第 10 轮 R4，MODEL_HEDGE_MS 默认 0=关）：主调用发起后该毫秒数仍未决 →
  // 向备用并行发一路，先成功者胜出（Tail at Scale hedged requests：转移救「已失败」，
  // 对冲救「还在拖」）。成本口径红线明示：对冲是真实调用——计入 attempts 与用量统计；
  // 开启即接受尾部场景的双倍调用峰值——用预算换尾延迟
  const hedgeMs = envNonNegative("MODEL_HEDGE_MS", 0);
  /**
   * 双双失败路径第二落定者的观测与处置（第 14 轮 R0/F1 + R1/F2）：竞速裁决的处置域 =
   * 全部已落定者——双败分支的先落者走 catch（既有路径），后落者在这里落地。
   * - 截尾观测（R0/F1）：后落者同样烧穿了自身超时（右删失观测属于被测调用，第八把尺子），
   *   裁决分支消费了它的竞速结果（await 了它），就必须处置它的观测——双供应商同时褐变时
   *   丢一半截尾证据，EWMA/窗口的阻尼收敛方向直接被削弱
   * - 失败处置（R1/F2）：后落者的服务层失败同样进排除+冷却——hedge-first 双败的主
   *   此前不排除（attempt 2 重选它再烧一次超时），main-first 双败的备此前不冷却
   *   （对冲目标选择 probeCooldown:false 本就不探测冷却者，不冷却=每次对冲都打故障备）。
   *   与 catch 分支同构（429 走 Retry-After 主导冷却，双信号优先级不变）；
   *   先落者由 catch 处置，此处不重复（不同供应商，无双记）
   */
  const disposeSettledLoser = (name: string, err: unknown, loserTimeoutMs: number): void => {
    if (!(err instanceof ProviderError)) return;
    if (err.kind === "timeout") recordLoserTimeoutSample(name, loserTimeoutMs);
    if (failoverEnabled && SERVICE_FAILURES.has(err.kind)) {
      excluded.add(name);
      markProviderCooldown(name);
    } else if (err.kind === "rate_limited" && rateLimitFailover) {
      excluded.add(name);
      markProviderCooldown(name, err.retryAfterSec);
    }
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      // 重试预算（第 10 轮 R5，RETRY_MAX_CONCURRENT 默认 0=关）：满则跳过该 attempt——
      // 连退避等待也不付，直接以 lastError 落败。检查点在退避之前且未持有任何资源，
      // 可直接 break（try 前还有一次权威检查：退避 await 期间预算可能被并发请求占满）
      if (retryBudgetExhausted()) {
        incr("model_retries_capped_total");
        break;
      }
      const baseMs = backoffSchedule[Math.min(attempt - 2, backoffSchedule.length - 1)] ?? 0;
      // 全抖动（第 9 轮 R6，RETRY_JITTER 默认关）：固定退避在并发失败（半开探测 ×N、
      // 排队释放同步到达）时产生同步重试惊群；full jitter（sleep = random()×base，
      // AWS《Exponential Backoff and Jitter》）打散。默认关 = 时长与原值逐字节等价
      const ms = process.env.RETRY_JITTER === "true" && baseMs > 0 ? Math.random() * baseMs : baseMs;
      const sig = params.signal;
      if (!sig) {
        await sleep(ms);
      } else {
        // 退避与中止信号赛跑（第 9 轮 R6 纯修复）：整体预算已中止/客户端已断开时
        // 不再空等剩余退避——此前最长 3s 白占并发槽与在途计数；50401 的
        // modelInvoked/tokens 口径与循环顶部的中止检查一致
        await new Promise<void>((resolve, reject) => {
          const bail = () =>
            reject(new AnalysisError(50401, undefined, undefined, attempts > 0, tokensArg()));
          if (sig.aborted) {
            bail();
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            bail();
          };
          const timer = setTimeout(() => {
            sig.removeEventListener("abort", onAbort);
            resolve();
          }, ms);
          sig.addEventListener("abort", onAbort, { once: true });
        });
      }
    }
    // 整体中止检查必须先于熔断检查（第 4 轮 R0/F1）：acquireCircuitPermission() 在半开态会
    // 授予探测槽，授予点与下方 try 入口之间不得存在任何可抛出语句——否则探测槽泄漏
    //（await sleep 期间信号中止时，先授予再抛 50401 会让探测槽永久滞留）。
    // 先检查中止语义上也更正确：请求已整体中止时不应消耗探测槽。
    if (params.signal?.aborted) throw new AnalysisError(50401, undefined, undefined, attempts > 0, tokensArg());
    // 熔断开启 → 直接失败，不发起真实调用；
    // 若本请求早前已发起过调用（attempts>0），失败仍需计入用量统计。
    // gate 携带「是否持有探测槽 + 授予纪元」：释放时据此对状态错配幂等（第 5 轮 R3）
    const gate = acquireCircuitPermission();
    if (gate.blocked) throw new AnalysisError(50301, undefined, undefined, attempts > 0, tokensArg());

    // 供应商链选择（第 4 轮 R2）：链耗尽 → 提前结束，不空转剩余重试预算。
    // 链耗尽时先无结论释放探测槽再 break（第 10 轮 R0/F1）：break 是 try/finally
    // 保护域之外的退出形态——半开态 + 429 转移开启 + 全链耗尽时（rate_limited 是唯一
    // 「既排除供应商又不重开熔断」的分类），探测槽悬置会让 readiness 误报
    // circuit_half_stuck 重启健康容器。本次栅栏未发起任何调用，无结论释放语义正确
    const picked = selectProvider(chain, excluded, rot);
    if (!picked) {
      releaseCircuitProbe(gate, "inconclusive");
      break;
    }
    rot = picked.nextRot;
    const provider = picked.provider;

    // 本次 attempt 已通过熔断栅栏：若处于半开态，探测槽已交给本 attempt（gate.probe）。
    // 下方 try/finally 保证任何退出路径（return / throw / 解析失败重试 / 中止）都归还；
    // 在循环体内新增任何 throw 语句同样会被 finally 覆盖（R0/P0-1：不得依赖各分支记得显式释放）
    let probeOutcome: ProbeOutcome = "inconclusive";
    // 指标口径（第 5 轮 R4）：attempt 级结果分类，与熔断口径（service_failure）独立——
    // 解析失败/拒绝/中止对熔断无结论，但对运营可观测各有含义。
    // 对冲开启时（第 10 轮 R4）attemptOutcome 专指主调用的口径，对冲调用记 hedgeRec
    let attemptOutcome = "unexpected";
    const attemptStartedAt = Date.now();
    // 自适应超时（第 5 轮 R6b）：按该供应商近期成功耗时决定本次上限
    const timeoutMs = resolveTimeoutMs(provider.name, timeoutCeilingMs);
    // 有效对冲阈值（第 12 轮 R4）：adaptive 开启时按主供应商 EWMA 派生（静态值为
    // 成本下限）；派生 ≥ timeoutMs 时下方 < timeoutMs 判定自然不启用（对冲必然晚于
    // 主超时，无意义）
    const effectiveHedgeMs = resolveHedgeDelayMs(provider.name, hedgeMs);
    // 对冲目标（第 10 轮 R4）：复用排除与冷却语义（本请求排除 ∪ 主供应商），但不做
    // 全链冷却探测（第 12 轮 R1/F2——机会性调用不打故障供应商）；hedgeMs ≥ timeoutMs
    // 时对冲必然晚于主超时，无意义不启用；无可选目标不对冲
    const hedgeCandidate =
      failoverEnabled && effectiveHedgeMs > 0 && effectiveHedgeMs < timeoutMs
        ? selectProvider(chain, new Set([...excluded, provider.name]), rot, {
            probeCooldown: false,
          })?.provider ?? null
        : null;
    // 目标资格判定（第 14 轮 R3）：异构链上「打向分布更差目标」的对冲是纯成本——
    // 判定不过 = 本次不发射（不加码 ≠ 放弃：attempt 照常走主调用），单独计 skipped
    // （与 capped 的值域不同：capped 是预算满，skipped 是资格不过）
    let hedgeTarget = hedgeCandidate;
    if (hedgeCandidate && !hedgeTargetViable(hedgeCandidate.name, effectiveHedgeMs)) {
      incr("model_hedge_target_skipped_total");
      hedgeTarget = null;
    }
    // 半开探测权授予（第 16 轮 R0/F1）：探测相位里资格通过即持有目标的一路探测权；
    // 本 attempt 的 finally 释放（胜负落定/未发出/被取消都算本路结束）
    let probeGrantedName: string | null = null;
    if (hedgeTarget && hedgeTargetProbePhase(hedgeTarget.name)) {
      hedgeTargetProbeInFlight.add(hedgeTarget.name);
      probeGrantedName = hedgeTarget.name;
    }
    // 主调用取消器：仅存在对冲目标时创建（对冲胜出时取消主调用）；无对冲时
    // signal 原样传递，请求载荷与历史逐字节等价
    const mainAbort = hedgeTarget ? new AbortController() : null;
    // 对冲调用状态。holder 对象而非散装 let：发出/落定发生在 setTimeout 与 then 闭包内，
    // 散装 let 会被 TS 初始化流收窄成 never；对象属性读取始终按声明类型求值。
    // startedAt（第 11 轮 R0/F1）：对冲真正发出的时刻——胜者延迟样本的计时起点，
    // 与 attemptStartedAt（主调用域）严格区分
    const hedgeState: {
      rec: { name: string; outcome: string } | null;
      abort: AbortController | null;
      timer: ReturnType<typeof setTimeout> | null;
      sent: boolean;
      timeoutMs: number;
      startedAt: number;
    } = { rec: null, abort: null, timer: null, sent: false, timeoutMs: 0, startedAt: 0 };
    // 双双失败时按先落方归属错误处置（排除/冷却/截尾 EWMA/shortCircuit）；无对冲恒为主
    let failureProvider: VisionModelProvider = provider;
    let failureTimeoutMs = timeoutMs;
    // 胜者是对冲方（解析失败口径归属用）／attemptOutcome 已按各调用归属（catch 不得覆盖）
    let winnerIsHedgeFlag = false;
    let outcomeAttributed = false;
    // 胜者输出的截断标志（第 10 轮 R6）：解析失败时区分「格式病」与「长度病」
    let winnerFinishReason: "length" | undefined;
    // 重试预算占用（第 10 轮 R5）：权威检查 + 占用紧邻 try 入口——授予点与保护域之间
    // 不得存在任何可抛出语句或提前退出（第 10 轮 R0 红线的全退出形态版）。此处熔断栅栏
    // 已授予，capped 退出必须先无结论释放探测槽再 break
    let holdsRetrySlot = false;
    if (attempt > 1) {
      if (retryBudgetExhausted()) {
        releaseCircuitProbe(gate, "inconclusive");
        incr("model_retries_capped_total");
        break;
      }
      if (retryBudgetLimit() > 0) {
        retriesInFlight += 1;
        holdsRetrySlot = true;
      }
    }
    try {
      attempts += 1;
      /** 竞速结果标签：ok=false 时 skipped 表示「对冲未发出（主先决或无对冲目标）」 */
      type RaceTagged =
        | { tag: "main" | "hedge"; ok: true; text: string; usage?: TokenUsage; finishReason?: "length" }
        | { tag: "main" | "hedge"; ok: false; error: unknown; skipped: boolean };
      const requestParams = () => ({
        systemPrompt,
        imageBase64: params.imageBase64,
        mimeType: params.mimeType,
        temperature,
        maxTokens,
        ...(process.env.MODEL_RETRY_FEEDBACK === "true" && parseFeedback
          ? {
              extraUserHint: `上一次输出解析失败（${parseFeedback}）。请严格只输出一个合法的 JSON 对象，不要包含任何解释文字或代码块标记。`,
            }
          : {}),
      });
      const mainP = provider.analyzeImage({
        ...requestParams(),
        timeoutMs,
        signal: mainAbort
          ? AbortSignal.any([mainAbort.signal, ...(params.signal ? [params.signal] : [])])
          : params.signal,
      });
      let mainSettled = false;
      let skipHedge: (() => void) | null = null;
      // 对冲分支：hedgeMs 后主调用仍未决才真正发出（快路径零额外成本）；
      // 主先决则跳过（sentinel），定时器由 mainTagged 的 skipHedge 即时回收
      const hedgeTagged: Promise<RaceTagged> | null = hedgeTarget
        ? new Promise<RaceTagged>((resolve) => {
            skipHedge = () =>
              resolve({ tag: "hedge", ok: false, error: undefined, skipped: true });
            hedgeState.timer = setTimeout(() => {
              if (mainSettled) {
                resolve({ tag: "hedge", ok: false, error: undefined, skipped: true });
                return;
              }
              // 对冲入预算池（第 11 轮 R1/F2）：重试预算的口径是「在途额外调用」——
              // 对冲与重试同属超出首次尝试的真实调用，预算只看见重试时，推荐组合
              //（hedge+budget 同开）的在途额外调用上界静默翻倍。预算满 → 跳过本次
              // 对冲（不加码 ≠ 放弃：attempt 照常走主调用）；发出 → 占一槽，在对冲
              // 调用自身落定（成功/失败/被取消三个出口收敛于 then 两分支）时释放。
              // 释放不得挂 attempt 的 finally：主先胜时对冲被 abort、落定晚于 attempt
              // 结束，挂 finally 会提前释放。默认 0=关：不检查、不占用、不计数
              if (retryBudgetExhausted()) {
                incr("model_hedges_capped_total");
                resolve({ tag: "hedge", ok: false, error: undefined, skipped: true });
                return;
              }
              let hedgeHoldsBudget = false;
              if (retryBudgetLimit() > 0) {
                retriesInFlight += 1;
                hedgeHoldsBudget = true;
              }
              const releaseHedgeBudget = (): void => {
                if (!hedgeHoldsBudget) return;
                hedgeHoldsBudget = false;
                retriesInFlight -= 1;
              };
              hedgeState.sent = true;
              hedgeState.startedAt = Date.now(); // 对冲自身的计时起点（第 11 轮 R0/F1）
              attempts += 1; // 对冲是真实调用：计入 attempts 与成本口径（红线）
              incr("model_hedge_sent_total"); // 可观测（第 11 轮 R6）：发出即计
              hedgeState.abort = new AbortController();
              hedgeState.rec = { name: hedgeTarget.name, outcome: "unexpected" };
              hedgeState.timeoutMs = resolveTimeoutMs(hedgeTarget.name, timeoutCeilingMs);
              const hedgeAbortSignal = hedgeState.abort.signal; // 闭包捕获（属性收窄不进闭包）
              // 同步抛出的 provider 实现不得逃出定时器回调（第 15 轮 R2 定位）：主调用
              // 路径的 try 兜底接得住同步 throw，对冲路径此前没有——逃逸形态是进程级
              // 未捕获异常 + 竞速永不落定 + 胜负记录丢失。异步边界把同步 throw 转成
              // 拒绝，与主路径的防御对称
              Promise.resolve()
                .then(() =>
                  hedgeTarget.analyzeImage({
                    ...requestParams(),
                    timeoutMs: hedgeState.timeoutMs,
                    // 与主调用同 requestSignal 域；自身超时按对冲目标独立求解
                    signal: AbortSignal.any([
                      hedgeAbortSignal,
                      ...(params.signal ? [params.signal] : []),
                    ]),
                  }),
                )
                .then(
                  (r) => {
                    releaseHedgeBudget(); // 落定即释放（第 11 轮 R1：then 两分支收敛全部出口）
                    if (hedgeState.rec?.outcome === "unexpected") hedgeState.rec.outcome = "success";
                    resolve({ tag: "hedge", ok: true, text: r.text, usage: r.usage, finishReason: r.finishReason });
                  },
                  (e) => {
                    releaseHedgeBudget();
                    if (hedgeState.rec?.outcome === "unexpected") {
                      hedgeState.rec.outcome = e instanceof ProviderError ? e.kind : "unexpected";
                    }
                    resolve({ tag: "hedge", ok: false, error: e, skipped: false });
                  },
                );
            }, effectiveHedgeMs);
          })
        : null;
      const mainTagged: Promise<RaceTagged> = mainP.then(
        (r) => {
          mainSettled = true;
          if (!hedgeState.sent) skipHedge?.();
          return { tag: "main", ok: true, text: r.text, usage: r.usage, finishReason: r.finishReason } as const;
        },
        (e) => {
          mainSettled = true;
          if (!hedgeState.sent) skipHedge?.();
          return { tag: "main", ok: false, error: e, skipped: false } as const;
        },
      );

      const first = hedgeTagged ? await Promise.race([mainTagged, hedgeTagged]) : await mainTagged;

      // —— 竞速裁决：任一成功即胜出；双双失败按先落者走既有语义 ——
      let win: Extract<RaceTagged, { ok: true }> | null = null;
      let failure: { error: unknown } | null = null;
      // 竞速输家的已落定结果（第 12 轮 R0/F1）：仅「输家先落定失败、赢家后到补救」的
      // 两条路径置值；胜者先到时另一路是被取消的（取消 ≠ 截尾，无输家观测），
      // skip（对冲从未发出）同样无输家
      let loserRace: RaceTagged | null = null;
      if (first.ok) {
        win = first;
      } else if (!hedgeTagged) {
        throw first.error; // 无对冲：单一调用的既有失败路径（逐字节等价）
      } else if (first.tag === "main") {
        const second = await hedgeTagged;
        if (second.ok) {
          win = second;
          loserRace = first; // 主先落败、对冲补救成功：输家=主
        } else {
          failure = { error: first.error }; // 主先落败＝先落者，处置归属主（catch）
          // 双双失败的后落者（第 14 轮 R0/F1+R1/F2）：对冲的截尾观测与失败处置（排除/
          // 冷却）在此落地——second.error 此前在该分支从未被读（second 来自 hedgeTagged
          // ⇒ hedgeTarget 必非空）
          disposeSettledLoser(hedgeTarget!.name, second.error, hedgeState.timeoutMs);
          recordHedgeTargetOutcome(hedgeTarget!.name, false); // 后验反馈：对冲已发出且落定失败=负
        }
      } else if (first.skipped) {
        const second = await mainTagged; // 对冲未发出：主是唯一真实失败
        if (second.ok) win = second;
        else failure = { error: second.error };
      } else {
        const second = await mainTagged;
        if (second.ok) {
          win = second;
          loserRace = first; // 对冲先落败、主后到取胜：输家=对冲
          recordHedgeTargetOutcome(hedgeTarget!.name, false); // 后验反馈：烧了钱没产出=负
        } else {
          // 对冲先落败＝先落者：排除/冷却/截尾 EWMA 归属对冲目标，
          // 主调用按自身错误记口径（catch 不得再覆盖）
          failure = { error: first.error };
          failureProvider = hedgeTarget!; // 对冲已先落失败 ⇒ hedgeTarget 必非空
          failureTimeoutMs = hedgeState.timeoutMs;
          attemptOutcome =
            second.error instanceof ProviderError ? second.error.kind : "unexpected";
          outcomeAttributed = true;
          // 双双失败的后落者（第 14 轮 R0/F1+R1/F2）：主的截尾观测与失败处置（排除/
          // 冷却）在此落地——second.error 此前只喂了指标口径（attemptOutcome），估计器
          // 与学费语义双盲
          disposeSettledLoser(provider.name, second.error, timeoutMs);
          recordHedgeTargetOutcome(hedgeTarget!.name, false); // 后验反馈：对冲先落定失败=负
        }
      }

      if (win) {
        const winnerIsHedge = win.tag === "hedge";
        const winner = winnerIsHedge ? hedgeTarget! : provider; // 能胜出必已发出 ⇒ 非空
        winnerIsHedgeFlag = winnerIsHedge;
        if (winnerIsHedge) {
          incr("model_hedge_won_total"); // 可观测（第 11 轮 R6）：胜出即计
          recordHedgeTargetOutcome(hedgeTarget!.name, true); // 后验反馈（第 15 轮 R2）：对冲决定了请求结果=胜
          if (first.ok) {
            // 对冲先到：主调用仍在途 → 取消输家（aborted 分类，不计熔断）
            mainAbort?.abort();
            attemptOutcome = "aborted";
          } else {
            // 主先败、对冲补救成功：主按自身错误分类（对冲口径由 wrapper 记 success）
            attemptOutcome =
              first.error instanceof ProviderError ? first.error.kind : "unexpected";
          }
          outcomeAttributed = true;
          if (hedgeState.rec) hedgeState.rec.outcome = "success";
        } else {
          attemptOutcome = "success";
          if (hedgeState.abort && hedgeState.rec) {
            hedgeState.abort.abort(); // 主先到：取消在途对冲
            hedgeState.rec.outcome = "aborted"; // 输家按 aborted 分类（值域已有）
          }
        }
        // 输家信号（第 12 轮 R0/F1）：竞速里非胜者一路的已落定观测，不得被赢家的
        // 成功吞掉（第八把尺子：样本的归属域是产生它的那次调用，不是请求结局）。
        // loserRace 只在「输家先落定失败、赢家后到补救」的两条路径置值；被取消的
        // 输家（胜者先到时另一路被 abort）与从未发出的对冲（skip）都在裁决处保持 null
        // ——取消 ≠ 截尾：被砍掉的调用没有烧穿自身超时，零样本是正确语义
        const loserError = loserRace && !loserRace.ok ? loserRace.error : null;
        if (loserError instanceof ProviderError) {
          if (loserError.kind === "timeout") {
            recordLoserTimeoutSample(
              winnerIsHedge ? provider.name : hedgeTarget!.name,
              winnerIsHedge ? timeoutMs : hedgeState.timeoutMs,
            );
          }
          // 失败处置（第 12 轮 R1/F2）：输家的服务层失败照样进模块级冷却——处置属于
          // 失败的调用，不属于请求结局（对冲补救成功 ≠ 主供应商没有故障）。与 catch
          // 分支同构但无需 excluded.add（请求即刻返回，无后续 attempt 可排除）。
          // 不补冷却的后果是学费永远付不对：主持续故障 + 对冲开启时每个请求都双调用
          // （对冲救了延迟、冷却本可让后续请求 attempts=1 直达备用）；备先败则后续
          // 对冲继续打故障备。熔断记账口径不动：probeOutcome 仍由胜者决定——链整体
          // 可用即视为服务可用（PRD 5.3 既有语义）
          if (failoverEnabled && SERVICE_FAILURES.has(loserError.kind)) {
            markProviderCooldown(winnerIsHedge ? provider.name : hedgeTarget!.name);
          } else if (loserError.kind === "rate_limited" && rateLimitFailover) {
            markProviderCooldown(
              winnerIsHedge ? provider.name : hedgeTarget!.name,
              loserError.retryAfterSec,
            );
          }
        }
        if (win.usage) billedTokens += win.usage.totalTokens;
        winnerFinishReason = win.finishReason;
        // 时钟域绑定（第 11 轮 R0/F1）：延迟样本从胜者调用自身的发出时刻起算——
        // 对冲比主晚 hedgeMs 才发出，复用 attempt 起点会把备用画像系统性抬高
        // hedgeMs（对冲恰恰在主拖尾时胜出——最需要画像准的时刻失真最大），
        // adaptive 超时求解与 model_call_ewma_ms gauge 都建立在样本上，失真即失能。
        // 落点（第 13 轮 R1/F2）：观测必须先于解析计入——被测事件是「传输完成」，
        // 模型确实在这段时间里返回了字节；解析成败是另一个失败域（PRD 5.3：解析
        // 失败不计熔断，正因它不代表服务层故障）。挂在 parseAndValidateModelOutput
        // 之后时，格式不稳定的供应商（每次都真实耗了 12s 但每次都解析失败）在
        // 估计器里零样本：超时钉 ceiling 盲、对冲派生回落静态、分位数永不冷启动
        recordProviderLatency(
          winner.name,
          Date.now() - (winnerIsHedge ? hedgeState.startedAt : attemptStartedAt),
        );
        const result = parseAndValidateModelOutput(win.text);
        probeOutcome = "success"; // 胜者决定探测结论
        // 冷却清除维持既有位置（解析成功之后）：解析失败不构成服务层恢复证据——
        // 保守方向，与「解析失败不计熔断」同源
        clearProviderCooldown(winner.name);
        return { result, model: winner.name, tokens: billedTokens, attempts };
      }

      if (failure) throw failure.error; // 既有 catch 分支接管 lastError/shortCircuit 语义
      throw new Error("unreachable: race resolved without win or failure");
    } catch (err) {
      // 接口整体超时中止：立即失败，不再重试（探测无结论，仅归还探测权）
      if (params.signal?.aborted) {
        attemptOutcome = "aborted";
        // 对冲调用同 signal 域：在途的对冲同样被中止（wrapper 异步置 aborted，
        // 此处同步落定，防止 finally 先于 wrapper 读取到占位值）
        if (hedgeState.rec?.outcome === "unexpected") hedgeState.rec.outcome = "aborted";
        throw new AnalysisError(50401, undefined, undefined, attempts > 0, tokensArg());
      }

      if (err instanceof ProviderError) {
        if (!outcomeAttributed) attemptOutcome = err.kind;
        // 截尾样本计入 EWMA（第 10 轮 R3/F4；门域=估计器消费者全集，第 13 轮 R0/F1）：
        // 超时的真实耗时 ≥ timeoutMs（右删失），以 timeoutMs 计一次——供应商真实水位
        // 从 5s 漂移到 20s（契约内可用）而 EWMA 停在 5s 时，自适应超时钉死低位 → 全部
        // attempt 超时 → 没有成功样本 → EWMA 永不回升（向下棘轮）。关闭时零路径
        //（gauge 口径不变）。对冲双双失败时归属先落方（失败处置方）
        if (err.kind === "timeout" && latencySamplesActive()) {
          recordProviderLatency(failureProvider.name, failureTimeoutMs, true); // 截尾=阻尼样本
        }
        if (SERVICE_FAILURES.has(err.kind)) {
          probeOutcome = "service_failure";
          if (failoverEnabled) {
            // 服务层失败：本请求内排除 + 模块级冷却（后续请求直达备用，不再陪烧 45s）
            excluded.add(failureProvider.name);
            markProviderCooldown(failureProvider.name);
          }
        } else if (err.kind === "rate_limited" && rateLimitFailover) {
          // 429 感知转移（第 9 轮 R4）：限流不是故障——不计熔断（probeOutcome 保持
          // inconclusive），本请求内排除 + 按上游 Retry-After 冷却，让下一家接着试
          excluded.add(failureProvider.name);
          markProviderCooldown(failureProvider.name, err.retryAfterSec);
        }
        const mapped = mapProviderError(err, tokensArg());
        // 供应商拒绝输入与调用方中止均不重试不转移：前者换一家大概率同样拒绝，
        // 后者客户端已断开（R4.3）。唯一例外：429 在转移开启时不短路——限流换一家
        // 大概率不成立为假，转移正是本开关的意义
        const shortCircuit =
          err.kind === "aborted" ||
          (mapped.reason === "MODEL_REJECTED" && !(err.kind === "rate_limited" && rateLimitFailover));
        if (shortCircuit) throw mapped;
        lastError = mapped;
      } else if (err instanceof SchemaParseError) {
        // 输出解析失败计入重试（含转移，不同供应商格式稳定性不同），但不计入熔断
        //（PRD 5.3 红线）；调用已真实发生。解析失败的口径归属竞速胜者，输家保持自身分类
        if (winnerIsHedgeFlag && hedgeState.rec) hedgeState.rec.outcome = "parse_failed";
        else attemptOutcome = "parse_failed";
        // 截断感知（第 10 轮 R6）：finish_reason=length 时输出被 max_tokens 截断——
        // 反馈「只输出合法 JSON」是误诊（真问题是长度，JSON_REPAIR 救格式救不回内容）。
        // 指标无条件打点（与 MODEL_RETRY_FEEDBACK 开关正交）；反馈追加压缩指令，
        // 注入仍由既有开关把门（默认关时除指标外零行为变化）
        if (winnerFinishReason === "length") {
          incr("model_output_truncated_total");
          parseFeedback = `${err.message}；且输出因 max_tokens 上限被截断（finish_reason=length），请大幅压缩输出篇幅，只保留核心字段的最简内容`;
        } else {
          parseFeedback = err.message; // 第 9 轮 R5：重试时反馈给模型（开关默认关）
        }
        lastError = new AnalysisError(
          50201,
          "PARSE_FAILED",
          undefined,
          true,
          tokensArg(),
          winnerFinishReason,
        );
      } else {
        throw err instanceof AnalysisError
          ? err
          : new AnalysisError(50001, undefined, undefined, attempts > 0, tokensArg());
      }
    } finally {
      if (probeGrantedName !== null) hedgeTargetProbeInFlight.delete(probeGrantedName); // 半开在途释放（第 16 轮 R0）：本路结束——胜负已记录/未发出/被取消皆然
      if (hedgeState.timer !== null) clearTimeout(hedgeState.timer);
      incr("model_attempts_total", { provider: provider.name, outcome: attemptOutcome });
      // 对冲是真实调用：单独打点（输家 aborted／胜者 success／各自失败分类）
      if (hedgeState.rec) {
        incr("model_attempts_total", {
          provider: hedgeState.rec.name,
          outcome: hedgeState.rec.outcome,
        });
      }
      releaseCircuitProbe(gate, probeOutcome);
      if (holdsRetrySlot) retriesInFlight -= 1; // 重试预算释放与 try 同域（第 10 轮 R5）
    }
  }

  throw lastError ?? new AnalysisError(50201, "PARSE_FAILED", undefined, attempts > 0, tokensArg());
}
