import { createHash } from "node:crypto";
import { envNonNegative, envNumber } from "./env";
import { registerDrainHook } from "./lifecycle";
import { loadSystemPrompt } from "./prompt";
import { getRedisClient } from "./redis";
import type { PetAnalysisResult } from "./types";

/**
 * 内容寻址结果缓存（第 5 轮 R1）。
 * 同一张照片（字节级相同）在同一模型配置下重复提交 → 直接返回缓存结果，
 * 0 次模型调用、0 成本。服务三条真实路径：用户手滑重试、50201 后前端重试、同图多设备重复上传。
 *
 * 对标「语义缓存」的确定性子集：键 = 图片内容 SHA-256 + 配置指纹，不做向量近似——
 * 命中即字节级同图，结果语义必然等价。
 *
 * 红线（ZCODE 第 5 轮新增）：
 * - best-effort：任何 Redis 故障一律降级为未命中，禁止阻塞或改变主链路成败
 * - 缓存命中不计入模型调用、attempts、success/fail 与成本口径，单独计 cache_hit
 * - 缓存键与缓存值均不含图片字节与 base64（值仅为结果 JSON）
 * - 限流前置于缓存：缓存不是绕过限率的旁路（route.ts 集成顺序保证）
 * - 绝对死线（第 6 轮 R3/F3）：条目携带首次写入时刻计算的 expiresAt，跨实例写透
 *   不续期——留存上限 = 写入时刻 + TTL，/privacy 承诺的「最多 1 小时」由此兑现
 *
 * 失效条件（全部自动，无需手动清缓存）：换模型 / 改提示词 / 调温度或 max_tokens /
 * 切 JSON Mode → 命名空间变化；TTL 到期；RESULT_CACHE_TTL_SEC=0 完全关闭。
 * 维护模式与成本熔断期间缓存同样不服务（运维明确要求入口全关时，免费路径同样关门）。
 */

export interface CachedResult {
  result: PetAnalysisResult;
  /** 实际服务该结果的供应商模型名（仅日志与排障用） */
  model: string;
}

export const DEFAULT_RESULT_CACHE_TTL_SEC = 3600;
/** 内存路径容量上限：FIFO 淘汰最旧条目（防长期运行内存无界增长） */
const MEMORY_CACHE_MAX_ENTRIES = 200;
/** 键版本前缀：未来缓存结构变化时递增，旧键自然过期。
 *  v2（第 6 轮 R3/F3）：缓存值携带绝对死线 expiresAt——写透内存不再重算 TTL，
 *  Redis 与内存共享同一 deadline；v1 值无该字段，按未命中处理并自然过期。 */
const KEY_VERSION = "v2";

/**
 * 缓存条目（含绝对死线，第 6 轮 R3/F3）：内存与 Redis 共享同一 deadline，写透不续期。
 * 此前写透内存用「当前时刻 + 完整 TTL」，每次跨实例加载都把死线推后一个完整 TTL，
 * 实测留存可达 2×TTL（121 分钟）——违反 /privacy 对外承诺的「最多 1 小时」。
 * expiresAt 是内部字段，永不进入 API 响应（lookup 返回前剥离）。
 */
interface CacheEntry extends CachedResult {
  /** 绝对过期时刻（毫秒时间戳），由首次写入时一次性计算 */
  expiresAt: number;
}

const memoryCache = new Map<string, CacheEntry>();

const cleaner = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of memoryCache) {
    if (entry.expiresAt <= now) memoryCache.delete(key);
  }
}, 60_000);
cleaner.unref?.();

/** TTL（秒）：RESULT_CACHE_TTL_SEC，默认 3600；显式 0 = 完全关闭（读写双双旁路） */
export function resultCacheTtlSec(): number {
  return envNonNegative("RESULT_CACHE_TTL_SEC", DEFAULT_RESULT_CACHE_TTL_SEC);
}

export function isResultCacheEnabled(): boolean {
  return resultCacheTtlSec() > 0;
}

/**
 * 配置指纹：提示词全文 + 主/备模型名 + 采样参数 + JSON Mode。
 * 任一变化 → 命名空间变化 → 全部旧条目自然失效。
 */
export async function buildCacheNamespace(): Promise<string> {
  const prompt = await loadSystemPrompt();
  const fingerprint = [
    prompt,
    process.env.MODEL_NAME ?? "",
    process.env.MODEL_FAILOVER_NAME ?? "",
    process.env.MODEL_TEMPERATURE ?? "",
    process.env.MODEL_MAX_TOKENS ?? "",
    process.env.MODEL_JSON_MODE ?? "",
  ].join("\0");
  return createHash("sha256").update(fingerprint).digest("hex").slice(0, 16);
}

