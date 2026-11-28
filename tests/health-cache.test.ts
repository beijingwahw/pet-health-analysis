/**
 * R3.1 验收：/api/health 的 Redis PING 结果缓存 5s。
 * 通过 mock ioredis 统计真实 PING 次数——连续 100 次探活，PING ≤ 20（判据 #14）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as healthGET } from "@/app/api/health/route";
import { closeRedisForTests, getRedisStatus } from "@/lib/redis";

const pingState = vi.hoisted(() => ({ count: 0 }));

vi.mock("ioredis", () => ({
  default: class FakeRedis {
    status = "ready";
    on(): void {}
    async connect(): Promise<void> {
      this.status = "ready";
    }
    async ping(): Promise<string> {
      pingState.count += 1;
      return "PONG";
    }
    async get(): Promise<string | null> {
      return null; // flag:cost_limited 未设置
    }
    async quit(): Promise<void> {
      this.status = "end";
    }
  },
}));

beforeAll(() => {
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
});

afterAll(async () => {
  await closeRedisForTests();
  vi.unstubAllEnvs();
});

describe("R3.1 /api/health PING 缓存", () => {
  it("连续调用 100 次仅产生 1 次真实 PING（≤20），状态始终 up", async () => {
    pingState.count = 0;
    let lastHeaders: Headers | null = null;
    for (let i = 0; i < 100; i++) {
      const res = await healthGET();
      lastHeaders = res.headers;
    }
    expect(pingState.count).toBeLessThanOrEqual(20);
    expect(pingState.count).toBe(1);
    expect(await getRedisStatus()).toBe("up");
    expect(lastHeaders?.get("cache-control")).toBe("no-store");
  });
});
