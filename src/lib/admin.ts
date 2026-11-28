import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getClientIp, logEvent, maskIp } from "./logger";
import { redisFixedWindowIncr } from "./ratelimit";
import { getRedisClient } from "./redis";

/**
 * /api/admin/* 鉴权守卫（PRD 8.3 / 10.2）：
 * - Bearer Token 比对（常数时间）
 * - 连续 5 次 401 → 该 IP 封禁 10 分钟（Redis 计数，无 Redis 时内存计数）
 * - ADMIN_TOKEN 长度 < 32 时写 error 告警日志（不阻止启动）
 * 所有 /api/admin/* 路由必须先调用本守卫。
 */

const BAN_THRESHOLD = 5;
const BAN_TTL_SEC = 600;
const FAIL_TTL_SEC = 600;

interface AuthFailEntry {
  count: number;
  bannedUntil: number;
  /** 最近一次失败时间：过期条目的清理判据（R5.5/P2-5） */
  lastFailAt: number;
}

const memoryAuthFails = new Map<string, AuthFailEntry>();

// 定期清理过期条目：无 Redis 部署下，每个试过错误 Token 的 IP 都会留下记录，
// 若只依赖「访问时顺带清理」，count ≥1 的条目永远不会被删 → 长期运行内存泄漏
//（与 ratelimit.ts 的内存桶清理同一模式；unref 不阻止进程退出）
const memoryCleaner = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of memoryAuthFails) {
    if (entry.bannedUntil <= now && now - entry.lastFailAt > FAIL_TTL_SEC * 1000) {
      memoryAuthFails.delete(key);
    }
  }
}, 60_000);
memoryCleaner.unref?.();

async function getFailState(key: string): Promise<AuthFailEntry> {
  const client = await getRedisClient();
  if (client) {
    try {
      const [count, bannedUntil] = await client
        .multi()
        .get(`admin:authfail:${key}:count`)
        .get(`admin:authfail:${key}:banned`)
        .exec()
        .then((results) => [
          Number(results?.[0]?.[1] ?? 0),
          Number(results?.[1]?.[1] ?? 0),
        ]);
      return { count, bannedUntil, lastFailAt: 0 };
    } catch {
      // 落入内存降级
    }
  }
  return memoryAuthFails.get(key) ?? { count: 0, bannedUntil: 0, lastFailAt: 0 };
}

async function recordAuthFail(ip: string, key: string): Promise<number> {
  const client = await getRedisClient();
  if (client) {
    try {
      const redisKey = `admin:authfail:${key}:count`;
      // 原子化 INCR+EXPIRE（第 4 轮 R4/F3）：两命令往返间隙连接中断会留下永不过期的键
      const count = await redisFixedWindowIncr(client, redisKey, FAIL_TTL_SEC);
      if (count >= BAN_THRESHOLD) {
        const banKey = `admin:authfail:${key}:banned`;
        const until = Date.now() + BAN_TTL_SEC * 1000;
        await client.set(banKey, String(until), "EX", BAN_TTL_SEC);
        logEvent("error", "/api/admin", { ip: maskIp(ip), msg: "ip banned for 10min after 5 auth failures" });
      }
      return count;
    } catch {
      // 落入内存降级
    }
  }
  const entry = memoryAuthFails.get(key) ?? { count: 0, bannedUntil: 0, lastFailAt: 0 };
  entry.count += 1;
  entry.lastFailAt = Date.now();
  if (entry.count >= BAN_THRESHOLD && entry.bannedUntil <= Date.now()) {
    entry.bannedUntil = Date.now() + BAN_TTL_SEC * 1000;
    logEvent("error", "/api/admin", { ip: maskIp(ip), msg: "ip banned for 10min after 5 auth failures" });
  }
  memoryAuthFails.set(key, entry);
  return entry.count;
}

// clearAuthFails 已随第 9 轮 R3 移除：成功路径不再触碰共享存储，失败计数靠
// 既有 TTL 自愈（Redis count 键 600s 窗口 / 内存条目 lastFailAt 清理器）；
// 封禁只拦截无效令牌的持续尝试（401 路径），有效令牌恒放行

function tokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 校验通过返回 null；未通过返回应直接返回给客户端的 401/403 响应 */
export async function guardAdmin(req: NextRequest): Promise<NextResponse | null> {
  const ip = getClientIp(req.headers);
  const key = ip;

  // 鉴权热路径本地化（第 9 轮 R3/F4）：token 常数时间比对先行，通过即放行——
  // 零 Redis 往返。此前 getFailState（Redis multi GET×2）先于 token 比对执行：
  // 每次成功鉴权（metrics 15s 抓取、admin 轮询）都为冷数据（封禁状态）付一趟
  // 共享存储往返；且 /api/metrics 无业务限流（健康端点的既定设计），未授权洪水
  // 每请求 1 读 + 1 写直达 Redis——鉴权层成了共享存储的写放大器。
  // Redis 只服务失败路径（封禁检查 + 失败计数）。
  // 语义变更（PRD v2.7 10.2）：持有效令牌的请求不再被 IP 封禁拦截——封禁防的是
  // 暴力破解，持有有效令牌者不是暴力破解者。
  const expected = process.env.ADMIN_TOKEN ?? "";
  const provided = req.headers.get("authorization") ?? "";
  if (expected && tokenEquals(provided, `Bearer ${expected}`)) {
    if (expected.length < 32) {
      logEvent("error", "/api/admin", { msg: "ADMIN_TOKEN shorter than 32 chars, please rotate" });
    }
    return null;
  }

  const state = await getFailState(key);
  if (state.bannedUntil > Date.now()) {
    logEvent("warn", "/api/admin", { ip: maskIp(ip), msg: "admin access while banned" });
    return NextResponse.json({ message: "unauthorized" }, { status: 403 });
  }

  await recordAuthFail(ip, key);
  return NextResponse.json({ message: "unauthorized" }, { status: 401 });
}

/** 测试隔离钩子 */
export function resetAdminGuardForTests(): void {
  memoryAuthFails.clear();
}
