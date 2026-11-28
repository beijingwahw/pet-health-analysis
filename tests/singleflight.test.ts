/**
 * 第 7 轮 R2：同图在途请求合并（single-flight）验收测试。
 * 核心判据：缓存启用时，并发同图 miss 的模型调用次数 === 1——「正在算的图」
 * 不再重复付费（升级前 3 并发 = 3 次调用 + 3×tokens、3×45s 等待）。
 * 覆盖：合并生效、失败共享不缓存（记账只记一次）、关闭缓存即关闭合并、
 * 不同图独立计算、登记表零泄漏、跟随者并发槽占用、跟随者响应契约。
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/analyze/route";
import {
  coalesceCompute,
  getInflightComputeCountForTests,
  resetResultCacheForTests,
} from "@/lib/cache";
import { getConcurrencySnapshot, resetConcurrencyForTests } from "@/lib/concurrency";
import { renderPrometheus, resetMetricsForTests } from "@/lib/metrics";
import { setRetryBackoffForTests } from "@/lib/model";
import { resetCircuit } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
import { resetRateLimiterForTests } from "@/lib/ratelimit";
import { getRecentStats, resetStatsForTests } from "@/lib/stats";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

const jpegBuffer = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(1024, 0x7f),
]);
const jpegBufferAlt = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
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

function jsonRequest(buffer: Buffer, ip = "203.0.113.5"): NextRequest {
  return new NextRequest("http://localhost/api/analyze", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({ image: buffer.toString("base64"), mimeType: "image/jpeg" }),
  });
}

function delayedProvider(text: string, delayMs = 30): void {
  mockProvider.analyzeImage.mockImplementation(
    () =>
      new Promise((resolve) => {
        setTimeout(() => resolve({ text, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }), delayMs);
      }),
  );
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", ""); // 内存降级：并发快照读本地计数
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "3600"); // 缓存启用 = 合并启用
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
  vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
  vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
  setRetryBackoffForTests([0, 0]);
});

beforeEach(() => {
  resetCircuit();
  resetRateLimiterForTests();
  resetStatsForTests();
  resetResultCacheForTests();
  resetMetricsForTests();
  resetConcurrencyForTests();
});

afterEach(() => {
  mockProvider.analyzeImage.mockReset();
});

afterAll(() => {
  vi.unstubAllEnvs();
  setRetryBackoffForTests([1000, 3000]);
});

describe("第 7 轮 R2：同图在途请求合并", () => {
  it("合并生效（核心断言）：3 个并发同图 miss → 3 个 200 且结果一致、模型调用 === 1、cache_coalesced_total === 2、miss === 1（修复前 3 次调用，断言必失败）", async () => {
    delayedProvider(JSON.stringify(validModelOutput));
    // 三个不同 IP（多设备同图的真实形态；同 IP 三并发会被 per-IP 并发上限 2 拦截，
    // 那是准入控制的正确行为，与本测试无关）
    const [a, b, c] = await Promise.all([
      POST(jsonRequest(jpegBuffer, "203.0.113.5")),
      POST(jsonRequest(jpegBuffer, "203.0.113.6")),
      POST(jsonRequest(jpegBuffer, "203.0.113.7")),
    ]);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1); // 升级前必然 3 次
    // 响应体逐字节一致（同 result 同 model；Response body 只能读一次，先取出再比较）
    const [textA, textB, textC] = [await a.text(), await b.text(), await c.text()];
    expect(textB).toBe(textA);
    expect(textC).toBe(textA);

    const text = await renderPrometheus();
    expect(text).toContain("cache_coalesced_total 2");
    expect(text).toContain(`cache_requests_total{result="miss"} 1`);
    expect(text).toContain(`analyze_requests_total{code="0"} 3`);

    // 记账口径：leader 一次成功 + 15 tokens；跟随者零成本不进 success/tokens
    await new Promise((resolve) => setTimeout(resolve, 0));
    const [today] = await getRecentStats(1);
    expect(today.success).toBe(1);
    expect(today.tokens).toBe(15);
    expect(today.cacheHits).toBe(0); // 合并不是存储命中
  });

  it("leader 失败 → 3 个请求全部 50201（共享同一错误）；记账只记一次（fail=1 非 3）；结束后登记表清空；下一请求正常重试（无负缓存）", async () => {
    mockProvider.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(
            () => resolve({ text: "这不是 JSON", usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 } }),
            20,
          );
        }),
    );
    const results = await Promise.all([
      POST(jsonRequest(jpegBuffer, "203.0.113.5")),
      POST(jsonRequest(jpegBuffer, "203.0.113.6")),
      POST(jsonRequest(jpegBuffer, "203.0.113.7")),
    ]);
    for (const r of results) {
      expect(r.status).toBe(502);
      await expect(r.json()).resolves.toMatchObject({ code: 50201 });
    }
    // leader 3 次解析失败尝试；跟随者 0 次调用
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(3);
    expect(getInflightComputeCountForTests()).toBe(0);

    // 失败记账只记一次：fail === 1、tokens === 90（3 次尝试 × 30，而非 3×90）
    await new Promise((resolve) => setTimeout(resolve, 0));
    const [today] = await getRecentStats(1);
    expect(today.fail).toBe(1);
    expect(today.tokens).toBe(90);

    // 无负缓存：下一次同图请求正常发起新调用
    delayedProvider(JSON.stringify(validModelOutput));
    const retry = await POST(jsonRequest(jpegBuffer));
    expect(retry.status).toBe(200);
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(4);
  });

  it("RESULT_CACHE_TTL_SEC=0 → 3 并发同图 → 3 次模型调用（关闭缓存即关闭合并，现状等价）", async () => {
    vi.stubEnv("RESULT_CACHE_TTL_SEC", "0");
    try {
      delayedProvider(JSON.stringify(validModelOutput));
      const results = await Promise.all([
        POST(jsonRequest(jpegBuffer, "203.0.113.5")),
        POST(jsonRequest(jpegBuffer, "203.0.113.6")),
        POST(jsonRequest(jpegBuffer, "203.0.113.7")),
      ]);
      for (const r of results) expect(r.status).toBe(200);
      expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(3);
      const text = await renderPrometheus();
      expect(text).not.toContain("cache_coalesced_total 1"); // 无任何合并打点（值恒 0 不输出）
    } finally {
      vi.stubEnv("RESULT_CACHE_TTL_SEC", "3600");
    }
  });

  it("不同图并发 → 各自独立计算（2 并发 → 2 次调用）", async () => {
    delayedProvider(JSON.stringify(validModelOutput));
    const [a, b] = await Promise.all([POST(jsonRequest(jpegBuffer)), POST(jsonRequest(jpegBufferAlt))]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(2);
  });

  it("登记表不泄漏：1000 次成败混合的两两同键 coalesceCompute 后 size === 0", async () => {
    for (let i = 0; i < 500; i++) {
      const key = `sf-${i}`;
      const shouldFail = i % 2 === 0;
      const compute = async () => {
        if (shouldFail) throw new Error("boom");
        return i;
      };
      await Promise.allSettled([coalesceCompute(key, compute), coalesceCompute(key, compute)]);
    }
    expect(getInflightComputeCountForTests()).toBe(0);
  });

  it("跟随者并发槽照常占用：leader 在途时第 2 个同图请求计入在途数（准入控制真实性优先）", async () => {
    let release!: (value: { text: string }) => void;
    mockProvider.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const leader = POST(jsonRequest(jpegBuffer));
    await vi.waitFor(() => expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1));
    const follower = POST(jsonRequest(jpegBuffer));
    await vi.waitFor(async () => {
      expect((await getConcurrencySnapshot()).globalInFlight).toBe(2);
    });
    release({ text: JSON.stringify(validModelOutput) });
    const [leaderRes, followerRes] = await Promise.all([leader, follower]);
    expect(leaderRes.headers.get("x-cache")).toBe("MISS");
    expect(followerRes.headers.get("x-cache")).toBe("HIT");
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1);
    const snapAfter = await getConcurrencySnapshot();
    expect(snapAfter.globalInFlight).toBe(0);
  });

  it("跟随者响应契约：X-Cache: HIT + 日志 cache:\"coalesced\"（tokens/attempts 记 0）", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      delayedProvider(JSON.stringify(validModelOutput));
      const [, follower] = await Promise.all([
        POST(jsonRequest(jpegBuffer, "203.0.113.5")),
        POST(jsonRequest(jpegBuffer, "203.0.113.6")),
      ]);
      expect(follower.headers.get("x-cache")).toBe("HIT");
      const coalescedLines = logSpy.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.includes('"cache":"coalesced"'));
      expect(coalescedLines).toHaveLength(1);
      expect(coalescedLines[0]).toContain('"tokens":0');
      expect(coalescedLines[0]).toContain('"attempts":0');
      // leader 侧日志仍为 miss，且只有一条
      const missLines = logSpy.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.includes('"cache":"miss"'));
      expect(missLines).toHaveLength(1);
    } finally {
      logSpy.mockRestore();
    }
  });
});

// ---------- 第 12 轮 R2/F3：跟随者合并等待与自身预算信号赛跑 ----------

describe("第 12 轮 R2/F3：跟随者合并等待与自身信号赛跑", () => {
  it("跟随者等待中自身信号中止 → 即时 50401、槽位即时归还；leader 不受影响照常完成（修复前跟随者要等 leader 落定才退出，超出自身预算）", async () => {
    let releaseLeader!: (v: { text: string }) => void;
    mockProvider.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseLeader = resolve;
        }),
    );
    const leader = POST(jsonRequest(jpegBuffer, "203.0.113.5"));
    await vi.waitFor(() => expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1));

    // 跟随者带自己的请求 signal（客户端断开的形态）：进入合并等待后中止
    const followerController = new AbortController();
    const follower = POST(
      new NextRequest("http://localhost/api/analyze", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.8",
        },
        body: JSON.stringify({
          image: jpegBuffer.toString("base64"),
          mimeType: "image/jpeg",
        }),
        signal: followerController.signal,
      }),
    );
    await vi.waitFor(async () => expect((await getConcurrencySnapshot()).globalInFlight).toBe(2));

    const startedAt = Date.now();
    followerController.abort();
    const followerRes = await follower;
    const body = (await followerRes.json()) as { code?: number };
    expect(body.code).toBe(50401); // 跟随者零成本（模型调用与记账都由 leader 独占）
    expect(Date.now() - startedAt).toBeLessThan(1_000); // 即时退出，不等 leader
    // 跟随者的并发槽即时归还（内存路径同步完成）
    await vi.waitFor(async () => expect((await getConcurrencySnapshot()).globalInFlight).toBe(1));

    // leader 不受跟随者断开影响（第 7 轮 R2 语义保持）
    releaseLeader({ text: JSON.stringify(validModelOutput) });
    const leaderRes = await leader;
    expect(leaderRes.status).toBe(200);
    await expect(leaderRes.json()).resolves.toMatchObject({ code: 0 });
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1);
  }, 15_000);
});
