import type Redis from "ioredis";
import { envNonNegative, envNumber } from "./env";
import { isDraining, registerDrainHook } from "./lifecycle";
import { getRedisClient } from "./redis";
import { logEvent } from "./logger";
import { utcDateKey } from "./ratelimit";
import { getCircuitStateDetail, HALF_OPEN_STUCK_MS } from "./model/circuit";

/**
 * 用量统计与成本护栏（PRD 4 / 9.4）：
 * - Redis HASH stat:analyze:{yyyymmdd}（success/fail/total_ms/tokens），TTL 30 天
 * - 当日估算费用（调用次数 × COST_PER_CALL_ESTIMATE）≥ DAILY_COST_LIMIT
 *   → 自动进入维护模式（等价 ANALYZE_ENABLED=false），health 暴露 cost_limited 并写 error 告警
 * - 无 Redis 时降级为进程内累加（重启归零，可接受）
 */

const STAT_TTL_SEC = 30 * 86400;
const COST_FLAG_KEY = "flag:cost_limited";

export interface StatCounters {
  success: number;
  fail: number;
  totalMs: number;
  tokens: number;
  /** 内容寻址缓存命中次数（第 5 轮 R1）：零成本成功，不计入 success/fail/tokens 口径 */
  cacheHits: number;
}

export interface DailyStat extends StatCounters {
  date: string;
  calls: number;
  avgMs: number;
}

// ---------- 内存降级 ----------

const memoryStats = new Map<string, StatCounters>();
function emptyCounters(): StatCounters {
  return { success: 0, fail: 0, totalMs: 0, tokens: 0, cacheHits: 0 };
}
let memoryCostLimited = false;
/** 运维复位后的当日成本判定基准（R2.3）：之后的护栏只统计新增用量 */
const memoryCostBasis = new Map<string, number>();

// ---------- 按日键修剪（第 8 轮 R2/F2） ----------

/**
 * 内存镜像的留存上限与 Redis 路径对齐（yyyymmdd 字典序即时间序，直接字符串比较）：
 * memoryStats 保留 31 天（对齐 STAT_TTL_SEC=30 天 + 当日余量）、memoryCostBasis 保留
 * 2 天（对齐 cost:basis 键的 EX 2*86400）。无 Redis 的单实例部署长期运行时，
 * 按日键不再单调增长——同类缺陷第 6 轮 R5/F5 已在 admin/concurrency/ratelimit
 * 三处修过，本处是最后一处（此前以「增长可忽略」为由在守卫 1 白名单豁免，
 * 与「无 Redis 长期运行」的部署形态矛盾）。
 */
const MEMORY_STATS_KEEP_DAYS = 31;
const MEMORY_BASIS_KEEP_DAYS = 2;

function pruneStaleDateKeys<T>(map: Map<string, T>, keepDays: number): void {
  const cutoff = utcDateKey(new Date(Date.now() - keepDays * 86_400_000));
  for (const key of map.keys()) {
    if (key < cutoff) map.delete(key);
  }
}

// 定期清理（对齐 admin.ts / ratelimit.ts / cache.ts / concurrency.ts 的 cleaner 模式；
// unref 不阻止进程退出）
const memoryCleaner = setInterval(() => {
  pruneStaleDateKeys(memoryStats, MEMORY_STATS_KEEP_DAYS);
  pruneStaleDateKeys(memoryCostBasis, MEMORY_BASIS_KEEP_DAYS);
}, 60_000);
memoryCleaner.unref?.();

// ---------- Redis ----------

async function redisHIncr(
  client: Redis,
  key: string,
  entry: { success: number; fail: number; totalMs: number; tokens: number },
): Promise<StatCounters> {
  const multi = client.multi();
  multi.hincrby(key, "success", entry.success);
  multi.hincrby(key, "fail", entry.fail);
  multi.hincrby(key, "total_ms", entry.totalMs);
  multi.hincrby(key, "tokens", entry.tokens);
  multi.expire(key, STAT_TTL_SEC);
  const results = await multi.exec();
  const pick = (i: number): number => {
    const r = results?.[i];
    return r && r[1] !== null ? Number(r[1]) : 0;
  };
  // cacheHits 固定 0：缓存命中经 recordCacheHit 单独记账，不进入本函数的调用口径
  return { success: pick(0), fail: pick(1), totalMs: pick(2), tokens: pick(3), cacheHits: 0 };
}

