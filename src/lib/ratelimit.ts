import type Redis from "ioredis";
import { envInt } from "./env";
import { getRedisClient } from "./redis";

/**
 * 限流（PRD 9.3）：三条规则，Redis 计数；无 Redis / 连接失败时降级为进程内内存窗口。
 * 限流判断必须位于 zod 校验之前（避免恶意大包体绕过限流消耗解析资源）。
 *
 * 加权滑动窗口（第 4 轮 R4）：分钟级规则（ip_min / global_min）采用
 * 「当前分钟计数 + 上一分钟计数 × 0.5 > 阈值」判定，消除固定窗口在整点边界的
 * 2 倍突发（旧实现第 59s 打满 5 次、第 61s 又能打满 5 次）。ip_day 保持 UTC
 * 日历窗口（「每日 N 次」的语义就是日历日）。Retry-After 维持「到下一分钟边界」
 * 的保守下界——加权计数只在分钟翻滚时下降。
 */

export type RateLimitReason = "ip_min" | "ip_day" | "global_min";

export interface RateLimitDecision {
  allowed: boolean;
  /** 被限流时建议的等待秒数（Retry-After 头） */
  retryAfterSec: number;
  reason?: RateLimitReason;
}

/** 当前分钟窗口编号（PRD 12.1：UTC 基准） */
function currentMinute(): number {
  return Math.floor(Date.now() / 60_000);
}

/** UTC yyyymmdd（PRD 12.1：避免容器 UTC 与本地时区差 8 小时） */
export function utcDateKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10).replace(/-/g, "");
}

function secondsToNextMinute(): number {
  return Math.max(1, 60 - Math.floor((Date.now() % 60_000) / 1000));
}

function secondsToNextUtcDay(): number {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

// ---------- 内存降级实现 ----------

interface Bucket {
  count: number;
  expiresAt: number;
}

const memoryBuckets = new Map<string, Bucket>();
const cleaner = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of memoryBuckets) {
    if (bucket.expiresAt <= now) memoryBuckets.delete(key);
  }
}, 60_000);
cleaner.unref?.();

function memoryIncr(key: string, ttlMs: number): number {
  const now = Date.now();
  const bucket = memoryBuckets.get(key);
  if (!bucket || bucket.expiresAt <= now) {
    memoryBuckets.set(key, { count: 1, expiresAt: now + ttlMs });
    return 1;
  }
  bucket.count += 1;
  return bucket.count;
}

/** 上一分钟桶的只读计数（不创建桶；过期视为 0） */
function memoryPrevCount(prevKey: string): number {
  const bucket = memoryBuckets.get(prevKey);
  return bucket && bucket.expiresAt > Date.now() ? bucket.count : 0;
}

/** 内存路径加权滑动窗口（与 Redis Lua 同公式）：递增当前桶 + 半权重读取上一桶 */
function memorySlidingWindow(currKey: string, prevKey: string, ttlMs: number): number {
  const curr = memoryIncr(currKey, ttlMs);
  return curr + memoryPrevCount(prevKey) * 0.5;
}

// ---------- Redis 实现 ----------

/**
 * 滑动窗口脚本：一次 EVAL 原子完成 INCR 当前键 + 首次置 TTL + 读上一键，
 * 返回 [当前计数, 上一分钟计数]，加权判定由应用侧完成（公式与内存路径一致）。
 * 原子性同时修掉旧 redisIncr 的 F3 缺陷：INCR 与 EXPIRE 两个往返之间连接中断
 * 会留下永不过期的计数键（noeviction 下只增不减）。
 */
const SLIDING_WINDOW_SCRIPT = `
local curr = redis.call('INCR', KEYS[1])
if curr == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
local prev = redis.call('GET', KEYS[2])
return {curr, tonumber(prev) or 0}
`;

/** 固定窗口脚本（ip_day 与管理端封禁计数共用）：INCR + EXPIRE 原子化 */
const FIXED_WINDOW_SCRIPT = `
local curr = redis.call('INCR', KEYS[1])
if curr == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return curr
`;

export async function redisFixedWindowIncr(
  client: Redis,
  key: string,
  ttlSec: number,
): Promise<number> {
  const result = await client.eval(FIXED_WINDOW_SCRIPT, 1, key, ttlSec);
  return Number(result);
}

