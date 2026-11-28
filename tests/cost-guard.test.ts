/**
 * R2 验收测试（第 2 轮加固）：
 * - P0-3：成本护栏以 token 为主判据（按次估算远未超限时 token 轨也能熔断）
 * - P1-1：维护模式等零成本失败不污染用量统计、不误触发成本熔断
 * - R2.3：`GET /api/admin/stats?reset_cost_limit=1` 人工复位成本熔断
 * 模型调用全部 mock（vi.mock provider），不消耗真实 API 额度。
 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminStatsGET } from "@/app/api/admin/stats/route";
import { GET as healthGET } from "@/app/api/health/route";
import { POST } from "@/app/api/analyze/route";
import { resetAdminGuardForTests } from "@/lib/admin";
import { resetCircuit } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
import { resetRateLimiterForTests } from "@/lib/ratelimit";
import { getMaintenanceState, getRecentStats, resetStatsForTests } from "@/lib/stats";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

const ADMIN_TOKEN = "test-admin-token-0123456789abcdef0123456789";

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

function analyzeRequest(ip = "203.0.113.5"): Promise<Response> {
  return POST(
    new NextRequest("http://localhost/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
    }),
  );
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", "");
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0"); // 第 5 轮 R1：既有用例不感知内容寻址缓存
  // 放宽限流，避免干扰本组用例
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
  vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
  vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
  vi.stubEnv("ADMIN_TOKEN", ADMIN_TOKEN);
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  resetCircuit();
  resetRateLimiterForTests();
  resetStatsForTests();
  resetAdminGuardForTests();
  mockProvider.analyzeImage.mockReset();
});

// ---------- P1-1：零成本失败不污染统计 ----------

describe("P1-1 维护模式下的零成本失败不计入用量统计", () => {
  it("ANALYZE_ENABLED=false 连发 200 次请求：全部 50301，当日 calls===0 且未误触发成本熔断", async () => {
    vi.stubEnv("ANALYZE_ENABLED", "false");
    try {
      for (let i = 0; i < 200; i++) {
        const res = await analyzeRequest();
        expect(res.status).toBe(503);
      }
      const lastBody = (await (await analyzeRequest()).json()) as { code: number; message: string };
      expect(lastBody.code).toBe(50301);
      await flushStats();

      const [today] = await getRecentStats(1);
      expect(today?.calls ?? 0).toBe(0);
      expect(today?.fail ?? 0).toBe(0);

      const maintenance = await getMaintenanceState();
      expect(maintenance.enabled).toBe(false);
      expect(maintenance.costLimited).toBe(false);
    } finally {
      vi.stubEnv("ANALYZE_ENABLED", "true");
    }
  });
});

// ---------- P0-3：成本护栏按 token 计费 ----------

describe("P0-3 成本护栏 token 主判据", () => {
  it("token 轨超限即熔断（按次估算尚未超限），随后请求 50301，health 暴露 cost_limited", async () => {
    vi.stubEnv("DAILY_COST_LIMIT", "0.5");
    vi.stubEnv("COST_PER_1K_TOKENS", "0.02");
    vi.stubEnv("COST_PER_CALL_ESTIMATE", "0.04");
    try {
      mockProvider.analyzeImage.mockResolvedValueOnce({
        text: JSON.stringify(validModelOutput),
        usage: { promptTokens: 10_000, completionTokens: 20_000, totalTokens: 30_000 },
      });
      const first = await analyzeRequest();
      expect(first.status).toBe(200);
      await flushStats();

      // 按次估算 1×0.04=0.04 < 0.5；token 轨 30000/1000×0.02=0.6 ≥ 0.5 → 必须已熔断
      const maintenance = await getMaintenanceState();
      expect(maintenance.enabled).toBe(false);
      expect(maintenance.costLimited).toBe(true);

      const second = await analyzeRequest();
      expect(second.status).toBe(503);
      expect(((await second.json()) as { code: number }).code).toBe(50301);

      const healthBody = (await (await healthGET()).json()) as { data?: { cost_limited?: boolean } };
      expect(healthBody.data?.cost_limited).toBe(true);
    } finally {
      vi.stubEnv("DAILY_COST_LIMIT", "200");
      vi.stubEnv("COST_PER_1K_TOKENS", "0.02");
      vi.stubEnv("COST_PER_CALL_ESTIMATE", "0.04");
    }
  });
});

// ---------- R2.3：成本熔断人工复位 ----------

describe("R2.3 成本熔断人工复位", () => {
  it("无 Token 复位被 401 拒绝；带 Token 复位后维护解除、下一次分析成功", async () => {
    vi.stubEnv("DAILY_COST_LIMIT", "0.5");
    vi.stubEnv("COST_PER_1K_TOKENS", "0.02");
    vi.stubEnv("COST_PER_CALL_ESTIMATE", "0.04");
    try {
      // 先触发熔断
      mockProvider.analyzeImage.mockResolvedValueOnce({
        text: JSON.stringify(validModelOutput),
        usage: { promptTokens: 10_000, completionTokens: 20_000, totalTokens: 30_000 },
      });
      await analyzeRequest();
      await flushStats();
      expect((await getMaintenanceState()).enabled).toBe(false);

      // 无 Token：401 且熔断未解除
      const unauthorized = await adminStatsGET(
        new NextRequest("http://localhost/api/admin/stats?reset_cost_limit=1"),
      );
      expect(unauthorized.status).toBe(401);
      expect((await getMaintenanceState()).enabled).toBe(false);

      // 带 Token 复位成功
      const resetRes = await adminStatsGET(
        new NextRequest("http://localhost/api/admin/stats?reset_cost_limit=1", {
          headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
        }),
      );
      expect(resetRes.status).toBe(200);
      expect(((await resetRes.json()) as { data?: { reset?: boolean } }).data?.reset).toBe(true);

      // 服务恢复：维护解除，下一次分析正常返回
      expect((await getMaintenanceState()).enabled).toBe(true);
      mockProvider.analyzeImage.mockResolvedValueOnce({
        text: JSON.stringify(validModelOutput),
        usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
      });
      const after = await analyzeRequest();
      expect(after.status).toBe(200);
    } finally {
      vi.stubEnv("DAILY_COST_LIMIT", "200");
      vi.stubEnv("COST_PER_1K_TOKENS", "0.02");
      vi.stubEnv("COST_PER_CALL_ESTIMATE", "0.04");
    }
  });

  it("不带 reset 参数时端点行为不变：返回近 7 日统计数据", async () => {
    const res = await adminStatsGET(
      new NextRequest("http://localhost/api/admin/stats", {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { code: number; data?: { daily?: unknown[] } };
    expect(body.code).toBe(0);
    expect(Array.isArray(body.data?.daily)).toBe(true);
  });
});

// ---------- 第 8 轮 R2/F2：内存降级按日修剪（留存上限与 Redis 路径对齐） ----------

import {
  getMemoryCostBasisKeyCountForTests,
  getMemoryStatsDateKeyCountForTests,
  pruneMemoryStatsForTests,
  recordAnalyzeStat,
  resetCostLimitForOps,
} from "@/lib/stats";

describe("第 8 轮 R2/F2：内存降级按日修剪", () => {
  it("40 天跨度写入 → 修剪后 memoryStats 键数 ≤ 2（31 天留存对齐 STAT_TTL_SEC；修复前按日单调增长，断言必失败）", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-01T00:00:00Z"));
      await recordAnalyzeStat({ success: true, durationMs: 100, tokens: 10 });
      vi.setSystemTime(new Date("2026-09-20T00:00:00Z"));
      await recordAnalyzeStat({ success: true, durationMs: 100, tokens: 10 });
      vi.setSystemTime(new Date("2026-10-11T00:00:00Z"));
      await recordAnalyzeStat({ success: true, durationMs: 100, tokens: 10 });
      expect(getMemoryStatsDateKeyCountForTests()).toBe(3);
      pruneMemoryStatsForTests();
      // day0（20260901 < cutoff 20260910）被清；31 天内的 day19 与当日 day40 保留
      expect(getMemoryStatsDateKeyCountForTests()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("memoryCostBasis 保留 2 天（对齐 cost:basis 键 TTL）：day0 与 day5 两个基准 → 修剪后只剩 day5", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-01T00:00:00Z"));
      await resetCostLimitForOps();
      vi.setSystemTime(new Date("2026-09-06T00:00:00Z"));
      await resetCostLimitForOps();
      expect(getMemoryCostBasisKeyCountForTests()).toBe(2);
      pruneMemoryStatsForTests();
      expect(getMemoryCostBasisKeyCountForTests()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("近 7 天数据不受修剪影响：今天与 6 天前的键修剪后都在", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-05T00:00:00Z"));
      await recordAnalyzeStat({ success: true, durationMs: 100, tokens: 10 });
      vi.setSystemTime(new Date("2026-10-11T00:00:00Z"));
      await recordAnalyzeStat({ success: true, durationMs: 100, tokens: 10 });
      pruneMemoryStatsForTests();
      expect(getMemoryStatsDateKeyCountForTests()).toBe(2);
      const recent = await getRecentStats(7);
      expect(recent).toHaveLength(7);
      expect(recent[6]!.calls).toBe(1); // 2026-10-11 当日记账仍在
      expect(recent[0]!.date).toBe("20261005");
    } finally {
      vi.useRealTimers();
    }
  });
});
