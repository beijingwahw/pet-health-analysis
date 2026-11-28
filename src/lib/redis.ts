import Redis from "ioredis";
import { envBoundedInt, envNonNegative } from "./env";
import { logEvent } from "./logger";

/**
 * Redis 共享客户端（PRD 2.1：可选组件）。
 * REDIS_URL 为空 → 全程内存降级（health 报 disabled）；
 * 连接失败 → 降级内存并每 60s 重试一次（health 报 down）。
 */

export type RedisStatus = "up" | "down" | "disabled";

const RETRY_AFTER_DOWN_MS = 60_000;

let client: Redis | null = null;
let status: RedisStatus = "disabled";
let downAt = 0;
let warnedOnce = false;

/** 返回可用客户端；不可用返回 null（调用方自行降级为内存实现） */
export async function getRedisClient(): Promise<Redis | null> {
  const url = process.env.REDIS_URL;
  if (!url) {
    status = "disabled";
    return null;
  }
  if (status === "down") {
    if (Date.now() - downAt < RETRY_AFTER_DOWN_MS) return null;
    status = "disabled"; // 允许重试连接
  }

  try {
    if (!client) {
      // 命令超时预算（第 9 轮 R6，REDIS_COMMAND_TIMEOUT_MS 默认 0=关）：ioredis 默认
      // 无命令超时——TCP 已建但对端静默（黑洞）时 get/eval 无限挂起，而限流与维护态
      // 读取都在接口整体预算定时器创建之前执行，请求会无限期滞留。开启后超时命令
      // 抛错 → 既有 catch 走内存降级 / fail-closed，语义不变
      const commandTimeoutMs = envNonNegative("REDIS_COMMAND_TIMEOUT_MS", 0);
      client = new Redis(url, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        db: envBoundedInt("REDIS_DB", 0, 0, 15),
        ...(commandTimeoutMs > 0 ? { commandTimeout: commandTimeoutMs } : {}),
      });
      client.on("error", () => {
        // 挂断 error 事件防止进程崩溃，同时标记降级。
        // 无条件标记 down：连接建立初期的 error 可能先于 status="up" 触发，
        // 若只在 status==="up" 时标记，该窗口内的故障永远不会被 getRedisStatus() 发现
        //（R5.5/P2-11 状态机竞态；日志刷屏由 warnedOnce 防护）
        status = "down";
        downAt = Date.now();
      });
    }
    if (client.status !== "ready" && client.status !== "connecting" && client.status !== "connect") {
      await client.connect();
    }
    status = "up";
    return client;
  } catch {
    status = "down";
    downAt = Date.now();
    // 已终止/已关闭的实例不可复用（再 connect 会抛 already closing），置空待下次重建
    if (client && (client.status === "end" || client.status === "close")) client = null;
    if (!warnedOnce) {
      logEvent("warn", "redis", { msg: "redis unavailable, degrade to in-memory mode" });
      warnedOnce = true;
    }
    return null;
  }
}

/** PING 结果缓存 5s（R3.1）：首页/Docker/监控三类调用方共享，压住 health 端点的 Redis 往返放大面 */
const STATUS_CACHE_MS = 5_000;
let statusCache: { at: number; value: RedisStatus } | null = null;

/** 供 /api/health 上报（PRD 8.2）；结果缓存 5s，对 30s/60s 级探活无时效影响 */
export async function getRedisStatus(): Promise<RedisStatus> {
  if (!process.env.REDIS_URL) return "disabled";
  if (statusCache && Date.now() - statusCache.at < STATUS_CACHE_MS) return statusCache.value;
  const c = await getRedisClient();
  let value: RedisStatus;
  if (!c) {
    value = "down";
  } else {
    try {
      value = (await c.ping()) === "PONG" ? "up" : "down";
    } catch {
      value = "down";
    }
  }
  statusCache = { at: Date.now(), value };
  return value;
}

/** 测试隔离钩子（PRD 12.3） */
export async function closeRedisForTests(): Promise<void> {
  if (client) {
    await client.quit().catch(() => client?.disconnect());
    client = null;
  }
  status = "disabled";
  downAt = 0;
  warnedOnce = false;
  statusCache = null;
}