async function redisSlidingWindow(
  client: Redis,
  currKey: string,
  prevKey: string,
  ttlSec: number,
): Promise<number> {
  const result = (await client.eval(SLIDING_WINDOW_SCRIPT, 2, currKey, prevKey, ttlSec)) as [
    number,
    number,
  ];
  return result[0] + result[1] * 0.5;
}

// ---------- 入口 ----------

/**
 * 身份不可分辨（ip === "unknown"）时的单 IP 规则策略（R1/P0-2）：
 * - strict（默认）：维持共享一个匿名桶——配合 logger 的 error 告警，让配置错误立刻暴露
 * - permissive：跳过 ip_min / ip_day 两条单 IP 规则，仅受 global_min 约束，
 *   用于「确实无法获得客户端 IP」的刻意匿名部署（全局限流是此时唯一有效防线）
 * 第 5 轮 R2 起导出共用：并发上限模块（concurrency.ts）对 unknown 身份沿用同一策略，
 * 两道防线对同一身份的语义必须一致，不得各自另判
 */
export function skipPerIpRules(ip: string): boolean {
  return ip === "unknown" && process.env.UNKNOWN_IP_STRATEGY === "permissive";
}

export async function checkRateLimit(ip: string): Promise<RateLimitDecision> {
  const perIpMin = envInt("RATE_LIMIT_PER_IP_MIN", 5);
  const perIpDay = envInt("RATE_LIMIT_PER_IP_DAY", 50);
  const globalMin = envInt("RATE_LIMIT_GLOBAL_MIN", 60);

  const minute = currentMinute();
  const day = utcDateKey();
  const ipMinKey = `rl:ip:${ip}:${minute}`;
  const ipDayKey = `rl:ip:day:${ip}:${day}`;
  const globalKey = `rl:global:${minute}`;
  const skipPerIp = skipPerIpRules(ip);
  // UTC 日键次日即无用，25h（1 天 + 1h 跨零点缓冲）即可；原 48h 会把
  // 伪造 XFF 的键堆积攻击面放大近一倍（R3.1）
  const dayTtlSec = 86_400 + 3_600;

  const client = await getRedisClient();
  if (client) {
    try {
      if (!skipPerIp && (await redisSlidingWindow(client, ipMinKey, `rl:ip:${ip}:${minute - 1}`, 120)) > perIpMin) {
        return { allowed: false, retryAfterSec: secondsToNextMinute(), reason: "ip_min" };
      }
      if (!skipPerIp && (await redisFixedWindowIncr(client, ipDayKey, dayTtlSec)) > perIpDay) {
        return { allowed: false, retryAfterSec: secondsToNextUtcDay(), reason: "ip_day" };
      }
      // global_min 永远生效：它是最后的成本防线，不得因身份不明而跳过
      if ((await redisSlidingWindow(client, globalKey, `rl:global:${minute - 1}`, 120)) > globalMin) {
        return { allowed: false, retryAfterSec: secondsToNextMinute(), reason: "global_min" };
      }
      return { allowed: true, retryAfterSec: 0 };
    } catch {
      // Redis 命令失败 → 落入内存降级
    }
  }

  if (!skipPerIp) {
    if (memorySlidingWindow(ipMinKey, `rl:ip:${ip}:${minute - 1}`, 120_000) > perIpMin) {
      return { allowed: false, retryAfterSec: secondsToNextMinute(), reason: "ip_min" };
    }
    if (memoryIncr(ipDayKey, dayTtlSec * 1000) > perIpDay) {
      return { allowed: false, retryAfterSec: secondsToNextUtcDay(), reason: "ip_day" };
    }
  }
  if (memorySlidingWindow(globalKey, `rl:global:${minute - 1}`, 120_000) > globalMin) {
    return { allowed: false, retryAfterSec: secondsToNextMinute(), reason: "global_min" };
  }
  return { allowed: true, retryAfterSec: 0 };
}

/** 测试隔离钩子：清空内存窗口计数 */
export function resetRateLimiterForTests(): void {
  memoryBuckets.clear();
}
