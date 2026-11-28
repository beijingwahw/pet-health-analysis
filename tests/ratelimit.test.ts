/** T4（PRD 13.1）：单 IP 1 分钟内第 6 次请求 → 42901 + Retry-After 头（内存降级路径）
 *  另含 P0-2 回归：XFF 伪造不可绕过限流 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/analyze/route";
import { resetCircuit } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
import { getClientIp } from "@/lib/logger";
import { resetRateLimiterForTests, checkRateLimit } from "@/lib/ratelimit";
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
  analyzeImage: vi.fn().mockResolvedValue({
    text: JSON.stringify({
      species: "dog",
      breed: { name: "疑似混血", confidence: "low" },
      summary: "测试摘要。",
    }),
  }),
};

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", ""); // 内存限流（降级路径测试覆盖，PRD 12.4）
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0"); // 第 5 轮 R1：既有用例不感知内容寻址缓存
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "5"); // 默认阈值：单 IP 每分钟 5 次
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
  mockProvider.analyzeImage.mockClear();
});

describe("T4 单 IP 每分钟限流", () => {
  it("第 6 次请求返回 42901 并携带 Retry-After 头", async () => {
    const ip = "198.51.100.7";
    let lastStatus = 0;
    let lastHeaders: Headers | null = null;
    let lastBody: unknown = null;

    for (let i = 0; i < 6; i++) {
      const res = await POST(
        new NextRequest("http://localhost/api/analyze", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": ip },
          body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
        }),
      );
      lastStatus = res.status;
      lastHeaders = res.headers;
      lastBody = await res.json();
    }

    expect(lastStatus).toBe(429);
    expect((lastBody as { code: number }).code).toBe(42901);
    expect((lastBody as { message: string }).message).toBe("使用人数较多，请 1 分钟后再试");
    const retryAfter = Number(lastHeaders?.get("retry-after"));
    expect(Number.isFinite(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
  });
});

// ---------- P0-2 回归：伪造 X-Forwarded-For 不可绕过限流 ----------

function analyzeRequest(xff: string): Promise<Response> {
  return POST(
    new NextRequest("http://localhost/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": xff },
      body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
    }),
  );
}

describe("P0-2 XFF 伪造不可绕过限流", () => {
  it("TRUSTED_PROXY_HOPS=1：限流计数落在可信代理追加的真实 IP 上", async () => {
    // 模拟「客户端伪造第一段 + Nginx 追加真实 IP」的 $proxy_add_x_forwarded_for 语义
    expect(getClientIp(new Headers({ "x-forwarded-for": "1.1.1.1, 203.0.113.9" }))).toBe(
      "203.0.113.9",
    );
    // 5 次请求各用不同的伪造值但相同的真实 IP → 共享同一个限流桶
    for (let i = 0; i < 5; i++) {
      const res = await analyzeRequest(`9.9.9.${i}, 203.0.113.9`);
      expect(res.status).toBe(200);
    }
    // 第 6 次即使再换伪造值，也必须因真实 IP 相同而被限流（本次修复的核心判据）
    const sixth = await analyzeRequest("8.8.4.4, 203.0.113.9");
    expect(sixth.status).toBe(429);
    expect(((await sixth.json()) as { code: number }).code).toBe(42901);
  });

  it("反向验证：相同伪造段但不同真实 IP 不共享限流桶", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await analyzeRequest(`1.1.1.1, 198.51.100.${i}`);
      expect(res.status).toBe(200);
    }
  });

  it("TRUSTED_PROXY_HOPS=2：从右取第 2 段（CDN 多层代理场景）", async () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "2");
    try {
      // 链路：client(伪造段) → CDN(追加真实客户端 IP) → Nginx(追加 CDN 节点 IP)
      expect(getClientIp(new Headers({ "x-forwarded-for": "1.1.1.1, 203.0.113.9, 198.18.0.1" }))).toBe(
        "203.0.113.9",
      );
      for (let i = 0; i < 5; i++) {
        const res = await analyzeRequest(`9.9.9.${i}, 203.0.113.9, 198.18.0.1`);
        expect(res.status).toBe(200);
      }
      const sixth = await analyzeRequest("8.8.4.4, 203.0.113.9, 198.18.0.1");
      expect(sixth.status).toBe(429);
      expect(((await sixth.json()) as { code: number }).code).toBe(42901);
    } finally {
      vi.stubEnv("TRUSTED_PROXY_HOPS", "1"); // 恢复默认（单层 Nginx）
    }
  });

  it("非法 IP 段不得进入限流 key：回退 x-real-ip / unknown", () => {
    expect(getClientIp(new Headers({ "x-forwarded-for": "../../etc/passwd" }))).toBe("unknown");
    expect(getClientIp(new Headers({ "x-forwarded-for": "1.1.1.1, not-an-ip" }))).toBe("unknown");
    expect(
      getClientIp(new Headers({ "x-forwarded-for": "999.1.1.1, 1.2.3.4" })),
    ).toBe("1.2.3.4");
    expect(getClientIp(new Headers({ "x-real-ip": "203.0.113.77" }))).toBe("203.0.113.77");
    // IPv6 合法性
    expect(getClientIp(new Headers({ "x-real-ip": "2001:db8::1" }))).toBe("2001:db8::1");
  });
});

// ---------- R4.2：日限流与全局限流维度 ----------

function secondsToNextUtcDay(): number {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

describe("R4.2 单 IP 每日限流（ip_day）", () => {
  it("第 51 次请求返回 42901，Retry-After 为到次日 UTC 零点的秒数量级", async () => {
    vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "10000");
    vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "50");
    vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
    try {
      let last: Response | null = null;
      for (let i = 0; i < 51; i++) {
        last = await analyzeRequest("198.51.100.7");
      }
      expect(last?.status).toBe(429);
      expect(((await last?.json()) as { code: number })?.code).toBe(42901);
      const retryAfter = Number(last?.headers.get("retry-after"));
      const expected = secondsToNextUtcDay();
      expect(retryAfter).toBeGreaterThanOrEqual(60);
      expect(retryAfter).toBeLessThanOrEqual(86400);
      expect(Math.abs(retryAfter - expected)).toBeLessThanOrEqual(3);
    } finally {
      vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "5");
      vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
      vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
    }
  });
});

describe("R4.2 全局每分钟限流（global_min）", () => {
  it("不同 IP 累计第 61 次请求返回 42901", async () => {
    vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "10000");
    vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
    vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "60");
    try {
      let last: Response | null = null;
      for (let i = 0; i < 61; i++) {
        last = await analyzeRequest(`198.51.100.${(i % 250) + 1}`);
      }
      expect(last?.status).toBe(429);
      expect(((await last?.json()) as { code: number })?.code).toBe(42901);
      const retryAfter = Number(last?.headers.get("retry-after"));
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(60);
    } finally {
      vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "5");
      vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
      vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
    }
  });
});

// ---------- 第 4 轮 R4：加权滑动窗口（分钟规则无整点 2 倍突发） ----------

describe("R4 加权滑动窗口：ip_min", () => {
  it("上一分钟打满后，新分钟只放行到加权阈值（固定窗口下第 3 次必放行——升级前该断言失败）", async () => {
    // beforeAll 已设 RATE_LIMIT_PER_IP_MIN=5；day/global 阈值放宽不干扰
    vi.useFakeTimers();
    try {
      // 分钟 M：5 次放行，第 6 次拒绝
      for (let i = 0; i < 5; i++) {
        expect((await checkRateLimit("203.0.113.99")).allowed).toBe(true);
      }
      expect((await checkRateLimit("203.0.113.99"))).toMatchObject({
        allowed: false,
        reason: "ip_min",
      });

      // 推进到分钟 M+1：加权 = 上一分钟 5 × 0.5 + 当前分钟计数
      // 第 1 次：1+2.5=3.5 ≤5 放行；第 2 次：4.5 ≤5 放行；第 3 次：5.5 >5 拒绝
      vi.setSystemTime(Date.now() + 61_000);
      expect((await checkRateLimit("203.0.113.99")).allowed).toBe(true);
      expect((await checkRateLimit("203.0.113.99")).allowed).toBe(true);
      expect((await checkRateLimit("203.0.113.99"))).toMatchObject({
        allowed: false,
        reason: "ip_min",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("R4 加权滑动窗口：global_min", () => {
  it("跨 IP 的全局分钟窗口同样受半权重约束", async () => {
    vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "5");
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 5; i++) {
        expect((await checkRateLimit(`198.51.100.${i}`)).allowed).toBe(true); // 各 IP 独立，全局累计 5
      }
      vi.setSystemTime(Date.now() + 61_000);
      expect((await checkRateLimit("198.51.100.10")).allowed).toBe(true); // 1 + 2.5 = 3.5
      expect((await checkRateLimit("198.51.100.11")).allowed).toBe(true); // 2 + 2.5 = 4.5
      expect((await checkRateLimit("198.51.100.12"))).toMatchObject({
        allowed: false,
        reason: "global_min", // 3 + 2.5 = 5.5
      });
    } finally {
      vi.useRealTimers();
      vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
    }
  });
});
