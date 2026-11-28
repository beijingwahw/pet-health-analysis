/**
 * R3.2/P1-3 验收测试：成本护栏在 Redis 故障时 fail-closed，运维复位返回真实结果。
 * 通过 mock ioredis 模拟「配置了 Redis 但命令失败」与「恢复」两种状态切换。
 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminStatsGET } from "@/app/api/admin/stats/route";
import { GET as metricsGET } from "@/app/api/metrics/route";
import { GET as GET_READY } from "@/app/api/ready/route";
import { POST } from "@/app/api/analyze/route";
import { resetAdminGuardForTests } from "@/lib/admin";
import { resetCircuit } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
import { closeRedisForTests } from "@/lib/redis";
import { resetRateLimiterForTests } from "@/lib/ratelimit";
import {
  getCostFlagHealth,
  getMaintenanceState,
  recordAnalyzeAndCheckCost,
  resetCostFlagForTests,
  resetCostLimitForOps,
  resetStatsForTests,
} from "@/lib/stats";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

const redisState = vi.hoisted(() => ({ getThrows: false, execThrows: false, setThrows: false }));
/** 伪 Redis HASH 存储：让 multi().hincrby() 返回真实累计值（R0 需要成本判定走通） */
const redisStore = vi.hoisted(() => ({ hashes: new Map<string, Map<string, number>>() }));

vi.mock("ioredis", () => ({
  default: class FakeRedis {
    status = "ready";
    on(): void {}
    async connect(): Promise<void> {
      this.status = "ready";
    }
    async ping(): Promise<string> {
      return "PONG";
    }
    async get(): Promise<string | null> {
      if (redisState.getThrows) throw new Error("redis read error");
      return null; // flag:cost_limited 未设置
    }
    async incr(): Promise<number> {
      return 1;
    }
    async expire(): Promise<number> {
      return 1;
    }
    async del(): Promise<number> {
      if (redisState.execThrows) throw new Error("redis write error");
      return 1;
    }
    /** 顶层 SET：setThrows 开启时精确复现 noeviction 写满形态（GET 正常、SET 报 OOM） */
    async set(...args: unknown[]): Promise<"OK"> {
      if (redisState.setThrows) throw new Error("OOM command not allowed when using memory > 'maxmemory'");
      void args;
      return "OK";
    }
    multi() {
      const ops: Array<() => [Error | null, unknown]> = [];
      const chain = {
        hgetall(key: string) {
          ops.push(() => [null, Object.fromEntries(redisStore.hashes.get(key) ?? new Map())]);
          return chain;
        },
        get() {
          ops.push(() => [null, null]);
          return chain;
        },
        hincrby(key: string, field: string, by: number) {
          ops.push(() => {
            const h = redisStore.hashes.get(key) ?? new Map<string, number>();
            const next = (h.get(field) ?? 0) + by;
            h.set(field, next);
            redisStore.hashes.set(key, h);
            return [null, next] as [Error | null, unknown];
          });
          return chain;
        },
        del(key: string) {
          ops.push(() => [null, redisStore.hashes.delete(key) ? 1 : 0]);
          return chain;
        },
        set(key: string, value: string) {
          ops.push(() => {
            if (redisState.setThrows) {
              return [new Error("OOM command not allowed"), null] as [Error | null, unknown];
            }
            const h = redisStore.hashes.get(key) ?? new Map<string, number>();
            h.set(value, 1);
            redisStore.hashes.set(key, h);
            return [null, "OK"] as [Error | null, unknown];
          });
          return chain;
        },
        expire() {
          ops.push(() => [null, 1]);
          return chain;
        },
        async exec(): Promise<[Error | null, unknown][]> {
          if (redisState.execThrows) throw new Error("redis write error");
          return ops.map((op) => {
            try {
              return op();
            } catch (e) {
              return [e as Error, null];
            }
          });
        },
      };
      return chain;
    }
    async quit(): Promise<void> {
      this.status = "end";
    }
  },
}));

