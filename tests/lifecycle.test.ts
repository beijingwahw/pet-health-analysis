/**
 * 第 4 轮 R3：优雅停机与在途请求排水验收测试。
 * - draining 中：/api/ready 503（reasons 含 draining）、/api/health 仍 200（liveness 不变）、
 *   POST /api/analyze 50301/DRAINING（不发起模型调用）
 * - 在途请求不受排水影响：完整走完并归还计数
 * - 测试环境导入模块不注册 SIGTERM/SIGINT 处理器（防测试进程被劫持退出）
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as GET_READY } from "@/app/api/ready/route";
import { GET as GET_HEALTH } from "@/app/api/health/route";
import { POST } from "@/app/api/analyze/route";
import {
  beginAnalyze,
  beginDrainForTests,
  endAnalyze,
  flushDrainHooks,
  runDrainPhase,
  getDrainState,
  registerDrainHook,
  resetLifecycleForTests,
} from "@/lib/lifecycle";
import { resetCircuit } from "@/lib/model/circuit";
import { setRetryBackoffForTests } from "@/lib/model";
import { createProviderFromEnv } from "@/lib/model/provider";
import { acquireConcurrencySlot, flushPendingReleases } from "@/lib/concurrency";
import { resetRateLimiterForTests, utcDateKey } from "@/lib/ratelimit";
import { flushAccountingWrites, recordAnalyzeAndCheckCost, resetStatsForTests } from "@/lib/stats";
import {
  flushPendingCacheWrites,
  getPendingCacheWriteCountForTests,
  resetResultCacheForTests,
  storeCachedResult,
  type CachedResult,
} from "@/lib/cache";
import { ProviderError } from "@/lib/model/provider";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

// 第 10 轮 R2：finally 顺序断言需要 spy endAnalyze 与 recordAnalyzeAndCheckCost 的
// 调用顺序——partial mock 包裹原实现，行为零变化（vi.fn 只是记录调用）
vi.mock("@/lib/lifecycle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/lifecycle")>();
  const origEndAnalyze = actual.endAnalyze;
  return {
    ...actual,
    endAnalyze: vi.fn((...args: Parameters<typeof origEndAnalyze>) => origEndAnalyze(...args)),
  };
});
vi.mock("@/lib/stats", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stats")>();
  const origRecord = actual.recordAnalyzeAndCheckCost;
  return {
    ...actual,
    recordAnalyzeAndCheckCost: vi.fn(
      (...args: Parameters<typeof origRecord>) => origRecord(...args),
    ),
  };
});

// Redis 伪客户端切换用（第 6 轮 R2 冲刷测试）：默认 null 与既有用例的内存路径一致
vi.mock("@/lib/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/redis")>();
  return { ...actual, getRedisClient: vi.fn() };
});
import { getRedisClient } from "@/lib/redis";

const jpegBuffer = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(1024, 0x7f),
]);

const validModelOutput = {
  species: "dog",
  breed: { name: "金毛寻回犬", confidence: "high" },
  summary: "一只健康的成年犬。",
};

const mockProvider = {
  name: "mock-model",
  analyzeImage: vi.fn(),
};

function jsonRequest(): NextRequest {
  return new NextRequest("http://localhost/api/analyze", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
    body: JSON.stringify({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    }),
  });
}

async function postAnalyze(): Promise<{ status: number; code: number; reason?: string }> {
  const res = await POST(jsonRequest());
  return (await res.json()) as { status: number; code: number; reason?: string };
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", "");
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0"); // 第 5 轮 R1：既有用例不感知内容寻址缓存
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
  vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
  vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
  setRetryBackoffForTests([0, 0]);
});

beforeEach(() => {
  resetLifecycleForTests();
  resetCircuit();
  resetRateLimiterForTests();
  resetStatsForTests();
});

afterEach(() => {
  mockProvider.analyzeImage.mockReset();
});

afterAll(() => {
  vi.unstubAllEnvs();
  setRetryBackoffForTests([1000, 3000]);
  resetLifecycleForTests();
});

describe("R3 排水中：三个端点的联动行为", () => {
  it("POST /api/analyze → 50301/DRAINING 且不发起模型调用", async () => {
    beginDrainForTests();
    mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });

    const res = await POST(jsonRequest());
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code: number; message: string; requestId: string };
    expect(body.code).toBe(50301);
    expect(body.message).toBe("当前分析服务繁忙，请稍后再试");
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
  });

  it("/api/ready → 503 且 reasons 含 draining；/api/health 仍 200（liveness 语义不变）", async () => {
    beginDrainForTests();

    const ready = await GET_READY();
    expect(ready.status).toBe(503);
    const readyBody = (await ready.json()) as { data: { ready: boolean; reasons: string[] } };
    expect(readyBody.data.ready).toBe(false);
    expect(readyBody.data.reasons).toContain("draining");

    const health = await GET_HEALTH();
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as { data: { ready: boolean; reasons: string[] } };
    expect(healthBody.data.ready).toBe(false);
    expect(healthBody.data.reasons).toContain("draining");
  });
});

describe("R3 在途请求排水", () => {
  it("排水开始后在途请求完整走完，新请求被拒，计数归零", async () => {
    let release!: (value: { text: string }) => void;
    mockProvider.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    const pending = POST(jsonRequest());
    await vi.waitFor(() => expect(getDrainState().inFlight).toBe(1));

    beginDrainForTests(); // 模拟停机信号到达
    const rejected = await postAnalyze();
    expect(rejected.code).toBe(50301);

    release({ text: JSON.stringify(validModelOutput) }); // 在途模型调用返回
    const done = await pending;
    expect(done.status).toBe(200); // 在途请求不受排水影响

    await vi.waitFor(() => expect(getDrainState().inFlight).toBe(0));
  });
});

describe("R3 测试隔离：信号处理器注册守卫", () => {
  it("NODE_ENV=test 下导入模块不增加 SIGTERM/SIGINT 监听器", async () => {
    const before = process.listenerCount("SIGTERM") + process.listenerCount("SIGINT");
    vi.resetModules();
    await import("@/lib/lifecycle");
    const after = process.listenerCount("SIGTERM") + process.listenerCount("SIGINT");
    expect(after).toBe(before);
  });
});

// ---------- 第 6 轮 R2：排水收尾钩子（依赖倒置） ----------

describe("第 6 轮 R2：排水收尾钩子", () => {
  it("concurrency 模块已注册排水钩子：flushDrainHooks 能冲刷在途租约释放（依赖倒置——lifecycle 不 import 业务模块）", async () => {
    // 注意：必须用文件顶部的静态 import（本文件「信号处理器注册守卫」用例会 vi.resetModules，
    // 动态 import 会拿到钩子挂在另一实例上的新模块，断言就不再是同一张登记表）
    const fake = {
      eval: vi.fn(async (script: string) => {
        // ACQUIRE 脚本含 ZREMRANGEBYSCORE，不能 includes("ZREM") 判定——用 ZADD 区分
        if (!script.includes("ZADD")) await new Promise((resolve) => setTimeout(resolve, 15));
        return script.includes("ZADD") ? [1, 0] : 1;
      }),
      zremrangebyscore: vi.fn(async () => 1),
      zcard: vi.fn(async () => 0),
    };
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    try {
      const grant = await acquireConcurrencySlot("203.0.113.60", "hook-wiring");
      expect(grant).not.toBeNull();
      void grant!.release();
      // flushDrainHooks 走 lifecycle 持有的钩子清单 → 间接冲刷 concurrency 的登记表
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await flushDrainHooks();
      } finally {
        warnSpy.mockRestore();
      }
      expect(await flushPendingReleases(0)).toBe(0); // 已被排水钩子清空
    } finally {
      vi.mocked(getRedisClient).mockResolvedValue(null);
    }
  });

  it("钩子异常不得阻塞退出路径：抛错的钩子被记 warn 后继续执行其余钩子", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let secondRan = false;
    try {
      registerDrainHook(async () => {
        throw new Error("hook explosion");
      });
      registerDrainHook(async () => {
        secondRan = true;
        return 0;
      });
      await flushDrainHooks(); // 不得 reject
      expect(secondRan).toBe(true);
      const lines = warnSpy.mock.calls.map((c) => String(c[0] ?? ""));
      expect(lines.some((l) => l.includes("drain hook failed"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("第 6 轮 R2：排水阶段本体（runDrainPhase，假时钟驱动轮询循环）", () => {
  it("在途归零前持续等待，归零后完成（draining 置位、drainedMs 记录）", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(beginAnalyze()).toBe(true); // 1 个在途
      const phase = runDrainPhase("SIGTERM");
      let settled = false;
      void phase.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(250); // 轮询数轮，仍在途 → 不完成
      expect(settled).toBe(false);
      expect(getDrainState().draining).toBe(true); // 排水开始即置位（readiness 已 503）

      endAnalyze(); // 在途请求完成
      await vi.advanceTimersByTimeAsync(150);
      const result = await phase;
      expect(settled).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.drainedMs).toBeGreaterThan(0);
      expect(getDrainState().inFlight).toBe(0);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("在途永不归零 → DRAIN_TIMEOUT_MS 超时后如实返回 timedOut=true（不得无限等待）", async () => {
    vi.useFakeTimers();
    vi.stubEnv("DRAIN_TIMEOUT_MS", "300");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      beginAnalyze(); // 在途永不归还（模拟卡死的模型调用）
      const phase = runDrainPhase("SIGINT");
      await vi.advanceTimersByTimeAsync(500); // 越过 300ms 超时
      const result = await phase;
      expect(result.timedOut).toBe(true);
      expect(getDrainState().inFlight).toBe(1); // 如实：仍有 1 个在途未归零
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
      vi.stubEnv("DRAIN_TIMEOUT_MS", "");
    }
  });

  it("无在途请求时立即完成（快速退出路径）", async () => {
    const result = await runDrainPhase("SIGTERM");
    expect(result.timedOut).toBe(false);
    expect(result.drainedMs).toBeGreaterThanOrEqual(0);
  });
});

// ---------- 第 10 轮 R2：用量/护栏写的排水冲刷（F3） ----------

/** 伪 Redis：multi 的 exec 延迟 delayMs 落地（hincrby 延迟应用到本地 HASH 镜像） */
function slowStatsRedisClient(delayMs: number) {
  const hashes = new Map<string, Map<string, number>>();
  const queueOf = () => {
    const ops: Array<() => void> = [];
    const queue = {
      hincrby: (key: string, field: string, by: number) => {
        ops.push(() => {
          let h = hashes.get(key);
          if (!h) {
            h = new Map();
            hashes.set(key, h);
          }
          h.set(field, (h.get(field) ?? 0) + by);
        });
        return queue;
      },
      expire: () => {
        ops.push(() => undefined);
        return queue;
      },
      exec: async () => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        ops.forEach((op) => op());
        return ops.map(() => [null, 1]);
      },
    };
    return queue;
  };
  return {
    hashes,
    multi: vi.fn(() => queueOf()),
    get: vi.fn(async () => null),
    set: vi.fn(async () => "OK"),
  };
}

