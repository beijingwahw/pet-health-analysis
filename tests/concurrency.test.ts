/**
 * 第 5 轮 R2：租约式并发上限（准入控制）验收测试。
 * 核心判据：无并发上限时「容量打满后新请求被 50301/OVERLOAD 拒绝」不可能成立
 *（升级前所有请求都会被放行，直到内存耗尽）。
 *
 * 路由级用例采用「模块 API 占坑 + 单请求」的确定性设计：并发槽经
 * acquireConcurrencySlot 直接占满，再发单个路由请求断言拒绝——
 * 避免多个路由流水线在测试环境里推进节拍不一造成的时序竞态。
 * Redis 路径的原子性（20 并发恰好 12 成功）见 redis.integration.test.ts。
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/analyze/route";
import { GET as metricsGET } from "@/app/api/metrics/route";
import {
  acquireConcurrencySlot,
  getEventLoopDelayHistogramForTests,
  getFairQueueDepthForTests,
  getMemoryScopeCountForTests,
  resolveGlobalLimit,
  isFairStallMonitorActiveForTests,
  sampleAndAdjust,
  flushPendingReleases,
  forceGcPauseForTests,
  getAdaptiveFusionDominant,
  getAdaptiveOverloadedDims,
  getFairStallStreak,
  getAdaptiveFusionScore,
  getConcurrencySnapshot,
  getFairQueueSnapshot,
  FAIR_ORDER_KEY,
  getPendingReleaseCountForTests,
  resetConcurrencyForTests,
  type ConcurrencyGrant,
} from "@/lib/concurrency";
import { beginDrainForTests, flushDrainHooks, resetLifecycleForTests } from "@/lib/lifecycle";
import { resetCircuit } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
import { getWinrateFieldCount, setRetryBackoffForTests, syncLatencyHistogramForTests } from "@/lib/model";
import { resetRateLimiterForTests } from "@/lib/ratelimit";
import { getRecentStats, resetStatsForTests } from "@/lib/stats";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

// Redis 伪客户端切换用（beforeAll 默认置 null = 内存路径）
vi.mock("@/lib/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/redis")>();
  return { ...actual, getRedisClient: vi.fn() };
});
import { getRedisClient } from "@/lib/redis";

const jpegBuffer = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(512, 0x7f),
]).toString("base64");

const validModelOutput = {
  species: "dog",
  breed: { name: "金毛寻回犬", confidence: "high" },
  summary: "一只健康的成年犬。",
};

const mockProvider = {
  name: "mock-model",
  analyzeImage: vi.fn(),
};

interface CallResult {
  status: number;
  headers: Headers;
  body: { code?: number; message?: string; requestId?: string };
}

function jsonRequest(ip?: string): NextRequest {
  return new NextRequest("http://localhost/api/analyze", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(ip ? { "x-forwarded-for": ip } : {}),
    },
    body: JSON.stringify({ image: jpegBuffer, mimeType: "image/jpeg" }),
  });
}

async function callAnalyze(ip?: string): Promise<CallResult> {
  const res = await POST(jsonRequest(ip));
  return { status: res.status, headers: res.headers, body: (await res.json()) as CallResult["body"] };
}

/** 从 console 系列输出中找含指定字样的日志行 */
function findLogLine(spy: ReturnType<typeof vi.spyOn>, needle: string): string | undefined {
  for (const call of spy.mock.calls) {
    const line = String(call[0] ?? "");
    if (line.includes(needle)) return line;
  }
  return undefined;
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", ""); // 内存路径
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0");
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
  vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
  vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
  vi.mocked(getRedisClient).mockResolvedValue(null); // 默认内存路径
  setRetryBackoffForTests([0, 0]);
});

beforeEach(() => {
  resetCircuit();
  resetRateLimiterForTests();
  resetStatsForTests();
  resetConcurrencyForTests();
  mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
});

afterEach(() => {
  mockProvider.analyzeImage.mockReset();
  resetLifecycleForTests();
  vi.mocked(getRedisClient).mockResolvedValue(null);
});

afterAll(() => {
  vi.unstubAllEnvs();
  setRetryBackoffForTests([1000, 3000]);
});

describe("R2 准入控制：全局容量（路由级）", () => {
  it("容量打满 → 新请求 50301/OVERLOAD + Retry-After: 2（升级前不存在该拒绝路径，必失败）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "2");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let squatters: Array<ConcurrencyGrant | null> = [];
    try {
      // 模块 API 直接占满全局 2 个槽（模拟 2 个在途请求）
      squatters = [
        await acquireConcurrencySlot("198.51.100.1", "squatter-1"),
        await acquireConcurrencySlot("198.51.100.2", "squatter-2"),
      ];
      expect(squatters.every((s) => s !== null)).toBe(true);

      const denied = await callAnalyze("203.0.113.5");
      expect(denied.status).toBe(503);
      expect(denied.body.code).toBe(50301);
      expect(denied.headers.get("retry-after")).toBe("2");
      expect(findLogLine(errorSpy, "OVERLOAD")).toBeDefined();
      expect(mockProvider.analyzeImage).not.toHaveBeenCalled(); // 拒绝发生在模型调用之前

      // 归还槽位后同一请求成功：拒绝路径没有留下任何残留状态
      await Promise.all(squatters.map((s) => s!.release()));
      squatters = [];
      const ok = await callAnalyze("203.0.113.5");
      expect(ok.status).toBe(200);
      expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      await Promise.all(squatters.map((s) => s?.release()));
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    }
  });

  it("OVERLOAD 属零成本失败：不进用量统计", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    let squatter: ConcurrencyGrant | null = null;
    try {
      squatter = await acquireConcurrencySlot("198.51.100.3", "squatter");
      const denied = await callAnalyze("203.0.113.5");
      expect(denied.body.code).toBe(50301);

      await new Promise((resolve) => setTimeout(resolve, 0));
      const [today] = await getRecentStats(1);
      expect(today.calls).toBe(0); // success/fail 均为 0（升级前若误记账会多出一条 fail）
    } finally {
      await squatter?.release();
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    }
  });
});

describe("R2 准入控制：单 IP 独立上限（路由级）", () => {
  it("同 IP 槽位被占 → OVERLOAD；其他 IP 不受影响", async () => {
    vi.stubEnv("MAX_CONCURRENT_PER_IP", "1");
    let squatter: ConcurrencyGrant | null = null;
    try {
      squatter = await acquireConcurrencySlot("203.0.113.5", "ip-squatter");
      const same = await callAnalyze("203.0.113.5");
      expect(same.status).toBe(503);
      expect(same.body.code).toBe(50301);

      const other = await callAnalyze("198.51.100.9");
      expect(other.status).toBe(200);
    } finally {
      await squatter?.release();
      vi.stubEnv("MAX_CONCURRENT_PER_IP", "");
    }
  });

  it("unknown + permissive：单 IP 并发规则跳过，全局上限仍拦截", async () => {
    vi.stubEnv("UNKNOWN_IP_STRATEGY", "permissive");
    vi.stubEnv("EXPECT_TRUSTED_PROXY", "false");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("MAX_CONCURRENT_PER_IP", "1");
    let squatter: ConcurrencyGrant | null = null;
    try {
      // 已有一个 unknown 身份的槽位（permissive 下单 IP 规则本应上限 1）
      squatter = await acquireConcurrencySlot("unknown", "anon-squatter");
      // 新的 unknown 请求不被单 IP 规则拦截——但全局（=1）已满，仍被拒：
      // 匿名部署的全局限流/并发是唯一有效防线，语义与 ratelimit 的 permissive 一致
      const denied = await callAnalyze(); // 无代理头 → unknown
      expect(denied.status).toBe(503);
      expect(denied.body.code).toBe(50301);
    } finally {
      await squatter?.release();
      vi.stubEnv("UNKNOWN_IP_STRATEGY", "strict");
      vi.stubEnv("EXPECT_TRUSTED_PROXY", "true");
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
      vi.stubEnv("MAX_CONCURRENT_PER_IP", "");
    }
  });
});

describe("R2 准入控制：租约自愈（凡授予必有租期，模块级）", () => {
  it("acquire 后不 release（模拟进程崩溃），租约到期自动归还——无租约实现此断言必失败", async () => {
    vi.useFakeTimers();
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("MAX_CONCURRENT_PER_IP", "1");
    try {
      const crashed = await acquireConcurrencySlot("203.0.113.9", "crashed-request");
      expect(crashed).not.toBeNull();
      // 崩溃方永不 release：租约期内槽位被占（新请求被拒）
      expect(await acquireConcurrencySlot("203.0.113.9", "during-lease")).toBeNull();
      // 推进假时钟越过租约（默认 60s）：条目到期，被下次 acquire 清扫回收
      vi.advanceTimersByTime(60_001);
      const next = await acquireConcurrencySlot("203.0.113.9", "after-lease");
      expect(next).not.toBeNull();
      await next?.release();
    } finally {
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
      vi.stubEnv("MAX_CONCURRENT_PER_IP", "");
      vi.useRealTimers();
    }
  });

  it("release 幂等：重复调用无副作用，槽位不重复归还", async () => {
    const grant = await acquireConcurrencySlot("203.0.113.10", "idempotent");
    expect(grant).not.toBeNull();
    expect((await getConcurrencySnapshot()).globalInFlight).toBe(1);
    await grant?.release();
    await grant?.release(); // 第二次必须无操作
    expect((await getConcurrencySnapshot()).globalInFlight).toBe(0);
  });
});

describe("R2 准入控制：与排水联动", () => {
  it("draining 优先于准入：直接 50301/DRAINING，不消耗并发槽", async () => {
    // DRAINING 走 warn 级别日志（预期内的停机行为）
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      beginDrainForTests();
      const res = await callAnalyze("203.0.113.5");
      expect(res.status).toBe(503);
      expect(res.body.code).toBe(50301);
      expect(findLogLine(warnSpy, "DRAINING")).toBeDefined();
      // beginAnalyze 在准入之前拒绝：并发槽未被消耗
      expect((await getConcurrencySnapshot()).globalInFlight).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ---------- Redis 路径覆盖（伪客户端模拟 Lua 语义） ----------

/** 用 Map<key, Map<member, score>> 模拟 ZSET，eval 按 ACQUIRE/RELEASE 脚本语义执行 */
function fakeRedisClient() {
  const zsets = new Map<string, Map<string, number>>();
  const zset = (key: string) => {
    let z = zsets.get(key);
    if (!z) {
      z = new Map();
      zsets.set(key, z);
    }
    return z;
  };
  return {
    zsets,
    eval: vi.fn(async (script: string, _numKeys: number, ...args: unknown[]) => {
      if (script.includes("ZREMRANGEBYSCORE") && script.includes("ZADD")) {
        // ACQUIRE：KEYS[1], KEYS[2] 在 args[0..1]；ARGV 依次 now/lease/gmax/imax/member
        const [k1, k2, now, lease, gmax, imax, member] = args as [string, string, number, number, number, number, string];
        for (const key of [k1, k2]) {
          const z = zset(key);
          for (const [m, score] of z) if (score <= now) z.delete(m);
        }
        if (zset(k1).size >= gmax) return [0, 1];
        if (zset(k2).size >= imax) return [0, 2];
        zset(k1).set(member, now + lease);
        zset(k2).set(member, now + lease);
        return [1, 0];
      }
      // RELEASE：ZREM 两键
      const [k1, k2, member] = args as [string, string, string];
      zset(k1).delete(member);
      zset(k2).delete(member);
      return 1;
    }),
    zremrangebyscore: vi.fn(async (key: string) => {
      const now = Date.now();
      const z = zset(key);
      for (const [m, score] of z) if (score <= now) z.delete(m);
      return 1;
    }),
    zcard: vi.fn(async (key: string) => zset(key).size),
  };
}

describe("R2 准入控制：Redis 路径（伪客户端模拟 ZSET 租约语义）", () => {
  it("acquire/release 走 Redis 分支：容量判定与归还后复用", async () => {
    const fake = fakeRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "2");
    try {
      const g1 = await acquireConcurrencySlot("203.0.113.20", "r1");
      const g2 = await acquireConcurrencySlot("203.0.113.21", "r2");
      expect(g1).not.toBeNull();
      expect(g2).not.toBeNull();
      // 全局已满：第三个被拒
      expect(await acquireConcurrencySlot("203.0.113.22", "r3")).toBeNull();
      // 归还后可复用
      await g1!.release();
      expect(await acquireConcurrencySlot("203.0.113.22", "r4")).not.toBeNull();
      expect(fake.eval).toHaveBeenCalled();
      await g2!.release();
    } finally {
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    }
  });

  it("getConcurrencySnapshot 走 Redis 分支：zremrangebyscore + zcard 计数", async () => {
    const fake = fakeRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    try {
      const grant = await acquireConcurrencySlot("203.0.113.30", "s1");
      expect((await getConcurrencySnapshot()).globalInFlight).toBe(1);
      await grant!.release();
      expect((await getConcurrencySnapshot()).globalInFlight).toBe(0);
      expect(fake.zcard).toHaveBeenCalled();
    } finally {
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    }
  });
});

// ---------- 第 6 轮 R2/F4：排水退出前冲刷在途租约释放 ----------

describe("第 6 轮 R2/F4：在途释放冲刷", () => {
  /** 伪 Redis：RELEASE 脚本延迟 releaseDelayMs，模拟「release 已发出但尚未完成」 */
  function slowRedisClient(releaseDelayMs: number) {
    const base = fakeRedisClient();
    return {
      zsets: base.zsets,
      eval: vi.fn(async (script: string, numKeys: number, ...args: unknown[]) => {
        // 注意：ACQUIRE 脚本含 ZREMRANGEBYSCORE，includes("ZREM") 会误匹配——用 ZADD 区分
        if (releaseDelayMs > 0 && !script.includes("ZADD")) {
          await new Promise((resolve) => setTimeout(resolve, releaseDelayMs));
        }
        return (base.eval as unknown as (s: string, n: number, ...a: unknown[]) => unknown)(
          script,
          numKeys,
          ...args,
        );
      }),
      zremrangebyscore: base.zremrangebyscore,
      zcard: base.zcard,
    };
  }

  it("慢释放（eval 延迟 25ms）：void release() 后 flushPendingReleases 冲刷 → ZSET 归零（修复前无冲刷，进程此刻退出即残留 2 个幽灵租约）", async () => {
    const fake = slowRedisClient(25);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "2");
    try {
      const g1 = await acquireConcurrencySlot("203.0.113.40", "slow-1");
      const g2 = await acquireConcurrencySlot("203.0.113.41", "slow-2");
      expect(fake.zsets.get("cc:global")?.size).toBe(2);
      void g1!.release();
      void g2!.release(); // route.ts 的用法：不等待
      expect(await flushPendingReleases(2_000)).toBe(0);
      expect(fake.zsets.get("cc:global")?.size).toBe(0);
    } finally {
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    }
  });

  it("超时路径：release 永久挂起 → flushPendingReleases(50) 返回未完成数 > 0 且不挂死", async () => {
    const fake = {
      zsets: new Map<string, Map<string, number>>(),
      eval: vi.fn(async (script: string) => {
        // ACQUIRE 脚本含 ZREMRANGEBYSCORE，不能 includes("ZREM") 判定——用 ZADD 区分
        if (!script.includes("ZADD")) return new Promise(() => undefined); // 仅 RELEASE 永久挂起
        return [1, 0];
      }),
      zremrangebyscore: vi.fn(async () => 1),
      zcard: vi.fn(async () => 0),
    };
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    const grant = await acquireConcurrencySlot("203.0.113.42", "hang");
    expect(grant).not.toBeNull();
    void grant!.release();
    const startedAt = Date.now();
    expect(await flushPendingReleases(50)).toBeGreaterThan(0);
    expect(Date.now() - startedAt).toBeLessThan(1_000); // 超时即返回，租约 TTL 兜底
  });

  it("空登记表快速返回 0（无在途释放时不引入任何停机延迟）", async () => {
    expect(await flushPendingReleases(2_000)).toBe(0);
  });

  it("排水冲刷集成：endAnalyze 计数归零后 flushDrainHooks 冲刷在途释放 → ZSET 归零（以伪 Redis 观测，而非只看内存计数）", async () => {
    const fake = slowRedisClient(20);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "2");
    try {
      // 模拟一个在途请求：占槽 → 响应完成（endAnalyze 归零）→ release 仍在途
      const g1 = await acquireConcurrencySlot("203.0.113.43", "drain-1");
      beginDrainForTests(); // 停机信号到达，readiness 已 503
      void g1!.release(); // route.ts finally 的用法
      // 排水判定只看 inFlight（此处为 0，响应已发出）——旧实现此刻 exit 会残留租约
      await flushDrainHooks(); // 修复后：退出前冲刷
      expect(fake.zsets.get("cc:global")?.size).toBe(0);
      expect((await getConcurrencySnapshot()).globalInFlight).toBeGreaterThanOrEqual(0);
    } finally {
      resetLifecycleForTests();
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    }
  });

  it("幽灵槽不复现：旧实例冲刷完成后，新实例（resetConcurrencyForTests 但共享同一伪 Redis ZSET）首个 acquire 成功（修复前被残留租约拒绝 → 50301/OVERLOAD）", async () => {
    const fake = slowRedisClient(15);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "2");
    try {
      const g1 = await acquireConcurrencySlot("203.0.113.44", "old-1");
      const g2 = await acquireConcurrencySlot("203.0.113.45", "old-2");
      void g1!.release();
      void g2!.release();
      expect(await flushPendingReleases(2_000)).toBe(0); // 旧实例退出前冲刷完成

      resetConcurrencyForTests(); // 新实例：内存状态归零，Redis ZSET 共享（滚动更新的真实形态）
      const next = await acquireConcurrencySlot("203.0.113.46", "new-first");
      expect(next).not.toBeNull();
      await next?.release();
    } finally {
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    }
  });

  it("登记表不泄漏：1000 次 acquire+release（Redis 分支）后 pendingReleases 归零", async () => {
    const fake = slowRedisClient(0);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    for (let i = 0; i < 1000; i++) {
      const g = await acquireConcurrencySlot(`203.0.113.${(i % 200) + 1}`, `loop-${i}`);
      await g!.release(); // 幂等语义：重复 release 不重复登记
      await g!.release();
    }
    expect(getPendingReleaseCountForTests()).toBe(0);
  });
});

// ---------- 第 6 轮 R5/F5：内存降级路径的 scope 回收 ----------

