/**
 * 第 9 轮 R6：REDIS_COMMAND_TIMEOUT_MS 透传为 ioredis commandTimeout（默认 0=关）。
 * TCP 已建但对端静默（黑洞）时 ioredis 默认无命令超时——get/eval 无限挂起，
 * 而限流/维护态读取都在接口整体预算定时器创建之前执行。此处验证选项透传
 * （行为本身由 ioredis 保证，不重复测其内部实现）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const ctorCalls: Array<{ url: string; opts: Record<string, unknown> }> = [];

vi.mock("ioredis", () => ({
  default: class FakeRedis {
    status = "wait";
    // biome-ignore lint: 构造参数即被测对象
    constructor(url: string, opts: Record<string, unknown>) {
      ctorCalls.push({ url, opts });
    }
    on() {}
    async connect() {
      this.status = "ready";
    }
    async quit() {}
    disconnect() {}
  },
}));

import { closeRedisForTests, getRedisClient } from "@/lib/redis";

afterEach(async () => {
  await closeRedisForTests();
  ctorCalls.length = 0;
  vi.unstubAllEnvs();
});

describe("第 9 轮 R6：Redis 命令超时选项", () => {
  it("缺省：不传 commandTimeout（现状等价——ioredis 默认无命令超时）", async () => {
    vi.stubEnv("REDIS_URL", "redis://localhost:6379/0");
    const c = await getRedisClient();
    expect(c).not.toBeNull();
    expect(ctorCalls[0]?.opts.commandTimeout).toBeUndefined();
  });

  it("配置 2500：构造参数含 commandTimeout=2500（黑洞场景命令不再无限挂起）", async () => {
    vi.stubEnv("REDIS_URL", "redis://localhost:6379/0");
    vi.stubEnv("REDIS_COMMAND_TIMEOUT_MS", "2500");
    const c = await getRedisClient();
    expect(c).not.toBeNull();
    expect(ctorCalls[0]?.opts.commandTimeout).toBe(2500);
  });

  it("非法值（负数）：回退 0 = 不传（envNonNegative 语义）", async () => {
    vi.stubEnv("REDIS_URL", "redis://localhost:6379/0");
    vi.stubEnv("REDIS_COMMAND_TIMEOUT_MS", "-5");
    const c = await getRedisClient();
    expect(c).not.toBeNull();
    expect(ctorCalls[0]?.opts.commandTimeout).toBeUndefined();
  });
});
