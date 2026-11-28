/**
 * R5.5/P2-11 验收测试：redis.ts 的 error 回调必须把故障标记为 down。
 * 此前条件是 if (status === "up")——error 事件先于 status="up" 触发（连接建立
 * 窗口期内）时故障不会被标记，Redis 抖动期间 health 状态跳变不定。
 * 回调现已无条件设 down + downAt；若 connect() 随后成功 resolve，status="up"
 * 会覆盖它（此时实例确已就绪，属正确行为）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeRedisForTests, getRedisClient, getRedisStatus } from "@/lib/redis";

const handlers = vi.hoisted(() => ({ error: null as null | (() => void) }));

vi.mock("ioredis", () => ({
  default: class FakeRedis {
    status = "wait";
    on(event: string, handler: () => void): void {
      if (event === "error") handlers.error = handler;
    }
    async connect(): Promise<void> {
      this.status = "ready";
    }
    async ping(): Promise<string> {
      return "PONG";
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

describe("R5.5 error 回调无条件标记 down", () => {
  it("连接成功后的 error 事件 → down，且 60s 退避窗口内不再尝试 PING", async () => {
    vi.useFakeTimers();
    try {
      const client = await getRedisClient();
      expect(client).not.toBeNull();
      expect(await getRedisStatus()).toBe("up");

      handlers.error?.(); // 连接建立后的故障事件（status=up）
      vi.advanceTimersByTime(6_000); // 跨过 getRedisStatus 的 5s 结果缓存
      expect(await getRedisStatus()).toBe("down"); // 不被 PONG 掩盖

      // down 后 60s 内 getRedisClient 直接返回 null（退避窗口），不再发起连接
      expect(await getRedisClient()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