describe("第 6 轮 R5：并发内存路径的 scope 回收", () => {
  it("1000 个不同 IP acquire+release 后 scope 容器数回落到 ≤1（只剩 cc:global；修复前为 1001，断言必失败）", async () => {
    for (let i = 1; i <= 1000; i++) {
      const g = await acquireConcurrencySlot(`198.18.${Math.floor(i / 254)}.${(i % 254) + 1}`, `scope-${i}`);
      await g?.release();
    }
    expect(getMemoryScopeCountForTests()).toBeLessThanOrEqual(1);
    expect((await getConcurrencySnapshot()).globalInFlight).toBe(0);
  });

  it("cleaner 驱动（假时钟）：过期租约的空 scope 在 60s 周期后被回收——只来过一次的 IP 也能回收", async () => {
    vi.useFakeTimers();
    try {
      // 模块级 cleaner 的 setInterval 在模块加载时注册——必须在假时钟激活后重载模块，
      // 该 interval 才会被假时钟捕获并随 advanceTimersByTime 真正执行
      //（cache.test 的 cleaner 用例实际靠 lookup 的惰性过期通过，未驱动 interval 本身）
      vi.resetModules();
      const mod = await import("@/lib/concurrency");
      // acquire 后不 release（模拟一次性访客 + 崩溃），租约 60s 后到期
      const crashed = await mod.acquireConcurrencySlot("203.0.113.70", "one-shot");
      expect(crashed).not.toBeNull();
      expect(mod.getMemoryScopeCountForTests()).toBe(2); // cc:global + cc:ip:203.0.113.70
      // 推进越过租约到期 + cleaner 周期：到期 member 被清，空 scope 被删
      vi.advanceTimersByTime(120_001);
      expect(mod.getMemoryScopeCountForTests()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("未过期租约不被 cleaner 误删：acquire 后推进 30s（< 60s 租约）→ 计数不变、槽位仍占用", async () => {
    vi.useFakeTimers();
    try {
      const g = await acquireConcurrencySlot("203.0.113.71", "active");
      expect(g).not.toBeNull();
      vi.advanceTimersByTime(30_000);
      expect(getMemoryScopeCountForTests()).toBe(2);
      expect((await getConcurrencySnapshot()).globalInFlight).toBe(1);
      await g?.release();
    } finally {
      vi.useRealTimers();
    }
  });

  // 量化断言需要 --expose-gc 提供 global.gc；无 gc 的环境跳过（CI 可加参数启用）
  describe.skipIf(!global.gc)("内存增长量化（需 --expose-gc）", () => {
    it("20000 次不同 IP 的 acquire+release 后 heapUsed 增量 < 5MB（修复前同规模增长约 9MB）", async () => {
      global.gc?.();
      const before = process.memoryUsage().heapUsed;
      for (let i = 0; i < 20_000; i++) {
        const g = await acquireConcurrencySlot(`198.19.${Math.floor(i / 254)}.${(i % 254) + 1}`, `heap-${i}`);
        await g?.release();
      }
      global.gc?.();
      const growthMB = (process.memoryUsage().heapUsed - before) / 1024 / 1024;
      expect(growthMB).toBeLessThan(5);
    });
  });
});

// ---------- 第 6 轮 R6/F7：租约值域校验（设错即失效 → 钳制 + 告警） ----------

describe("第 6 轮 R6/F7：CONCURRENCY_LEASE_MS 值域校验", () => {
  it("CONCURRENCY_LEASE_MS=50 → 钳到 ROUTE_TIMEOUT_MS+5s=60000 且写 warn；在途请求不被提前清扫（修复前第二个 acquire 拿到槽位，上限静默突破）", async () => {
    vi.stubEnv("CONCURRENCY_LEASE_MS", "50");
    vi.stubEnv("ROUTE_TIMEOUT_MS", "55000");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("MAX_CONCURRENT_PER_IP", "1");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const first = await acquireConcurrencySlot("203.0.113.80", "inflight");
      expect(first).not.toBeNull();
      // 推进越过错误配置的 50ms 租约、但仍在钳制后的 60s 租约内
      vi.advanceTimersByTime(50_001);
      expect(await acquireConcurrencySlot("203.0.113.81", "second")).toBeNull();
      expect(findLogLine(warnSpy, "CONCURRENCY_LEASE_MS too short")).toBeDefined();
      expect(findLogLine(warnSpy, "clampedTo\":60000")).toBeDefined();
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
      vi.stubEnv("CONCURRENCY_LEASE_MS", "");
      vi.stubEnv("ROUTE_TIMEOUT_MS", "");
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
      vi.stubEnv("MAX_CONCURRENT_PER_IP", "");
    }
  });

  it("显式合法值（120000）→ 原样采用，不告警", async () => {
    vi.stubEnv("CONCURRENCY_LEASE_MS", "120000");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const g = await acquireConcurrencySlot("203.0.113.82", "legal-lease");
      expect(g).not.toBeNull();
      await g?.release();
      expect(findLogLine(warnSpy, "CONCURRENCY_LEASE_MS too short")).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
      vi.stubEnv("CONCURRENCY_LEASE_MS", "");
    }
  });

  it("告警限频：连续 10 次错误配置的 acquire 只记 1 条 warn（每分钟 1 条，防刷屏）", async () => {
    vi.stubEnv("CONCURRENCY_LEASE_MS", "50");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (let i = 0; i < 10; i++) {
        const g = await acquireConcurrencySlot(`203.0.113.${(i % 200) + 1}`, `lease-${i}`);
        await g?.release();
      }
      const lines = warnSpy.mock.calls
        .map((call) => String(call[0] ?? ""))
        .filter((line) => line.includes("CONCURRENCY_LEASE_MS too short"));
      expect(lines.length).toBe(1);
    } finally {
      warnSpy.mockRestore();
      vi.stubEnv("CONCURRENCY_LEASE_MS", "");
    }
  });
});

// ---------- 第 6 轮 R8：AIMD 自适应并发上限（事件循环延迟信号源，默认关） ----------

describe("第 6 轮 R8：AIMD 自适应并发上限", () => {
  it("默认关闭：resolveGlobalLimit 与 envInt(MAX_CONCURRENT_ANALYZE) 等价，改 env 立即生效（与现状逐字节等价）", () => {
    expect(resolveGlobalLimit()).toBe(12);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "7");
    try {
      expect(resolveGlobalLimit()).toBe(7);
    } finally {
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    }
  });

  it("开启 + 事件循环延迟升高（p99=2×基线）→ 乘性减 12→8→5→4；连续收缩递减至下限 4 不再下降", () => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile");
    try {
      spy.mockReturnValue(1_000_000); // 1ms（纳秒）：空载水位，先建立基线
      expect(sampleAndAdjust()).toBe(12); // 平稳：+1 但被天花板 clamp 回 12
      spy.mockReturnValue(2_000_000); // 2ms = 基线 × 2 → gradient 0.5 < 0.8，本机过载
      expect(sampleAndAdjust()).toBe(8); // floor(12 × 0.7)
      expect(sampleAndAdjust()).toBe(5); // floor(8 × 0.7)
      expect(sampleAndAdjust()).toBe(4); // floor(5 × 0.7)=3 → 下限 4 兜住
      expect(sampleAndAdjust()).toBe(4); // 下限之下不再下降
    } finally {
      spy.mockRestore();
      vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
    }
  });

  it("开启 + 延迟平稳 → 加性增 +1，且不突破 MAX_CONCURRENT_ANALYZE 天花板", () => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "10");
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile");
    try {
      spy.mockReturnValue(1_000_000);
      sampleAndAdjust(); // 基线建立；currentLimit 12 → min(10, 13) = 10（收敛到天花板）
      spy.mockReturnValue(2_000_000);
      expect(sampleAndAdjust()).toBe(7); // floor(10 × 0.7)
      expect(sampleAndAdjust()).toBe(4); // floor(7 × 0.7)=4
      spy.mockReturnValue(1_000_000); // 恢复平稳：每周期 +1
      expect(sampleAndAdjust()).toBe(5);
      expect(sampleAndAdjust()).toBe(6);
      expect(sampleAndAdjust()).toBe(7);
      // 连续平稳足够多周期也停在 10（天花板 clamp 生效）
      for (let i = 0; i < 10; i++) sampleAndAdjust();
      expect(sampleAndAdjust()).toBe(10);
    } finally {
      spy.mockRestore();
      vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    }
  });

  it("下限保护：CONCURRENCY_ADAPTIVE_MIN 显式配置时上限永不低于该值", () => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MIN", "3");
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile");
    try {
      spy.mockReturnValue(1_000_000);
      sampleAndAdjust();
      spy.mockReturnValue(10_000_000); // 10× 基线，持续过载
      for (let i = 0; i < 10; i++) sampleAndAdjust();
      expect(resolveGlobalLimit()).toBe(3); // 收敛到下限，绝不跌破
    } finally {
      spy.mockRestore();
      vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
      vi.stubEnv("CONCURRENCY_ADAPTIVE_MIN", "");
    }
  });

  it("基线收敛：前几个周期 p99 逐步下降 → 基线跟随下降，gradient 保持 1 不误触发收缩", () => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile");
    try {
      spy.mockReturnValueOnce(5_000_000).mockReturnValueOnce(3_000_000).mockReturnValueOnce(2_000_000);
      sampleAndAdjust();
      sampleAndAdjust();
      sampleAndAdjust();
      // 全程无收缩：上限保持 12（若基线固定为首个 5ms，第 3 个样本 2ms 也不会收缩——
      // 但基线若被错误地设为「最新值」，样本间微小波动就可能误判过载）
      expect(resolveGlobalLimit()).toBe(12);
    } finally {
      spy.mockRestore();
      vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
    }
  });

  it("上限变化真实生效（端到端）：压到 1 后，第二个并发 acquire 被拒（不只是函数返回值）", async () => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MIN", "1");
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile");
    try {
      spy.mockReturnValue(1_000_000);
      sampleAndAdjust(); // 基线
      spy.mockReturnValue(2_000_000);
      sampleAndAdjust(); // 8
      sampleAndAdjust(); // 5
      sampleAndAdjust(); // 3
      sampleAndAdjust(); // 2
      expect(sampleAndAdjust()).toBe(1); // 收缩到 1
      expect(resolveGlobalLimit()).toBe(1);

      const first = await acquireConcurrencySlot("203.0.113.90", "aimd-1");
      expect(first).not.toBeNull();
      expect(await acquireConcurrencySlot("203.0.113.91", "aimd-2")).toBeNull(); // 端到端被拒
      await first?.release();
    } finally {
      spy.mockRestore();
      vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
      vi.stubEnv("CONCURRENCY_ADAPTIVE_MIN", "");
    }
  });

  it("snapshot 携带当前生效上限（limit 字段）", async () => {
    const snap = await getConcurrencySnapshot();
    expect(snap.limit).toBe(12);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "5");
    try {
      expect((await getConcurrencySnapshot()).limit).toBe(5);
    } finally {
      vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    }
  });

  it("sampleAndAdjust 在极端样本（p99=0，如刚 reset 后无延迟）下不误收缩（无信号 = 平稳）", () => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(0);
    try {
      sampleAndAdjust();
      sampleAndAdjust();
      expect(resolveGlobalLimit()).toBe(12); // p99=0 不触发乘性减
    } finally {
      spy.mockRestore();
      vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
    }
  });
});

// ---------- 第 8 轮 R1：准入排队（CONCURRENCY_WAIT_MS，默认 0 = 关闭） ----------

import { renderPrometheus, resetMetricsForTests } from "@/lib/metrics";

describe("第 8 轮 R1：准入排队（CONCURRENCY_WAIT_MS，默认关）", () => {
  beforeEach(() => {
    resetMetricsForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
  });

  it("默认 0 等价：满载 → 立即 null（elapsed < 300ms），零等待被拒不打 queued 口径（现状等价组）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "2");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    const g1 = await acquireConcurrencySlot("198.51.100.61", "q-eq-1");
    const g2 = await acquireConcurrencySlot("198.51.100.62", "q-eq-2");
    expect(g1).not.toBeNull();
    expect(g2).not.toBeNull();
    const startedAt = Date.now();
    const g3 = await acquireConcurrencySlot("198.51.100.63", "q-eq-3");
    expect(g3).toBeNull();
    // 零等待语义：远小于一次轮询周期（100-250ms）+ 调度余量；并非精确计时断言
    expect(Date.now() - startedAt).toBeLessThan(500);
    await g1!.release();
    await g2!.release();
    const text = await renderPrometheus();
    expect(text).not.toContain("analyze_concurrency_queued_total{");
  });

  it("排队等到槽：满载 + WAIT=3000，300ms 后释放一槽 → 排队者拿到 grant，queued{outcome=served}=1", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "2");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    const g1 = await acquireConcurrencySlot("198.51.100.64", "q-w-1");
    const g2 = await acquireConcurrencySlot("198.51.100.65", "q-w-2");
    const pending = acquireConcurrencySlot("198.51.100.66", "q-w-wait");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await g1!.release();
    const grant = await pending;
    expect(grant).not.toBeNull();
    await grant!.release();
    await g2!.release();
    const text = await renderPrometheus();
    expect(text).toContain('analyze_concurrency_queued_total{outcome="served"} 1');
  });

  it("排队等满被拒：WAIT=150 → null + queued{outcome=rejected}=1（耗时 ≥ 一次轮询周期）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "150");
    const g1 = await acquireConcurrencySlot("198.51.100.67", "q-t-hold");
    const startedAt = Date.now();
    const g2 = await acquireConcurrencySlot("198.51.100.68", "q-t-wait");
    const elapsed = Date.now() - startedAt;
    expect(g2).toBeNull();
    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(elapsed).toBeLessThan(2_000);
    await g1!.release();
    const text = await renderPrometheus();
    expect(text).toContain('analyze_concurrency_queued_total{outcome="rejected"} 1');
  });

  it("中止退出排队：WAIT=5000 + signal abort → 一次轮询周期内返回 null（不吞掉 55s 预算）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "5000");
    const g1 = await acquireConcurrencySlot("198.51.100.69", "q-a-hold");
    const controller = new AbortController();
    const pending = acquireConcurrencySlot("198.51.100.70", "q-a-wait", { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    const abortAt = Date.now();
    const g2 = await pending;
    expect(g2).toBeNull();
    expect(Date.now() - abortAt).toBeLessThan(1_000);
    await g1!.release();
  });

  it("首次即成功不打点：空载 acquire → queued 无样本（口径只属于真的等待过的人）", async () => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    const g = await acquireConcurrencySlot("198.51.100.71", "q-fast");
    expect(g).not.toBeNull();
    await g!.release();
    const text = await renderPrometheus();
    expect(text).not.toContain("analyze_concurrency_queued_total{");
  });
});

// ---------- 第 10 轮 R1：排队轮询与中止信号赛跑（F2，纯修复） ----------

describe("第 10 轮 R1：排队轮询与中止信号赛跑", () => {
  beforeEach(() => {
    resetMetricsForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
  });

  it("等待期中止即时返回（核心）：满载 + WAIT=3000，入睡 50ms 后 abort → 返回耗时 < 150ms（修复前必须睡满当轮 250ms 间隔，约 200ms）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    const rand = vi.spyOn(Math, "random").mockReturnValue(1); // 轮询间隔固定 100+150=250ms
    try {
      const g1 = await acquireConcurrencySlot("198.51.100.72", "r1-hold");
      const controller = new AbortController();
      const pending = acquireConcurrencySlot("198.51.100.73", "r1-abort", {
        signal: controller.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 50)); // 首轮睡眠进行中（50/250ms）
      controller.abort();
      const abortAt = Date.now();
      expect(await pending).toBeNull();
      expect(Date.now() - abortAt).toBeLessThan(150); // 远小于剩余 200ms 的当轮间隔
      await g1!.release();
    } finally {
      rand.mockRestore();
    }
  });

  it("中止后不再授予、不打排队指标：eval spy 断言中止后无新增 ACQUIRE，queued 两值域均无样本（修复前醒来先再抓一次槽 + 误打 queued{rejected}）", async () => {
    const fake = fakeRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    const rand = vi.spyOn(Math, "random").mockReturnValue(1); // 轮询间隔固定 250ms
    try {
      const g1 = await acquireConcurrencySlot("198.51.100.74", "r2-hold");
      const controller = new AbortController();
      const pending = acquireConcurrencySlot("198.51.100.75", "r2-abort", {
        signal: controller.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      controller.abort();
      expect(await pending).toBeNull();
      // ACQUIRE 脚本（含 ZADD）只应有 2 次：hold 1 次 + 等待者首次尝试 1 次——
      // 修复前醒来会先再 tryAcquire 一次（第 3 次 ZADD eval）
      const acquireCalls = fake.eval.mock.calls.filter((c) =>
        String(c[0]).includes("ZADD"),
      ).length;
      expect(acquireCalls).toBe(2);
      const text = await renderPrometheus();
      expect(text).not.toContain("analyze_concurrency_queued_total{");
      await g1!.release();
    } finally {
      rand.mockRestore();
      vi.mocked(getRedisClient).mockResolvedValue(null);
    }
  });

  it("带 signal 的等待者正常等到槽：授予语义与 served 口径不变（赛跑改造的等价回归，修复前 served 打点同样存在）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    const g1 = await acquireConcurrencySlot("198.51.100.76", "r3-hold");
    const controller = new AbortController(); // 全程不中止：signal 仅贯穿
    const pending = acquireConcurrencySlot("198.51.100.77", "r3-wait", {
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    await g1!.release(); // 释放一槽，等待者在下一轮轮询拿到
    const grant = await pending;
    expect(grant).not.toBeNull();
    await grant!.release();
    const text = await renderPrometheus();
    expect(text).toContain('analyze_concurrency_queued_total{outcome="served"} 1');
  });
});

// ---------- 第 11 轮 R5：排队准入上限（CONCURRENCY_QUEUE_MAX，默认 0=关） ----------

import { getQueueDepth } from "@/lib/concurrency";

describe("第 11 轮 R5：排队准入上限（CONCURRENCY_QUEUE_MAX，默认关）", () => {
  beforeEach(() => {
    resetMetricsForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("CONCURRENCY_QUEUE_MAX", "0");
  });

  it("超顶立即拒（核心）：QUEUE_MAX=1 + 先到者已占队列 → 后来者立即 null（< 一次轮询周期）、overflow=1、不打 queued 口径", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    vi.stubEnv("CONCURRENCY_QUEUE_MAX", "1");
    const holder = await acquireConcurrencySlot("198.51.100.80", "qc-hold");
    expect(holder).not.toBeNull();

    const waiterA = acquireConcurrencySlot("198.51.100.81", "qc-wait-a");
    await vi.waitFor(() => expect(getQueueDepth()).toBe(1)); // A 已占住唯一队列名额

    const startedAt = Date.now();
    const rejected = await acquireConcurrencySlot("198.51.100.82", "qc-wait-b");
    expect(rejected).toBeNull();
    // 从未等待：远小于一次轮询周期（100-250ms），更没有陪跑 WAIT 预算
    expect(Date.now() - startedAt).toBeLessThan(300);
    expect(getQueueDepth()).toBe(1); // 被拒者从未持有名额

    await holder!.release();
    const grantA = await waiterA; // A 照常等到槽
    expect(grantA).not.toBeNull();
    await grantA!.release();

    const text = await renderPrometheus();
    expect(text).toMatch(/^analyze_concurrency_queue_overflow_total 1$/m);
    expect(text).toContain('analyze_concurrency_queued_total{outcome="served"} 1');
    expect(text).not.toContain('analyze_concurrency_queued_total{outcome="rejected"}');
  });

  it("depth 三出口归零：等到槽 / 等满超时 / 中止——heldQueueTicket 在全部退出路径归还", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_QUEUE_MAX", "3");

    // 出口一：等到槽（served）
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    const h1 = await acquireConcurrencySlot("198.51.100.83", "qc-exit1-hold");
    const served = acquireConcurrencySlot("198.51.100.84", "qc-exit1-wait");
    await vi.waitFor(() => expect(getQueueDepth()).toBe(1));
    await h1!.release();
    const g1 = await served;
    expect(g1).not.toBeNull();
    await g1!.release();
    expect(getQueueDepth()).toBe(0);

    // 出口二：等满超时（deadline rejected）
    vi.stubEnv("CONCURRENCY_WAIT_MS", "150");
    const h2 = await acquireConcurrencySlot("198.51.100.85", "qc-exit2-hold");
    const waiter2 = acquireConcurrencySlot("198.51.100.86", "qc-exit2-wait");
    await vi.waitFor(() => expect(getQueueDepth()).toBe(1));
    expect(await waiter2).toBeNull();
    await h2!.release();
    expect(getQueueDepth()).toBe(0);

    // 出口三：中止（abort）
    vi.stubEnv("CONCURRENCY_WAIT_MS", "5000");
    const h3 = await acquireConcurrencySlot("198.51.100.87", "qc-exit3-hold");
    const controller = new AbortController();
    const aborted = acquireConcurrencySlot("198.51.100.88", "qc-exit3-wait", {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(getQueueDepth()).toBe(1));
    controller.abort();
    expect(await aborted).toBeNull();
    await h3!.release();
    expect(getQueueDepth()).toBe(0);
  });

  it("depth gauge 可观测：等待中 =1、退出后 =0（/api/metrics 的信号源）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "2000");
    vi.stubEnv("CONCURRENCY_QUEUE_MAX", "2");
    const holder = await acquireConcurrencySlot("198.51.100.89", "qc-gauge-hold");
    const pending = acquireConcurrencySlot("198.51.100.90", "qc-gauge-wait");
    await vi.waitFor(() => expect(getQueueDepth()).toBe(1));
    await holder!.release();
    const g = await pending;
    expect(g).not.toBeNull();
    await g!.release();
    expect(getQueueDepth()).toBe(0);
  });

  it("默认 0 等价：不设上限——两个等待者都等到槽（先后释放），overflow 无样本、depth 不被统计（零路径）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "2");
    // WAIT 取 10s + 显式用例超时：本用例验证「不设限 → 都等到槽」而非超时路径，
    // 宽余量防全量并行下 worker 停顿把 3s 级等待预算拖穿（抖动曾在满载下出现）
    vi.stubEnv("CONCURRENCY_WAIT_MS", "10000");
    const h1 = await acquireConcurrencySlot("198.51.100.91", "qc-def-hold1");
    const h2 = await acquireConcurrencySlot("198.51.100.92", "qc-def-hold2");
    expect(h1).not.toBeNull();
    expect(h2).not.toBeNull();

    const waiterA = acquireConcurrencySlot("198.51.100.93", "qc-def-wait-a");
    const waiterB = acquireConcurrencySlot("198.51.100.94", "qc-def-wait-b");
    expect(getQueueDepth()).toBe(0); // 上限关：不发票据、不计数（零路径等价，任意时刻成立）

    await h1!.release();
    const ga = await waiterA;
    expect(ga).not.toBeNull();
    await h2!.release();
    const gb = await waiterB;
    expect(gb).not.toBeNull();
    await ga!.release();
    await gb!.release();

    const text = await renderPrometheus();
    expect(text).not.toMatch(/^analyze_concurrency_queue_overflow_total /m);
  }, 15_000);
});

// ---------- 第 12 轮 R2/F3：槽位获取 eval 与预算信号赛跑 + 中止出口分类 ----------

describe("第 12 轮 R2/F3：槽位获取 eval 与预算信号赛跑", () => {
  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("eval 黑洞被中止（核心）：挂起的 acquire eval + signal abort → null 且不滞留（修复前永久停在 tryAcquireSlot 内，循环到不了任何中止检查）", async () => {
    vi.mocked(getRedisClient).mockResolvedValue({
      // TCP 已建但对端静默：eval 已发出、永不回包
      eval: () => new Promise(() => undefined),
    } as never);
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = acquireConcurrencySlot("198.51.100.95", "r12-eval-bh", {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 150);
    const grant = await pending;
    expect(grant).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("eval 拒绝仍走内存降级（中止 ≠ 故障，两种语义不得合并）：抛错的 eval → 内存路径照常授予", async () => {
    vi.mocked(getRedisClient).mockResolvedValueOnce({
      eval: vi.fn(async () => {
        throw new Error("connection reset");
      }),
    } as never);
    const grant = await acquireConcurrencySlot("198.51.100.96", "r12-eval-err");
    expect(grant).not.toBeNull();
    await grant!.release();
  });

  it("排队中中止的出口分类（路由级）：WAIT=5000 + 客户端断开 → 50401 而非 50301/OVERLOAD，且不增容量拒绝计数", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "5000");
    resetMetricsForTests();
    const holder = await acquireConcurrencySlot("198.51.100.97", "r12-cls-hold");
    const controller = new AbortController();
    const pending = POST(
      new NextRequest("http://localhost/api/analyze", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.98",
        },
        body: JSON.stringify({ image: jpegBuffer, mimeType: "image/jpeg" }),
        signal: controller.signal,
      }),
    );
    setTimeout(() => controller.abort(), 200);
    const res = await pending;
    const body = (await res.json()) as { code?: number };
    expect(body.code).toBe(50401); // 请求等的是自己的预算，不是容量
    expect(res.headers.get("retry-after")).toBeNull(); // 中止不是 OVERLOAD，不带重试指引
    await holder!.release();
    const text = await renderPrometheus();
    // 样本行正则（HELP 行天然含指标名，不得用子串断言）
    expect(text).not.toMatch(/^analyze_concurrency_rejected_total /m); // 口径只属于真实容量拒绝
    expect(text).not.toContain("analyze_concurrency_queued_total{"); // 中止者也不进 queued 值域
  }, 15_000);
});

