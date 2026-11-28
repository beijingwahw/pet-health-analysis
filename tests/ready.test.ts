/**
 * R2/P1-1 验收测试：liveness 与 readiness 职责分离。
 * - /api/ready：业务不可服务（维护/成本熔断/熔断 open/半开卡死）时返回 503 + reasons
 * - /api/health：liveness，上述全部情况下仍返回 200，data.ready === false
 * 模型调用全部 mock（vi.mock provider），不消耗真实 API 额度。
 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as readyGET } from "@/app/api/ready/route";
import { GET as healthGET } from "@/app/api/health/route";
import { POST } from "@/app/api/analyze/route";
import { resetCircuit, leakProbeSlotsForTests, recordCircuitFailure } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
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

const validModelOutput = {
  species: "dog",
  breed: { name: "金毛寻回犬", confidence: "high" },
  summary: "一只健康的成年犬。",
};

const mockProvider = {
  name: "mock-model",
  analyzeImage: vi.fn(),
};

/** 统计记账为 fire-and-forget（R2.4），断言前需排空微任务队列 */
async function flushStats(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

async function analyzeOnce(): Promise<Response> {
  return POST(
    new NextRequest("http://localhost/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
      body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
    }),
  );
}

interface ReadyBody {
  code?: number;
  data?: { ready?: boolean; reasons?: string[]; [key: string]: unknown };
}

async function callReady(): Promise<{ status: number; headers: Headers; body: ReadyBody }> {
  const res = await readyGET();
  return { status: res.status, headers: res.headers, body: (await res.json()) as ReadyBody };
}

async function callHealth(): Promise<{ status: number; body: ReadyBody }> {
  const res = await healthGET();
  return { status: res.status, body: (await res.json()) as ReadyBody };
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", "");
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0"); // 第 5 轮 R1：既有用例不感知内容寻址缓存
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
  vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
  vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  resetCircuit();
  resetRateLimiterForTests();
  resetStatsForTests();
  mockProvider.analyzeImage.mockReset();
});

describe("R2 /api/ready 正常状态", () => {
  it("返回 200 + ready:true，响应头含 no-store", async () => {
    const { status, headers, body } = await callReady();
    expect(status).toBe(200);
    expect(body.code).toBe(0);
    expect(body.data?.ready).toBe(true);
    expect(headers.get("cache-control")).toBe("no-store");
  });
});

describe("R2 维护模式（ANALYZE_ENABLED=false）", () => {
  it("/api/ready 返回 503 且 reasons 含 maintenance；/api/health 仍 200 且 ready=false", async () => {
    vi.stubEnv("ANALYZE_ENABLED", "false");
    try {
      const ready = await callReady();
      expect(ready.status).toBe(503);
      expect(ready.body.code).toBe(50301);
      expect(ready.body.data?.ready).toBe(false);
      expect(ready.body.data?.reasons).toContain("maintenance");

      const health = await callHealth();
      expect(health.status).toBe(200); // liveness 语义不得改变
      expect(health.body.data?.ready).toBe(false);
      expect(health.body.data?.reasons).toContain("maintenance");
    } finally {
      vi.stubEnv("ANALYZE_ENABLED", "true");
    }
  });
});

describe("R2 成本熔断（cost_limited）", () => {
  it("token 轨超限后 /api/ready 返回 503 且 reasons 含 cost_limited；/api/health 仍 200", async () => {
    vi.stubEnv("DAILY_COST_LIMIT", "0.5");
    vi.stubEnv("COST_PER_1K_TOKENS", "0.02");
    vi.stubEnv("COST_PER_CALL_ESTIMATE", "0.04");
    try {
      mockProvider.analyzeImage.mockResolvedValueOnce({
        text: JSON.stringify(validModelOutput),
        usage: { promptTokens: 10_000, completionTokens: 20_000, totalTokens: 30_000 },
      });
      const first = await analyzeOnce();
      expect(first.status).toBe(200);
      await flushStats();

      const ready = await callReady();
      expect(ready.status).toBe(503);
      expect(ready.body.data?.reasons).toContain("cost_limited");

      const health = await callHealth();
      expect(health.status).toBe(200);
      expect(health.body.data?.ready).toBe(false);
      expect(health.body.data?.cost_limited).toBe(true);
    } finally {
      vi.stubEnv("DAILY_COST_LIMIT", "200");
      vi.stubEnv("COST_PER_1K_TOKENS", "0.02");
      vi.stubEnv("COST_PER_CALL_ESTIMATE", "0.04");
    }
  });
});

describe("R2 熔断 open（circuit_open）", () => {
  it("5 次服务层失败后 /api/ready 返回 503 且 reasons 含 circuit_open；/api/health 仍 200", async () => {
    for (let i = 0; i < 5; i++) recordCircuitFailure();

    const ready = await callReady();
    expect(ready.status).toBe(503);
    expect(ready.body.data?.reasons).toContain("circuit_open");

    const health = await callHealth();
    expect(health.status).toBe(200);
    expect(health.body.data?.ready).toBe(false);
    expect(health.body.data?.modelCircuit).toBe("open");
  });
});

describe("R2 半开卡死（circuit_half_stuck）", () => {
  it("探测权滞留超 5 分钟 → /api/ready 返回 503 且 reasons 含 circuit_half_stuck", async () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 5; i++) recordCircuitFailure();
      vi.advanceTimersByTime(60_000); // 进入半开态
      // 显式注入探测槽滞留（第 6 轮 R1：只读判定不得有写副作用，泄漏改由测试钩子构造；
      // 此前用 circuitBlocksCall() 的副作用模拟泄漏，等于把生产 API 的缺陷当特性依赖）
      leakProbeSlotsForTests(1);
      vi.advanceTimersByTime(5 * 60_000 + 1); // 超过 HALF_OPEN_STUCK_MS

      const ready = await callReady();
      expect(ready.status).toBe(503);
      expect(ready.body.data?.reasons).toContain("circuit_half_stuck");

      const health = await callHealth();
      expect(health.status).toBe(200); // liveness 不受影响
      expect(health.body.data?.ready).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