describe("第 10 轮 R2：用量/护栏写的排水冲刷", () => {
  it("排水等待记账落地（核心）：记账写延迟 50ms → flushDrainHooks 冲刷后写已可见（修复前 flush 只等租约，记账被 process.exit 截断）", async () => {
    const fake = slowStatsRedisClient(50);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    try {
      void recordAnalyzeAndCheckCost({ success: true, durationMs: 120, tokens: 5 }).catch(
        () => undefined,
      );
      // 发起后立即冲刷（此刻 multi.exec 仍在途）——drainAndExit 的真实时序
      await flushDrainHooks();
      const day = fake.hashes.get(`stat:analyze:${utcDateKey()}`);
      expect(day?.get("success")).toBe(1);
      expect(day?.get("tokens")).toBe(5);
    } finally {
      vi.mocked(getRedisClient).mockResolvedValue(null);
    }
  });

  it("冲刷超时兜底：记账写永不落地 → flush 按预算返回残留数 + warn，不卡死排水", async () => {
    const hangQueue = {
      hincrby: () => hangQueue,
      expire: () => hangQueue,
      exec: () => new Promise<Array<[unknown, unknown]>>(() => undefined), // 永久挂起
    };
    const fake = {
      multi: vi.fn(() => hangQueue),
      get: vi.fn(async () => null),
      set: vi.fn(async () => "OK"),
    };
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("RELEASE_FLUSH_TIMEOUT_MS", "50"); // 排水钩子路径同样不挂死
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      void recordAnalyzeAndCheckCost({ success: true, durationMs: 1, tokens: 0 }).catch(
        () => undefined,
      );
      const startedAt = Date.now();
      expect(await flushAccountingWrites(50)).toBeGreaterThan(0);
      expect(Date.now() - startedAt).toBeLessThan(1_000); // 超时即返回
      await flushDrainHooks(); // 钩子路径：50ms 预算内返回 + 残留 warn
      const lines = warnSpy.mock.calls.map((c) => String(c[0] ?? ""));
      expect(lines.some((l) => l.includes("unfinished async side effects"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
      vi.stubEnv("RELEASE_FLUSH_TIMEOUT_MS", "");
      vi.mocked(getRedisClient).mockResolvedValue(null);
    }
  });

  it("route finally 顺序：模型阶段失败的记账发起先于 endAnalyze（排水看到 inFlight=0 时写已在冲刷登记表内；修复前顺序相反）", async () => {
    const order: string[] = [];
    vi.mocked(endAnalyze).mockImplementationOnce(() => {
      order.push("endAnalyze");
    });
    vi.mocked(recordAnalyzeAndCheckCost).mockImplementationOnce(() => {
      order.push("accounting");
      return Promise.resolve(false);
    });
    mockProvider.analyzeImage.mockImplementation(() => {
      throw new ProviderError("timeout"); // 模型阶段失败（modelInvoked）→ finally 补记账
    });
    const res = await POST(jsonRequest());
    expect(res.status).toBe(504); // 50401
    expect(order).toEqual(["accounting", "endAnalyze"]);
  });
});

describe("第 11 轮 R2：缓存写的排水冲刷（红线字面「全部 fire-and-forget」收编第三处）", () => {
  const cachedValue: CachedResult = {
    result: {
      species: "dog",
      breed: { name: "柯基", confidence: "high" },
      summary: "一只健康的成年犬。",
      need_vet: false,
    },
    model: "mock-model",
  };

  beforeEach(() => {
    resetResultCacheForTests();
  });

  it("排水等待缓存写落地（核心）：SET 延迟 50ms → flushDrainHooks 冲刷后写已可见（修复前冲刷只等租约+记账，缓存写被 process.exit 截断）", async () => {
    vi.stubEnv("RESULT_CACHE_TTL_SEC", "3600");
    let setLanded = false;
    const fake = {
      set: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        setLanded = true;
        return "OK";
      }),
      get: vi.fn(async () => null),
    };
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    try {
      void storeCachedResult("cache:v2:ns:test", cachedValue).catch(() => undefined);
      expect(getPendingCacheWriteCountForTests()).toBe(1); // 进入即登记
      await flushDrainHooks(); // 发起后立即冲刷（此刻 SET 仍在途）——drainAndExit 的真实时序
      expect(setLanded).toBe(true);
      expect(getPendingCacheWriteCountForTests()).toBe(0);
    } finally {
      vi.stubEnv("RESULT_CACHE_TTL_SEC", "0");
      vi.mocked(getRedisClient).mockResolvedValue(null);
    }
  });

  it("冲刷超时兜底：SET 永不落地 → flush 按预算返回残留数，不卡死排水", async () => {
    vi.stubEnv("RESULT_CACHE_TTL_SEC", "3600");
    const fake = {
      set: vi.fn(() => new Promise<string>(() => undefined)), // 永久挂起
      get: vi.fn(async () => null),
    };
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    try {
      void storeCachedResult("cache:v2:ns:hang", cachedValue).catch(() => undefined);
      const startedAt = Date.now();
      expect(await flushPendingCacheWrites(50)).toBeGreaterThan(0);
      expect(Date.now() - startedAt).toBeLessThan(1_000); // 超时即返回
    } finally {
      vi.stubEnv("RESULT_CACHE_TTL_SEC", "0");
      vi.mocked(getRedisClient).mockResolvedValue(null);
    }
  });

  it("RESULT_CACHE_TTL_SEC=0 → store 早退零登记（关闭时等价现状，无路径开销）", async () => {
    // beforeAll 已全局 stub 为 0（既有用例基线），此处显式保持并断言
    await storeCachedResult("cache:v2:ns:off", cachedValue);
    expect(getPendingCacheWriteCountForTests()).toBe(0);
    expect(await flushPendingCacheWrites(50)).toBe(0);
  });
});
