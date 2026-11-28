/**
 * R4.3：Redis 路径集成测试（PRD 12.3：REDIS_DB=15，套件结束 FLUSHDB）。
 * 无 REDIS_URL 时整套件自动跳过，不阻塞 npm run test：
 *   REDIS_URL=redis://localhost:6379 npm run test:redis
 * 覆盖：限流计数与 TTL、统计 HASH 写入、admin 封禁计数、命令失败降级内存。
 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Redis from "ioredis";
import { GET as adminStatsGET } from "@/app/api/admin/stats/route";
import { resetAdminGuardForTests } from "@/lib/admin";
import { acquireConcurrencySlot, getConcurrencySnapshot, resetConcurrencyForTests } from "@/lib/concurrency";
import { resetCircuit } from "@/lib/model/circuit";
import { closeRedisForTests } from "@/lib/redis";
import { checkRateLimit, resetRateLimiterForTests } from "@/lib/ratelimit";
import { recordAnalyzeStat, recordCacheHit, resetStatsForTests } from "@/lib/stats";

const REDIS_URL = process.env.REDIS_URL ?? "";

describe.skipIf(!REDIS_URL)("Redis 集成路径（db 15）", () => {
  let admin: Redis;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", REDIS_URL);
    vi.stubEnv("REDIS_DB", "15"); // PRD 12.3：测试独立 db 编号
    admin = new Redis(REDIS_URL, { db: 15 });
    await admin.flushdb();
  });

  afterAll(async () => {
    await admin.flushdb();
    await admin.quit();
    await closeRedisForTests();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    resetCircuit();
    resetRateLimiterForTests();
    resetStatsForTests();
    resetAdminGuardForTests();
  });

  it("限流计数写入 Redis 且键带 TTL", async () => {
    await admin.flushdb();
    const first = await checkRateLimit("203.0.113.5");
    expect(first.allowed).toBe(true);
    const second = await checkRateLimit("203.0.113.5");
    expect(second.allowed).toBe(true);

    const minuteKeys = await admin.keys("rl:ip:203.0.113.5:*");
    const dayKeys = await admin.keys("rl:ip:day:203.0.113.5:*");
    expect(minuteKeys.length).toBe(1);
    expect(dayKeys.length).toBe(1);
    for (const key of minuteKeys) {
      const ttl = await admin.ttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(120); // 分钟窗口 TTL 120s
      expect(Number(await admin.get(key))).toBe(2);
    }
    for (const key of dayKeys) {
      const ttl = await admin.ttl(key);
      // R3.1：日键 TTL 由 48h 缩短为 25h（86400 + 3600 跨零点缓冲），
      // 缩小伪造 XFF 的键堆积攻击面
      expect(ttl).toBeGreaterThan(86400);
      expect(ttl).toBeLessThanOrEqual(90000);
      expect(Number(await admin.get(key))).toBe(2);
    }
  });

  it("R4 滑动窗口 EVAL 路径：上一分钟计数以半权重参与判定（真实 Lua 原子执行）", async () => {
    await admin.flushdb();
    const minute = Math.floor(Date.now() / 60_000);
    const prevKey = `rl:ip:203.0.113.88:${minute - 1}`;
    await admin.set(prevKey, "5", "EX", 120); // 上一分钟已打满 5 次

    // 新分钟：加权 = 5×0.5 + 当前。第 1(3.5)、2(4.5) 放行，第 3(5.5) 拒绝
    // 固定窗口（升级前）：新分钟从 0 起算，第 3 次是放行的——本断言在旧实现下失败
    expect((await checkRateLimit("203.0.113.88")).allowed).toBe(true);
    expect((await checkRateLimit("203.0.113.88")).allowed).toBe(true);
    const third = await checkRateLimit("203.0.113.88");
    expect(third.allowed).toBe(false);
    expect(third.reason).toBe("ip_min");
    expect(Number(await admin.get(`rl:ip:203.0.113.88:${minute}`))).toBe(3);
  });

  it("stat:analyze:{yyyymmdd} HASH 字段正确写入", async () => {
    await admin.flushdb();
    const totals = await recordAnalyzeStat({ success: true, durationMs: 1200, tokens: 3400 });
    expect(totals).toEqual({ success: 1, fail: 0, totalMs: 1200, tokens: 3400 });

    const dateKey = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const data = await admin.hgetall(`stat:analyze:${dateKey}`);
    expect(data.success).toBe("1");
    expect(data.fail).toBe("0");
    expect(data.total_ms).toBe("1200");
    expect(data.tokens).toBe("3400");
    expect(await admin.ttl(`stat:analyze:${dateKey}`)).toBeGreaterThan(0);
  });

  it("admin 连续 5 次 401 → 封禁计数写入 Redis（按真实 IP 隔离），第 6 次 403", async () => {
    vi.stubEnv("ADMIN_TOKEN", "integration-admin-token-0123456789abcdef");
    try {
      // 模拟 Nginx 覆盖式回填：XFF 只含真实客户端 IP（R1：封禁必须落在真实 IP 上）
      const withRealIp = () =>
        new NextRequest("http://localhost/api/admin/stats", {
          headers: { "x-forwarded-for": "203.0.113.7" },
        });
      for (let i = 0; i < 5; i++) {
        const res = await adminStatsGET(withRealIp());
        expect(res.status).toBe(401);
      }
      const banned = await adminStatsGET(withRealIp());
      expect(banned.status).toBe(403);
      const count = await admin.get("admin:authfail:203.0.113.7:count");
      expect(Number(count)).toBe(5);
      const bannedUntil = await admin.get("admin:authfail:203.0.113.7:banned");
      expect(Number(bannedUntil)).toBeGreaterThan(Date.now());

      // 其他真实 IP 不受该封禁连坐（401 而非 403）
      const other = await adminStatsGET(
        new NextRequest("http://localhost/api/admin/stats", {
          headers: { "x-forwarded-for": "198.51.100.8", authorization: "Bearer wrong-token" },
        }),
      );
      expect(other.status).toBe(401);
    } finally {
      vi.stubEnv("ADMIN_TOKEN", "");
    }
  });

  it("无代理头时身份退化为 unknown（已知退化，应通过部署可信代理避免，非正常预期）", async () => {
    vi.stubEnv("ADMIN_TOKEN", "integration-admin-token-0123456789abcdef");
    try {
      for (let i = 0; i < 5; i++) {
        const res = await adminStatsGET(new NextRequest("http://localhost/api/admin/stats"));
        expect(res.status).toBe(401);
      }
      // 已知退化：无代理部署下所有来源共享 unknown 身份（此形态应设
      // EXPECT_TRUSTED_PROXY=false + UNKNOWN_IP_STRATEGY=permissive 并接受封禁按全局计）
      const count = await admin.get("admin:authfail:unknown:count");
      expect(Number(count)).toBe(5);
    } finally {
      vi.stubEnv("ADMIN_TOKEN", "");
    }
  });

  it("Redis 命令失败时降级内存路径（限流仍放行计数）", async () => {
    // 换到不可达端口模拟连接失败 → getRedisClient 返回 null → 内存实现
    await closeRedisForTests();
    vi.stubEnv("REDIS_URL", "redis://localhost:1/0");
    const decision = await checkRateLimit("198.51.100.9");
    expect(decision.allowed).toBe(true);
    expect(decision.retryAfterSec).toBe(0);
  });

  it("R2 并发租约 ZSET 路径：20 个并发 acquire 恰好 12 个成功（Lua 原子性），release 后归零", async () => {
    await admin.flushdb();
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("MAX_CONCURRENT_PER_IP", "12"); // 本用例只验证全局容量原子性
    try {
      const grants = await Promise.all(
        Array.from({ length: 20 }, (_, i) => acquireConcurrencySlot("203.0.113.77", `req-${i}`)),
      );
      const granted = grants.filter((g) => g !== null);
      // 非原子实现（先读后写）在并发下会超发；单脚本原子执行恰好放行 12 个
      expect(granted.length).toBe(12);
      expect((await getConcurrencySnapshot()).globalInFlight).toBe(12);
      // Redis 键形态：ZSET，member 为 requestId
      expect(await admin.zcard("cc:global")).toBe(12);
      expect(await admin.zcard("cc:ip:203.0.113.77")).toBe(12);

      await Promise.all(granted.map((g) => g!.release()));
      expect((await getConcurrencySnapshot()).globalInFlight).toBe(0);
      expect(await admin.zcard("cc:global")).toBe(0);
    } finally {
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
      vi.stubEnv("MAX_CONCURRENT_PER_IP", "");
      resetConcurrencyForTests();
    }
  });
it("第 6 轮 R6/F6：当天首个写入是 cache_hit 且再无真实调用 → stat 键仍带 TTL（修复前 HINCRBY 无 EXPIRE，留下永不过期键）", async () => {
    await admin.flushdb();
    await recordCacheHit();
    const keys = await admin.keys("stat:analyze:*");
    expect(keys.length).toBe(1);
    const ttl = await admin.ttl(keys[0]!);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30 * 86400); // PRD 4：TTL 30 天
  });
});