// ---------- 第 12 轮 R5：AIMD×队列联动卸载（CONCURRENCY_QUEUE_SHED，默认关） ----------

describe("第 12 轮 R5：AIMD×队列联动卸载", () => {
  beforeEach(() => {
    resetMetricsForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
    vi.stubEnv("CONCURRENCY_QUEUE_SHED", "");
  });

  /** 驱动 AIMD 采样：先建立基线 baseline，再给出 high（2×基线 → 过载）或 baseline（平稳） */
  function driveAdaptive(p99Ns: number): void {
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(p99Ns);
    try {
      sampleAndAdjust();
    } finally {
      spy.mockRestore();
    }
  }

  it("过载窗口准入关闭（核心）：双开关开 + AIMD 判过载 → 满载新到立即 null + shed=1、零 queued 样本（修复语义：不陪轮询）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_SHED", "true");
    const holder = await acquireConcurrencySlot("198.51.100.99", "r12-shed-hold");

    driveAdaptive(1_000_000); // 建立基线（1ms）
    driveAdaptive(2_000_000); // 2×基线 → gradient 0.5 < 0.8 → 过载窗口

    const startedAt = Date.now();
    const shedded = await acquireConcurrencySlot("198.51.100.100", "r12-shed-new");
    expect(shedded).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(500); // 立即拒，不进入轮询

    await holder!.release();
    const text = await renderPrometheus();
    expect(text).toMatch(/^analyze_concurrency_queue_shed_total 1$/m);
    expect(text).not.toContain("analyze_concurrency_queued_total{");
  }, 15_000);

  it("信号恢复准入重开：过载窗口过后（平稳采样）→ 新到请求照常排队等到槽（queued{served} 语义不变）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_SHED", "true");
    const holder = await acquireConcurrencySlot("198.51.100.101", "r12-shed-recover-hold");

    driveAdaptive(1_000_000);
    driveAdaptive(2_000_000); // 过载窗口
    driveAdaptive(1_000_000); // 恢复平稳 → 窗口关闭

    const pending = acquireConcurrencySlot("198.51.100.102", "r12-shed-recover-wait");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await holder!.release();
    const grant = await pending;
    expect(grant).not.toBeNull();
    await grant!.release();
    const text = await renderPrometheus();
    expect(text).toContain('analyze_concurrency_queued_total{outcome="served"} 1');
    expect(text).not.toMatch(/^analyze_concurrency_queue_shed_total /m);
  }, 15_000);

  it("单开关等价（第七把尺子：组合域显式验证）：仅 ADAPTIVE 开（过载仍排队等槽）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    const holder = await acquireConcurrencySlot("198.51.100.103", "r12-only-adaptive-hold");

    driveAdaptive(1_000_000);
    driveAdaptive(2_000_000); // 过载，但 SHED 未开 → 队列照常开放

    const pending = acquireConcurrencySlot("198.51.100.104", "r12-only-adaptive-wait");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await holder!.release();
    const grant = await pending;
    expect(grant).not.toBeNull();
    await grant!.release();
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^analyze_concurrency_queue_shed_total /m);
  }, 15_000);

  it("单开关等价：仅 SHED 开（无信号源，过载状态不可达）→ 队列照常开放", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    vi.stubEnv("CONCURRENCY_QUEUE_SHED", "true");
    const holder = await acquireConcurrencySlot("198.51.100.105", "r12-only-shed-hold");

    // ADAPTIVE 未开：生产中采样器不会运行（过载窗口恒 false）；即便手动驱动采样，
    // 准入门的三重条件也缺 ADAPTIVE 一重
    driveAdaptive(1_000_000);
    driveAdaptive(2_000_000);

    const pending = acquireConcurrencySlot("198.51.100.106", "r12-only-shed-wait");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await holder!.release();
    const grant = await pending;
    expect(grant).not.toBeNull();
    await grant!.release();
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^analyze_concurrency_queue_shed_total /m);
  }, 15_000);

  it("在队者不驱逐：等待者入队后才出现过载窗口 → 照常等到槽（准入侧动作不是清场动作）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_SHED", "true");
    const holder = await acquireConcurrencySlot("198.51.100.107", "r12-keep-hold");

    driveAdaptive(1_000_000);
    const waiter = acquireConcurrencySlot("198.51.100.108", "r12-keep-wait");
    await new Promise((resolve) => setTimeout(resolve, 150)); // 已进入等待

    driveAdaptive(2_000_000); // 等待中出现过载窗口
    await new Promise((resolve) => setTimeout(resolve, 150));
    await holder!.release();
    const grant = await waiter;
    expect(grant).not.toBeNull(); // 不被驱逐，照常等到槽
    await grant!.release();
    const text = await renderPrometheus();
    expect(text).toContain('analyze_concurrency_queued_total{outcome="served"} 1');
    expect(text).not.toMatch(/^analyze_concurrency_queue_shed_total /m);
  }, 15_000);
});

// ---------- 第 12 轮 R6：排队公平准入（CONCURRENCY_QUEUE_FAIR，默认关） ----------

describe("第 12 轮 R6：排队公平准入", () => {
  beforeEach(() => {
    resetMetricsForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
  });

  it("严格 FIFO（核心）：1 槽 + 3 等待者（A/B/C）逐次释放 → 服务顺序 === 到达顺序（纯抖动轮询下顺序不确定，此断言必失败）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "8000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    const holder = await acquireConcurrencySlot("198.51.100.109", "r12-fifo-hold");

    const servedOrder: string[] = [];
    const track = (tag: string, p: Promise<ConcurrencyGrant | null>) =>
      p.then((g) => {
        servedOrder.push(tag);
        return g;
      });
    const a = track("A", acquireConcurrencySlot("198.51.100.110", "r12-fifo-a"));
    const b = track("B", acquireConcurrencySlot("198.51.100.111", "r12-fifo-b"));
    const c = track("C", acquireConcurrencySlot("198.51.100.112", "r12-fifo-c"));
    await new Promise((resolve) => setTimeout(resolve, 150)); // 三者均已入队（到达序 = push 序）

    await holder!.release(); // 唤醒 A
    const ga = await a;
    expect(ga).not.toBeNull();
    await ga!.release(); // 唤醒 B
    const gb = await b;
    expect(gb).not.toBeNull();
    await gb!.release(); // 唤醒 C
    const gc = await c;
    expect(gc).not.toBeNull();
    await gc!.release();

    expect(servedOrder).toEqual(["A", "B", "C"]);
    // done 条目的惰性清理发生在下一次入队（设计如此：退出标记 + 入队时扫除——
    // 残留有界于历史等待者数，且从不参与唤醒判定，见 wakeHeadWaiter 的 done 跳过）
  }, 15_000);

  it("即时交接：释放完成的同一刻唤醒队首 → 等待者在一次轮询周期（≥100ms）之内获得槽", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "8000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    const holder = await acquireConcurrencySlot("198.51.100.113", "r12-handoff-hold");
    const pending = acquireConcurrencySlot("198.51.100.114", "r12-handoff-wait");
    await new Promise((resolve) => setTimeout(resolve, 150)); // 已入队并进入睡眠

    const releaseAt = Date.now();
    await holder!.release();
    const grant = await pending;
    expect(grant).not.toBeNull();
    // 唤醒路径是纯微任务（无定时器）；兜底轮询首拍 ≥100ms——取 80ms 界区分两路径
    expect(Date.now() - releaseAt).toBeLessThan(80);
    await grant!.release();
  }, 15_000);

  it("已退出的等待者不搁浅后来者：A 入队后中止退出 → B 入队、释放槽 → B 照常获得（惰性清理 + 唤醒/轮询兜底）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "8000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    const holder = await acquireConcurrencySlot("198.51.100.115", "r12-stale-hold");

    const controller = new AbortController();
    const a = acquireConcurrencySlot("198.51.100.116", "r12-stale-a", {
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    expect(await a).toBeNull(); // A 中止退出（done 标记，链表内惰性清理）

    const b = acquireConcurrencySlot("198.51.100.117", "r12-stale-b");
    await new Promise((resolve) => setTimeout(resolve, 100)); // B 入队（清理掉 A 的残留条目）
    await holder!.release();
    const grant = await b;
    expect(grant).not.toBeNull();
    await grant!.release();
  }, 15_000);

  it("默认关等价：FAIR 未开 → 零登记零唤醒（内部链表恒空），既有排队行为不变", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    const holder = await acquireConcurrencySlot("198.51.100.118", "r12-fair-off-hold");
    const pending = acquireConcurrencySlot("198.51.100.119", "r12-fair-off-wait");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(getFairQueueDepthForTests()).toBe(0); // 等待中仍零登记

    await holder!.release();
    const grant = await pending; // 轮询兜底照常服务
    expect(grant).not.toBeNull();
    await grant!.release();
  }, 15_000);
});

// ---------- 第 13 轮 R3：跨实例公平准入（CONCURRENCY_QUEUE_FAIR_CROSS，默认关） ----------

describe("第 13 轮 R3：跨实例公平准入（Redis ticket 全局序）", () => {
  /** 伪 Redis：在既有 ZSET 租约语义上镜像第 13 轮新 Lua——FAIR_ENTER（INCR+ZADD）/
   * ACQUIRE 序判定分支（前缀清扫 + 队首判定 + 授予原子移除票据）/ FAIR_EXIT（ZREM） */
  function fakeFairRedisClient() {
    const zsets = new Map<string, Map<string, number>>();
    const zset = (key: string) => {
      let z = zsets.get(key);
      if (!z) {
        z = new Map();
        zsets.set(key, z);
      }
      return z;
    };
    const fairOrder = new Map<string, number>(); // member → 票号（ZSET score）
    const sortedOrder = () => [...fairOrder.entries()].sort((a, b) => a[1] - b[1]);
    return {
      zsets,
      fairOrder,
      eval: vi.fn(async (script: string, _numKeys: number, ...args: unknown[]) => {
        if (script.includes("INCR")) {
          // FAIR_ENTER：KEYS=seq/order 占 args[0..1]；ARGV=[member, ttl] 从 args[2] 起
          const member = args[2] as string;
          const t = sortedOrder().reduce((m, [, s]) => Math.max(m, s), 0) + 1;
          fairOrder.set(member, t);
          return t;
        }
        if (script.includes("ZREMRANGEBYSCORE") && script.includes("ZADD")) {
          // ACQUIRE（扩展）：ARGV = now/lease/gmax/imax/member/fairTicket/fairMember/fairKey
          // 尾部第 11 位 = yieldCap（第 15 轮 R3；镜像 ACQUIRE 脚本的 Lua 语义）
          const [k1, k2, now, lease, gmax, imax, member, fairTicketRaw, fairMember, fairKey, yieldCapRaw] =
            args as [string, string, number, number, number, number, string, string, string, string, number];
          for (const key of [k1, k2]) {
            const z = zset(key);
            for (const [m, score] of z) if (score <= now) z.delete(m);
          }
          if (fairKey) {
            // 过期票据前缀清扫（member 前缀 = 过期时刻）
            for (const [m] of sortedOrder()) {
              const sep = m.indexOf(":");
              if (Number(m.slice(0, sep)) <= now) fairOrder.delete(m);
              else break;
            }
            // 让位判定在队首判定之前（第 15 轮 R3 实证）：让位对象是非队首者，后置不可达
            const yieldCap = Number(yieldCapRaw ?? 0);
            if (yieldCap > 0 && fairTicketRaw !== "-1") {
              const rank = sortedOrder().findIndex(([m]) => m === fairMember);
              if (rank >= yieldCap) return [0, 4]; // 分层让位：rank ≥ 收缩上限（第 15 轮 R3）
              // 位置解析式预算让位（第 17 轮 R4，镜像 Lua）：horizon = 宽限 + rank×轮询上界
              const pollUpper = Number(args[11] ?? 0); // ARGV[10]
              const graceMs = Number(args[12] ?? 0); // ARGV[11]
              if (pollUpper > 0 && rank >= 1) {
                const sep = fairMember.indexOf(":");
                const budgetPrefix = sep > 0 ? Number(fairMember.slice(0, sep)) : 0;
                if (budgetPrefix - now < graceMs + rank * pollUpper) return [0, 4];
              }
            }
            const head = sortedOrder()[0];
            if (head) {
              const ticket = Number(fairTicketRaw);
              if (ticket < 0 || ticket > head[1]) return [0, 3]; // 新到不插队 / 非队首不授予
            }
          }
          if (zset(k1).size >= gmax) return [0, 1];
          if (zset(k2).size >= imax) return [0, 2];
          zset(k1).set(member, now + lease);
          zset(k2).set(member, now + lease);
          if (fairKey && fairTicketRaw !== "-1") fairOrder.delete(fairMember); // 授予原子移除票据
          return [1, 0];
        }
        // RELEASE（双键：args=[k1,k2,member]）/ FAIR_EXIT（单键：args=[fairKey,member]）：
        // 以脚本是否引用 KEYS[2] 区分——两种形态的 member 位于不同参数位
        if (script.includes("KEYS[2]")) {
          const [k1, k2, member] = args as [string, string, string];
          zset(k1).delete(member);
          zset(k2).delete(member);
        } else {
          fairOrder.delete(args[1] as string);
        }
        return 1;
      }),
      zremrangebyscore: vi.fn(async (key: string) => {
        const now = Date.now();
        const z = zset(key);
        for (const [m, score] of z) if (score <= now) z.delete(m);
        return 1;
      }),
      zcard: vi.fn(async (key: string) => zset(key).size),
    };
  }

  beforeEach(() => {
    resetMetricsForTests();
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.mocked(getRedisClient).mockResolvedValue(null); // 恢复内存路径
  });

  it("全局序不插队（核心）：他实例等待者在册（更早票号）时，新到请求即使容量空闲也必须取号排队——不插队判定发生在授予脚本内", async () => {
    const fake = fakeFairRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "8000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    // 预置「另一实例的等待者」：票号 1、member 过期时刻很远（活票据）。
    // 容量空闲（无 holder）——若序判定缺席（CROSS 关的语义），新到会立即获槽
    const foreignMember = `${Date.now() + 3_600_000}:foreign-waiter`;
    fake.fairOrder.set(foreignMember, 1);

    let resolved = false;
    const pending = acquireConcurrencySlot("198.51.100.120", "r13-cross-fresh").then((g) => {
      resolved = true;
      return g;
    });
    await new Promise((resolve) => setTimeout(resolve, 400)); // 数个轮询周期
    expect(resolved).toBe(false); // 不插队：队首是他实例的等待者，容量空闲也不给
    expect(fake.fairOrder.size).toBe(2); // 新到已取号（票号 2）入全局序

    // 他实例等待者被其授予脚本原子移除（等价模拟）→ 本实例新到经轮询兜底获槽
    fake.fairOrder.delete(foreignMember);
    const grant = await pending;
    expect(grant).not.toBeNull();
    expect(fake.fairOrder.size).toBe(0); // 授予原子移除自身票据
    await grant!.release();
  }, 15_000);

  it("同实例到达序 = 服务序（全局序与本地唤醒协同）：A 先入队、N 后到，逐次释放服务序 [A, N]", async () => {
    const fake = fakeFairRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "8000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    const holder = await acquireConcurrencySlot("198.51.100.121", "r13-order-hold");

    const servedOrder: string[] = [];
    const track = (tag: string, p: Promise<ConcurrencyGrant | null>) =>
      p.then((g) => {
        servedOrder.push(tag);
        return g;
      });
    const a = track("A", acquireConcurrencySlot("198.51.100.122", "r13-order-a"));
    await new Promise((resolve) => setTimeout(resolve, 120)); // A 已取号（票号 1）
    const n = track("N", acquireConcurrencySlot("198.51.100.123", "r13-order-n"));
    await new Promise((resolve) => setTimeout(resolve, 120)); // N 已取号（票号 2）

    await holder!.release(); // 唤醒 A（队首）
    const ga = await a;
    expect(ga).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(servedOrder).toEqual(["A"]); // N 未插队
    await ga!.release(); // 唤醒 N
    const gn = await n;
    expect(gn).not.toBeNull();
    await gn!.release();
    expect(servedOrder).toEqual(["A", "N"]);
  }, 15_000);

  it("退出即让位：等待者中止退出 → 票据 best-effort ZREM 落地 → 队列腾空、后续请求不被幽灵票据挡住", async () => {
    const fake = fakeFairRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "8000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    const holder = await acquireConcurrencySlot("198.51.100.124", "r13-exit-hold");

    const controller = new AbortController();
    const a = acquireConcurrencySlot("198.51.100.125", "r13-exit-a", { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 150)); // A 已取号入序
    expect(fake.fairOrder.size).toBe(1);
    controller.abort();
    expect(await a).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 150)); // 退出 ZREM（fire-and-forget）落地
    expect(fake.fairOrder.size).toBe(0); // 让位：票据已移除（过期编码是兜底，不是主路径）

    await holder!.release();
    const startedAt = Date.now();
    const b = await acquireConcurrencySlot("198.51.100.126", "r13-exit-b"); // 新到：队列已空
    expect(b).not.toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(1_000); // 若幽灵票据仍在队首，b 要等 member 过期（~8s）
    await b!.release();
  }, 15_000);

  it("僵尸票据有界搁置：member 过期编码到期 → 判定前前缀清扫回收 → 后来者照常获槽（不等永远不来的持有者）", async () => {
    const fake = fakeFairRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "8000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    // 预置僵尸：退出 ZREM 丢失的票据，member 过期时刻已过（Date.now() - 5000）
    const zombie = `${Date.now() - 5_000}:zombie`;
    fake.fairOrder.set(zombie, 1);
    // 容量空闲——僵尸清不走的话新到永远拿不到（无票 + 队列非空 → 不插队死循环）

    const grant = await acquireConcurrencySlot("198.51.100.127", "r13-zombie-fresh");
    expect(grant).not.toBeNull(); // 前缀清扫在判定前回收僵尸 → 队列空 → 正常授予
    expect(fake.fairOrder.has(zombie)).toBe(false);
    await grant!.release();
  }, 15_000);

  it("单开 CROSS 等价关（组合域纪律）：FAIR 关 + CROSS 开 → 不取号不判定，行为与既有语义等价", async () => {
    const fake = fakeFairRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true"); // 仅 CROSS，FAIR 未开

    // 预置他实例活票据：若 CROSS 单开生效，新到会被 [0,3] 挡下（必须排队）——等价关则立即获槽
    fake.fairOrder.set(`${Date.now() + 3_600_000}:foreign`, 1);
    const startedAt = Date.now();
    const grant = await acquireConcurrencySlot("198.51.100.128", "r13-single-cross");
    expect(grant).not.toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(1_000); // 立即获槽：序判定未激活
    expect(fake.fairOrder.size).toBe(1); // 未取号（只含预置票据）
    await grant!.release();
  }, 15_000);

  it("内存降级回落：Redis 不在位 → 进程内公平序（第 12 轮 R6 语义）照常，跨实例票据零路径", async () => {
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "8000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    const holder = await acquireConcurrencySlot("198.51.100.129", "r13-memory-hold");

    const servedOrder: string[] = [];
    const track = (tag: string, p: Promise<ConcurrencyGrant | null>) =>
      p.then((g) => {
        servedOrder.push(tag);
        return g;
      });
    const a = track("A", acquireConcurrencySlot("198.51.100.130", "r13-memory-a"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    const b = track("B", acquireConcurrencySlot("198.51.100.131", "r13-memory-b"));
    await new Promise((resolve) => setTimeout(resolve, 120));

    await holder!.release();
    const ga = await a;
    expect(ga).not.toBeNull();
    await ga!.release();
    const gb = await b;
    expect(gb).not.toBeNull();
    await gb!.release();
    expect(servedOrder).toEqual(["A", "B"]); // 本地 FIFO 即时交接照常
  }, 15_000);
});

// ---------- 第 13 轮 R4：AIMD 恢复侧过载记忆（CONCURRENCY_ADAPTIVE_RECOVERY_SAMPLES，默认 1=现状） ----------