// ---------- 在途记账写登记表（第 10 轮 R2/F3：排水退出前冲刷） ----------

/**
 * route.ts 的用量统计与成本护栏写是 fire-and-forget（等待会延迟响应返回），而优雅
 * 停机排水只看 lifecycle 的 inFlight 计数 + concurrency 的租约冲刷：计数归零时记账的
 * Redis multi（HINCRBY+EXPIRE）乃至 setCostLimitFlag 的 SET 可能尚未发出——此刻
 * process.exit 会把停机窗口内最后一单的用量/护栏标志写截断。第 6 轮 R2/F4 立的
 * 「计数器归零 ≠ 副作用完成」红线当时只兑现到并发租约一家；本登记表把它兑现到
 * 全部 fire-and-forget 副作用（同 concurrency.pendingReleases 模式：进入即登记、
 * 落定即摘除、排水冲刷）。护栏标志写若被截断，重启后内存标志随进程消亡、Redis
 * 标志未写入——当日预算口径被重置，正是第 9 轮 R1/F2 用持久化堵掉的同一条语义缝。
 */
const pendingAccountingWrites = new Set<Promise<unknown>>();

/** 登记一次在途记账写：完成（无论成败）即从登记表移除；原样返回调用方的 Promise */
function trackAccountingWrite<T>(p: Promise<T>): Promise<T> {
  const wrapped = p.catch(() => undefined); // 吞掉拒绝态：登记表只关心「是否落地」
  pendingAccountingWrites.add(wrapped);
  void wrapped.then(() => pendingAccountingWrites.delete(wrapped));
  return p;
}

/**
 * 等待全部在途记账写落地（优雅停机排水用，第 10 轮 R2/F3）。
 * 必须带超时：Redis 不可达时不得让排水卡死到被 SIGKILL——与 flushPendingReleases
 * 同语义。返回未完成的写数（>0 说明有记账会残留，调用方应记 warn）。
 */
export async function flushAccountingWrites(timeoutMs: number): Promise<number> {
  if (pendingAccountingWrites.size === 0) return 0;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.allSettled([...pendingAccountingWrites]), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return pendingAccountingWrites.size;
}

// 依赖倒置（见 lifecycle.ts registerDrainHook 注释）：本模块加载时注册冲刷函数，
// 排水退出前由 drainAndExit 统一调用。冲刷预算复用 RELEASE_FLUSH_TIMEOUT_MS——
// 语义泛化为「排水退出前异步副作用冲刷预算」（租约释放与记账写同属停机窗口内
// 不得截断的 fire-and-forget 副作用），默认 2000 不变，零新增环境变量。
registerDrainHook(() => flushAccountingWrites(envNumber("RELEASE_FLUSH_TIMEOUT_MS", 2_000)));

// ---------- 统计记录 ----------

/**
 * 记录一次分析用量并在费用超限时触发维护模式。
 * 返回记录后的当日累计。
 */
export async function recordAnalyzeStat(
  entry: { success: boolean; durationMs: number; tokens: number },
): Promise<StatCounters> {
  const dateKey = utcDateKey();
  const inc = {
    success: entry.success ? 1 : 0,
    fail: entry.success ? 0 : 1,
    totalMs: Math.max(0, Math.round(entry.durationMs)),
    tokens: Math.max(0, Math.round(entry.tokens)),
  };

  const client = await getRedisClient();
  if (client) {
    try {
      return await redisHIncr(client, `stat:analyze:${dateKey}`, inc);
    } catch {
      // 落入内存降级
    }
  }

  const current = memoryStats.get(dateKey) ?? emptyCounters();
  const updated: StatCounters = {
    success: current.success + inc.success,
    fail: current.fail + inc.fail,
    totalMs: current.totalMs + inc.totalMs,
    tokens: current.tokens + inc.tokens,
    cacheHits: current.cacheHits,
  };
  memoryStats.set(dateKey, updated);
  return updated;
}

