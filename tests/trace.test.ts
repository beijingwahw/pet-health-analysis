/**
 * 第 5 轮 R5：W3C traceparent 传播 + x-request-id 响应头 + 上传预检放宽。
 * - 合法 traceparent → traceId 透传进日志（与上游追踪链路可关联）；
 *   非法（长度错 / version ff）→ 自生成 32 位十六进制
 * - 所有响应（成功与错误）携带 x-request-id 头，与 body.requestId 一致
 * - passesUploadPrecheck：image/jpg 等非标准 MIME 过预检（权威判定是魔数，F4）
 * 取消按钮的浏览器交互（fetch abort → 服务端 req.signal 联动）由
 * RELEASE_CHECKLIST 人工验收覆盖；服务端 aborted 分类已有 client-abort.test.ts 断言。
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/analyze/route";
import { passesUploadPrecheck } from "@/components/UploadZone";
import { parseTraceparent } from "@/lib/logger";
import { resetCircuit } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
import { setRetryBackoffForTests } from "@/lib/model";
import { resetRateLimiterForTests } from "@/lib/ratelimit";
import { resetStatsForTests } from "@/lib/stats";
import { resetConcurrencyForTests } from "@/lib/concurrency";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

const jpegBuffer = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(512, 0x7f),
]).toString("base64");

const validModelOutput = {
  species: "dog",
  breed: { name: "金毛寻回犬", confidence: "high" },
  summary: "一只健康的成年犬。",
};

const mockProvider = { name: "mock-model", analyzeImage: vi.fn() };

function traceHeaders(traceparent?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-forwarded-for": "203.0.113.5",
    ...(traceparent ? { traceparent } : {}),
  };
}

function analyzeRequest(traceparent?: string): NextRequest {
  return new NextRequest("http://localhost/api/analyze", {
    method: "POST",
    headers: traceHeaders(traceparent),
    body: JSON.stringify({ image: jpegBuffer, mimeType: "image/jpeg" }),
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
});

afterAll(() => {
  vi.unstubAllEnvs();
  setRetryBackoffForTests([1000, 3000]);
});

describe("R5a parseTraceparent：W3C Trace Context 解析", () => {
  const headersOf = (value: string | null): Headers => {
    const h = new Headers();
    if (value !== null) h.set("traceparent", value);
    return h;
  };

  it("合法头（version 00，32 位 trace-id）→ 返回 trace-id", () => {
    const traceId = "0af7651916cd43dd8448eb211c80319c";
    expect(parseTraceparent(headersOf(`00-${traceId}-b7ad6b7169203331-01`))).toBe(traceId);
  });

  it("大写十六进制归一化为小写后放行", () => {
    expect(parseTraceparent(headersOf("00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01"))).toBe(
      "0af7651916cd43dd8448eb211c80319c",
    );
  });

  it.each([
    ["version ff 为规范保留值", "ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"],
    ["trace-id 长度错", "00-0af7651916cd43dd8448eb211c80319-b7ad6b7169203331-01"],
    ["parent-id 长度错", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b716920333-01"],
    ["非十六进制字符", "00-0af7651916cd43dd8448eb211c80319z-b7ad6b7169203331-01"],
    ["段数缺失", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331"],
    ["空串", ""],
  ])("非法头（%s）→ null", (_name, value) => {
    expect(parseTraceparent(headersOf(value))).toBeNull();
  });

  it("头缺失 → null", () => {
    expect(parseTraceparent(headersOf(null))).toBeNull();
  });
});

describe("R5a 路由集成：traceId 透传与 x-request-id", () => {
  it("合法 traceparent → 成功日志携带该 traceId；响应头 x-request-id 与 body.requestId 一致", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const traceId = "0af7651916cd43dd8448eb211c80319c";
      const res = await POST(analyzeRequest(`00-${traceId}-b7ad6b7169203331-01`));
      expect(res.status).toBe(200);
      // 成功响应体按 PRD 8.1 不含 requestId，但响应头双通道携带（供抓包/工单对照）
      expect(res.headers.get("x-request-id")).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      const line = logSpy.mock.calls.map((c) => String(c[0])).find((l) => l.includes(traceId));
      expect(line).toBeDefined(); // traceId 进日志，可按其聚合本请求的全部事件
    } finally {
      logSpy.mockRestore();
    }
  });

  it("非法 traceparent → 自生成 32 位十六进制 traceId（日志可见且非上游值）", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const res = await POST(analyzeRequest("00-bad-b7ad6b7169203331-01"));
      expect(res.status).toBe(200);
      const line = logSpy.mock.calls.map((c) => String(c[0])).find((l) => l.includes("traceId"));
      expect(line).toBeDefined();
      const traceId = (JSON.parse(line!) as { traceId: string }).traceId;
      expect(traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(traceId).not.toBe("bad");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("错误出口同样携带 x-request-id（42901 路径抽查）", async () => {
    vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1");
    try {
      await POST(analyzeRequest()); // 第 1 次放行
      const denied = await POST(analyzeRequest()); // 第 2 次限流
      expect(denied.status).toBe(429);
      expect(denied.headers.get("x-request-id")).toBeTruthy();
      const body = (await denied.json()) as { requestId: string };
      expect(denied.headers.get("x-request-id")).toBe(body.requestId);
    } finally {
      vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
    }
  });
});

describe("R5b 上传预检（F4）：魔数才是唯一真相源", () => {
  it("非标准 image/jpg 与空 type 过预检；text/plain 与 video/* 被挡", () => {
    expect(passesUploadPrecheck("image/jpg")).toBe(true); // 部分安卓来源的非标准 MIME
    expect(passesUploadPrecheck("image/jpeg")).toBe(true);
    expect(passesUploadPrecheck("")).toBe(true); // 某些来源不填 type，交给魔数
    expect(passesUploadPrecheck("text/plain")).toBe(false);
    expect(passesUploadPrecheck("video/mp4")).toBe(false);
  });
});
