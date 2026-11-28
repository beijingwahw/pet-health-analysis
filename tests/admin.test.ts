/** T9（PRD 13.1）：/api/admin/stats 无 Token → 401 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/admin/stats/route";
import { resetAdminGuardForTests } from "@/lib/admin";

// 第 9 轮 R3/F4：捕获对共享存储的访问——有效令牌的热路径必须零 Redis
vi.mock("@/lib/redis", () => ({
  getRedisClient: vi.fn(async () => null),
}));
import { getRedisClient } from "@/lib/redis";

const VALID_TOKEN = "test-admin-token-0123456789abcdef0123456789";

beforeAll(() => {
  vi.stubEnv("REDIS_URL", "");
  vi.stubEnv("ADMIN_TOKEN", VALID_TOKEN);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

function statsReq(headers?: Record<string, string>): NextRequest {
  return new NextRequest("http://localhost/api/admin/stats", { headers });
}

describe("T9 管理端点鉴权", () => {
  it("无 Token 返回 401", async () => {
    resetAdminGuardForTests();
    const res = await GET(statsReq());
    expect(res.status).toBe(401);
  });

  it("错误 Token 返回 401", async () => {
    resetAdminGuardForTests();
    const res = await GET(statsReq({ authorization: "Bearer wrong-token" }));
    expect(res.status).toBe(401);
  });

  it("正确 Token 返回 200 与统计数据", async () => {
    resetAdminGuardForTests();
    const res = await GET(statsReq({ authorization: `Bearer ${VALID_TOKEN}` }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { code: number; data?: { daily?: unknown[] } };
    expect(body.code).toBe(0);
    expect(Array.isArray(body.data?.daily)).toBe(true);
  });
});

describe("第 9 轮 R3/F4：鉴权热路径本地化", () => {
  // 直接对 guardAdmin 单元断言（经路由的话 getRecentStats/getConcurrencySnapshot
  // 的合法 Redis 访问会混入计数，无法归因）
  it("有效令牌零共享存储访问（核心——修复前 getFailState 每次成功鉴权都调 getRedisClient）", async () => {
    resetAdminGuardForTests();
    vi.mocked(getRedisClient).mockClear();
    const { guardAdmin } = await import("@/lib/admin");
    const denied = await guardAdmin(statsReq({ authorization: `Bearer ${VALID_TOKEN}` }));
    expect(denied).toBeNull();
    expect(getRedisClient).not.toHaveBeenCalled();
  });

  it("无效令牌：封禁检查与失败记账仍走共享存储查询（失败路径语义不变）", async () => {
    resetAdminGuardForTests();
    vi.mocked(getRedisClient).mockClear();
    const { guardAdmin } = await import("@/lib/admin");
    const denied = await guardAdmin(statsReq({ authorization: "Bearer wrong" }));
    expect(denied?.status).toBe(401);
    expect(getRedisClient).toHaveBeenCalled(); // 失败路径照旧查封禁状态 + 记账
  });

  it("语义变更：封禁条目存在 + 有效令牌 → 放行（封拦只针对暴力破解者）", async () => {
    resetAdminGuardForTests();
    // 预置封禁：5 次无效尝试（REDIS_URL 为空 → 内存路径记账并封禁）
    for (let i = 0; i < 5; i++) {
      const r = await GET(statsReq({ authorization: "Bearer wrong-token" }));
      expect(r.status).toBe(401);
    }
    // 第 6 次无效尝试被 403 拦（不再空转记账）
    const banned = await GET(statsReq({ authorization: "Bearer wrong-token" }));
    expect(banned.status).toBe(403);
    // 同 IP 的有效令牌恒放行（修复前此处 403）
    const ok = await GET(statsReq({ authorization: `Bearer ${VALID_TOKEN}` }));
    expect(ok.status).toBe(200);
  });

  it("无效令牌的失败记账语义不变：5 次失败 → 第 6 次 403（内存路径）", async () => {
    resetAdminGuardForTests();
    for (let i = 0; i < 5; i++) {
      const r = await GET(statsReq({ authorization: "Bearer nope" }));
      expect(r.status).toBe(401);
    }
    const sixth = await GET(statsReq({ authorization: "Bearer nope" }));
    expect(sixth.status).toBe(403);
  });
});