/**
 * 记录一次缓存命中（第 5 轮 R1）：独立计数，不进入 success/fail/tokens——
 * 缓存命中是零模型调用的成功，混入既有口径会让成本护栏与运营数据双双失真
 *（「凡旁路必有口径」红线）。fire-and-forget，失败不影响响应。
 */
export function recordCacheHit(): Promise<void> {
  // 进入即登记在途写（第 10 轮 R2/F3）：调用方（route.ts）以 void fire-and-forget
  return trackAccountingWrite(recordCacheHitInner());
}

async function recordCacheHitInner(): Promise<void> {
  const dateKey = utcDateKey();
  const client = await getRedisClient();
  if (client) {
    try {
      // multi 原子（第 6 轮 R6/F6）：与 redisHIncr 同一契约——HINCRBY 与 EXPIRE 之间
      // 连接中断会留下永不过期的计数键（noeviction 下只增不减），这正是第 4 轮 R4/F3
      // 在 ratelimit.ts 修过的同一缺陷，第 5 轮新增 cache_hit 口径时又漏了一次
      const multi = client.multi();
      multi.hincrby(`stat:analyze:${dateKey}`, "cache_hit", 1);
      multi.expire(`stat:analyze:${dateKey}`, STAT_TTL_SEC);
      await multi.exec();
      return;
    } catch {
      // 落入内存降级
    }
  }
  const current = memoryStats.get(dateKey) ?? emptyCounters();
  memoryStats.set(dateKey, { ...current, cacheHits: current.cacheHits + 1 });
}

/** 近 N 日统计（供 /api/admin/stats，PRD 8.3）；Redis 路径用 pipeline 一次往返（R4.4） */
export async function getRecentStats(days = 7): Promise<DailyStat[]> {
  // 单次时间快照：此前两处独立调用 Date.now()，跨越 UTC 零点（北京时间 08:00）时
  // Redis 行索引与输出日期会错位一天（R5.5/P2-6）
  const now = Date.now();
  // dateKeys[0] = 最旧 → dateKeys[days-1] = 今天，与输出顺序一致；索引一一对应，不二次反算
  const dateKeys = Array.from({ length: days }, (_, i) =>
    utcDateKey(new Date(now - (days - 1 - i) * 86400_000)),
  );

  const client = await getRedisClient();

  let redisRows: (StatCounters | null)[] = [];
  if (client) {
    try {
      const multi = client.multi();
      for (const key of dateKeys) multi.hgetall(`stat:analyze:${key}`);
      const results = await multi.exec();
      redisRows = dateKeys.map((_, i) => {
        const data = results?.[i]?.[1] as Record<string, string> | null;
        if (!data || Object.keys(data).length === 0) return null;
        return {
          success: Number(data.success ?? 0),
          fail: Number(data.fail ?? 0),
          totalMs: Number(data.total_ms ?? 0),
          tokens: Number(data.tokens ?? 0),
          cacheHits: Number(data.cache_hit ?? 0),
        };
      });
    } catch {
      redisRows = [];
    }
  }

  const out: DailyStat[] = [];
  for (let i = 0; i < days; i++) {
    const dateKey = dateKeys[i];
    const stat =
      (client ? redisRows[i] : null) ??
      memoryStats.get(dateKey) ?? emptyCounters();
    const calls = stat.success + stat.fail;
    out.push({ date: dateKey, calls, ...stat, avgMs: calls > 0 ? Math.round(stat.totalMs / calls) : 0 });
  }
  return out;
}

// ---------- 成本护栏（PRD 9.4） ----------

/** 「护栏标志不可读」告警限频（R3.2/P1-3）：每分钟最多 1 条 */
let lastCostFlagErrorAt = 0;

