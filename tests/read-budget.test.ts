/**
 * 第 8 轮 R0/F1：包体读取纳入 55s 整体预算。
 *
 * 触发形态：慢速请求体（slowloris）——每 N 毫秒渗 1 字节、永不结束的流。
 * 修复前 55s 定时器在模型调用前才创建，读取循环无时间约束：请求永不完成，
 * 并发槽（读取前授予）被无限占用，12 个轮换连接 = 分析入口全站 DoS。
 * 测试资产：stall 流（交 1 字节后永不出数据也不关流）与延迟分段流
 * （预算内慢速的正常用户形态），全部真实定时器，单用例秒级。
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/analyze/route";
import { resetCircuit } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
import { resetRateLimiterForTests } from "@/lib/ratelimit";
import { getRecentStats, resetStatsForTests } from "@/lib/stats";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

// 第 11 轮 R3：前置准入读（限流/维护态）的「黑洞挂起」需要 partial mock 包裹原实现
//（vi.fn 只记录调用，默认行为 = 原实现，既有用例零感知）
vi.mock("@/lib/stats", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stats")>();
  const orig = actual.getMaintenanceState;
  return {
    ...actual,
    getMaintenanceState: vi.fn((...args: Parameters<typeof orig>) => orig(...args)),
  };
});
vi.mock("@/lib/ratelimit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ratelimit")>();
  const orig = actual.checkRateLimit;
  return {
    ...actual,
    checkRateLimit: vi.fn((...args: Parameters<typeof orig>) => orig(...args)),
  };
});
// 第 12 轮 R2/F3：缓存读的「黑洞挂起」同样需要 partial mock（模式同上，默认行为 = 原实现）
vi.mock("@/lib/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cache")>();
  const orig = actual.lookupCachedResult;
  return {
    ...actual,
    lookupCachedResult: vi.fn((...args: Parameters<typeof orig>) => orig(...args)),
  };
});
import { lookupCachedResult } from "@/lib/cache";
import { getMaintenanceState } from "@/lib/stats";
import { checkRateLimit } from "@/lib/ratelimit";
import { getDrainState } from "@/lib/lifecycle";
import { getConcurrencySnapshot } from "@/lib/concurrency";

const jpegBuffer = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(1024, 0x7f),
]);

const fullModelOutput = {
  species: "dog",
  breed: { name: "金毛寻回犬", confidence: "high" },
  summary: "一只体态标准的幼年大型犬。",
};

const mockProvider = { name: "mock-model", analyzeImage: vi.fn() };

const BOUNDARY = "----zcode-r8-boundary";
const MP_HEAD = Buffer.from(
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="image"; filename="cat.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`,
  "utf8",
);
const MP_TAIL = Buffer.from(`\r\n--${BOUNDARY}--\r\n`, "utf8");

/** 慢速渗透流（slowloris）：第一次 pull 交 1 字节，此后永不出数据、永不 close。
 *  highWaterMark 0 保证交出的字节严格等于消费者读取的字节。 */
function slowlorisStream() {
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulled += 1;
        if (pulled === 1) {
          controller.enqueue(new Uint8Array([0x7f]));
          return;
        }
        // 后续 pull：既不 enqueue 也不 close——read() 永久挂起
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, wasCancelled: () => cancelled };
}

/** 延迟分段流（预算内的正常慢速用户）：每段之间延迟 delayMs 再交出 */
function delayedPartsStream(parts: Uint8Array[], delayMs: number) {
  let idx = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (idx >= parts.length) {
          controller.close();
          return;
        }
        try {
          controller.enqueue(parts[idx]!);
        } catch {
          return; // 已被 cancel：安静退出
        }
        idx += 1;
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, wasCancelled: () => cancelled };
}