const jpegBuffer = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(1024, 0x7f),
]);

const mockProvider = {
  name: "mock-model",
  analyzeImage: vi.fn(),
};

async function analyzeOnce(): Promise<Response> {
  return POST(
    new NextRequest("http://localhost/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
      body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
    }),
  );
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379"); // 配置了 Redis（实例是 mock）
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0"); // 第 5 轮 R1：既有用例不感知内容寻址缓存
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
  vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
  vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
});

afterAll(async () => {
  await closeRedisForTests();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  redisState.getThrows = false;
  redisState.execThrows = false;
  redisState.setThrows = false;
  redisStore.hashes.clear();
  await closeRedisForTests(); // 重置 redis.ts 模块级单例与状态
  resetCircuit();
  resetRateLimiterForTests();
  await resetStatsForTests();
  resetAdminGuardForTests();
  mockProvider.analyzeImage.mockReset();
});

describe("R3.2 成本护栏 fail-closed", () => {
  it("配置了 Redis 但读取失败 → enabled=false（fail-closed）且 /api/analyze 返回 50301", async () => {
    redisState.getThrows = true;
    const maintenance = await getMaintenanceState();
    expect(maintenance.enabled).toBe(false);

    const res = await analyzeOnce();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: number }).code).toBe(50301);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled(); // 停摆在护栏层，零模型成本
  });

  it("REDIS_URL 为空（disabled）→ 不得 fail-closed，单实例内存模式可用", async () => {
    vi.stubEnv("REDIS_URL", "");
    try {
      await closeRedisForTests();
      const maintenance = await getMaintenanceState();
      expect(maintenance.enabled).toBe(true);
    } finally {
      vi.stubEnv("REDIS_URL", "redis://localhost:6379");
    }
  });

  it("Redis 恢复后自动放行（读取不再抛错 → enabled=true）", async () => {
    redisState.getThrows = true;
    expect((await getMaintenanceState()).enabled).toBe(false);

    redisState.getThrows = false; // 恢复
    expect((await getMaintenanceState()).enabled).toBe(true);
  });

  it("第 4 轮 R5/F5：标志不可读 → flagUnreadable=true，readiness 报 cost_flag_unreadable 而非 cost_limited", async () => {
    redisState.getThrows = true;
    const maintenance = await getMaintenanceState();
    expect(maintenance.enabled).toBe(false); // fail-closed 语义不变
    expect(maintenance.flagUnreadable).toBe(true); // 但停摆原因是「不可读」
    expect(maintenance.costLimited).toBe(false);

    const ready = await GET_READY();
    expect(ready.status).toBe(503);
    const body = (await ready.json()) as { data?: { reasons?: string[] } };
    // 排障方向不再被误导：cost_limited 会让人去查日限额与复位，真实问题是 Redis
    expect(body.data?.reasons).toContain("cost_flag_unreadable");
    expect(body.data?.reasons).not.toContain("cost_limited");
  });
});