function logCostFlagUnreadable(): void {
  const now = Date.now();
  if (now - lastCostFlagErrorAt < 60_000) return;
  lastCostFlagErrorAt = now;
  logEvent("error", "cost", { msg: "cost flag unreadable, treating as limited (fail-closed)" });
}

async function getCostLimitFlagState(): Promise<"set" | "unset" | "unreadable"> {
  if (memoryCostLimited) return "set";
  const client = await getRedisClient();
  if (client) {
    try {
      return (await client.get(COST_FLAG_KEY)) === "1" ? "set" : "unset";
    } catch {
      // fail-closed（R3.2/P1-3）：配置了 Redis 但读取失败 → 视为已熔断。
      // 有意取舍：停摆可恢复（Redis 恢复即自动放行），超支不可恢复——
      // 护栏的职责是防止不可逆的账单损失，fail-open 会让多实例部署在
      // Redis 抖动期间继续放行付费调用。第 4 轮 R5/F5：不可读作为独立状态向上
      // 暴露（readiness 报 cost_flag_unreadable 而非 cost_limited），排障不再被误导。
      logCostFlagUnreadable();
      return "unreadable";
    }
  }
  if (process.env.REDIS_URL) {
    // REDIS_URL 已配置但客户端不可用（连接失败 / down 降级等待重试）→ 同样 fail-closed。
    // 与「未配置 REDIS_URL」严格区分：后者是单实例内存模式（client 为 null 且无 url），
    // 不得 fail-closed，否则无 Redis 部署直接不可用。
    logCostFlagUnreadable();
    return "unreadable";
  }
  return "unset";
}

async function isCostLimitFlagSet(): Promise<boolean> {
  // fail-closed 语义：不可读（unreadable）同样视为已熔断
  return (await getCostLimitFlagState()) !== "unset";
}

/**
 * 护栏标志写路径的失败语义（第 6 轮 R0/F1）：
 * 「凡写必有对称的失败语义」——读路径已有 fail-closed（上方），复位路径已如实上报
 * （resetCostLimitForOps），唯独写路径此前静默吞掉 Redis SET 失败。多实例部署下
 * noeviction 写满时 GET 正常（不触发 fail-closed）、SET 报 OOM（被吞）——本实例停摆、
 * 其他实例读 flag 为 null 继续放行付费调用，且日志还宣称 "analyze disabled"（虚假确认）。
 */
export interface CostFlagWriteResult {
  /** 本实例内存标志已置位（调用方语义：本实例已停摆） */
  written: boolean;
  /** Redis 标志是否持久化成功——false 时多实例下其他实例未停摆 */
  redisPersisted: boolean;
}

/** 「护栏标志未持久化」告警限频（对齐 logCostFlagUnreadable 的 60s 语义） */
let lastCostFlagUnpersistedErrorAt = 0;

function logCostFlagUnpersisted(): void {
  const now = Date.now();
  if (now - lastCostFlagUnpersistedErrorAt < 60_000) return;
  lastCostFlagUnpersistedErrorAt = now;
  logEvent("error", "cost", {
    msg: "cost limit flag NOT persisted to redis: this instance is halted but other instances may keep serving paid calls (check redis maxmemory/noeviction writes)",
  });
}

/** 护栏触发后标志的持久化健康：供 readiness / metrics / admin 三通道暴露（第 6 轮 R0/F1） */
let costFlagLastWritePersisted = true;
let costFlagLastUnpersistedAt = 0;

export interface CostFlagHealth {
  /** false = 本实例已触发护栏但 Redis 写失败（多实例下护栏只覆盖本实例） */
  persisted: boolean;
  /** 最近一次写失败的时刻（0 = 从未失败） */
  lastUnpersistedAt: number;
}

export function getCostFlagHealth(): CostFlagHealth {
  // 未触发（memoryCostLimited=false）时视为健康：不存在「该持久化而未持久化」的标志
  return {
    persisted: !memoryCostLimited || costFlagLastWritePersisted,
    lastUnpersistedAt: costFlagLastUnpersistedAt,
  };
}