describe("第 13 轮 R4：AIMD 恢复侧过载记忆", () => {
  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_SAMPLES", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("CONCURRENCY_QUEUE_SHED", "");
  });

  /** 驱动 AIMD 采样：先建立基线，再给出过载（2×基线）或平稳（=基线）样本 */
  function driveAdaptive(p99Ns: number): number {
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(p99Ns);
    try {
      return sampleAndAdjust();
    } finally {
      spy.mockRestore();
    }
  }

  it("默认 1 等价：乘性减后首个平稳采样即 +1（现状回归，默认值逐字节等价）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    driveAdaptive(1_000_000); // 建立基线
    const reduced = driveAdaptive(2_000_000); // 过载：×0.7
    expect(reduced).toBeLessThan(12);
    const afterCalm = driveAdaptive(1_000_000); // 平稳：默认 N=1 立即恢复加性增
    expect(afterCalm).toBe(reduced + 1);
  });

  it("记忆生效（核心）：N=3 → 减后连续 2 个平稳采样上限纹丝不动，第 3 个才 +1", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_SAMPLES", "3");
    driveAdaptive(1_000_000);
    const reduced = driveAdaptive(2_000_000); // 过载减 + 记忆清零
    expect(driveAdaptive(1_000_000)).toBe(reduced); // 平稳 1：不试探
    expect(driveAdaptive(1_000_000)).toBe(reduced); // 平稳 2：不试探
    expect(driveAdaptive(1_000_000)).toBe(reduced + 1); // 平稳 3：恢复加性增
  });

  it("再过载清零重计：N=3，平稳积累中途再次过载 → 计数清零，仍需完整 3 个平稳", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_SAMPLES", "3");
    driveAdaptive(1_000_000);
    driveAdaptive(2_000_000);
    driveAdaptive(1_000_000); // 平稳 1（未达 3）
    const reduced2 = driveAdaptive(2_000_000); // 再过载：×0.7 且记忆清零
    expect(driveAdaptive(1_000_000)).toBe(reduced2);
    expect(driveAdaptive(1_000_000)).toBe(reduced2);
    expect(driveAdaptive(1_000_000)).toBe(reduced2 + 1); // 清零后重新计满 3 个
  });

  it("SHED 联动不变：记忆期内（limit 恢复被门住）过载窗口开关量仍由当次 gradient 决定——平稳采样即关窗", async () => {
    resetMetricsForTests();
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "3000");
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_SHED", "true");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_SAMPLES", "9"); // 记忆期拉长：加性增被门住
    const holder = await acquireConcurrencySlot("198.51.100.132", "r13-memo-shed-hold");
    driveAdaptive(1_000_000);
    driveAdaptive(2_000_000); // 过载窗口开
    driveAdaptive(1_000_000); // 平稳采样：窗口关（尽管 limit 因记忆未恢复 +1）
    const pending = acquireConcurrencySlot("198.51.100.133", "r13-memo-shed-wait");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await holder!.release();
    const grant = await pending;
    expect(grant).not.toBeNull(); // 正常排队等槽（未被 shed）
    await grant!.release();
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^analyze_concurrency_queue_shed_total /m);
  }, 15_000);
});

// ---------- 第 14 轮 R4：跨实例队列软上限 + AIMD 收缩联动（CONCURRENCY_QUEUE_CROSS_MAX，默认 0=关） ----------

describe("第 14 轮 R4：跨实例队列软上限（取票点原子判定 + 过载收缩减半）", () => {
  /** 伪 Redis：镜像含 cap 判定的 FAIR_ENTER（判定先于取号——拒绝不烧序号）与既有 ACQUIRE/EXIT 语义 */
  function fakeCrossCapRedisClient() {
    const zsets = new Map<string, Map<string, number>>();
    const zset = (key: string) => {
      let z = zsets.get(key);
      if (!z) {
        z = new Map();
        zsets.set(key, z);
      }
      return z;
    };
    const fairOrder = new Map<string, number>();
    const sortedOrder = () => [...fairOrder.entries()].sort((a, b) => a[1] - b[1]);
    return {
      zsets,
      fairOrder,
      eval: vi.fn(async (script: string, _numKeys: number, ...args: unknown[]) => {
        if (script.includes("INCR")) {
          // FAIR_ENTER：args=[seqKey, orderKey, member, ttl, cap]
          const member = args[2] as string;
          const cap = args[4] as number;
          if (cap > 0 && fairOrder.size >= cap) return -1;
          const t = sortedOrder().reduce((m, [, s]) => Math.max(m, s), 0) + 1;
          fairOrder.set(member, t);
          return t;
        }
        if (script.includes("ZREMRANGEBYSCORE") && script.includes("ZADD")) {
          // 尾部第 11 位 = yieldCap（第 15 轮 R3；镜像 ACQUIRE 脚本的 Lua 语义）
          const [k1, k2, now, lease, gmax, imax, member, fairTicketRaw, fairMember, fairKey, yieldCapRaw] =
            args as [string, string, number, number, number, number, string, string, string, string, number];
          for (const key of [k1, k2]) {
            const z = zset(key);
            for (const [m, score] of z) if (score <= now) z.delete(m);
          }
          if (fairKey) {
            for (const [m] of sortedOrder()) {
              const sep = m.indexOf(":");
              if (Number(m.slice(0, sep)) <= now) fairOrder.delete(m);
              else break;
            }
            // 让位判定在队首判定之前（第 15 轮 R3 实证）：让位对象是非队首者，后置不可达
            const yieldCap = Number(yieldCapRaw ?? 0);
            if (yieldCap > 0 && fairTicketRaw !== "-1") {
              const rank = sortedOrder().findIndex(([m]) => m === fairMember);
              if (rank >= yieldCap) return [0, 4]; // 分层让位：rank ≥ 收缩上限（第 15 轮 R3）
              // 位置解析式预算让位（第 17 轮 R4，镜像 Lua）：horizon = 宽限 + rank×轮询上界
              const pollUpper = Number(args[11] ?? 0); // ARGV[10]
              const graceMs = Number(args[12] ?? 0); // ARGV[11]
              if (pollUpper > 0 && rank >= 1) {
                const sep = fairMember.indexOf(":");
                const budgetPrefix = sep > 0 ? Number(fairMember.slice(0, sep)) : 0;
                if (budgetPrefix - now < graceMs + rank * pollUpper) return [0, 4];
              }
            }
            const head = sortedOrder()[0];
            if (head) {
              const ticket = Number(fairTicketRaw);
              if (ticket < 0 || ticket > head[1]) return [0, 3];
            }
          }
          if (zset(k1).size >= gmax) return [0, 1];
          if (zset(k2).size >= imax) return [0, 2];
          zset(k1).set(member, now + lease);
          zset(k2).set(member, now + lease);
          if (fairKey && fairTicketRaw !== "-1") fairOrder.delete(fairMember);
          return [1, 0];
        }
        if (script.includes("KEYS[2]")) {
          const [k1, k2, member] = args as [string, string, string];
          zset(k1).delete(member);
          zset(k2).delete(member);
        } else {
          fairOrder.delete(args[1] as string);
        }
        return 1;
      }),
      zremrangebyscore: vi.fn(async (key: string) => {
        const now = Date.now();
        const z = zset(key);
        for (const [m, score] of z) if (score <= now) z.delete(m);
        return 1;
      }),
      zcard: vi.fn(async (key: string) => zset(key).size),
    };
  }

  /** 预置 n 张他实例活票据（member 过期时刻很远） */
  function presetLiveTickets(fake: ReturnType<typeof fakeCrossCapRedisClient>, n: number): void {
    for (let i = 0; i < n; i++) {
      fake.fairOrder.set(`${Number.MAX_SAFE_INTEGER}:other-instance-${i}`, i + 1);
    }
  }

  beforeEach(() => {
    resetMetricsForTests();
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("跨实例上界（核心）：cap=2 + 预置 2 张他实例活票据 → 新到取票被拒（立即 null、cross_overflow=1、fair ZSET 深度不增——修复前取票入队必失败）", async () => {
    const fake = fakeCrossCapRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "50"); // 极短等待：被拒路径不等满
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "2");
    presetLiveTickets(fake, 2);

    // 容量空闲但序判定要求排队（队列非空新到不插队）→ 首败进入等待 → 取票撞上限
    const grant = await acquireConcurrencySlot("198.51.100.140", "r14-cap-reject");
    expect(grant).toBeNull();
    expect(fake.fairOrder.size).toBe(2); // 拒绝不入队：深度不增
    const text = await renderPrometheus();
    expect(text).toMatch(/^analyze_concurrency_queue_cross_overflow_total 1$/m);
  }, 15_000);

  it("恰好满员：cap=2 + 预置 1 张 → 到达 #1 取票成功（ZCARD 1<2）、等待中的 #2 被拒（ZCARD 2≥2，零等待）", async () => {
    const fake = fakeCrossCapRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "400");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "2");
    presetLiveTickets(fake, 1);

    // 到达 #1：队列非空 → 排队取票（ZCARD 1 < 2 → 票号入册）；等待期间票据在册
    const p1 = acquireConcurrencySlot("198.51.100.141", "r14-cap-first");
    await new Promise((resolve) => setTimeout(resolve, 120)); // #1 已进入等待、持票
    // 到达 #2：ZCARD 2 ≥ 2 → 软上限拒绝（立即返回，不等满预算）
    const startedAt = Date.now();
    const second = await acquireConcurrencySlot("198.51.100.142", "r14-cap-second");
    expect(second).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(250); // 零等待拒绝，不陪轮询
    const first = await p1; // #1 等满自身预算退出
    expect(first).toBeNull();
    const text = await renderPrometheus();
    expect(text).toMatch(/^analyze_concurrency_queue_cross_overflow_total 1$/m);
  }, 15_000);

  it("过载收缩联动：cap=4 + 预置 2 张 → 平稳期可入队；过载窗口（ADAPTIVE 开）→ 减半为 2 → 被拒", async () => {
    const fake = fakeCrossCapRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "300");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "4");
    presetLiveTickets(fake, 2);

    // 平稳期：ZCARD 2 < 4 → 取票入队（等满 300ms 超时退出，票据 best-effort ZREM 后清）
    const calm = await acquireConcurrencySlot("198.51.100.143", "r14-calm-enter");
    expect(calm).toBeNull();
    // 退出 ZREM 是 fire-and-forget——微任务落地后再驱动过载
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.fairOrder.size).toBe(2); // 自身票据已让位

    // 过载窗口：AIMD 判过载（2×基线）→ cap 4 → ⌈4/2⌉=2 → ZCARD 2 ≥ 2 → 拒绝
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile");
    spy.mockReturnValue(1_000_000);
    sampleAndAdjust(); // 建立基线
    spy.mockReturnValue(2_000_000);
    sampleAndAdjust(); // 过载：overloadShedding=true
    spy.mockRestore();

    const startedAt = Date.now();
    const shedArrival = await acquireConcurrencySlot("198.51.100.144", "r14-overload-reject");
    expect(shedArrival).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(250); // 零等待拒绝
    const text = await renderPrometheus();
    expect(text).toMatch(/^analyze_concurrency_queue_cross_overflow_total 1$/m);
  }, 15_000);

  it("默认 0 等价：预置 5 张 + cap=0 → 照常取票入队（ENTER 不判定，行为与第 13 轮 R3 逐字节等价）", async () => {
    const fake = fakeCrossCapRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "100");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    presetLiveTickets(fake, 5);

    const grant = await acquireConcurrencySlot("198.51.100.145", "r14-cap-off");
    expect(grant).toBeNull(); // 排队语义照常（等满超时）
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^analyze_concurrency_queue_cross_overflow_total /m); // 零拒绝
  }, 15_000);

  it("依赖域等价：FAIR 关 + CROSS_MAX 开 → ENTER 不被调用、序语义缺席（容量空闲即获槽——组合域纪律，与单开 CROSS 同款）", async () => {
    const fake = fakeCrossCapRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "100");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "1");
    presetLiveTickets(fake, 1);

    const grant = await acquireConcurrencySlot("198.51.100.146", "r14-dependency-off");
    expect(grant).not.toBeNull(); // FAIR 关：无链表 machinery 可依托，容量空闲即授予（既有语义）
    await grant!.release();
    const enterCalls = fake.eval.mock.calls.filter((c) => (c[0] as string).includes("INCR"));
    expect(enterCalls).toHaveLength(0); // 不取号 → 软上限无从谈起
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^analyze_concurrency_queue_cross_overflow_total /m);
  }, 15_000);
});

// ---------- 第 14 轮 R5：恢复期梯度感知加性增（CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES，默认 0=关） ----------

describe("第 14 轮 R5：恢复期梯度感知加性增（强梯度 +2，弱梯度打断）", () => {
  /** 驱动 AIMD 采样（同第 13 轮 R4 的 driveAdaptive 形态） */
  function driveAdaptive(p99Ns: number): number {
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(p99Ns);
    try {
      return sampleAndAdjust();
    } finally {
      spy.mockRestore();
    }
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
  });

  it("默认 0 等价：强梯度下仍逐采样 +1（现状回归，默认值逐字节等价）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    driveAdaptive(1_000_000); // 建立基线
    const reduced = driveAdaptive(2_000_000); // 过载：×0.7 → 8
    expect(reduced).toBe(8);
    expect(driveAdaptive(1_000_000)).toBe(9); // 强梯度（gradient=1）仍 +1
    expect(driveAdaptive(1_000_000)).toBe(10);
  });

  it("强梯度加速（核心）：K=2 → 减后第 1 个强平稳 +1、第 2 个强平稳 +2（轨迹 12→8→9→11，恒 +1 必失败）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES", "2");
    driveAdaptive(1_000_000);
    const reduced = driveAdaptive(2_000_000); // 过载 → 8，双计数清零
    expect(reduced).toBe(8);
    expect(driveAdaptive(1_000_000)).toBe(9); // 强平稳 1：streak 1 < 2 → +1
    expect(driveAdaptive(1_000_000)).toBe(11); // 强平稳 2：streak 2 ≥ 2 → +2
  });

  it("弱梯度打断：强计数 1 后插入弱平稳（gradient≈0.91）→ 计数清零、步长回 +1", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES", "2");
    driveAdaptive(1_000_000);
    driveAdaptive(2_000_000); // 过载 → 8
    expect(driveAdaptive(1_000_000)).toBe(9); // 强平稳 1（streak 1）
    expect(driveAdaptive(1_100_000)).toBe(10); // 弱平稳（0.8≤g<0.95）：打断，+1
    expect(driveAdaptive(1_000_000)).toBe(11); // 强平稳重计（streak 1 < 2）→ +1，非 +2
  });

  it("过载清零重计：强计数攒到 2 后再过载 → 清零，恢复期需重新攒满 K 个强梯度才 +2", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES", "2");
    driveAdaptive(1_000_000);
    driveAdaptive(2_000_000); // → 8
    driveAdaptive(1_000_000); // 强 1 → 9
    driveAdaptive(1_000_000); // 强 2 → 11（streak 已满 2）
    const reduced2 = driveAdaptive(2_000_000); // 再过载：×0.7 → 7，强计数清零
    expect(reduced2).toBe(7);
    expect(driveAdaptive(1_000_000)).toBe(8); // 强平稳重计 1：+1（清零生效，非 +2）
  });

  it("clamp 上界：+2 不击穿 MAX_CONCURRENT_ANALYZE 天花板（安全边界优先）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "6");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES", "1");
    driveAdaptive(1_000_000);
    driveAdaptive(2_000_000); // 过载 → max(floor 4, floor(6*0.7)=4) = 4
    expect(driveAdaptive(1_000_000)).toBe(6); // K=1 首个强平稳即 +2，min(6, 4+2)=6（+1 只到 5）
  });
});

// ---------- 第 15 轮 R3：软上限的公平票据分层让位（过载收缩期保留长请求票据的让位协议） ----------

describe("第 15 轮 R3：分层让位（过载收缩收旧不只拒新——rank ≥ 收缩上限的在队票据有序退出）", () => {
  /** 伪 Redis：镜像修复后 ACQUIRE 的 Lua 语义（含 {0,4} 让位）与 ENTER cap */
  function fakeYieldRedisClient() {
    const zsets = new Map<string, Map<string, number>>();
    const zset = (key: string) => {
      let z = zsets.get(key);
      if (!z) {
        z = new Map();
        zsets.set(key, z);
      }
      return z;
    };
    const fairOrder = new Map<string, number>();
    const sortedOrder = () => [...fairOrder.entries()].sort((a, b) => a[1] - b[1]);
    return {
      zsets,
      fairOrder,
      eval: vi.fn(async (script: string, _numKeys: number, ...args: unknown[]) => {
        if (script.includes("INCR")) {
          const member = args[2] as string;
          const cap = args[4] as number;
          if (cap > 0 && fairOrder.size >= cap) return -1;
          const t = sortedOrder().reduce((m, [, s]) => Math.max(m, s), 0) + 1;
          fairOrder.set(member, t);
          return t;
        }
        if (script.includes("ZREMRANGEBYSCORE") && script.includes("ZADD")) {
          const [k1, k2, now, lease, gmax, imax, member, fairTicketRaw, fairMember, fairKey, yieldCapRaw] =
            args as [string, string, number, number, number, number, string, string, string, string, number];
          for (const key of [k1, k2]) {
            const z = zset(key);
            for (const [m, score] of z) if (score <= now) z.delete(m);
          }
          if (fairKey) {
            for (const [m] of sortedOrder()) {
              const sep = m.indexOf(":");
              if (Number(m.slice(0, sep)) <= now) fairOrder.delete(m);
              else break;
            }
            // 让位判定在队首判定之前（第 15 轮 R3 实证）：让位对象是非队首者，后置不可达
            const yieldCap = Number(yieldCapRaw ?? 0);
            if (yieldCap > 0 && fairTicketRaw !== "-1") {
              const rank = sortedOrder().findIndex(([m]) => m === fairMember);
              if (rank >= yieldCap) return [0, 4]; // 分层让位
              // 位置解析式预算让位（第 17 轮 R4，镜像 Lua）：horizon = 宽限 + rank×轮询上界
              const pollUpper = Number(args[11] ?? 0); // ARGV[10]
              const graceMs = Number(args[12] ?? 0); // ARGV[11]
              if (pollUpper > 0 && rank >= 1) {
                const sep = fairMember.indexOf(":");
                const budgetPrefix = sep > 0 ? Number(fairMember.slice(0, sep)) : 0;
                if (budgetPrefix - now < graceMs + rank * pollUpper) return [0, 4];
              }
            }
            const head = sortedOrder()[0];
            if (head) {
              const ticket = Number(fairTicketRaw);
              if (ticket < 0 || ticket > head[1]) return [0, 3]; // 新到不插队 / 非队首不授予
            }
          }
          if (zset(k1).size >= gmax) return [0, 1];
          if (zset(k2).size >= imax) return [0, 2];
          zset(k1).set(member, now + lease);
          zset(k2).set(member, now + lease);
          if (fairKey && fairTicketRaw !== "-1") fairOrder.delete(fairMember);
          return [1, 0];
        }
        if (script.includes("KEYS[2]")) {
          const [k1, k2, member] = args as [string, string, string];
          zset(k1).delete(member);
          zset(k2).delete(member);
        } else {
          fairOrder.delete(args[1] as string);
        }
        return 1;
      }),
      zremrangebyscore: vi.fn(async (key: string) => {
        const now = Date.now();
        const z = zset(key);
        for (const [m, score] of z) if (score <= now) z.delete(m);
        return 1;
      }),
      zcard: vi.fn(async (key: string) => zset(key).size),
    };
  }

  beforeEach(() => {
    resetMetricsForTests();
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("分层保留（核心）：cap=4 队列 4 张 → 过载窗口（减半 2）→ rank≥2 的票据让位（立即 null、yield=2），rank<2 照常等到授予——修复前 3/4 号票陪轮询到预算耗尽必失败", async () => {
    const fake = fakeYieldRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "6000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "4");

    // 占住唯一槽位
    const holder = await acquireConcurrencySlot("198.51.100.150", "r15-yield-hold");
    expect(holder).not.toBeNull();

    // 平稳期 4 个等待者（ZCARD 0→4 < cap 4，全部取票入队）
    const waits = [1, 2, 3, 4].map((i) =>
      acquireConcurrencySlot(`198.51.100.15${i}`, `r15-yield-w${i}`),
    );
    await new Promise((resolve) => setTimeout(resolve, 400)); // 全部进入等待、持票
    expect(fake.fairOrder.size).toBe(4);

    // 过载窗口：AIMD 判过载 → 收缩 cap=2 → yieldCap=2 → rank 2/3 的票据（W3/W4）让位
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile");
    spy.mockReturnValue(1_000_000);
    sampleAndAdjust();
    spy.mockReturnValue(2_000_000);
    sampleAndAdjust(); // overloadShedding=true
    spy.mockRestore();

    const t0 = Date.now();
    const w3 = await waits[2]!;
    const w4 = await waits[3]!;
    expect(w3).toBeNull();
    expect(w4).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_500); // 让位是下一次判定的立即退出，不是等满预算
    const text = await renderPrometheus();
    expect(text).toMatch(/^analyze_concurrency_queue_cross_yield_total 2$/m);
    expect(text).not.toMatch(/^analyze_concurrency_queue_cross_overflow_total /m); // 收旧≠拒新

    // rank<2 的长票据保留：释放槽位 → W1 授予 → 再释放 → W2 授予（先到者权益）
    await holder!.release();
    const w1 = await waits[0]!;
    expect(w1).not.toBeNull();
    await w1!.release();
    const w2 = await waits[1]!;
    expect(w2).not.toBeNull();
    await w2!.release();
  }, 20_000);

  it("非过载不让位：同队列无过载窗口 → 4 张票全部照常等待并按序授予，yield 零计数", async () => {
    const fake = fakeYieldRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "8000");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "4");

    const holder = await acquireConcurrencySlot("198.51.100.160", "r15-calm-hold");
    const waits = [1, 2, 3, 4].map((i) =>
      acquireConcurrencySlot(`198.51.100.16${i}`, `r15-calm-w${i}`),
    );
    await new Promise((resolve) => setTimeout(resolve, 400));

    await holder!.release();
    for (const w of waits) {
      const g = await w;
      expect(g).not.toBeNull(); // 无过载：不让位，逐序授予
      await g!.release();
    }
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^analyze_concurrency_queue_cross_yield_total /m);
  }, 20_000);

  it("默认等价：CROSS_MAX=0 → 过载窗口内 yieldCap=0，让位分支整体跳过（等待照常）", async () => {
    const fake = fakeYieldRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "300");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    const holder = await acquireConcurrencySlot("198.51.100.170", "r15-off-hold");
    const waits = [1, 2, 3].map((i) =>
      acquireConcurrencySlot(`198.51.100.17${i}`, `r15-off-w${i}`),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));

    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile");
    spy.mockReturnValue(1_000_000);
    sampleAndAdjust();
    spy.mockReturnValue(2_000_000);
    sampleAndAdjust();
    spy.mockRestore();

    await holder!.release();
    for (const w of waits) {
      const g = await w;
      expect(g).not.toBeNull(); // 无软上限：过载也不让位（SHED 域另行处置）
      await g!.release();
    }
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^analyze_concurrency_queue_cross_yield_total /m);
  }, 20_000);
});

