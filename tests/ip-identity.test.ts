/**
 * R1/P0-2 验收测试：客户端 IP 在「无代理头」部署形态下的身份退化必须被显式覆盖。
 * 第 2 轮的限流测试全部在请求里带了 XFF——验证的是「有代理时的取段逻辑」，
 * 从未验证「无代理时的身份退化」，这是本地全绿但生产失效的直接原因。
 * 覆盖：unknown 告警（限频）、strict 共享桶、permissive 仅全局、管理端封禁按真实 IP 隔离。
 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminStatsGET } from "@/app/api/admin/stats/route";
import { POST } from "@/app/api/analyze/route";
import { resetAdminGuardForTests } from "@/lib/admin";
import { getClientIp } from "@/lib/logger";
import { resetCircuit } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
import { checkRateLimit, resetRateLimiterForTests } from "@/lib/ratelimit";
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

/** 完全不带任何代理头的请求——docker compose 直连 3000 端口时的真实形态 */
function bareRequest(): NextRequest {
  return new NextRequest("http://localhost/api/analyze", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
  });
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", ""); // 内存限流路径
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0"); // 第 5 轮 R1：既有用例不感知内容寻址缓存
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
  mockProvider.analyzeImage.mockClear();
});

// ---------- 本轮最关键的新增分支：请求不带任何代理头 ----------

describe("R1 无代理头时的身份退化", () => {
  it("EXPECT_TRUSTED_PROXY=false（刻意匿名部署）→ 不写 error 告警", () => {
    vi.stubEnv("EXPECT_TRUSTED_PROXY", "false");
    try {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        // 模块级告警限频计数器初始为 0：若没有该开关，这次调用必然产生 1 条 error
        expect(getClientIp(new Headers())).toBe("unknown");
        const lines = errSpy.mock.calls
          .map((args) => String(args[0]))
          .filter((s) => s.includes("client ip unresolved"));
        expect(lines).toHaveLength(0);
      } finally {
        errSpy.mockRestore();
      }
    } finally {
      vi.stubEnv("EXPECT_TRUSTED_PROXY", "true");
    }
  });

  it("默认（EXPECT_TRUSTED_PROXY=true）→ 返回 unknown 且产生限频后的 error 日志", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 5; i++) {
        expect(getClientIp(new Headers())).toBe("unknown");
      }
      const lines = errSpy.mock.calls
        .map((args) => String(args[0]))
        .filter((s) => s.includes("client ip unresolved"));
      expect(lines).toHaveLength(1); // 每分钟最多 1 条：5 次调用只告警 1 次
      expect(lines[0]).toContain("no trusted proxy header present");
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("R1 strict（默认）：身份不明共享一个匿名桶", () => {
  it("无代理头第 6 次请求返回 42901（ip_min）", async () => {
    vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "5");
    vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
    vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
    try {
      let lastStatus = 0;
      let lastCode = 0;
      for (let i = 0; i < 6; i++) {
        const res = await POST(bareRequest());
        lastStatus = res.status;
        lastCode = ((await res.json()) as { code: number }).code;
      }
      expect(lastStatus).toBe(429);
      expect(lastCode).toBe(42901);

      // 规则维度断言：拦截原因必须是单 IP 分钟规则
      resetRateLimiterForTests();
      for (let i = 0; i < 5; i++) await checkRateLimit("unknown");
      const sixth = await checkRateLimit("unknown");
      expect(sixth.allowed).toBe(false);
      expect(sixth.reason).toBe("ip_min");
    } finally {
      vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
      vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
      vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
    }
  });
});

describe("R1 permissive：身份不明时跳过单 IP 规则，仅受全局限流", () => {
  it("UNKNOWN_IP_STRATEGY=permissive 下连发 10 次（超 PER_IP_MIN=5）全部放行", async () => {
    vi.stubEnv("UNKNOWN_IP_STRATEGY", "permissive");
    vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "5");
    vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "50");
    vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
    try {
      for (let i = 0; i < 10; i++) {
        const res = await POST(bareRequest());
        expect(res.status).toBe(200); // 不被 ip_min / ip_day 拦截
      }
    } finally {
      vi.stubEnv("UNKNOWN_IP_STRATEGY", "");
      vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
      vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
      vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
    }
  });

  it("global_min 在 permissive 下仍生效：第 9 次（GLOBAL_MIN=8）被拦且 reason=global_min", async () => {
    vi.stubEnv("UNKNOWN_IP_STRATEGY", "permissive");
    vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "5");
    vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "50");
    vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "8");
    try {
      let lastStatus = 0;
      let lastCode = 0;
      for (let i = 0; i < 9; i++) {
        const res = await POST(bareRequest());
        lastStatus = res.status;
        lastCode = ((await res.json()) as { code: number }).code;
      }
      expect(lastStatus).toBe(429);
      expect(lastCode).toBe(42901);

      // 规则维度断言：拦截原因必须是全局规则（最后的成本防线，不得因身份不明跳过）
      resetRateLimiterForTests();
      for (let i = 0; i < 8; i++) {
        const d = await checkRateLimit("unknown");
        expect(d.allowed).toBe(true);
      }
      const ninth = await checkRateLimit("unknown");
      expect(ninth.allowed).toBe(false);
      expect(ninth.reason).toBe("global_min");
    } finally {
      vi.stubEnv("UNKNOWN_IP_STRATEGY", "");
      vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
      vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
      vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
    }
  });
});

describe("R1 管理端封禁按真实 IP 隔离（无 Redis 内存路径）", () => {
  it("不同 XFF 来源各自试错 5 次，一个被封另一个仍可正常走鉴权流程", async () => {
    vi.stubEnv("ADMIN_TOKEN", "isolated-admin-token-0123456789abcdef");
    try {
      const fromA = () =>
        new NextRequest("http://localhost/api/admin/stats", {
          headers: { "x-forwarded-for": "203.0.113.10", authorization: "Bearer wrong" },
        });
      const fromB = () =>
        new NextRequest("http://localhost/api/admin/stats", {
          headers: { "x-forwarded-for": "198.51.100.10", authorization: "Bearer wrong" },
        });

      // A 试错 5 次触发封禁；B 只试错 3 次——若身份被折叠进同一个桶
      // （缺陷形态），B 的计数会是 5+3，第 4 次请求就会被连坐成 403
      for (let i = 0; i < 5; i++) {
        expect((await adminStatsGET(fromA())).status).toBe(401);
      }
      for (let i = 0; i < 3; i++) {
        expect((await adminStatsGET(fromB())).status).toBe(401);
      }
      // A 触发封禁 → 403；B 未被连坐 → 仍 401（走完鉴权流程而非封禁拦截）
      expect((await adminStatsGET(fromA())).status).toBe(403);
      expect((await adminStatsGET(fromB())).status).toBe(401);
    } finally {
      vi.stubEnv("ADMIN_TOKEN", "");
    }
  });
});