function markCostFlagUnpersisted(): void {
  costFlagLastWritePersisted = false;
  costFlagLastUnpersistedAt = Date.now();
  logCostFlagUnpersisted();
}

async function setCostLimitFlag(): Promise<CostFlagWriteResult> {
  memoryCostLimited = true;
  const client = await getRedisClient();
  if (!client) {
    // 未配置 Redis（client=null 且无 REDIS_URL）：单实例内存模式，写即完全生效
    if (!process.env.REDIS_URL) {
      costFlagLastWritePersisted = true;
      return { written: true, redisPersisted: true };
    }
    // 配置了 Redis 但客户端不可用：与 SET 失败同一语义——如实上报，不得静默
    markCostFlagUnpersisted();
    return { written: true, redisPersisted: false };
  }
  try {
    // TTL 2 天：跨天后自动允许恢复（次日费用重新计）
    await client.set(COST_FLAG_KEY, "1", "EX", 2 * 86400);
    costFlagLastWritePersisted = true;
    return { written: true, redisPersisted: true };
  } catch {
    // noeviction 写满即此处抛 OOM：内存标志只停摆本实例，必须让运维看见
    markCostFlagUnpersisted();
    return { written: true, redisPersisted: false };
  }
}

export interface MaintenanceState {
  /** false = 分析入口关闭（L3） */
  enabled: boolean;
  /** 因日费用超限被自动关闭 */
  costLimited: boolean;
  /** 成本标志读取失败（Redis 故障）而非真实熔断：fail-closed 停摆的原因需如实区分（R5/F5） */
  flagUnreadable: boolean;
}

/** 维护模式判定：ANALYZE_ENABLED=false 或成本熔断（PRD 5.3 L3 / 9.4） */
export async function getMaintenanceState(): Promise<MaintenanceState> {
  if (process.env.ANALYZE_ENABLED === "false") {
    return { enabled: false, costLimited: false, flagUnreadable: false };
  }
  const flag = await getCostLimitFlagState();
  if (flag !== "unset") {
    return { enabled: false, costLimited: flag === "set", flagUnreadable: flag === "unreadable" };
  }
  return { enabled: true, costLimited: false, flagUnreadable: false };
}

// ---------- 业务可用性判定（R2/P1-1：liveness 与 readiness 分离） ----------

export interface ReadinessReport {
  ready: boolean;
  /** 不可服务原因：draining / maintenance / cost_limited / cost_flag_unreadable / cost_flag_unpersisted / circuit_open / circuit_half_stuck */
  reasons: string[];
  /** 维护态明细（第 4 轮 R5/F6：/api/health 复用本结构，一次探测只读一趟成本标志） */
  analyzeEnabled: boolean;
  costLimited: boolean;
}

/**
 * readiness 判定（R2）：供 /api/ready（HTTP 503 语义）与 /api/health（data 字段）同源使用。
 * 与「进程是否活着」（liveness，永远 200）不同，这里回答「业务当前可否服务」，
 * 供 Docker HEALTHCHECK 与 LB 摘除决策使用——它们只看 HTTP 状态码。
 * draining（第 4 轮 R3）：优雅停机排水中——LB 据此停止路由，在途请求仍会完整走完。
 * cost_flag_unreadable（第 4 轮 R5/F5）：fail-closed 停摆因「标志不可读」而非「真实熔断」，
 * 必须如实区分——运维看到 cost_limited 会去查日限额与复位，而真实问题是 Redis。
 * cost_flag_unpersisted（第 6 轮 R0/F1）：护栏已触发但标志写 Redis 失败——本实例停摆、
 * 多实例下其他实例可能仍在放行付费调用，运维必须看见（先修 Redis 写，再复位护栏）。
 */