function streamedRequest(contentType: string, stream: ReadableStream<Uint8Array>): NextRequest {
  return new NextRequest("http://localhost/api/analyze", {
    method: "POST",
    headers: { "content-type": contentType, "x-forwarded-for": "203.0.113.5" },
    body: stream,
    duplex: "half",
  });
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", "");
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0");
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
  vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
  vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

afterEach(() => {
  mockProvider.analyzeImage.mockReset();
  vi.stubEnv("ROUTE_TIMEOUT_MS", "55000"); // 恢复生产默认（个别用例缩短过）
});

beforeEach(() => {
  vi.stubEnv("ROUTE_TIMEOUT_MS", "55000");
  resetCircuit();
  resetRateLimiterForTests();
  resetStatsForTests();
});

describe("第 8 轮 R0：慢速包体在整体预算内被中止", () => {
  it("multipart 慢速渗透（1 字节后永挂）→ ROUTE_TIMEOUT_MS=200 内返回 50401 且源流被 cancel（修复前该请求永久挂起，断言必然超时失败）", async () => {
    vi.stubEnv("ROUTE_TIMEOUT_MS", "200");
    const src = slowlorisStream();
    const startedAt = Date.now();
    const res = await POST(streamedRequest(`multipart/form-data; boundary=${BOUNDARY}`, src.stream));
    const elapsed = Date.now() - startedAt;
    const body = (await res.json()) as { code?: number };
    expect(body.code).toBe(50401);
    expect(res.status).toBe(504);
    // 预算生效的形态学证据：返回发生在预算 + 余量内，而不是永久挂起
    expect(elapsed).toBeGreaterThanOrEqual(180);
    expect(elapsed).toBeLessThan(3000);
    // 停读落地：发送方收到取消（连接层面终止）
    expect(src.wasCancelled()).toBe(true);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
  });

  it("JSON 通道慢速渗透同样在预算内 50401 + cancel（读路径共用同一预算域）", async () => {
    vi.stubEnv("ROUTE_TIMEOUT_MS", "150");
    const src = slowlorisStream();
    const res = await POST(streamedRequest("application/json", src.stream));
    const body = (await res.json()) as { code?: number };
    expect(body.code).toBe(50401);
    expect(src.wasCancelled()).toBe(true);
  });

  it("客户端断开（req.signal 预先 abort）→ 包体阶段快速 50401，零成本失败不进用量统计", async () => {
    const controller = new AbortController();
    controller.abort();
    const req = new NextRequest("http://localhost/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
      body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
      signal: controller.signal,
    });
    const res = await POST(req);
    const body = (await res.json()) as { code?: number };
    expect(body.code).toBe(50401);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const [today] = await getRecentStats(1);
    expect(today.calls).toBe(0); // modelInvoked=false：不进 success/fail 口径
  });

  it("预算内的慢速流（分段 40ms 延迟 + ROUTE_TIMEOUT_MS=5000）正常走完 → 200（不误杀慢速正常用户）", async () => {
    vi.stubEnv("ROUTE_TIMEOUT_MS", "5000");
    mockProvider.analyzeImage.mockResolvedValueOnce({
      text: JSON.stringify(fullModelOutput),
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });
    const src = delayedPartsStream([MP_HEAD, jpegBuffer, MP_TAIL], 40);
    const res = await POST(streamedRequest(`multipart/form-data; boundary=${BOUNDARY}`, src.stream));
    const body = (await res.json()) as { code?: number; data?: { species?: string } };
    expect(res.status).toBe(200);
    expect(body.code).toBe(0);
    expect(body.data?.species).toBe("dog");
    expect(src.wasCancelled()).toBe(false);
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1);
  });
});