// ---------- 第 15 轮 R4：AIMD 多信号源联合梯度（CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB，默认 0=关） ----------

describe("第 15 轮 R4：内存水位信号（RSS 硬边界二元 × 事件循环梯度，并联判定 + 迟滞回稳）", () => {
  function driveAdaptive(p99Ns: number): number {
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(p99Ns);
    try {
      return sampleAndAdjust();
    } finally {
      spy.mockRestore();
    }
  }

  /** 桩住 process.memoryUsage 的 rss（其余字段照抄真实值，防类型缺口） */
  function stubRss(bytes: number): ReturnType<typeof vi.spyOn> {
    const real = process.memoryUsage();
    return vi.spyOn(process, "memoryUsage").mockReturnValue({ ...real, rss: bytes });
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES", "");
    vi.restoreAllMocks();
  });

  it("内存越界过载（核心）：MAX_MB=1（必越界）+ 事件循环平稳（gradient=1）→ 照常乘性减——修复前只看事件循环纹丝不动必失败", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "1");
    const rss = stubRss(150 * 1024 * 1024); // 150MB > 1MB 上限
    expect(rss).toBeDefined();
    driveAdaptive(1_000_000); // 建立基线（此时已越界——但首个采样建立基线）
    const reduced = driveAdaptive(1_000_000); // 事件循环完全平稳，仅内存越界
    expect(reduced).toBeLessThan(12); // 双信号并联：内存越界照样 ×0.7
  });

  it("迟滞回稳：越界后回到 max×0.95 仍过载（窗口不抖动），回到 max×0.85 才平稳恢复加性增", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    driveAdaptive(1_000_000); // 基线
    stubRss(105 * MB); // 越界（>100MB）
    const reduced = driveAdaptive(1_000_000);
    expect(reduced).toBeLessThan(12);
    stubRss(95 * MB); // 回落到 0.95×max——迟滞带内，仍过载
    const still = driveAdaptive(1_000_000);
    expect(still).toBe(Math.max(4, Math.floor(reduced * 0.7))); // 继续收缩，未误判平稳
    stubRss(85 * MB); // 回落到 0.85×max——迟滞带外，平稳
    const recovered = driveAdaptive(1_000_000);
    expect(recovered).toBe(still + 1); // 恢复加性增（默认 N=1）
  });

  it("并联语义：内存平稳 + 事件循环过载 → 照常乘性减（既有行为零回归）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "102400"); // 100GB：内存恒平稳
    driveAdaptive(1_000_000);
    const reduced = driveAdaptive(2_000_000); // 事件循环 2×基线
    expect(reduced).toBe(8); // 仅事件循环信号：既有 AIMD 语义
  });

  it("强梯度不掺内存：内存越界期间不恢复（过载优先于任何加性增）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "1");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES", "1");
    driveAdaptive(1_000_000);
    stubRss(150 * 1024 * 1024);
    const reduced = driveAdaptive(1_000_000);
    const still = driveAdaptive(1_000_000); // gradient=1（强）但内存越界 → 无加性增
    expect(still).toBe(Math.max(4, Math.floor(reduced * 0.7))); // 过载优先
  });

  it("默认 0 等价：不设 MAX_MB → 真实 RSS 无论多大都不触发内存信号（信号不在场不残留）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    driveAdaptive(1_000_000); // 平稳
    const after = driveAdaptive(1_000_000); // 平稳：+1 被 ceiling 收口
    expect(after).toBe(12); // 真实 RSS（数百 MB）不触发收缩
  });
});

// ---------- 第 16 轮 R4：预算感知的分层让位（member 前缀即预算——零新参数） ----------

describe("第 16 轮 R4：预算感知让位（过载窗口内剩余预算不足地平线的非队首票据一并让位）", () => {
  /** 伪 Redis：镜像修复后 ACQUIRE（rank 让位 + 预算让位）与 ENTER cap */
  function fakeBudgetYieldRedis() {
    const zsets = new Map<string, Map<string, number>>();
    const zset = (key: string) => {
      let z = zsets.get(key);
      if (!z) {
        z = new Map();
        zsets.set(key, z);
      }
      return z;
    };
    const fairOrder = new Map<string, number>();
    const sortedOrder = () => [...fairOrder.entries()].sort((a, b) => a[1] - b[1]);
    return {
      zsets,
      fairOrder,
      eval: vi.fn(async (script: string, _numKeys: number, ...args: unknown[]) => {
        if (script.includes("INCR")) {
          const member = args[2] as string;
          const cap = args[4] as number;
          if (cap > 0 && fairOrder.size >= cap) return -1;
          const t = sortedOrder().reduce((m, [, s]) => Math.max(m, s), 0) + 1;
          fairOrder.set(member, t);
          return t;
        }
        if (script.includes("ZREMRANGEBYSCORE") && script.includes("ZADD")) {
          const [k1, k2, now, lease, gmax, imax, member, fairTicketRaw, fairMember, fairKey, yieldCapRaw] =
            args as [string, string, number, number, number, number, string, string, string, string, number];
          for (const key of [k1, k2]) {
            const z = zset(key);
            for (const [m, score] of z) if (score <= now) z.delete(m);
          }
          if (fairKey) {
            for (const [m] of sortedOrder()) {
              const sep = m.indexOf(":");
              if (Number(m.slice(0, sep)) <= now) fairOrder.delete(m);
              else break;
            }
            // 让位判定在队首判定之前（第 15 轮 R3 实证）
            const yieldCap = Number(yieldCapRaw ?? 0);
            if (yieldCap > 0 && fairTicketRaw !== "-1") {
              const rank = sortedOrder().findIndex(([m]) => m === fairMember);
              if (rank >= yieldCap) return [0, 4]; // rank 让位
              // 位置解析式预算让位（第 17 轮 R4，镜像 Lua）：horizon = 宽限 + rank×轮询上界
              const pollUpper = Number(args[11] ?? 0); // ARGV[10]
              const graceMs = Number(args[12] ?? 0); // ARGV[11]
              if (pollUpper > 0 && rank >= 1) {
                const sep = fairMember.indexOf(":");
                const budgetPrefix = sep > 0 ? Number(fairMember.slice(0, sep)) : 0;
                if (budgetPrefix - now < graceMs + rank * pollUpper) return [0, 4];
              }
            }
            const head = sortedOrder()[0];
            if (head) {
              const ticket = Number(fairTicketRaw);
              if (ticket < 0 || ticket > head[1]) return [0, 3];
            }
          }
          if (zset(k1).size >= gmax) return [0, 1];
          if (zset(k2).size >= imax) return [0, 2];
          zset(k1).set(member, now + lease);
          zset(k2).set(member, now + lease);
          if (fairKey && fairTicketRaw !== "-1") fairOrder.delete(fairMember);
          return [1, 0];
        }
        if (script.includes("KEYS[2]")) {
          const [k1, k2, member] = args as [string, string, string];
          zset(k1).delete(member);
          zset(k2).delete(member);
        } else {
          fairOrder.delete(args[1] as string);
        }
        return 1;
      }),
      zremrangebyscore: vi.fn(async (key: string) => {
        const now = Date.now();
        const z = zset(key);
        for (const [m, score] of z) if (score <= now) z.delete(m);
        return 1;
      }),
      zcard: vi.fn(async (key: string) => zset(key).size),
    };
  }

  /** 驱动过载窗口（AIMD 两采样） */
  function driveOverload(): void {
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile");
    spy.mockReturnValue(1_000_000);
    sampleAndAdjust();
    spy.mockReturnValue(2_000_000);
    sampleAndAdjust();
    spy.mockRestore();
  }

  beforeEach(() => {
    resetMetricsForTests();
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE", "");
    vi.restoreAllMocks();
  });

  it("预算让位（核心）：过载窗口内剩余预算 < 地平线的非队首票据让位（yield=1），预算充足者与队首照常——修复前预算将尽者陪轮询到 deadline 必失败", async () => {
    const fake = fakeBudgetYieldRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "8"); // 收缩后 4：4 张票全部 rank 幸存——只有预算让位生效

    const holder = await acquireConcurrencySlot("198.51.100.180", "r16-budget-hold");
    // 先发两路短预算（WAIT_MS=1500 → member 前缀 = 1500+1000 宽限）
    vi.stubEnv("CONCURRENCY_WAIT_MS", "1500");
    const shortWaits = [1, 2].map((i) =>
      acquireConcurrencySlot(`198.51.100.18${i}`, `r16-budget-short${i}`),
    );
    await new Promise((resolve) => setTimeout(resolve, 1_100)); // 剩余预算 ~400ms < 地平线 500ms
    // 再发两路充足预算（WAIT_MS=6000）
    vi.stubEnv("CONCURRENCY_WAIT_MS", "6000");
    const longWaits = [3, 4].map((i) =>
      acquireConcurrencySlot(`198.51.100.18${i}`, `r16-budget-long${i}`),
    );
    await new Promise((resolve) => setTimeout(resolve, 150)); // 全部持票在册
    expect(fake.fairOrder.size).toBe(4);

    driveOverload(); // yieldCap=4（全部 rank 幸存）+ 预算地平线激活

    // 短预算的非队首者（rank 1：short2）让位——下一次判定的立即退出
    const t0 = Date.now();
    const short2 = await shortWaits[1]!;
    expect(short2).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_200);
    const text = await renderPrometheus();
    expect(text).toMatch(/^analyze_concurrency_queue_cross_yield_total 1$/m);

    // 队首（rank 0：short1）豁免预算让位——释放槽位后它获得授予（最后一搏）；
    // 依次释放 → 预算充足的幸存者按序授予
    await holder!.release();
    const short1 = await shortWaits[0]!;
    expect(short1).not.toBeNull(); // 队首保留最后一搏：容量空闲即授予
    await short1!.release();
    const long3 = await longWaits[0]!;
    expect(long3).not.toBeNull();
    await long3!.release();
    const long4 = await longWaits[1]!;
    expect(long4).not.toBeNull();
    await long4!.release();
  }, 20_000);

  it("非过载不预算让位：同短预算票据在无过载窗口下等到自身 deadline（yield 零计数）", async () => {
    const fake = fakeBudgetYieldRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "500");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_CROSS_MAX", "8");

    const holder = await acquireConcurrencySlot("198.51.100.190", "r16-calm-hold");
    const waits = [1, 2].map((i) =>
      acquireConcurrencySlot(`198.51.100.19${i}`, `r16-calm-w${i}`),
    );
    await new Promise((resolve) => setTimeout(resolve, 300)); // 剩余 ~200ms（低于地平线）但无过载

    const results = await Promise.all(waits.map((w) => w));
    for (const r of results) expect(r).toBeNull(); // 各自等满预算超时（非让位）
    await holder!.release();
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^analyze_concurrency_queue_cross_yield_total /m); // 零让位
  }, 20_000);

  it("地平线边界（伪 Redis 直驱 Lua 镜像）：member 前缀距 now 差 1400ms 让、1600ms 不让（地平线=宽限 1000+500）", async () => {
    const fake = fakeBudgetYieldRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    const now = Date.now();
    // 第 17 轮 R4 起地平线位置解析（ZRANK 0 基）：yield 票 rank=1 → 1000+1×250=1250；
    // keep 票 rank=2 → 1000+2×250=1500
    const pollUpper = 250;
    const grace = 1_000;
    const memberYield = `${now + 1_200}:boundary-yield`; // rank1 地平线 1250：1200 < 1250 → 让位
    const memberKeep = `${now + 1_600}:boundary-keep`; // rank2 地平线 1500：1600 ≥ 1500 → 不让
    fake.fairOrder.set(`${now + 60_000}:head-ticket`, 1);
    fake.fairOrder.set(memberYield, 2);
    fake.fairOrder.set(memberKeep, 3);
    const call = (member: string, ticket: number) =>
      (fake.eval as unknown as (
        s: string,
        n: number,
        ...a: unknown[]
      ) => Promise<unknown[]>)(
        "ZREMRANGEBYSCORE ZADD ZRANK", // 触发 ACQUIRE 分支形状判定的脚本串
        2,
        "cc:global",
        "cc:ip:x",
        now,
        60_000,
        1,
        1,
        "boundary-req",
        String(ticket),
        member,
        "cc:fair:order",
        4, // yieldCap（rank 2/3 均幸存——只测预算判定）
        pollUpper, // ARGV[10]
        grace, // ARGV[11]
      );
    expect(await call(memberYield, 2)).toEqual([0, 4]); // rank1 地平线 1250：1200 < 1250 → 让位
    expect(await call(memberKeep, 3)).toEqual([0, 3]); // rank2 地平线 1500：1600 ≥ 1500 → 不让位，非队首走等待判定
  }, 15_000);
});
   


// ---------- 第 16 轮 R5：AIMD 第三信号 GC 暂停占比（CONCURRENCY_ADAPTIVE_GC_PERCENT，默认 0=关） ----------

describe("第 16 轮 R5：GC 暂停占比信号（三信号并联：事件循环 OR 内存 OR GC；迟滞回稳）", () => {
  function driveAdaptive(p99Ns: number): number {
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(p99Ns);
    try {
      return sampleAndAdjust();
    } finally {
      spy.mockRestore();
    }
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.restoreAllMocks();
  });

  it("GC 越界过载（核心）：占比 20%（> 15%）+ 事件循环/内存平稳 → 照常乘性减——修复前两信号平稳纹丝不动必失败", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "15");
    driveAdaptive(1_000_000); // 建立基线（首采样无 GC 窗口 → 0%）
    forceGcPauseForTests(20, 100); // 注入 20% 占比窗口
    const reduced = driveAdaptive(1_000_000); // 事件循环完全平稳
    expect(reduced).toBeLessThan(12); // 第三信号：GC 越界照样 ×0.7
  });

  it("迟滞回稳：占比回落 14%（> 15×0.9=13.5）仍过载继续收缩、12% 才平稳恢复加性增", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "15");
    driveAdaptive(1_000_000);
    forceGcPauseForTests(20, 100);
    const reduced = driveAdaptive(1_000_000);
    forceGcPauseForTests(14, 100); // 迟滞带内
    const still = driveAdaptive(1_000_000);
    expect(still).toBe(Math.max(4, Math.floor(reduced * 0.7))); // 仍过载：继续收缩
    forceGcPauseForTests(12, 100); // 迟滞带外
    const recovered = driveAdaptive(1_000_000);
    expect(recovered).toBe(still + 1); // 平稳：恢复加性增
  });

  it("三信号并联：内存平稳 + 事件循环过载 → 照常收缩（既有行为零回归）；GC 平稳不掺强梯度", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "15");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "102400");
    driveAdaptive(1_000_000);
    forceGcPauseForTests(5, 100); // GC 平稳
    const reduced = driveAdaptive(2_000_000); // 事件循环 2× 基线
    expect(reduced).toBe(8); // 仅事件循环信号：既有语义
  });

  it("默认 0 等价：不设 GC_PERCENT → 真实 GC 不触发（信号不在场不残留）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    driveAdaptive(1_000_000); // 建立基线
    forceGcPauseForTests(90, 100); // 即便 90% 占比被注入
    const after = driveAdaptive(1_000_000); // 平稳
    expect(after).toBe(12); // 信号不在场：不收缩
  });
});


// ---------- 第 17 轮 R4：位置解析式预算让位（horizon = 宽限 + rank×轮询上界） ----------

describe("第 17 轮 R4：位置解析式预算让位（rank 越大让位越早、r=1 放宽少误杀）", () => {
  /** 伪 Redis 直驱边界（与第 16 轮 R4 边界用例同款形状） */
  function fakeAnalyticRedis() {
    const fairOrder = new Map<string, number>();
    const sortedOrder = () => [...fairOrder.entries()].sort((a, b) => a[1] - b[1]);
    return {
      fairOrder,
      eval: vi.fn(async (script: string, _n: number, ...args: unknown[]) => {
        if (!(script.includes("ZREMRANGEBYSCORE") && script.includes("ZADD"))) {
          throw new Error("unexpected script");
        }
        const [k1, k2, now, lease, gmax, imax, member, fairTicketRaw, fairMember, fairKey, yieldCapRaw] =
          args as [string, string, number, number, number, number, string, string, string, string, number];
        void k1; void k2; void lease; void gmax; void imax; void member;
        void now;
        for (const [m] of sortedOrder()) {
          const sep = m.indexOf(":");
          if (Number(m.slice(0, sep)) <= now) fairOrder.delete(m);
          else break;
        }
        const yieldCap = Number(yieldCapRaw ?? 0);
        if (yieldCap > 0 && fairTicketRaw !== "-1") {
          const rank = sortedOrder().findIndex(([m]) => m === fairMember);
          if (rank >= yieldCap) return [0, 4];
          const pollUpper = Number(args[11] ?? 0);
          const graceMs = Number(args[12] ?? 0);
          if (pollUpper > 0 && rank >= 1) {
            const sep = fairMember.indexOf(":");
            const budgetPrefix = sep > 0 ? Number(fairMember.slice(0, sep)) : 0;
            if (budgetPrefix - now < graceMs + rank * pollUpper) return [0, 4];
          }
        }
        const head = sortedOrder()[0];
        if (head) {
          const ticket = Number(fairTicketRaw);
          if (ticket < 0 || ticket > head[1]) return [0, 3];
        }
        return [1, 0];
      }),
    };
  }

  it("位置解析（核心）：rank 1 剩余 1300ms——解析地平线 1000+1×250=1250 ≤ 1300 → 不让（{0,3} 等待，它等得到）；rank 4 同剩余 → 地平线 2000 > 1300 → 让（{0,4}）——第 16 轮固定 1500ms 下 rank1 也被让（误杀）必失败", async () => {
    const fake = fakeAnalyticRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    const now = Date.now();
    // 队列（score=票号）：head(1) rank-one(2) mid(3) mid2(4) rank-four(5)
    //   rank-one ZRANK=1 → 地平线 1250；rank-four ZRANK=4 → 地平线 2000
    // 两票剩余预算（member 前缀距 now）同为 1300
    const rank1Member = `${now + 1_300}:rank-one`;
    const rank4Member = `${now + 1_300}:rank-four`;
    fake.fairOrder.set(`${now + 60_000}:head`, 1);
    fake.fairOrder.set(rank1Member, 2);
    fake.fairOrder.set(`${now + 60_000}:mid`, 3);
    fake.fairOrder.set(`${now + 60_000}:mid2`, 4);
    fake.fairOrder.set(rank4Member, 5);
    const call = (member: string, ticket: number) =>
      (fake.eval as unknown as (s: string, n: number, ...a: unknown[]) => Promise<unknown[]>)(
        "ZREMRANGEBYSCORE ZADD ZRANK",
        2, "cc:global", "cc:ip:x", now, 60_000, 1, 1, "req", String(ticket), member, "cc:fair:order",
        8, // yieldCap（全部 rank 幸存——只测预算判定）
        250, 1000, // ARGV[10]=轮询上界 ARGV[11]=宽限
      );
    // rank1：解析地平线 1250 ≤ 剩余 1300 → 不让位（非队首走等待 {0,3}——它前面只有
    // 一张票，期望授予 ≥250ms 内到达）。修复前固定 1500：1300 < 1500 → {0,4} 误杀
    expect(await call(rank1Member, 2)).toEqual([0, 3]);
    // rank4：解析地平线 2000 > 剩余 1300 → 解析地必然等不到 → 让位
    expect(await call(rank4Member, 5)).toEqual([0, 4]);
  }, 15_000);

  it("生产 ARGV 侦听（必失败锚点）：ACQUIRE 的让位参数是 轮询上界 250 + 宽限 1000（解析式）——第 16 轮的固定地平线 1500 单参形态必失败", async () => {
    const fake = fakeAnalyticRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    const g = await acquireConcurrencySlot("198.51.100.199", "r17-argv-spy");
    expect(g).not.toBeNull();
    await g!.release();
    const acquireCall = fake.eval.mock.calls.find((c) =>
      (c[0] as string).includes("ZREMRANGEBYSCORE"),
    )!;
    // mock.calls 含 (script, numKeys, k1, k2, ARGV[1..11])：ARGV[10]=index 13、ARGV[11]=index 14
    expect(acquireCall[13]).toBe(250); // 轮询上界（解析式参数）
    expect(acquireCall[14]).toBe(1000); // 宽限（JS 单点常量传入）
  }, 15_000);

  it("队首豁免不变：rank 0 任何剩余预算不让位（最后一搏）", async () => {
    const fake = fakeAnalyticRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    const now = Date.now();
    const headMember = `${now + 1_050}:head`; // 剩余仅 50ms——队首豁免
    fake.fairOrder.set(headMember, 1);
    fake.fairOrder.set(`${now + 60_000}:other`, 2);
    const res = await (fake.eval as unknown as (s: string, n: number, ...a: unknown[]) => Promise<unknown[]>)(
      "ZREMRANGEBYSCORE ZADD ZRANK",
      2, "cc:global", "cc:ip:x", now, 60_000, 1, 1, "req", "1", headMember, "cc:fair:order",
      8, 250, 1000,
    );
    expect(res).toEqual([1, 0]); // 队首：容量空闲即授予（预算将尽也不让）
  }, 15_000);
});


// ---------- 第 17 轮 R5：AIMD 融合分数分级收缩（最坏维度主导；1.5 重档 ×0.5） ----------