export async function getReadiness(): Promise<ReadinessReport> {
  const reasons: string[] = [];
  if (isDraining()) reasons.push("draining");
  const maintenance = await getMaintenanceState();
  if (!maintenance.enabled) {
    reasons.push(
      maintenance.flagUnreadable
        ? "cost_flag_unreadable"
        : maintenance.costLimited
          ? "cost_limited"
          : "maintenance",
    );
  }
  const circuit = getCircuitStateDetail();
  if (circuit.state === "open") {
    reasons.push("circuit_open");
  } else if (
    circuit.state === "half" &&
    circuit.probesInFlight > 0 &&
    circuit.openForMs > HALF_OPEN_STUCK_MS
  ) {
    reasons.push("circuit_half_stuck");
  }
  // 护栏已触发但标志未持久化（第 6 轮 R0/F1）：属「不可服务」——当日预算已耗尽，
  // 继续对外宣告 ready 会让 LB 把付费流量路由过来。与 cost_limited 并存（追加而非替代），
  // 排障时先解决 Redis 写失败（maxmemory/noeviction），再复位护栏。
  if (!getCostFlagHealth().persisted) reasons.push("cost_flag_unpersisted");
  return {
    ready: reasons.length === 0,
    reasons,
    analyzeEnabled: maintenance.enabled,
    costLimited: maintenance.costLimited,
  };
}

/** 运维复位后写入的当日判定基准：有效费用 = 当日估算费用 - 基准（R2.3） */
async function getCostBasis(dateKey: string): Promise<number> {
  const client = await getRedisClient();
  if (client) {
    try {
      const raw = await client.get(`cost:basis:${dateKey}`);
      const value = raw === null ? NaN : Number(raw);
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return memoryCostBasis.get(dateKey) ?? 0;
    }
  }
  return memoryCostBasis.get(dateKey) ?? 0;
}

/** 记录用量并检查成本护栏；返回是否（刚刚或此前）触发成本熔断。
 *  进入即登记在途写（第 10 轮 R2/F3）：调用方（route.ts）以 void fire-and-forget，
 *  排水退出前经 drain hook 冲刷，停机窗口内最后一单的用量/护栏标志写不被 exit 截断 */
export function recordAnalyzeAndCheckCost(
  entry: { success: boolean; durationMs: number; tokens: number },
): Promise<boolean> {
  return trackAccountingWrite(recordAnalyzeAndCheckCostInner(entry));
}

async function recordAnalyzeAndCheckCostInner(
  entry: { success: boolean; durationMs: number; tokens: number },
): Promise<boolean> {
  const totals = await recordAnalyzeStat(entry);
  const dateKey = utcDateKey();
  // 0 = 显式关闭护栏（envNonNegative：判定层 limit>0 分支由此可达，R1/F2）
  const limit = envNonNegative("DAILY_COST_LIMIT", 200);
  const perCall = envNumber("COST_PER_CALL_ESTIMATE", 0.04);
  const per1kTokens = envNumber("COST_PER_1K_TOKENS", 0.02);
  const calls = totals.success + totals.fail;

  if (entry.success && entry.tokens === 0) {
    // 供应商未返回 usage：成本护栏正在靠按次兜底轨工作，需可观测（R2.1）
    logEvent("warn", "cost", { msg: "token usage missing, cost guard on per-call fallback", calls });
  }

  // 双轨判定（P0-3 修复）：token 轨为主判据，次数轨兜底（供应商不返回 usage 时），取较大值
  const tokenCost = (totals.tokens / 1000) * per1kTokens;
  const callCost = calls * perCall;
  const effective = Math.max(0, Math.max(tokenCost, callCost) - (await getCostBasis(dateKey)));

  if (limit > 0 && effective >= limit) {
    if (!(await isCostLimitFlagSet())) {
      const write = await setCostLimitFlag();
      logEvent("error", "cost", {
        msg: "daily cost limit reached, analyze disabled",
        estimatedCost: Math.round(effective * 100) / 100,
        tokenCost: Math.round(tokenCost * 100) / 100,
        callCost: Math.round(callCost * 100) / 100,
        limit,
        calls,
        tokens: totals.tokens,
        // 写失败时追加真实范围（第 6 轮 R0/F1）：不加这两字段，本条日志就是虚假确认
        //——宣称全站停服，实际只有本实例。既有字段与消息文本保持不变。
        ...(write.redisPersisted ? {} : { scope: "instance_only", redisPersisted: false }),
      });
    }
    return true;
  }
  return isCostLimitFlagSet();
}

