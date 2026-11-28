/**
 * 第 4 轮 R5/F4：客户端断开联动中止验收测试。
 * 此前 route.ts 只把 55s 整体超时定时器接进 analyzePetImage，req.signal（客户端
 * 断开时 abort）从未被使用——用户刷新/关闭页面后模型调用仍跑满 45s，费用照花。
 * 现在两个信号经 AbortSignal.any 合并：断开 → provider 收到 abort → aborted 分类
 * （不计熔断、不重试、探测权按无结论释放）自动生效。
 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/analyze/route";
import { getCircuitState, resetCircuit } from "@/lib/model/circuit";
import { setRetryBackoffForTests } from "@/lib/model";
import { createProviderFromEnv, ProviderError } from "@/lib/model/provider";
import { resetRateLimiterForTests } from "@/lib/ratelimit";
import { resetStatsForTests } from "@/lib/stats";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

const jpegBuffer = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(1024, 0x7f),
]);

const mockProvider = {
  name: "mock-model",
  analyzeImage: vi.fn(),
};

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
  resetCircuit();
  resetRateLimiterForTests();
  resetStatsForTests();
});

afterAll(() => {
  vi.unstubAllEnvs();
  setRetryBackoffForTests([1000, 3000]);
});

describe("R5 客户端断开联动中止", () => {
  it("断开 req.signal → 50401、熔断不推进、不重试，且中止传播到 provider 收到的 signal", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    mockProvider.analyzeImage.mockImplementation(
      (params: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          seenSignal = params.signal;
          params.signal?.addEventListener("abort", () => reject(new ProviderError("aborted")));
        }),
    );

    const pending = POST(
      new NextRequest("http://localhost/api/analyze", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
        body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
        signal: controller.signal,
      }),
    );
    await vi.waitFor(() => expect(mockProvider.analyzeImage).toHaveBeenCalled());
    expect(seenSignal?.aborted).toBe(false); // 路由把 req.signal 接进了模型调用（F4 修复的核心）

    controller.abort(); // 模拟客户端断开
    const res = await pending;
    expect(res.status).toBe(504);
    expect(((await res.json()) as { code: number }).code).toBe(50401);
    expect(getCircuitState()).toBe("closed"); // aborted 不计熔断
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1); // 不重试
  });
});