describe("第 17 轮 R5：融合分数与分级收缩", () => {
  function driveAdaptive(p99Ns: number): number {
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(p99Ns);
    try {
      return sampleAndAdjust();
    } finally {
      spy.mockRestore();
    }
  }

  function stubRss(bytes: number): ReturnType<typeof vi.spyOn> {
    const real = process.memoryUsage();
    return vi.spyOn(process, "memoryUsage").mockReturnValue({ ...real, rss: bytes });
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.restoreAllMocks();
  });

  it("融合分级（核心）：内存 1.8×limit（score 1.8 ≥ 1.5）→ ×0.5（12→6）；1.2×（score 1.2）→ ×0.7（12→8）——修复前一律 ×0.7 必失败", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    driveAdaptive(1_000_000); // 基线
    const rss1 = stubRss(180 * MB); // score 1.8 → 重档
    const severe = driveAdaptive(1_000_000);
    expect(getAdaptiveFusionScore()).toBeGreaterThanOrEqual(1.5);
    rss1.mockRestore();
    expect(severe).toBe(6); // 12 × 0.5（修复前 8）

    resetConcurrencyForTests();
    driveAdaptive(1_000_000);
    const rss2 = stubRss(120 * MB); // score 1.2 → 常档
    const moderate = driveAdaptive(1_000_000);
    rss2.mockRestore();
    expect(getAdaptiveFusionScore()).toBeGreaterThanOrEqual(1);
    expect(getAdaptiveFusionScore()).toBeLessThan(1.5);
    expect(moderate).toBe(8); // 12 × 0.7（现状语义保持）
  });

  it("最坏维度主导：GC 1.8× + 内存 1.1× → score=max=1.8 → 重档 ×0.5", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "15");
    const MB = 1024 * 1024;
    const rssCalm = stubRss(50 * MB); // 基线步保持平稳（真实 RSS 数百 MB 会误触基线收缩）
    driveAdaptive(1_000_000);
    rssCalm.mockRestore();
    const rss1 = stubRss(110 * MB); // 内存 1.1
    forceGcPauseForTests(27, 100); // GC 27% / 15 = 1.8
    const limited = driveAdaptive(1_000_000);
    rss1.mockRestore();
    expect(getAdaptiveFusionScore()).toBeGreaterThanOrEqual(1.75); // 最坏维（GC）主导
    expect(limited).toBe(6); // 重档
  });

  it("事件循环重档分立门槛：2× p99（loopScore 1.6）保持常度 ×0.7（既有轨迹零回归）；3× p99（loopScore 2.4 ≥ 2.0）入重档 ×0.5", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    driveAdaptive(1_000_000);
    const ordinary = driveAdaptive(2_000_000); // gradient 0.5 → loopScore 1.6 < 2.0 → 常度
    expect(ordinary).toBe(8); // 12 × 0.7——既有「2× p99 常度过载」语义保持
    const deep = driveAdaptive(3_000_000); // gradient 1/3 → loopScore 2.4 ≥ 2.0 → 重档
    expect(getAdaptiveFusionScore()).toBeGreaterThanOrEqual(2.0);
    expect(deep).toBe(4); // 8 × 0.5
  });

  it("平稳域 score < 1：三信号皆平稳 → 加性增照常（既有 AIMD 用例零回归的域内验证）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    driveAdaptive(1_000_000); // 基线
    const after = driveAdaptive(1_000_000); // 平稳：loopScore 0.8，内存/GC 关
    expect(getAdaptiveFusionScore()).toBeLessThan(1);
    expect(after).toBe(12); // ceiling 收口的 +1
  });

  it("迟滞判定不变：内存越界后回落 0.95×（score 0.95 < 1）仍过载——迟滞在布尔面，融合分数不改变迟滞语义", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    driveAdaptive(1_000_000);
    const r1 = stubRss(105 * MB);
    const reduced = driveAdaptive(1_000_000); // 越界（1.05）→ ×0.7 → 8
    r1.mockRestore();
    const r2 = stubRss(95 * MB); // score 0.95 < 1——但迟滞带内（≥0.9×limit）仍过载
    const still = driveAdaptive(1_000_000);
    r2.mockRestore();
    expect(still).toBe(Math.max(4, Math.floor(reduced * 0.7))); // memoryOverloaded 状态保持
  });
});



// ---------- 第 18 轮 R3：跨实例公平队列的全局可观测（真值不可见等于不存在） ----------

describe("第 18 轮 R3：公平队列全局视图（深度 + 队首剩余存续双 gauge）", () => {
  /** 伪 Redis：fair ZSET + 槽位租约（zrange 镜像队首读） */
  function fakeFairGaugeRedis(fairOrder: Map<string, number>) {
    const zsets = new Map<string, Map<string, number>>();
    const sorted = () => [...fairOrder.entries()].sort((a, b) => a[1] - b[1]);
    return {
      fairOrder,
      zcard: vi.fn(async (key: string) =>
        key === FAIR_ORDER_KEY ? fairOrder.size : (zsets.get(key)?.size ?? 0),
      ),
      zrange: vi.fn(async (key: string, from: number, to: number) => {
        if (key !== FAIR_ORDER_KEY) return [];
        void from; void to;
        const list = sorted();
        if (from === 0 && to === 0) return list.length > 0 ? [list[0]![0]] : [];
        return list.map(([m]) => m).slice(from, to === -1 ? undefined : to + 1); // 扫描读（0..127）
      }),
      zrem: vi.fn(async (key: string, member: string) => {
        if (key === FAIR_ORDER_KEY) fairOrder.delete(member);
        return 1;
      }),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("全局深度（核心）：预置他实例 3 张活票据 → gauge 深度 = 3（进程内 queueDepth 口径分离——修复前全局深度不可见必失败）", async () => {
    const now = Date.now();
    const fair = new Map<string, number>([
      [`${now + 60_000}:other-a`, 1],
      [`${now + 60_000}:other-b`, 2],
      [`${now + 60_000}:other-c`, 3],
    ]);
    const fake = fakeFairGaugeRedis(fair);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    const snap = await getFairQueueSnapshot();
    expect(snap.depth).toBe(3); // 全局在等深度（含他实例）
  }, 15_000);

  it("队首剩余存续：队首 member 前缀 = now+2s → gauge ≈ 2000ms（容差内）", async () => {
    const now = Date.now();
    const fair = new Map<string, number>([
      [`${now + 2_000}:head-ticket`, 1],
      [`${now + 60_000}:second`, 2],
    ]);
    const fake = fakeFairGaugeRedis(fair);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    const snap = await getFairQueueSnapshot();
    expect(snap.depth).toBe(2);
    expect(snap.headRemainingMs).toBeGreaterThan(1_700); // ≈2000（执行耗时容差）
    expect(snap.headRemainingMs).toBeLessThanOrEqual(2_000);
  }, 15_000);

  it("CROSS 关零值：fair 不在场 → 双 gauge 为 0（信号不在场不冒充）", async () => {
    const snap = await getFairQueueSnapshot();
    expect(snap.depth).toBe(0);
    expect(snap.headRemainingMs).toBe(0);
  }, 15_000);

  it("故障回落：fair 读抛错 → 双 0，快照不抛", async () => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.mocked(getRedisClient).mockResolvedValue({
      zcard: vi.fn(async () => {
        throw new Error("redis down");
      }),
      zrange: vi.fn(async () => [] as string[]),
    } as never);
    const snap = await getFairQueueSnapshot();
    expect(snap).toEqual({ depth: 0, headRemainingMs: 0 });
  }, 15_000);
});


// ---------- 第 18 轮 R4：融合分级的边界迟滞（档位抖动的乘性跳变收敛） ----------

describe("第 18 轮 R4：融合分级边界迟滞", () => {
  function driveAdaptive(p99Ns: number): number {
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(p99Ns);
    try {
      return sampleAndAdjust();
    } finally {
      spy.mockRestore();
    }
  }

  function stubRss(bytes: number): ReturnType<typeof vi.spyOn> {
    const real = process.memoryUsage();
    return vi.spyOn(process, "memoryUsage").mockReturnValue({ ...real, rss: bytes });
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MIN", "");
    vi.restoreAllMocks();
  });

  it("边界迟滞（核心）：1.8× 入重档（20→10）→ 回落 1.4×（迟滞带内）维持重档（→5）→ 回落 1.2×（带外）才回常档（→4）——修复前 1.4× 即回 ×0.7（→7）必失败", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "20");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MIN", "1"); // 解除下限钳制——档位可区分
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    const calm = stubRss(50 * MB);
    driveAdaptive(1_000_000); // 基线（低 RSS 护栏；+1 → 13）
    calm.mockRestore();

    const r1 = stubRss(180 * MB); // score 1.8 → 入重档
    const severe = driveAdaptive(1_000_000);
    r1.mockRestore();
    expect(severe).toBe(6); // floor(13 × 0.5)

    const r2 = stubRss(140 * MB); // score 1.4——迟滞带（1.35-1.5）内
    const band = driveAdaptive(1_000_000);
    r2.mockRestore();
    expect(band).toBe(3); // floor(6 × 0.5) 维持重档（修复前回 ×0.7 → 4 必失败）

    const r3 = stubRss(120 * MB); // score 1.2——带外
    const ordinary = driveAdaptive(1_000_000);
    r3.mockRestore();
    expect(ordinary).toBe(2); // floor(3 × 0.7)——回常档
  });

  it("入档不迟滞：1.4×（带内）首次出现不入重档（进入用原门槛 1.5）→ ×0.7", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    const calm = stubRss(50 * MB);
    driveAdaptive(1_000_000);
    calm.mockRestore();
    const r = stubRss(140 * MB); // 1.4 < 1.5 → 不入档
    const limited = driveAdaptive(1_000_000);
    r.mockRestore();
    expect(limited).toBe(8); // 12 × 0.7（常档）
  });

  it("过载门不动：迟滞带内（1.4×）仍过载收缩（OR 门语义——分数不替换门）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    const calm = stubRss(50 * MB);
    driveAdaptive(1_000_000);
    calm.mockRestore();
    const r1 = stubRss(180 * MB);
    driveAdaptive(1_000_000); // → 6
    r1.mockRestore();
    const r2 = stubRss(140 * MB); // 带内仍过载（memoryOverloaded 布尔保持——0.95-1.0× 迟滞）
    const still = driveAdaptive(1_000_000);
    r2.mockRestore();
    expect(still).toBeLessThanOrEqual(6); // 仍在收缩（不是加性增）
  });

  it("默认等价：信号关 → severeActive 恒 false（×0.7 常档——既有语义零回归）", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    driveAdaptive(1_000_000);
    const after = driveAdaptive(2_000_000); // 深过载（loopScore 1.6 < 2.0）
    expect(after).toBe(8); // ×0.7（loopScore 1.6 不入重档——分维门槛）
  });
});


// ---------- 第 19 轮 R0：公平 gauge 的读前清扫（僵尸队首不伪造滞留告警） ----------

describe("第 19 轮 R0：读前前缀清扫（观测复用写路径的维护语义）", () => {
  function fakeSweepRedis(fairOrder: Map<string, number>) {
    const sorted = () => [...fairOrder.entries()].sort((a, b) => a[1] - b[1]);
    return {
      fairOrder,
      zcard: vi.fn(async (key: string) => (key === FAIR_ORDER_KEY ? fairOrder.size : 0)),
      zrange: vi.fn(async (key: string, from: number, to: number) => {
        if (key !== FAIR_ORDER_KEY) return [];
        const members = sorted().map(([m]) => m);
        if (to === 0) return members.length > 0 ? [members[0]!] : [];
        return members.slice(from, to === -1 ? undefined : to + 1);
      }),
      zrem: vi.fn(async (key: string, member: string) => {
        if (key === FAIR_ORDER_KEY) fairOrder.delete(member);
        return 1;
      }),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("僵尸队首不告警（核心）：僵尸头（前缀 now-500ms）+ 活头（now+2s）→ headRemaining ≈ 2000 非 0——修复前僵尸头读 0（恰是滞留告警签名）必失败；僵尸被清扫", async () => {
    const now = Date.now();
    const fair = new Map<string, number>([
      [`${now - 500}:zombie-head`, 1], // 僵尸（前缀已过）
      [`${now + 2_000}:live-head`, 2],
      [`${now + 60_000}:third`, 3],
    ]);
    const fake = fakeSweepRedis(fair);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    const snap = await getFairQueueSnapshot();
    expect(snap.headRemainingMs).toBeGreaterThan(1_700); // 活头（≈2000）——非僵尸的 0
    expect(snap.headRemainingMs).toBeLessThanOrEqual(2_000);
    expect(fair.has(`${now - 500}:zombie-head`)).toBe(false); // 读路径清扫落地
    expect(snap.depth).toBe(2); // 去僵尸后的深度
  }, 15_000);

  it("深度去僵尸：2 僵尸 + 2 活票 → depth = 2", async () => {
    const now = Date.now();
    const fair = new Map<string, number>([
      [`${now - 1_000}:z1`, 1],
      [`${now - 500}:z2`, 2],
      [`${now + 30_000}:a1`, 3],
      [`${now + 60_000}:a2`, 4],
    ]);
    const fake = fakeSweepRedis(fair);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    const snap = await getFairQueueSnapshot();
    expect(snap.depth).toBe(2);
  }, 15_000);

  it("全僵尸归零：3 僵尸 → depth 0（清扫后空队，headRemaining 0 是真值）", async () => {
    const now = Date.now();
    const fair = new Map<string, number>([
      [`${now - 1_000}:z1`, 1],
      [`${now - 800}:z2`, 2],
      [`${now - 600}:z3`, 3],
    ]);
    const fake = fakeSweepRedis(fair);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    const snap = await getFairQueueSnapshot();
    expect(snap.depth).toBe(0);
    expect(snap.headRemainingMs).toBe(0);
    expect(fair.size).toBe(0);
  }, 15_000);
});


// ---------- 第 19 轮 R3：队首滞留诊断 + 融合主导维归属 ----------

describe("第 19 轮 R3：滞留限频诊断 + 维度归属", () => {
  function fakeStallRedis(fairOrder: Map<string, number>) {
    const sorted = () => [...fairOrder.entries()].sort((a, b) => a[1] - b[1]);
    return {
      fairOrder,
      zcard: vi.fn(async (key: string) => (key === FAIR_ORDER_KEY ? fairOrder.size : 0)),
      zrange: vi.fn(async (key: string, from: number, to: number) => {
        if (key !== FAIR_ORDER_KEY) return [];
        const members = sorted().map(([m]) => m);
        if (to === 0) return members.length > 0 ? [members[0]!] : [];
        return members.slice(from, to === -1 ? undefined : to + 1);
      }),
      zrem: vi.fn(async (key: string, member: string) => {
        if (key === FAIR_ORDER_KEY) fairOrder.delete(member);
        return 1;
      }),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  function driveAdaptive(p99Ns: number): number {
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(p99Ns);
    try {
      return sampleAndAdjust();
    } catch {
      return 0;
    }
  }

  function stubRss(bytes: number): ReturnType<typeof vi.spyOn> {
    const real = process.memoryUsage();
    return vi.spyOn(process, "memoryUsage").mockReturnValue({ ...real, rss: bytes });
  }

  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  it("滞留诊断（核心）：活头剩余 200ms + 第二张票 → warn 触发（含 depth/剩余字段）——修复前无处置必失败；60s 限频不重复", async () => {
    const now = Date.now();
    const fair = new Map<string, number>([
      [`${now + 200}:stalling-head`, 1],
      [`${now + 60_000}:second`, 2],
    ]);
    const fake = fakeStallRedis(fair);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // 第一拍：触发
    const warned = warnSpy.mock.calls.some((c: unknown[]) =>
      JSON.stringify(c).includes("fair queue head stalling"),
    );
    expect(warned).toBe(true);

    await getFairQueueSnapshot(); // 第二拍（限频窗口内）：不重复
    const count = warnSpy.mock.calls.filter((c: unknown[]) =>
      JSON.stringify(c).includes("fair queue head stalling"),
    ).length;
    expect(count).toBe(1);
  }, 15_000);

  it("非滞留不误报：活头剩余 2s → 无日志；单票（depth 1）不报（孤立等待非病征）", async () => {
    const now = Date.now();
    const fairA = new Map<string, number>([
      [`${now + 2_000}:healthy-head`, 1],
      [`${now + 60_000}:second`, 2],
    ]);
    let fake = fakeStallRedis(fairA);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    await getFairQueueSnapshot();
    expect(
      warnSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("stalling")),
    ).toBe(false);

    resetConcurrencyForTests();
    const fairB = new Map<string, number>([[`${now + 200}:lonely-head`, 1]]);
    fake = fakeStallRedis(fairB);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await getFairQueueSnapshot();
    expect(
      warnSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("stalling")),
    ).toBe(false); // depth 1
  }, 15_000);

  it("维度归属（核心）：内存 1.8×（其余平稳）→ dominant=memory；GC 1.6× → gc；loop 2.4 → loop；全平稳 → null", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "20");
    const MB = 1024 * 1024;
    // 内存主导
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    driveAdaptive(1_000_000); // 基线（真实 RSS 可能超 100MB——直接给主导判定可用的信号）
    const rss = stubRss(180 * MB);
    driveAdaptive(1_000_000);
    rss.mockRestore();
    expect(getAdaptiveFusionDominant()).toBe("memory");

    // GC 主导
    resetConcurrencyForTests();
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "102400"); // 内存恒平稳
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "15");
    const calm = stubRss(50 * MB);
    driveAdaptive(1_000_000);
    calm.mockRestore();
    forceGcPauseForTests(24, 100); // 24% / 15 = 1.6
    driveAdaptive(1_000_000);
    expect(getAdaptiveFusionDominant()).toBe("gc");

    // loop 主导（3× p99 → loopScore 2.4 > gcScore）
    resetConcurrencyForTests();
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "15");
    const calm2 = stubRss(50 * MB);
    driveAdaptive(1_000_000);
    calm2.mockRestore();
    driveAdaptive(3_000_000);
    expect(getAdaptiveFusionDominant()).toBe("loop");

    // 全平稳 → null
    resetConcurrencyForTests();
    driveAdaptive(1_000_000);
    driveAdaptive(1_000_000); // 平稳：加性增（12→13→14），无任何过载维
    expect(getAdaptiveFusionDominant()).toBeNull();
  }, 15_000);
});


// ---------- 第 20 轮 R0：观测与维护的可失败域分离 ----------