describe("R3.2 resetCostLimitForOps 返回真实结果", () => {
  it("Redis 写入失败 → redisCleared=false，端点响应含 warning 而非无条件成功", async () => {
    redisState.execThrows = true;

    const direct = await resetCostLimitForOps();
    expect(direct.reset).toBe(true);
    expect(direct.redisCleared).toBe(false);

    vi.stubEnv("ADMIN_TOKEN", "failclosed-admin-token-0123456789abcdef");
    try {
      const res = await adminStatsGET(
        new NextRequest("http://localhost/api/admin/stats?reset_cost_limit=1", {
          headers: { authorization: "Bearer failclosed-admin-token-0123456789abcdef" },
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data?: { reset?: boolean; redisCleared?: boolean; warning?: string };
      };
      expect(body.data?.reset).toBe(true);
      expect(body.data?.redisCleared).toBe(false);
      expect(body.data?.warning).toContain("Redis");
    } finally {
      vi.stubEnv("ADMIN_TOKEN", "");
    }
  });

  it("Redis 正常 → redisCleared=true，无 warning", async () => {
    const direct = await resetCostLimitForOps();
    expect(direct.reset).toBe(true);
    expect(direct.redisCleared).toBe(true);

    vi.stubEnv("ADMIN_TOKEN", "failclosed-admin-token-0123456789abcdef");
    try {
      const res = await adminStatsGET(
        new NextRequest("http://localhost/api/admin/stats?reset_cost_limit=1", {
          headers: { authorization: "Bearer failclosed-admin-token-0123456789abcdef" },
        }),
      );
      const body = (await res.json()) as {
        data?: { reset?: boolean; redisCleared?: boolean; warning?: string };
      };
      expect(body.data?.redisCleared).toBe(true);
      expect(body.data?.warning).toBeUndefined();
    } finally {
      vi.stubEnv("ADMIN_TOKEN", "");
    }
  });
});

// ---------- 第 6 轮 R0/F1：护栏写路径 fail-closed（Redis 可读但写失败 = noeviction 写满形态） ----------

function findLogLine2(spy: { mock: { calls: unknown[][] } }, needle: string): string[] {
  return spy.mock.calls
    .map((call) => String(call[0] ?? ""))
    .filter((line) => line.includes(needle));
}

/** 以极小限额触发一次护栏（走真实 recordAnalyzeAndCheckCost 全链） */
async function triggerCostGuard(tokens = 30): Promise<boolean> {
  return recordAnalyzeAndCheckCost({ success: true, durationMs: 120, tokens });
}

describe("第 6 轮 R0/F1：护栏写路径 fail-closed", () => {
  beforeEach(() => {
    vi.stubEnv("DAILY_COST_LIMIT", "0.001"); // 30 token 的 0.0006 加按次 0.04 兜底轨，必超
    vi.stubEnv("COST_PER_1K_TOKENS", "0.02");
    vi.stubEnv("COST_PER_CALL_ESTIMATE", "0.04");
  });

  it("setThrows（GET 正常 / SET 报 OOM）下触发护栏 → redisPersisted=false、persisted=false、日志含 scope:instance_only（修复前：写失败被静默吞掉且日志虚假确认全站停服）", async () => {
    redisState.setThrows = true;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await triggerCostGuard()).toBe(true);
      expect(getCostFlagHealth().persisted).toBe(false);

      // 虚假确认被消除：disabled 日志必须如实标注只停摆了本实例
      const disabled = findLogLine2(errorSpy, "analyze disabled");
      expect(disabled.length).toBe(1);
      expect(disabled[0]).toContain('"scope":"instance_only"');
      expect(disabled[0]).toContain('"redisPersisted":false');

      // 不再静默：出现限频告警，文案点明多实例后果与排障方向
      const unpersisted = findLogLine2(errorSpy, "NOT persisted to redis");
      expect(unpersisted.length).toBe(1);
      expect(unpersisted[0]).toContain("other instances may keep serving paid calls");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("写失败触发护栏后 /api/ready 返回 503，reasons 同时含 cost_limited 与 cost_flag_unpersisted", async () => {
    redisState.setThrows = true;
    await triggerCostGuard();
    const res = await GET_READY();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { data?: { reasons?: string[] } };
    expect(body.data?.reasons).toContain("cost_limited");
    expect(body.data?.reasons).toContain("cost_flag_unpersisted");
  });

  it("/api/metrics 暴露 cost_flag_persisted：未触发=1，写失败触发=0", async () => {
    vi.stubEnv("ADMIN_TOKEN", "r0-admin-token-0123456789abcdef012345");
    try {
      const healthy = await metricsGET(
        new NextRequest("http://localhost/api/metrics", {
          headers: { authorization: "Bearer r0-admin-token-0123456789abcdef012345" },
        }),
      );
      expect(await healthy.text()).toContain("cost_flag_persisted 1");

      redisState.setThrows = true;
      await triggerCostGuard();
      const broken = await metricsGET(
        new NextRequest("http://localhost/api/metrics", {
          headers: { authorization: "Bearer r0-admin-token-0123456789abcdef012345" },
        }),
      );
      expect(await broken.text()).toContain("cost_flag_persisted 0");
    } finally {
      vi.stubEnv("ADMIN_TOKEN", "");
    }
  });

  it("/api/admin/stats 的 now 快照含 costFlagPersisted=false（写失败时）", async () => {
    redisState.setThrows = true;
    await triggerCostGuard();
    vi.stubEnv("ADMIN_TOKEN", "r0-admin-token-0123456789abcdef012345");
    try {
      const res = await adminStatsGET(
        new NextRequest("http://localhost/api/admin/stats", {
          headers: { authorization: "Bearer r0-admin-token-0123456789abcdef012345" },
        }),
      );
      const body = (await res.json()) as { data?: { now?: { costFlagPersisted?: boolean } } };
      expect(body.data?.now?.costFlagPersisted).toBe(false);
    } finally {
      vi.stubEnv("ADMIN_TOKEN", "");
    }
  });

  it("unpersisted 告警限频：60s 内重复触发只记 1 条，61s 后第二条出现（假时钟验证）", async () => {
    redisState.setThrows = true;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      await triggerCostGuard();
      expect(findLogLine2(errorSpy, "NOT persisted to redis").length).toBe(1);

      // 60s 窗口内再次触发（只清触发态、保留限频时间戳——resetCostFlagForTests 的语义）
      resetCostFlagForTests();
      await triggerCostGuard();
      expect(findLogLine2(errorSpy, "NOT persisted to redis").length).toBe(1); // 被限频抑制

      vi.advanceTimersByTime(61_000);
      resetCostFlagForTests();
      await triggerCostGuard();
      expect(findLogLine2(errorSpy, "NOT persisted to redis").length).toBe(2); // 窗口外放行
    } finally {
      vi.useRealTimers();
      errorSpy.mockRestore();
    }
  });

  it("REDIS_URL 为空（未配置）→ 写即完全生效：redisPersisted 语义为 true，无告警、不进 reasons（「未配置≠故障」红线不变）", async () => {
    vi.stubEnv("REDIS_URL", "");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await closeRedisForTests();
      expect(await triggerCostGuard()).toBe(true);
      expect(getCostFlagHealth().persisted).toBe(true);
      expect(findLogLine2(errorSpy, "NOT persisted to redis").length).toBe(0);

      const ready = await GET_READY();
      const body = (await ready.json()) as { data?: { reasons?: string[] } };
      expect(body.data?.reasons).not.toContain("cost_flag_unpersisted");
      expect(body.data?.reasons).toContain("cost_limited"); // 护栏本身照常生效
    } finally {
      errorSpy.mockRestore();
      vi.stubEnv("REDIS_URL", "redis://localhost:6379");
    }
  });

  it("写成功路径零回归：日志无 instance_only 标注，persisted=true", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await triggerCostGuard()).toBe(true);
      expect(getCostFlagHealth().persisted).toBe(true);
      const disabled = findLogLine2(errorSpy, "analyze disabled");
      expect(disabled.length).toBe(1);
      expect(disabled[0]).not.toContain("instance_only");
      expect(findLogLine2(errorSpy, "NOT persisted to redis").length).toBe(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("Redis 恢复后（setThrows 转 false）下一次触发 → redisPersisted=true，cost_flag_unpersisted 从 reasons 消失", async () => {
    redisState.setThrows = true;
    await triggerCostGuard();
    expect(getCostFlagHealth().persisted).toBe(false);

    await resetStatsForTests();
    redisState.setThrows = false; // 恢复
    await triggerCostGuard();
    expect(getCostFlagHealth().persisted).toBe(true);
    const res = await GET_READY();
    const body = (await res.json()) as { data?: { reasons?: string[] } };
    expect(body.data?.reasons).not.toContain("cost_flag_unpersisted");
    expect(body.data?.reasons).toContain("cost_limited"); // 护栏仍在（这是正确行为）
  });
});