/** 图片内容指纹（64 位十六进制；键只取前 32 位，防超长键） */
export function hashImageBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function resultCacheKey(namespace: string, imageSha256: string): string {
  return `cache:${KEY_VERSION}:${namespace}:${imageSha256.slice(0, 32)}`;
}

/** 极简完整性守卫：缓存值由本模块写入，此处只防 JSON 损坏，不做完整 Schema 校验。
 *  v2 起必须有数字型 expiresAt（第 6 轮 R3）——v1 存量值无此字段，按未命中处理 */
function parseCached(raw: string): CacheEntry | null {
  try {
    const parsed = JSON.parse(raw) as CacheEntry;
    if (parsed && typeof parsed === "object" && typeof parsed.model === "string" && parsed.result &&
        typeof parsed.result === "object" && typeof parsed.result.species === "string" &&
        typeof parsed.expiresAt === "number") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/** 查缓存：未启用 / 未命中 / Redis 故障 → null（调用方照常走模型链路） */
export async function lookupCachedResult(key: string): Promise<CachedResult | null> {
  if (!isResultCacheEnabled()) return null;
  const now = Date.now();
  const mem = memoryCache.get(key);
  if (mem) {
    if (mem.expiresAt > now) return { result: mem.result, model: mem.model }; // 剥离内部字段
    memoryCache.delete(key);
  }
  const client = await getRedisClient();
  if (client) {
    try {
      const raw = await client.get(key);
      if (raw === null) return null;
      const entry = parseCached(raw);
      if (!entry) return null;
      // 值内死线为准（第 6 轮 R3/F3）：Redis 侧 TTL 与值内死线因时钟漂移不一致的
      // 极端情形，以先到者为准——宁可提前 MISS，不可超出对外承诺的留存上限
      if (entry.expiresAt <= now) return null;
      // 写透内存：下次同图在本实例直接命中，省一趟 Redis 往返。
      // 死线沿用条目自带的 expiresAt（首次写入时刻 + TTL），不按加载时刻重算；
      // 写入走 rememberEntry——容量上限覆盖写透路径（第 7 轮 R1/F2）
      rememberEntry(key, entry);
      return { result: entry.result, model: entry.model };
    } catch {
      // best-effort：Redis 故障 = 未命中
    }
  }
  return null;
}

/**
 * memoryCache 的唯一写入入口（第 7 轮 R1/F2）：store 与 lookup 写透共用同一 FIFO
 * 容量上限。旧实现只有 store 路径执行淘汰，Redis 命中写透绕过上限——多实例下实例 B
 * 会把其他实例算过的全部条目写透进内存（实测 300 条 lookup 后首条仍驻留）。
 * 容量上限是不变量，必须覆盖全部写入点（由 tests/structure-guards 守卫：本 Map 的
 * set 调用只允许出现在本函数体内）。
 */
function rememberEntry(key: string, entry: CacheEntry): void {
  memoryCache.set(key, entry);
  if (memoryCache.size > MEMORY_CACHE_MAX_ENTRIES) {
    // Map 保持插入序：淘汰最旧条目（命中不续期，容量有界即达标）
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
}

/** 写缓存：只写 code-0 结果；任何故障静默降级（noeviction 写满是预期场景） */
export function storeCachedResult(key: string, value: CachedResult): Promise<void> {
  if (!isResultCacheEnabled()) return Promise.resolve(); // 关闭：早退零登记（等价现状）
  // 进入即登记在途写（第 11 轮 R2/F3）：调用方（route.ts / coalesceCompute 闭包）以
  // void fire-and-forget——排水以 inFlight 归零为准时写可能尚未落地，process.exit 会
  // 把停机窗口内成功结果的缓存写截断（该图在 TTL 窗口内的下一次提交重新烧一遍模型
  // 调用）。第 10 轮 R2 立的红线是「冲刷覆盖全部 fire-and-forget 副作用」，兑现时
  // 登记表只收编了 stats 的两个入口——本函数是全仓第三处，红线字面「全部」不留豁免
  return trackCacheWrite(storeCachedResultInner(key, value));
}

async function storeCachedResultInner(key: string, value: CachedResult): Promise<void> {
  const ttlSec = resultCacheTtlSec();
  // 绝对死线只计算一次（第 6 轮 R3/F3）：内存与 Redis 两侧共享，写透不续期
  const entry: CacheEntry = { ...value, expiresAt: Date.now() + ttlSec * 1000 };
  rememberEntry(key, entry);
  const client = await getRedisClient();
  if (!client) return;
  try {
    // 不用 NX：并发同图请求都算过了，后写覆盖无害（规模下不做 dogpile 锁）
    await client.set(key, JSON.stringify(entry), "EX", ttlSec);
  } catch {
    // best-effort：写失败不影响已成功的分析
  }
}

// ---------- 在途缓存写登记表（第 11 轮 R2/F3：排水退出前冲刷） ----------

/** 与 stats.pendingAccountingWrites / concurrency.pendingReleases 同构：进入即登记、落定即摘除 */
const pendingCacheWrites = new Set<Promise<unknown>>();

function trackCacheWrite<T>(p: Promise<T>): Promise<T> {
  const wrapped = p.catch(() => undefined); // 吞掉拒绝态：登记表只关心「是否落地」
  pendingCacheWrites.add(wrapped);
  void wrapped.then(() => pendingCacheWrites.delete(wrapped));
  return p;
}

/**
 * 等待全部在途缓存写落地（优雅停机排水用，第 11 轮 R2/F3）。
 * 与 flushPendingReleases / flushAccountingWrites 同语义：必须带超时（Redis 不可达时
 * 不得让排水卡死到被 SIGKILL），返回未完成的写数（>0 记 warn；缓存写丢失的最终
 * 兜底 = 下一次同图提交重新计算，只有成本没有账目失真）。
 */
export async function flushPendingCacheWrites(timeoutMs: number): Promise<number> {
  if (pendingCacheWrites.size === 0) return 0;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.allSettled([...pendingCacheWrites]), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return pendingCacheWrites.size;
}

// 依赖倒置（见 lifecycle.ts registerDrainHook 注释）：冲刷预算复用
// RELEASE_FLUSH_TIMEOUT_MS（「排水退出前异步副作用冲刷预算」的语义已泛化，零新增变量）
registerDrainHook(() => flushPendingCacheWrites(envNumber("RELEASE_FLUSH_TIMEOUT_MS", 2_000)));

// ---------- 同图在途请求合并（第 7 轮 R2，对标 Go singleflight / Nginx proxy_cache_lock） ----------

/**
 * 设计决策：
 * - 语义等价于缓存的「时间维度闭合」：缓存启用时，第二个同图请求本就可能命中第一个
 *   的结果；合并只是把这条语义从「写完之后」提前到「写入途中」。缓存关闭时不存在
 *   这条语义，因此不合并（RESULT_CACHE_TTL_SEC=0 时 route 整段旁路，本函数不可达）
 * - 跟随者的并发槽照常占用：等待也是资源占用（内存驻留不变），准入控制的真实性优先
 * - 失败不缓存、但共享：leader 的模型调用失败时，跟随者收到同一个错误对象（各自走
 *   route 的既有错误响应路径）；登记表在 finally 清理，无负缓存，下一个请求正常重试
 *   ——等价于「用户自己点重试」的既有语义
 * - 跟随者不因自身客户端断开而取消 leader：leader 由它自己的 55s 预算与信号管理；
 *   跟随者的响应无人接收只是浪费一次序列化，不产生额外模型调用
 * - 登记表天然有界：条目数 ≤ 在途分析请求数（受并发上限约束），无需独立上限，
 *   亦无需 cleaner（leader 成败皆清，finally 保证）
 */
const inflightComputes = new Map<string, Promise<unknown>>();

/** 测试隔离观测：在途计算登记数 */
export function getInflightComputeCountForTests(): number {
  return inflightComputes.size;
}

/**
 * 参与或发起一次同图计算（仅缓存启用时由 route 调用）：
 * 已有在途计算 → 等待其结果（coalesced=true，本请求 0 次模型调用）；
 * 无 → 执行 compute 并登记，完成后清理（成败皆清，禁止负缓存）。
 * compute 内部负责成功路径的 storeCachedResult——跟随者与 leader 共享同一结果与
 * 同一份缓存写入；失败记账也由 leader 在 compute 闭包内独占完成（跟随者零成本）。
 */
export async function coalesceCompute<T>(
  key: string,
  compute: () => Promise<T>,
): Promise<{ value: T; coalesced: boolean }> {
  const existing = inflightComputes.get(key);
  if (existing) {
    // 登记表按键存异构 Promise：同一 cacheKey 的 compute 签名必然一致，断言安全
    return { value: (await existing) as T, coalesced: true };
  }
  const p = compute();
  inflightComputes.set(key, p);
  try {
    return { value: await p, coalesced: false };
  } finally {
    inflightComputes.delete(key);
  }
}

/** 测试隔离钩子（PRD 12.3：模块级单例） */
export function resetResultCacheForTests(): void {
  memoryCache.clear();
  inflightComputes.clear();
  pendingCacheWrites.clear();
}

/** 测试隔离观测：在途（未落地）缓存写的登记数（第 11 轮 R2） */
export function getPendingCacheWriteCountForTests(): number {
  return pendingCacheWrites.size;
}

/** 测试隔离观测：窥视内存条目的绝对死线（只读，供「写透不续期」断言；不含剥离逻辑） */
export function peekCacheEntryForTests(key: string): { expiresAt: number } | null {
  const entry = memoryCache.get(key);
  return entry ? { expiresAt: entry.expiresAt } : null;
}