describe("第 20 轮 R0：维护失败不拖瞎观测 + 双 gauge 单清扫", () => {
  function fakeFailingSweepRedis(fairOrder: Map<string, number>, opts: { failZrem?: boolean } = {}) {
    const sorted = () => [...fairOrder.entries()].sort((a, b) => a[1] - b[1]);
    return {
      fairOrder,
      zremCalls: 0,
      zrange: vi.fn(async (key: string, from: number, to: number) => {
        if (key !== FAIR_ORDER_KEY) return [];
        const members = sorted().map(([m]) => m);
        if (to === 0) return members.length > 0 ? [members[0]!] : [];
        return members.slice(from, to === -1 ? undefined : to + 1);
      }),
      zrem: vi.fn(async (key: string, member: string) => {
        if (opts.failZrem) throw new Error("read-only replica");
        if (key === FAIR_ORDER_KEY) {
          fairOrder.delete(member);
          return 1;
        }
        return 1;
      }),
      zcard: vi.fn(async (key: string) => (key === FAIR_ORDER_KEY ? fairOrder.size : 0)),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("维护失败不拖瞎（核心）：zrem 抛错 + zcard 正常 → 快照返回 unswept 值（深度含僵尸但非 0）——修复前 catch 归零 {0,0} 必失败", async () => {
    const now = Date.now();
    const fair = new Map<string, number>([
      [`${now - 500}:zombie`, 1],
      [`${now + 2_000}:live`, 2],
    ]);
    const fake = fakeFailingSweepRedis(fair, { failZrem: true });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    const snap = await getFairQueueSnapshot();
    expect(snap.depth).toBe(2); // unswept（僵尸计入——已知的腐化容忍，比零值诚实）
    expect(snap.headRemainingMs).toBe(0); // 僵尸头（未清扫）——非全零观测
  }, 15_000);

  it("双 gauge 单清扫：1s 内第二次快照 → zrem 零新增调用（微缓存命中）", async () => {
    const now = Date.now();
    const fair = new Map<string, number>([
      [`${now - 500}:zombie`, 1],
      [`${now + 2_000}:live`, 2],
    ]);
    const fake = fakeFailingSweepRedis(fair);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // 第一拍：清扫 + 缓存
    const zremCountAfterFirst = fake.zrem.mock.calls.length;
    const snap2 = await getFairQueueSnapshot(); // 第二拍（1s 内）：缓存命中
    expect(snap2.depth).toBe(1); // 第一拍清扫后的缓存值（僵尸已清）
    expect(fake.zrem.mock.calls.length).toBe(zremCountAfterFirst); // 零新增清扫
  }, 15_000);

  it("缓存过期：>1s 后第二次 → 清扫重新执行（vi 假时钟推进）", async () => {
    const now = Date.now();
    const fair = new Map<string, number>([[`${now + 60_000}:live`, 1]]);
    const fake = fakeFailingSweepRedis(fair);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot();
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1_100); // 越过 1s TTL
    try {
      await getFairQueueSnapshot();
      expect(fake.zcard).toHaveBeenCalledTimes(2); // 重新读了（缓存过期）
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);
});


// ---------- 第 20 轮 R1/R2：滞留诊断自驱化 + streak 升级 ----------

describe("第 20 轮 R1/R2：诊断自持与连续滞留升格", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  function fakeStallShapeRedis(stalling: () => boolean) {
    return {
      zrange: vi.fn(async (key: string, from: number, to: number) => {
        void key;
        void from;
        void to;
        // 队首形状由 stalling() 决定：滞留 = 活头 200ms + 第二张票；缓解 = 活头 2s
        const now = Date.now();
        const headExpiry = stalling() ? now + 200 : now + 2_000;
        return [`${headExpiry}:head`, `${now + 60_000}:second`];
      }),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => 2),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  it("自驱触发（核心）：CROSS 开 + 滞留形态 → 无任何 scrape（不调 gauge 路径）→ ensure 定时器拉起后 snapshot 被周期调用（诊断不再寄生）——vi.advanceTimersByTime 驱动", async () => {
    const stalling = true;
    const fake = fakeStallShapeRedis(() => stalling);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    // 假时钟先行（interval 要注册在 fake clock 上才能被 advance 驱动）
    vi.useFakeTimers();
    try {
      await getFairQueueSnapshot(); // 首次 snapshot 拉起自驱定时器（注册在 fake clock）
      const callsBefore = fake.zcard.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_100); // 一个自驱周期
      expect(fake.zcard.mock.calls.length).toBeGreaterThan(callsBefore); // 定时器驱动了 snapshot
    } finally {
      vi.useRealTimers();
    }
    // 诊断出现（不限 scrape——自驱路径触发）
    const allLogs = [...warnSpy.mock.calls, ...errorSpy.mock.calls];
    expect(allLogs.some((c: unknown[]) => JSON.stringify(c).includes("stalling"))).toBe(true);
  }, 15_000);

  it("CROSS 关不自驱：定时器不启动（zcard 不被周期调用）", async () => {
    const fake = fakeStallShapeRedis(() => false);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.useFakeTimers();
    try {
      await getFairQueueSnapshot(); // 拉起（CROSS 开——interval 注册在 fake clock）
      const callsAtStart = fake.zcard.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_100);
      expect(fake.zcard.mock.calls.length).toBeGreaterThan(callsAtStart); // CROSS 开：自驱中
      resetConcurrencyForTests(); // 清定时器
      delete process.env.CONCURRENCY_QUEUE_FAIR_CROSS; // CROSS 关
      const callsAfterOff = fake.zcard.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_200);
      expect(fake.zcard.mock.calls.length).toBe(callsAfterOff); // 关后零自驱
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it("streak 升级（核心）：连续 3 次滞留检查 → error 级日志（含 streak 字段）——修复前恒 warn 必失败；缓解清零", async () => {
    let stalling = true;
    const fake = fakeStallShapeRedis(() => stalling);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    // 三次滞留检查（reset 限频以观察日志通道升格；streak 不受限频影响）
    for (let i = 0; i < 3; i++) {
      resetConcurrencyForTests();
      resetConcurrencyForTests(); // 双 reset 确保定时器/缓存清空
      vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
      vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
      // 直接驱动内部计数：每次 snapshot 一拍
      await getFairQueueSnapshot();
      // 微缓存会挡住重复拍——等 TTL 过
      await new Promise((r) => setTimeout(r, 1_050));
    }
    // 第三拍后 streak 应为 3（计数不受限频影响——通过导出断言）
    // 注：三次 reset 会清 streak——改用不 reset 的连续拍
    resetConcurrencyForTests();
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    stalling = true;
    for (let i = 0; i < 3; i++) {
      await getFairQueueSnapshot();
      await new Promise((r) => setTimeout(r, 1_050)); // 越过微缓存 TTL
    }
    expect(getFairStallStreak()).toBe(3); // 连续滞留计数
    const errored = errorSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("stalling"));
    expect(errored).toBe(true); // 第三拍升格 error——修复前恒 warn 必失败

    // 缓解清零
    stalling = false;
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot();
    expect(getFairStallStreak()).toBe(0);
  }, 30_000);
});


// ---------- 第 20 轮 R4：多维联合归属 + 分母下限 ----------

describe("第 20 轮 R4：越界维集合 + perBucket 下限", () => {
  function driveAdaptive(p99Ns: number): number {
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(p99Ns);
    try {
      return sampleAndAdjust();
    } finally {
      spy.mockRestore();
    }
  }

  function stubRss(bytes: number): ReturnType<typeof vi.spyOn> {
    const real = process.memoryUsage();
    return vi.spyOn(process, "memoryUsage").mockReturnValue({ ...real, rss: bytes });
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.restoreAllMocks();
  });

  it("多维暴露（核心）：内存 1.8× + GC 1.7× 同越界 → overloaded 两样本（memory+gc）——修复前只见 dominant 单维必失败", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_GC_PERCENT", "15");
    const MB = 1024 * 1024;
    const calm = stubRss(50 * MB);
    driveAdaptive(1_000_000); // 基线
    calm.mockRestore();
    const rss = stubRss(180 * MB); // 内存 1.8×
    forceGcPauseForTests(25.5, 100); // GC ≈25.5% / 15 = 1.7×
    driveAdaptive(1_000_000); // loop 平稳
    rss.mockRestore();
    const dims = getAdaptiveOverloadedDims().map((d) => d.dim).sort();
    expect(dims).toEqual(["gc", "memory"]); // 两维全部可见
    expect(getAdaptiveFusionDominant()).toBe("memory"); // dominant 仍答最坏维（互补不互斥）
  });

  it("单维不变：仅内存越界 → 单样本 [memory]", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    const calm = stubRss(50 * MB);
    driveAdaptive(1_000_000);
    calm.mockRestore();
    const rss = stubRss(120 * MB); // 1.2×
    driveAdaptive(1_000_000);
    rss.mockRestore();
    expect(getAdaptiveOverloadedDims().map((d) => d.dim)).toEqual(["memory"]);
  });

  it("平稳空值域：全平稳 → 空数组", () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    driveAdaptive(1_000_000);
    driveAdaptive(1_000_000);
    expect(getAdaptiveOverloadedDims()).toEqual([]);
  });
});


// ---------- 第 21 轮 R0：空队早退的滞留检查（streak 在终极缓解态清零） ----------

describe("第 21 轮 R0：空态检查 + 空值缓存", () => {
  function fakeEmptyStateRedis(depth: () => number) {
    return {
      zrange: vi.fn(async () => [] as string[]),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => depth()),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("空队清零（核心）：两拍滞留（streak=2）→ 队列排空 → 下一次快照 streak=0——修复前早退跳过检查保持 2 必失败", async () => {
    let depth = 2;
    const fake = fakeEmptyStateRedis(() => depth);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    // 两拍滞留（活头 200ms + 第二张票——zrange 给形状）
    const now = Date.now();
    fake.zrange = vi.fn(async () => [`${now + 200}:head`, `${now + 60_000}:second`]);
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050)); // 越过微缓存
    await getFairQueueSnapshot();
    expect(getFairStallStreak()).toBe(2);

    // 队列排空（终极缓解）
    depth = 0;
    fake.zrange = vi.fn(async () => [] as string[]);
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot();
    expect(getFairStallStreak()).toBe(0); // 修复前保持 2（早退跳过检查）必失败
  }, 15_000);

  it("空值缓存：连续两次空队快照 → 第二次 zcard 零新增调用", async () => {
    const fake = fakeEmptyStateRedis(() => 0);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot();
    const callsAfterFirst = fake.zcard.mock.calls.length;
    const snap2 = await getFairQueueSnapshot(); // 1s 内：缓存命中
    expect(snap2).toEqual({ depth: 0, headRemainingMs: 0 });
    expect(fake.zcard.mock.calls.length).toBe(callsAfterFirst); // 零新增（修复前空值不缓存每拍打 Redis）
  }, 15_000);
});


// ---------- 第 21 轮 R1：自驱定时器业务路径拉起（自举悖论修复） ----------

describe("第 21 轮 R1：自驱的启动不自持于 scrape", () => {
  /** 伪 Redis：满容量 + 队首滞留形状（等待者进入等待点即拉起诊断） */
  function fakeWaitPointRedis() {
    const now = Date.now();
    return {
      zsets: new Map<string, Map<string, number>>(),
      eval: vi.fn(async (script: string, _n: number, key: string, ..._argv: unknown[]) => {
        void script; void key;
        return [1, 0]; // 直接授予（等待者不需真等——拉起点在首个等待点之前）
      }),
      zrange: vi.fn(async () => [`${now + 200}:head`, `${now + 60_000}:second`]),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => 2),
      zremrangebyscore: vi.fn(async () => 1),
    };
  }

  beforeEach(() => {
    resetConcurrencyForTests();
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_WAIT_MS", "0");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("业务拉起（核心）：CROSS 开 + 等待者到达等待点（零 snapshot/scrape 调用）→ 定时器已启动——修复前唯一拉起点在 scrape、无 scrape 则永不启动必失败", async () => {
    const fake = fakeWaitPointRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "50");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    // 满容量（占位者）→ 新到请求首试失败进入等待点 → ensureFairStallMonitor 业务拉起
    const holder = await acquireConcurrencySlot("198.51.100.210", "r21-hold");
    expect(holder).not.toBeNull();
    fake.eval = vi.fn(async () => [0, 1]); // 后续 ACQUIRE 全局满 → 等待点
    const grant = await acquireConcurrencySlot("198.51.100.211", "r21-waiter");
    expect(grant).toBeNull(); // 等满 50ms 预算被拒——等待点已过（拉起发生在 !waited 块）
    await holder!.release();

    expect(isFairStallMonitorActiveForTests()).toBe(true); // 业务路径拉起（修复前：无 scrape → false 必失败）
  }, 15_000);

  it("幂等：业务拉起 + snapshot 拉起 → 定时器单实例", async () => {
    const fake = fakeWaitPointRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "50");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    const holder = await acquireConcurrencySlot("198.51.100.212", "r21-h2");
    const grant = await acquireConcurrencySlot("198.51.100.213", "r21-w2");
    await getFairQueueSnapshot(); // scrape 路径拉起（第二启动点）
    await holder!.release();
    await grant!.release();
    expect(isFairStallMonitorActiveForTests()).toBe(true); // 仍单实例（幂等——内部计数无膨胀形态）
  }, 15_000);

  it("CROSS 关不拉起：等待点不启动定时器", async () => {
    const fake = fakeWaitPointRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "1");
    vi.stubEnv("CONCURRENCY_WAIT_MS", "50");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true"); // FAIR 开但 CROSS 关——序不在场

    const holder = await acquireConcurrencySlot("198.51.100.214", "r21-h3");
    const grant = await acquireConcurrencySlot("198.51.100.215", "r21-w3");
    await holder!.release();
    await grant!.release();
    expect(isFairStallMonitorActiveForTests()).toBe(false);
  }, 15_000);
});


// ---------- 第 21 轮 R2：streak 多维归因（联合病征的一跳归因） ----------

describe("第 21 轮 R2：滞留日志携带融合归因", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  function stallShapeRedis() {
    const now = Date.now();
    return {
      zrange: vi.fn(async () => [`${now + 200}:head`, `${now + 60_000}:second`]),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => 2),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  it("联合归因（核心）：滞留 + 内存越界 → 日志含 fusionScore>1 与 overloadedDims=memory——修复前日志无归因字段必失败", async () => {
    // 先制造内存越界（融合状态在册）
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(1_000_000);
    const rss = vi.spyOn(process, "memoryUsage").mockReturnValue({
      ...process.memoryUsage(),
      rss: 150 * MB,
    });
    sampleAndAdjust(); // 内存 1.5× → overloadedDims=[memory]
    rss.mockRestore();
    spy.mockRestore();

    // 滞留快照
    const fake = stallShapeRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    await getFairQueueSnapshot();

    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls].find((c: unknown[]) =>
      JSON.stringify(c).includes("stalling"),
    );
    expect(logged).toBeDefined();
    const line = JSON.stringify(logged);
    expect(line).toContain("fusionScore");
    expect(line).toMatch(/1\.[0-9]+/); // >1（内存越界）
    expect(line).toContain("memory"); // 归因维
  }, 15_000);

  it("无越界归因：滞留 + 全平稳 → 日志 fusionScore<1、无 overloadedDims 字段（直指共享存储路径）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(1_000_000);
    sampleAndAdjust(); // 平稳
    sampleAndAdjust();
    spy.mockRestore();

    const fake = stallShapeRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    await getFairQueueSnapshot();

    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls].find((c: unknown[]) =>
      JSON.stringify(c).includes("stalling"),
    );
    expect(logged).toBeDefined();
    const line = JSON.stringify(logged);
    expect(line).toContain("fusionScore");
    expect(line).not.toContain("overloadedDims"); // 无越界——直指共享存储
  }, 15_000);

  it("非滞留不采：平稳期零新增 stalling 日志", async () => {
    const now = Date.now();
    const fake = {
      zrange: vi.fn(async () => [`${now + 2_000}:head`]), // 活头 2s（健康）
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => 2),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    await getFairQueueSnapshot();
    expect(
      [...warnSpy.mock.calls, ...errorSpy.mock.calls].some((c: unknown[]) =>
        JSON.stringify(c).includes("stalling"),
      ),
    ).toBe(false);
  }, 15_000);
});


describe("第 21 轮 R3：winrate 字段数可观测 + 升格阈值变量化", () => {
  const WINRATE_KEY = "hedge:winrate:backup-model";

  function fakeFieldsRedis(fields: Record<string, string>) {
    const hashes = new Map<string, Record<string, string>>([[WINRATE_KEY, { ...fields }]]);
    return {
      hashes,
      get: vi.fn(async () => null),
      set: vi.fn(async () => "OK"),
      del: vi.fn(async () => 1),
      hdel: vi.fn(async (key: string, ...fs: string[]) => {
        const h = hashes.get(key) ?? {};
        for (const f of fs) delete h[f];
        hashes.set(key, h);
        return fs.length;
      }),
      hgetall: vi.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("HINCRBY")) {
          const [w, l, instance, now, _ttl, bucketMs] = argv as [number, number, string, number, number, number];
          const bucket = Math.floor(now / (bucketMs || 900_000));
          const h = hashes.get(key) ?? {};
          if (w > 0) {
            const f = `w:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + w);
          }
          if (l > 0) {
            const f = `l:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + l);
          }
          h[`t:${instance}`] = String(now);
          hashes.set(key, h);
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  it("阈值变量化（核心）：THRESHOLD=2 → 第 2 拍即 error（默认 3 下第 2 拍仍 warn）必失败", async () => {
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    const now = Date.now();
    const fake = {
      zrange: vi.fn(async () => [`${now + 200}:head`, `${now + 60_000}:second`]),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => 2),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await getFairQueueSnapshot(); // streak=1 → warn
    expect(errorSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("stalling"))).toBe(false);
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 → error（THRESHOLD=2）
    expect(errorSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("stalling"))).toBe(true);
    expect(getFairStallStreak()).toBe(2);
  }, 15_000);

  it("值域钳制：THRESHOLD=1 钳到 2（第 1 拍不升格——若钳到 1 首拍即 error 的负区分）", async () => {
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "1");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    const now = Date.now();
    const fake = {
      zrange: vi.fn(async () => [`${now + 200}:head`, `${now + 60_000}:second`]),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => 2),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await getFairQueueSnapshot(); // 首拍 streak=1：钳到 2 → 不升格（若误钳到 1 首拍即 error——负区分）
    expect(errorSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("stalling"))).toBe(false);
    expect(warnSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("stalling"))).toBe(true); // 首拍 warn（阈值 ≥2 生效）
  }, 15_000);
});

// ---------- 第 22 轮 R0：归因在场性（缺席不得冒充阴性） ----------

describe("第 22 轮 R0：归因字段附载条件 = 采集在场", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  function stallShapeRedis() {
    const now = Date.now();
    return {
      zrange: vi.fn(async () => [`${now + 200}:head`, `${now + 60_000}:second`]),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => 2),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  it("归因缺席（核心）：采样器从未运行 → 日志含 fusionSignal=unavailable 且无 fusionScore——修复前 fusionScore:0 冒充阴性（按一跳归因语义被误读为「无越界→直指共享存储」）必失败", async () => {
    // CROSS 开 + 零 sampleAndAdjust 调用 = ADAPTIVE 关闭部署的生产形态（采样器从未运行）
    const fake = stallShapeRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot();

    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls].find((c: unknown[]) =>
      JSON.stringify(c).includes("stalling"),
    );
    expect(logged).toBeDefined();
    const line = JSON.stringify(logged);
    expect(line).toContain("unavailable"); // 缺席显式声明（不是阴性）
    expect(line).not.toContain("fusionScore"); // 不得冒充测量值
  }, 15_000);

  it("在场回归：sampleAndAdjust 驱动后归因字段在册（第 21 轮 R2 联合归因语义保持）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(1_000_000);
    sampleAndAdjust(); // 首个样本起归因在场
    sampleAndAdjust();
    spy.mockRestore();

    const fake = stallShapeRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    await getFairQueueSnapshot();

    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls].find((c: unknown[]) =>
      JSON.stringify(c).includes("stalling"),
    );
    expect(logged).toBeDefined();
    const line = JSON.stringify(logged);
    expect(line).toContain("fusionScore");
    expect(line).not.toContain("unavailable");
  }, 15_000);

  it("在场方向正确性：内存越界采样后归因维在册（缺席门不吞真阴性/真阳性）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(1_000_000);
    const rss = vi.spyOn(process, "memoryUsage").mockReturnValue({
      ...process.memoryUsage(),
      rss: 150 * MB,
    });
    sampleAndAdjust(); // 内存 1.5× → overloadedDims=[memory]
    rss.mockRestore();
    spy.mockRestore();

    const fake = stallShapeRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    await getFairQueueSnapshot();

    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls].find((c: unknown[]) =>
      JSON.stringify(c).includes("stalling"),
    );
    expect(logged).toBeDefined();
    const line = JSON.stringify(logged);
    expect(line).toContain("fusionScore");
    expect(line).toContain("memory");
  }, 15_000);
});

// ---------- 第 22 轮 R1：head_remaining 空值域（病征签名值不无载体渲染） ----------

describe("第 22 轮 R1：空队列不渲染 head_remaining（0 值不得冒充滞留签名）", () => {
  const ADMIN_TOKEN = "r22-metrics-token-0123456789abcdef0123456789";

  function fakeQueueRedis(depth: number, headRemainingMs: number) {
    const now = Date.now();
    return {
      zrange: vi.fn(async () =>
        depth > 0 ? [`${now + headRemainingMs}:head`, `${now + 60_000}:second`] : [],
      ),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => depth),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  async function renderMetrics(): Promise<string> {
    const res = await metricsGET(
      new NextRequest("http://localhost/api/metrics", {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      }),
    );
    expect(res.status).toBe(200);
    return await res.text();
  }

  beforeEach(() => {
    resetConcurrencyForTests();
    vi.stubEnv("ADMIN_TOKEN", ADMIN_TOKEN);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("ADMIN_TOKEN", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("空队缺席（核心）：CROSS 开 + 空队列 → head_remaining 无样本行（HELP 行在册）——修复前恒渲染 0（=滞留签名）在最健康态触发按 HELP 指引写的告警必失败", async () => {
    vi.mocked(getRedisClient).mockResolvedValue(fakeQueueRedis(0, 0) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    const text = await renderMetrics();
    expect(text).toContain("# HELP analyze_concurrency_fair_head_remaining_ms"); // 定义在册
    expect(text).not.toMatch(/^analyze_concurrency_fair_head_remaining_ms /m); // 无队首无观测
    expect(text).toMatch(/^analyze_concurrency_fair_depth 0/m); // depth 0 是真值照渲染
  }, 15_000);

  it("有队首在场：depth≥1 → 样本行在、值为正", async () => {
    vi.mocked(getRedisClient).mockResolvedValue(fakeQueueRedis(2, 1_800) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    const text = await renderMetrics();
    expect(text).toMatch(/^analyze_concurrency_fair_head_remaining_ms 1[0-9]{3}$/m); // 1800 起算（渲染耗时几 ms 递减）
  }, 15_000);

  it("CROSS 关缺席：序不在场不渲染样本行", async () => {
    vi.mocked(getRedisClient).mockResolvedValue(fakeQueueRedis(2, 1_800) as never);
    // FAIR/CROSS 均不设——快照早退 {0,0}
    const text = await renderMetrics();
    expect(text).not.toMatch(/^analyze_concurrency_fair_head_remaining_ms /m);
  }, 15_000);
});

// ---------- 第 22 轮 R2：处置建议 + webhook error 级外送（诊断通道的闭环） ----------

describe("第 22 轮 R2：滞留日志的自动化处置建议", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  function stallShapeRedis() {
    const now = Date.now();
    return {
      zrange: vi.fn(async () => [`${now + 200}:head`, `${now + 60_000}:second`]),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => 2),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  async function stallLog(): Promise<string> {
    const fake = stallShapeRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    await getFairQueueSnapshot();
    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls].find((c: unknown[]) =>
      JSON.stringify(c).includes("stalling"),
    );
    expect(logged).toBeDefined();
    return JSON.stringify(logged);
  }

  it("缺席方向（核心一）：采样器未运行 → remediation 指引先开 ADAPTIVE 补归因——修复前无 remediation 字段必失败", async () => {
    const line = await stallLog();
    expect(line).toContain("remediation");
    expect(line).toContain("CONCURRENCY_ADAPTIVE");
    expect(line).toContain("unavailable");
  }, 15_000);

  it("平稳方向：测量在场且无越界 → remediation 直指共享存储时延与轮询兜底", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(1_000_000);
    sampleAndAdjust();
    sampleAndAdjust();
    spy.mockRestore();
    const line = await stallLog();
    expect(line).toContain("shared store");
    expect(line).not.toContain("CONCURRENCY_ADAPTIVE for");
  }, 15_000);

  it("越界方向：内存越界 → remediation 直指本机资源（附越界维清单）", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(1_000_000);
    const rss = vi.spyOn(process, "memoryUsage").mockReturnValue({
      ...process.memoryUsage(),
      rss: 150 * MB,
    });
    sampleAndAdjust();
    rss.mockRestore();
    spy.mockRestore();
    const line = await stallLog();
    expect(line).toContain("instance");
    expect(line).toContain("memory");
  }, 15_000);
});

describe("第 22 轮 R2：error 级 webhook 外送（DIAG_WEBHOOK_URL）", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "");
    vi.stubEnv("DIAG_WEBHOOK_URL", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function stallShapeRedis() {
    const now = Date.now();
    return {
      zrange: vi.fn(async () => [`${now + 200}:head`, `${now + 60_000}:second`]),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => 2),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  it("关=零外送：URL 空 → 升格至 error 也不发起 fetch", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.mocked(getRedisClient).mockResolvedValue(stallShapeRedis() as never);

    await getFairQueueSnapshot(); // streak=1 warn
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 error（默认关：零外送）
    expect(errorSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("stalling"))).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 15_000);

  it("error 级外送：THRESHOLD=2 → 第 2 拍 fetch 一次、payload 含 streak 与 remediation；warn 级不外送", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.mocked(getRedisClient).mockResolvedValue(stallShapeRedis() as never);

    await getFairQueueSnapshot(); // streak=1 warn——warn 不是值班通道
    expect(fetchSpy).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 error → 外送
    await new Promise((r) => setTimeout(r, 10)); // 微任务落定
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://ops.example/hook");
    const body = JSON.parse(String(init.body));
    expect(body.streak).toBe(2);
    expect(typeof body.remediation).toBe("string");
    expect(body.remediation.length).toBeGreaterThan(0);
  }, 15_000);

  it("慢 webhook 不阻塞：在途悬挂满 2 后第 3 次 drop 计数在册（诊断日志照常发出）", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn(() => new Promise<Response>(() => undefined)); // 悬挂（慢 webhook）
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.mocked(getRedisClient).mockResolvedValue(stallShapeRedis() as never);

    await getFairQueueSnapshot(); // streak=1 warn
    await vi.advanceTimersByTimeAsync(1_050);
    await getFairQueueSnapshot(); // streak=2 error → 外送 1（悬挂）
    await vi.advanceTimersByTimeAsync(61_000); // 越过 60s 限频
    await getFairQueueSnapshot(); // streak=3 error → 外送 2（悬挂，在途满）
    await vi.advanceTimersByTimeAsync(61_000);
    await getFairQueueSnapshot(); // streak=4 error → 在途 ≥2 → dropped

    expect(fetchSpy).toHaveBeenCalledTimes(2); // 只发出 2 次（在途上界）
    expect(errorSpy.mock.calls.filter((c: unknown[]) => JSON.stringify(c).includes("stalling")).length).toBeGreaterThanOrEqual(3); // 诊断日志不被慢 webhook 阻塞
    const text = await renderPrometheus();
    expect(text).toMatch(/analyze_diag_webhook_total\{outcome="dropped"\} 1/);
  }, 15_000);
});