/**
 * 运维复位成本熔断（R2.3）：清除 flag:cost_limited，并把复位时刻的当日累计记为判定基准，
 * 使护栏只统计复位之后的新增用量（避免下一次记账立即重新熔断）。调用方须自行写审计日志。
 * 返回真实结果（R3.2/P1-3）：redisCleared=false 表示 Redis 中的标志未能清除——
 * 多实例部署下其他实例仍处于停摆状态，不得向运维报告无条件的成功。
 */
export async function resetCostLimitForOps(): Promise<{ reset: boolean; redisCleared: boolean }> {
  const dateKey = utcDateKey();
  const [today] = await getRecentStats(1);
  const perCall = envNumber("COST_PER_CALL_ESTIMATE", 0.04);
  const per1kTokens = envNumber("COST_PER_1K_TOKENS", 0.02);
  const snapshot = Math.max(
    ((today?.tokens ?? 0) / 1000) * per1kTokens,
    (today?.calls ?? 0) * perCall,
  );

  memoryCostBasis.set(dateKey, snapshot);
  memoryCostLimited = false;
  const client = await getRedisClient();
  if (!client) {
    // 未配置 Redis：单实例内存模式，复位即完全生效（不存在跨实例标志）
    if (!process.env.REDIS_URL) return { reset: true, redisCleared: true };
    // 配置了 Redis 但不可用：内存标志已复位，Redis 标志仍在——假成功会误导排障方向
    logEvent("error", "cost", {
      msg: "cost limit flag reset failed: redis unavailable, flag persists",
    });
    return { reset: true, redisCleared: false };
  }
  try {
    const multi = client.multi();
    multi.del(COST_FLAG_KEY);
    multi.set(`cost:basis:${dateKey}`, String(snapshot), "EX", 2 * 86400);
    await multi.exec();
    return { reset: true, redisCleared: true };
  } catch {
    logEvent("error", "cost", {
      msg: "cost limit flag reset failed on redis, flag persists",
    });
    return { reset: true, redisCleared: false };
  }
}

/** 测试隔离钩子：清空内存统计与成本标志 */
export async function resetStatsForTests(): Promise<void> {
  memoryStats.clear();
  memoryCostBasis.clear();
  memoryCostLimited = false;
  costFlagLastWritePersisted = true;
  costFlagLastUnpersistedAt = 0;
  lastCostFlagErrorAt = 0;
  lastCostFlagUnpersistedErrorAt = 0;
  pendingAccountingWrites.clear();
}

/** 测试隔离观测：内存降级路径的按日键数量（修剪有界性断言用） */
export function getMemoryStatsDateKeyCountForTests(): number {
  return memoryStats.size;
}

/** 测试隔离观测：成本判定基准的按日键数量 */
export function getMemoryCostBasisKeyCountForTests(): number {
  return memoryCostBasis.size;
}

/** 测试隔离钩子：立即执行一次按日修剪（不等 60s cleaner；假时钟驱动的有界性测试用） */
export function pruneMemoryStatsForTests(): void {
  pruneStaleDateKeys(memoryStats, MEMORY_STATS_KEEP_DAYS);
  pruneStaleDateKeys(memoryCostBasis, MEMORY_BASIS_KEEP_DAYS);
}

/**
 * 测试专用（第 6 轮 R0）：只清护栏触发态与持久化健康，**保留**告警限频时间戳——
 * 供限频语义用例在 60s 窗口内反复驱动写路径而不重置限频器。
 */
export function resetCostFlagForTests(): void {
  memoryCostLimited = false;
  costFlagLastWritePersisted = true;
  costFlagLastUnpersistedAt = 0;
}