describe("第 11 轮 R3：预算域起点前移至请求入口（限流/维护态读取入域）", () => {
  // 全部用例走 mockImplementationOnce：单次生效后自动回落到 vi.mock 工厂的原实现包装，
  // 既有用例（真实限流/维护态路径）零感知，无需 afterEach 恢复

  it("维护态读取黑洞在预算内被中止（核心）：getMaintenanceState 永不 resolve → ROUTE_TIMEOUT_MS=200 内 50401（修复前请求永久滞留且 inFlight 不归还）", async () => {
    vi.stubEnv("ROUTE_TIMEOUT_MS", "200");
    vi.mocked(getMaintenanceState).mockImplementationOnce(
      () => new Promise(() => undefined), // TCP 黑洞形态：已发出、永不回包
    );
    const startedAt = Date.now();
    const res = await POST(
      new NextRequest("http://localhost/api/analyze", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
        body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
      }),
    );
    const elapsed = Date.now() - startedAt;
    const body = (await res.json()) as { code?: number };
    expect(body.code).toBe(50401);
    expect(res.status).toBe(504);
    expect(elapsed).toBeGreaterThanOrEqual(180);
    expect(elapsed).toBeLessThan(3_000);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
    expect(getDrainState().inFlight).toBe(0); // 预算中止路径归还了在途计数
  });

  it("限流读取黑洞同样入域：checkRateLimit 永不 resolve → 预算内 50401，模型零调用", async () => {
    vi.stubEnv("ROUTE_TIMEOUT_MS", "200");
    vi.mocked(checkRateLimit).mockImplementationOnce(() => new Promise(() => undefined));
    const startedAt = Date.now();
    const res = await POST(
      new NextRequest("http://localhost/api/analyze", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
        body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
      }),
    );
    const elapsed = Date.now() - startedAt;
    const body = (await res.json()) as { code?: number };
    expect(body.code).toBe(50401);
    expect(elapsed).toBeLessThan(3_000);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
    expect(getDrainState().inFlight).toBe(0); // beginAnalyze 从未执行，也未被 finally 误归还
  });

  it("限流判定的正常语义经赛跑包装不变：拒绝 → 42901 + Retry-After 透传（快速路径零回归）", async () => {
    vi.mocked(checkRateLimit).mockImplementationOnce(async () => ({
      allowed: false,
      retryAfterSec: 7,
      reason: "ip_min",
    }));
    const res = await POST(
      new NextRequest("http://localhost/api/analyze", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
        body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
      }),
    );
    const body = (await res.json()) as { code?: number };
    expect(res.status).toBe(429);
    expect(body.code).toBe(42901);
    expect(res.headers.get("retry-after")).toBe("7");
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
    expect(getDrainState().inFlight).toBe(0);
  });
});

describe("第 12 轮 R2/F3：预算域赛跑收口（缓存读黑洞——限流读之后断连的形态）", () => {
  // mockImplementationOnce 同上：单次生效，自动回落原实现

  it("缓存读黑洞在预算内被中止（核心）：lookupCachedResult 永不 resolve → ROUTE_TIMEOUT_MS=300 内 50401、并发槽归还（修复前请求永久滞留，第 11 轮 R3 的黑洞演练只覆盖「从头黑」形态）", async () => {
    vi.stubEnv("RESULT_CACHE_TTL_SEC", "3600"); // 缓存启用（默认形态）
    vi.stubEnv("ROUTE_TIMEOUT_MS", "300");
    vi.mocked(lookupCachedResult).mockImplementationOnce(
      () => new Promise(() => undefined), // 限流读成功之后连接黑掉：GET 已发出、永不回包
    );
    try {
      const startedAt = Date.now();
      const res = await POST(
        new NextRequest("http://localhost/api/analyze", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
          body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
        }),
      );
      const elapsed = Date.now() - startedAt;
      const body = (await res.json()) as { code?: number };
      expect(body.code).toBe(50401);
      expect(res.status).toBe(504);
      expect(elapsed).toBeGreaterThanOrEqual(280);
      expect(elapsed).toBeLessThan(3_000);
      expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
      expect(getDrainState().inFlight).toBe(0);
      expect((await getConcurrencySnapshot()).globalInFlight).toBe(0); // 槽位在 finally 归还
    } finally {
      vi.stubEnv("RESULT_CACHE_TTL_SEC", "0");
    }
  });
});