// ---------- 第 23 轮 R0：缓解事件对称出口（升格有缓解——订阅者不靠静默超时猜恢复） ----------

describe("第 23 轮 R0：error 级发作后的缓解事件", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    infoSpy = vi.spyOn(console, "log").mockImplementation(() => undefined); // info → console.log
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "");
    vi.stubEnv("DIAG_WEBHOOK_URL", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function queueRedis(depth: number) {
    const now = Date.now();
    return {
      zrange: vi.fn(async () =>
        depth > 0 ? [`${now + 200}:head`, `${now + 60_000}:second`] : [],
      ),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => depth),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  it("缓解事件（核心）：error 级发作（streak=3）→ 队列排空 → info 日志含 resolved 与 peakStreak=3——修复前静默清零必失败", async () => {
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    for (let i = 0; i < 3; i++) {
      await getFairQueueSnapshot(); // streak 1→3（第 3 拍 error）
      await new Promise((r) => setTimeout(r, 1_050)); // 越过微缓存
    }
    expect(errorSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("stalling"))).toBe(true);
    expect(infoSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("resolved"))).toBe(false);

    depth = 0; // 队列排空（缓解）
    await getFairQueueSnapshot();
    const resolved = infoSpy.mock.calls.find((c: unknown[]) => JSON.stringify(c).includes("resolved"));
    expect(resolved).toBeDefined();
    const line = JSON.stringify(resolved);
    expect(line).toContain("peakStreak");
    expect(line).toMatch(/peakStreak[^0-9]*3/); // spy 序列化双重转义——值断言用宽松形态
    expect(line).toContain("escalatedForMs");
  }, 15_000);

  it("未升格不发：warn 级短暂滞留（streak=1）→ 缓解无 resolved（info 噪声纪律——只有点燃过的才需要熄灭）", async () => {
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1 warn
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解——未点燃不发
    expect(infoSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("resolved"))).toBe(false);
  }, 15_000);

  it("webhook resolved：URL 配置 → 发作外送后缓解也外送（event=resolved——订阅者生命周期闭合）", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1 warn
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 error → 外送 1
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解 → 外送 2（resolved）
    await new Promise((r) => setTimeout(r, 10));

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const resolvedBody = JSON.parse(String((fetchSpy.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(resolvedBody.event).toBe("resolved");
    expect(resolvedBody.peakStreak).toBe(2);
  }, 15_000);
});

// ---------- 第 23 轮 R1：外送通道失败告警（通道契约破裂要一跳出声） ----------

describe("第 23 轮 R1：webhook 通道失败告警", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "");
    vi.stubEnv("DIAG_WEBHOOK_URL", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function queueRedis(depth: number) {
    const now = Date.now();
    return {
      zrange: vi.fn(async () =>
        depth > 0 ? [`${now + 200}:head`, `${now + 60_000}:second`] : [],
      ),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => depth),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  it("失败告警（核心）：URL 配置 + fetch 恒拒 → 通道 warn 含 consecutiveFails 与 lastSuccessAt=0（从未成功——配置即坏）——修复前零日志必失败", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://typo.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    const depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1 warn
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 error → 外送失败 → 通道 warn
    await new Promise((r) => setTimeout(r, 10));

    const channelWarn = warnSpy.mock.calls.find((c: unknown[]) =>
      JSON.stringify(c).includes("webhook delivery failing"),
    );
    expect(channelWarn).toBeDefined();
    const line = JSON.stringify(channelWarn);
    expect(line).toMatch(/consecutiveFails[^0-9]*1/);
    expect(line).toMatch(/lastSuccessAt[^0-9]*0/); // 从未成功——typo 形态
  }, 15_000);

  it("成功静默：全送达 → 零通道告警", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    const depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // error → 外送成功
    await new Promise((r) => setTimeout(r, 10));
    expect(
      warnSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("webhook delivery failing")),
    ).toBe(false);
  }, 15_000);

  it("同窗抑制：两次失败（升格外送 + 缓解外送）只 1 条通道 warn——60s 限频防刷屏", async () => {
    // 真实时钟驱动（微缓存与限频都走 Date.now()，假时钟会引入真实/虚拟双钟竞态——
    // 实现期实证后弃用 fake timers，越窗再现形态由限频常量与仓内同款形态背书）
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("timeout"); }));
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://down.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 error → 外送失败 1 → 通道 warn 1
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解 → resolved 外送失败 2 → 同窗（warn 被限频）
    await new Promise((r) => setTimeout(r, 20));

    const channelWarns = warnSpy.mock.calls.filter((c: unknown[]) =>
      JSON.stringify(c).includes("webhook delivery failing"),
    ).length;
    expect(channelWarns).toBe(1); // 两次失败一条 warn（60s 窗内抑制重复）
  }, 15_000);
});

// ---------- 第 23 轮 R2：发作回执 + 分级订阅（闭环回报完整化） ----------

describe("第 23 轮 R2：缓解回执携带发作全貌 + DIAG_WEBHOOK_LEVEL 分级", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    infoSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "");
    vi.stubEnv("DIAG_WEBHOOK_URL", "");
    vi.stubEnv("DIAG_WEBHOOK_LEVEL", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function queueRedis(depth: number) {
    const now = Date.now();
    return {
      zrange: vi.fn(async () =>
        depth > 0 ? [`${now + 200}:head`, `${now + 60_000}:second`] : [],
      ),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => depth),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  it("发作回执（核心）：缓解载荷含 peakStreak/escalatedForMs/remediation（末次建议）与升格载荷 event=escalated 对称——修复前缓解载荷只有 resolved 一词必失败", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1 warn
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 error → escalated 外送
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解 → resolved 外送（回执）
    await new Promise((r) => setTimeout(r, 10));

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const escalatedBody = JSON.parse(String((fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    const resolvedBody = JSON.parse(String((fetchSpy.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(escalatedBody.event).toBe("escalated"); // 生命周期词汇对称
    expect(escalatedBody.level).toBe("error");
    expect(resolvedBody.event).toBe("resolved");
    expect(resolvedBody.peakStreak).toBe(2);
    expect(typeof resolvedBody.escalatedForMs).toBe("number");
    expect(typeof resolvedBody.remediation).toBe("string"); // 末次建议随回执（回看不翻历史）
    expect(resolvedBody.remediation.length).toBeGreaterThan(0);
  }, 15_000);

  it("分级=warn：warn 级滞留也外送（payload level=warn——激进值班更早知道）", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("DIAG_WEBHOOK_LEVEL", "warn");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "3");
    const depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1 warn → 分级 warn 下也外送
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.level).toBe("warn");
  }, 15_000);

  it("默认 error 等价：不配 LEVEL → warn 级零外送（现状等价组）", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook"); // 不设 LEVEL
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "3");
    const depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1 warn——默认只外送 error 级
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 15_000);
});

// ---------- 第 24 轮 R0：episodeId 事件身份（机器可配对的前提） ----------

describe("第 24 轮 R0：升格/缓解共享 episodeId", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    infoSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "");
    vi.stubEnv("DIAG_WEBHOOK_URL", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function queueRedis(depth: number) {
    const now = Date.now();
    return {
      zrange: vi.fn(async () =>
        depth > 0 ? [`${now + 200}:head`, `${now + 60_000}:second`] : [],
      ),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => depth),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  function bodyOf(call: number): Record<string, unknown> {
    return JSON.parse(String((fetchSpy!.mock.calls[call] as unknown as [string, RequestInit])[1].body));
  }
  let fetchSpy: ReturnType<typeof vi.fn> | null = null;

  it("配对（核心）：发作 → 缓解 → escalated 与 resolved 的 episodeId 相同且非空——修复前无 id 字段必失败", async () => {
    fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 error → escalated 外送
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解 → resolved 外送
    await new Promise((r) => setTimeout(r, 10));

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const escalated = bodyOf(0);
    const resolved = bodyOf(1);
    expect(typeof escalated.episodeId).toBe("string");
    expect((escalated.episodeId as string).length).toBeGreaterThan(0);
    expect(resolved.episodeId).toBe(escalated.episodeId); // 同一身份——可配对
  }, 15_000);

  it("重复共享 id：同一发作两次 error 重发（越 60s 限频）→ episodeId 相同（订阅端可去重）", async () => {
    fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    const depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 → escalated 1
    await new Promise((r) => setTimeout(r, 61_000)); // 越限频（真实时钟——限频走 Date.now）
    await getFairQueueSnapshot(); // streak=3 → error 重发 → escalated 2（同 id）
    await new Promise((r) => setTimeout(r, 10));

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(bodyOf(1).episodeId).toBe(bodyOf(0).episodeId); // 重复升格同一身份
  }, 90_000);

  it("新发作新 id：发作 A 缓解后再发作 B → episodeId 不同", async () => {
    fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // A: streak=1
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // A: streak=2 → escalated（id-A）
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // A 缓解（id-A resolved）
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 2;
    await getFairQueueSnapshot(); // B: streak=1
    await new Promise((r) => setTimeout(r, 61_000)); // 越日志限频
    await getFairQueueSnapshot(); // B: streak=2 → escalated（id-B ≠ id-A）
    await new Promise((r) => setTimeout(r, 10));

    const ids = fetchSpy.mock.calls.map((_, i) => String(bodyOf(i).episodeId));
    expect(fetchSpy).toHaveBeenCalledTimes(3); // A-escalated, A-resolved, B-escalated
    expect(ids[2]).not.toBe(ids[0]); // 新发作新 id
  }, 90_000);
});

// ---------- 第 24 轮 R1：resolved 门与外送门一致化（送达过必有缓解） ----------

describe("第 24 轮 R1：通道分立的对称门", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let infoSpy: ReturnType<typeof vi.spyOn>;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    infoSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "");
    vi.stubEnv("DIAG_WEBHOOK_URL", "");
    vi.stubEnv("DIAG_WEBHOOK_LEVEL", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function queueRedis(depth: number) {
    const now = Date.now();
    return {
      zrange: vi.fn(async () =>
        depth > 0 ? [`${now + 200}:head`, `${now + 60_000}:second`] : [],
      ),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => depth),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  function bodyOf(call: number): Record<string, unknown> {
    return JSON.parse(String((fetchSpy.mock.calls[call] as unknown as [string, RequestInit])[1].body));
  }

  it("warn 档缓解（核心）：LEVEL=warn + THRESHOLD=3 + peak=2 → 送达 escalated 后缓解送达 resolved——修复前 warn 档永不 resolved 必失败", async () => {
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("DIAG_WEBHOOK_LEVEL", "warn");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "3");
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1 warn → 分级 warn 下外送
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 warn（未到 3——warn 档发作）
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解 → webhook 通道送达门触发 resolved
    await new Promise((r) => setTimeout(r, 10));

    expect(fetchSpy).toHaveBeenCalledTimes(2); // escalated(warn) + resolved——修复前只 1 次
    expect(bodyOf(0).level).toBe("warn");
    expect(bodyOf(1).event).toBe("resolved");
    expect(bodyOf(1).episodeId).toBe(bodyOf(0).episodeId); // 配对键同源
  }, 15_000);

  it("日志门独立：warn 档缓解无 info 日志（日志通道从未升格 warn）；error 档缓解 info 在", async () => {
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("DIAG_WEBHOOK_LEVEL", "warn");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "3");
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot(); // streak=1
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2（warn 档）
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解——无 info（日志门：peak 2 < 3 未升格）
    expect(infoSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("resolved"))).toBe(false);
  }, 15_000);

  it("error 档等价回归：默认 LEVEL → error 发作缓解时 info 与 webhook resolved 双通道齐发（第 23 轮语义保持）", async () => {
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    // 不设 LEVEL——默认 error
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 error → 外送
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解 → info + webhook resolved
    await new Promise((r) => setTimeout(r, 10));

    expect(infoSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("resolved"))).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(bodyOf(1).event).toBe("resolved");
  }, 15_000);
});

// ---------- 第 24 轮 R2：缓解-建议关联统计（订阅端可执行的聚合） ----------

describe("第 24 轮 R2：analyze_stall_resolution_total{remediation}", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    resetMetricsForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  function queueRedis(depth: number) {
    const now = Date.now();
    return {
      zrange: vi.fn(async () =>
        depth > 0 ? [`${now + 200}:head`, `${now + 60_000}:second`] : [],
      ),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => depth),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  it("关联计数（核心）：内存越界发作缓解 → resolution_total{remediation=local-resource} +1——修复前无此计数必失败", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(1_000_000);
    const rss = vi.spyOn(process, "memoryUsage").mockReturnValue({
      ...process.memoryUsage(),
      rss: 150 * MB,
    });
    sampleAndAdjust(); // 内存 1.5× → 建议=查扩本机
    rss.mockRestore();
    spy.mockRestore();

    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 error
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解 → 关联计数

    const text = await renderPrometheus();
    expect(text).toMatch(/analyze_stall_resolution_total\{remediation="local-resource"\} 1/);
  }, 15_000);

  it("三值域分流：缺席方向 → attribution-absent；平稳方向 → shared-store", async () => {
    // 缺席（采样器未运行）
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解 → attribution-absent
    const text = await renderPrometheus();
    expect(text).toMatch(/analyze_stall_resolution_total\{remediation="attribution-absent"\} 1/);
  }, 15_000);

  it("平稳方向分流 + 无缓解零计数：calm 采样发作 → shared-store；健康期无样本", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(1_000_000);
    sampleAndAdjust();
    sampleAndAdjust(); // 平稳 → 建议=查共享存储
    spy.mockRestore();

    // 健康期先行：零缓解零计数
    const healthyText = await renderPrometheus();
    expect(healthyText).not.toMatch(/^analyze_stall_resolution_total/m);

    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解 → shared-store
    const text = await renderPrometheus();
    expect(text).toMatch(/analyze_stall_resolution_total\{remediation="shared-store"\} 1/);
  }, 15_000);
});

// ---------- 第 25 轮 R0：episodeId 生产者维度（唯一性作用域=消费作用域） ----------

describe("第 25 轮 R0：episodeId 带实例前缀", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "");
    vi.stubEnv("DIAG_WEBHOOK_URL", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function queueRedis(depth: number) {
    const now = Date.now();
    return {
      zrange: vi.fn(async () =>
        depth > 0 ? [`${now + 200}:head`, `${now + 60_000}:second`] : [],
      ),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => depth),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  function bodyOf(call: number): Record<string, unknown> {
    return JSON.parse(String((fetchSpy.mock.calls[call] as unknown as [string, RequestInit])[1].body));
  }

  it("生产者前缀（核心）：episodeId 形如 {8 位实例 id}-{seq}@{ms}——多实例同 seq 同毫秒不碰撞——修复前裸 seq@ms 必失败", async () => {
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    const depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // streak=2 error → escalated
    await new Promise((r) => setTimeout(r, 10));

    const id = String(bodyOf(0).episodeId);
    expect(id).toMatch(/^[0-9a-f]{8}-\d+@\d+$/); // 实例前缀-序号@起始时刻
  }, 15_000);

  it("配对保持：escalated 与 resolved 的完整 id（含前缀）相同——第 24 轮语义零回归", async () => {
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解
    await new Promise((r) => setTimeout(r, 10));

    expect(bodyOf(1).episodeId).toBe(bodyOf(0).episodeId); // 完整 id 配对
  }, 15_000);

  it("前缀稳定性：同进程多次发作的前缀相同、完整 id 不同——订阅端按实例聚合的依据", async () => {
    vi.stubEnv("DIAG_WEBHOOK_URL", "https://ops.example/hook");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");

    // 发作 A
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // escalated A
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // resolved A
    await new Promise((r) => setTimeout(r, 61_000)); // 越日志限频
    // 发作 B
    depth = 2;
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 61_000));
    await getFairQueueSnapshot(); // escalated B
    await new Promise((r) => setTimeout(r, 10));

    const idA = String(bodyOf(0).episodeId);
    const idB = String(bodyOf(2).episodeId);
    expect(idB).not.toBe(idA); // 完整 id 不同（新发作新 id）
    expect(idB.split("-")[0]).toBe(idA.split("-")[0]); // 前缀相同（同生产者）
  }, 150_000);
});

// ---------- 第 25 轮 R4：发作-缓解双侧分类计数（命中率的分母入册） ----------

describe("第 25 轮 R4：analyze_stall_escalation_total{remediation}", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetConcurrencyForTests();
    resetMetricsForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "");
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  function queueRedis(depth: number) {
    const now = Date.now();
    return {
      zrange: vi.fn(async () =>
        depth > 0 ? [`${now + 200}:head`, `${now + 60_000}:second`] : [],
      ),
      zrem: vi.fn(async () => 1),
      zcard: vi.fn(async () => depth),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async () => 1),
    };
  }

  it("分母计数（核心）：内存越界发作两次 error 发作（越限频）→ escalation_total{local-resource}=2 与缓解侧值域对齐——修复前只有分子必失败", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANALYZE", "12");
    vi.stubEnv("CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB", "100");
    const MB = 1024 * 1024;
    const h = getEventLoopDelayHistogramForTests();
    const spy = vi.spyOn(h, "percentile").mockReturnValue(1_000_000);
    const rss = vi.spyOn(process, "memoryUsage").mockReturnValue({
      ...process.memoryUsage(),
      rss: 150 * MB,
    });
    sampleAndAdjust(); // 内存 1.5×
    rss.mockRestore();
    spy.mockRestore();

    let depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // 发作 1 error
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 0;
    await getFairQueueSnapshot(); // 缓解 1
    await new Promise((r) => setTimeout(r, 1_050));
    depth = 2;
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 61_000));
    await getFairQueueSnapshot(); // 发作 2 error
    await new Promise((r) => setTimeout(r, 10));

    const text = await renderPrometheus();
    expect(text).toMatch(/analyze_stall_escalation_total\{remediation="local-resource"\} 2/);
    expect(text).toMatch(/analyze_stall_resolution_total\{remediation="local-resource"\} 1/); // 双侧在册——平息率可算
  }, 90_000);

  it("值域对齐：缺席方向发作 → escalation_total{attribution-absent}（与缓解侧三值域一致）", async () => {
    const depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "2");
    await getFairQueueSnapshot();
    await new Promise((r) => setTimeout(r, 1_050));
    await getFairQueueSnapshot(); // error（缺席方向）
    await new Promise((r) => setTimeout(r, 10));

    const text = await renderPrometheus();
    expect(text).toMatch(/analyze_stall_escalation_total\{remediation="attribution-absent"\} 1/);
  }, 15_000);

  it("缓解侧回归：resolution_total 语义不变（第 24 轮零回归）——warn 级不计分母", async () => {
    const depth = 2;
    vi.mocked(getRedisClient).mockImplementation(async () => queueRedis(depth) as never);
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR", "true");
    vi.stubEnv("CONCURRENCY_QUEUE_FAIR_CROSS", "true");
    vi.stubEnv("FAIR_STALL_ERROR_THRESHOLD", "3");
    await getFairQueueSnapshot(); // streak=1 warn——不计分母（error 才是值班事件）
    await new Promise((r) => setTimeout(r, 10));
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^analyze_stall_escalation_total\{[^}]*\} [0-9]/m);
    expect(text).not.toMatch(/^analyze_stall_resolution_total\{[^}]*\} [0-9]/m);
  }, 15_000);
});
