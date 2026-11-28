/**
 * 第 5 轮 R1：内容寻址结果缓存验收测试。
 * 核心判据：无缓存时「同一张照片第二次提交不调用模型」不可能成立（必然全价重付）。
 * 覆盖：命中/未命中、配置指纹失效、TTL 过期、失败不缓存、开关旁路、
 * Redis 故障降级、限流前置、缓存值不含图片数据。
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/analyze/route";
import {
  buildCacheNamespace,
  hashImageBytes,
  lookupCachedResult,
  peekCacheEntryForTests,
  resetResultCacheForTests,
  resultCacheKey,
  storeCachedResult,
} from "@/lib/cache";
import { resetCircuit } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
import { setRetryBackoffForTests } from "@/lib/model";
import { resetRateLimiterForTests } from "@/lib/ratelimit";
import { getRecentStats, recordCacheHit, resetStatsForTests } from "@/lib/stats";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

// Redis 故障降级用：按用例切换的 mock 客户端
vi.mock("@/lib/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/redis")>();
  return { ...actual, getRedisClient: vi.fn() };
});
import { getRedisClient } from "@/lib/redis";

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

interface CallResult {
  status: number;
  headers: Headers;
  body: { code?: number; message?: string; requestId?: string; data?: { species?: string } };
}

async function callAnalyze(buffer: Buffer, ip = "203.0.113.5"): Promise<CallResult> {
  const res = await POST(
    new NextRequest("http://localhost/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ image: buffer.toString("base64"), mimeType: "image/jpeg" }),
    }),
  );
  return { status: res.status, headers: res.headers, body: (await res.json()) as CallResult["body"] };
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", "");
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "3600"); // 本文件显式开启缓存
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
  resetResultCacheForTests();
});

afterEach(() => {
  mockProvider.analyzeImage.mockReset();
  vi.mocked(getRedisClient).mockResolvedValue(null);
});

afterAll(() => {
  vi.unstubAllEnvs();
  setRetryBackoffForTests([1000, 3000]);
});

// ---------- 核心判据：同图二连，第二次 0 次模型调用 ----------

describe("R1 内容寻址缓存：命中路径", () => {
  it("同一张照片二连发：第二次 provider 调用为 0，X-Cache: HIT，cache_hit 计 1（升级前第二次必调模型）", async () => {
    mockProvider.analyzeImage.mockResolvedValue({
      text: JSON.stringify(validModelOutput),
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    const first = await callAnalyze(jpegBuffer);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-cache")).toBe("MISS");
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1);

    const second = await callAnalyze(jpegBuffer);
    expect(second.status).toBe(200);
    expect(second.body.code).toBe(0);
    expect(second.body.data?.species).toBe("dog");
    expect(second.headers.get("x-cache")).toBe("HIT");
    // 升级前第二次必然再次调用模型（计数 2）——本断言在无缓存实现下必失败
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1);

    await new Promise((resolve) => setTimeout(resolve, 0));
    const [today] = await getRecentStats(1);
    expect(today.success).toBe(1); // 只有第一次真实调用
    expect(today.fail).toBe(0);
    expect(today.tokens).toBe(15);
    expect(today.cacheHits).toBe(1); // 命中单独计数，不混入 success
  });

  it("改 1 字节的图 → 未命中，重新调用模型", async () => {
    mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
    await callAnalyze(jpegBuffer);
    await callAnalyze(jpegBufferAlt);
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(2);
  });

  it("换模型名（配置指纹）→ 未命中", async () => {
    mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
    await callAnalyze(jpegBuffer);
    vi.stubEnv("MODEL_NAME", "another-model");
    try {
      await callAnalyze(jpegBuffer);
      expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(2);
    } finally {
      vi.stubEnv("MODEL_NAME", "");
    }
  });
});

// ---------- 失败不缓存 / 开关旁路 / 限流前置 ----------

describe("R1 内容寻址缓存：边界语义", () => {
  it("解析失败的结果不缓存：50201 后再来仍是真实调用", async () => {
    mockProvider.analyzeImage.mockResolvedValue({ text: "这不是 JSON" });
    const bad = await callAnalyze(jpegBuffer);
    expect(bad.body.code).toBe(50201);

    mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
    const retry = await callAnalyze(jpegBuffer);
    expect(retry.status).toBe(200);
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(4); // 3 次失败尝试 + 1 次真实重调
  });

  it("RESULT_CACHE_TTL_SEC=0 → 完全旁路，同图二连仍两次调用（等价现状）", async () => {
    vi.stubEnv("RESULT_CACHE_TTL_SEC", "0");
    try {
      mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
      await callAnalyze(jpegBuffer);
      await callAnalyze(jpegBuffer);
      expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(2);
    } finally {
      vi.stubEnv("RESULT_CACHE_TTL_SEC", "3600");
    }
  });

  it("限流前置于缓存：第 6 次/分钟的同图请求 42901，而非缓存命中", async () => {
    vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "5");
    try {
      mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
      for (let i = 0; i < 5; i++) {
        const res = await callAnalyze(jpegBuffer);
        expect(res.status).toBe(200);
      }
      expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1); // 后 4 次为缓存命中
      const sixth = await callAnalyze(jpegBuffer);
      expect(sixth.status).toBe(429);
      expect(sixth.body.code).toBe(42901);
    } finally {
      vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
    }
  });
});

// ---------- TTL 过期（假时钟）与 Redis 故障降级 ----------

describe("R1 内容寻址缓存：模块级语义", () => {
  it("TTL 过期后未命中（内存路径，假时钟驱动）", async () => {
    vi.useFakeTimers();
    try {
      const ns = await buildCacheNamespace();
      const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
      await storeCachedResult(key, {
        result: validModelOutput as never,
        model: "m",
      });
      expect(await lookupCachedResult(key)).not.toBeNull();
      vi.advanceTimersByTime(3600_000 + 1);
      expect(await lookupCachedResult(key)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Redis 读抛错 → 不向上传播；未存过的新键返回 null（内存降级语义照常工作）", async () => {
    vi.mocked(getRedisClient).mockResolvedValue({
      get: vi.fn().mockRejectedValue(new Error("redis down")),
      set: vi.fn().mockRejectedValue(new Error("redis down")),
    } as never);
    // 已写条目：Redis SET 失败但内存降级已生效（best-effort 的一部分），异常不得传播
    const ns = await buildCacheNamespace();
    const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
    await expect(storeCachedResult(key, { result: validModelOutput as never, model: "m" })).resolves.toBeUndefined();
    await expect(lookupCachedResult(key)).resolves.not.toBeNull();
    // 未存过的新键：Redis GET 失败 → 未命中（不得抛错）
    const freshKey = resultCacheKey(ns, hashImageBytes(jpegBufferAlt));
    await expect(lookupCachedResult(freshKey)).resolves.toBeNull();
  });

  it("缓存值序列化不含图片字节与 base64（红线：图片禁止写入任何存储）", async () => {
    const ns = await buildCacheNamespace();
    const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
    await storeCachedResult(key, {
      result: { ...validModelOutput, summary: "一只健康的成年犬。" } as never,
      model: "m",
    });
    // 直接观察内存缓存条目的序列化产物
    const cached = await lookupCachedResult(key);
    expect(cached).not.toBeNull();
    const serialized = JSON.stringify(cached);
    expect(serialized).not.toContain(jpegBuffer.toString("base64").slice(0, 64));
    expect(serialized).not.toContain("data:image");
  });
});

// ---------- Redis 路径覆盖（伪客户端：lookup/store 的 Redis 分支与写透内存） ----------

describe("R1 内容寻址缓存：Redis 路径", () => {
  it("Redis 命中 → 返回缓存并写透内存；损坏值按未命中处理", async () => {
    const store = new Map<string, string>();
    const fakeClient = {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
        return "OK";
      }),
    };
    vi.mocked(getRedisClient).mockResolvedValue(fakeClient as never);
    const ns = await buildCacheNamespace();
    const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
    await storeCachedResult(key, { result: validModelOutput as never, model: "m" });
    expect(store.has(key)).toBe(true); // Redis SET 被调用
    resetResultCacheForTests(); // 清内存副本，强制下一次 lookup 走 Redis 分支

    // 命中：Redis GET 命中并写透内存
    const hit = await lookupCachedResult(key);
    expect(hit?.model).toBe("m");
    expect(fakeClient.get).toHaveBeenCalled();
    // 写透后清空 Redis 再查 → 内存直接命中
    store.clear();
    expect(await lookupCachedResult(key)).not.toBeNull();
  });

  it("缓存值损坏（非法 JSON / 缺字段）→ 按未命中返回 null，不抛错", async () => {
    const fakeClient = {
      get: vi.fn(async () => "not-json{{"),
      set: vi.fn(async () => "OK"),
    };
    vi.mocked(getRedisClient).mockResolvedValue(fakeClient as never);
    const ns = await buildCacheNamespace();
    const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
    // 伪造 Redis 中已存在损坏条目：直接检查 lookup 的守卫
    (fakeClient.get as ReturnType<typeof vi.fn>).mockResolvedValue('{"model":"m"}');
    expect(await lookupCachedResult(key)).toBeNull(); // 缺 result 字段 → 守卫拒绝
    (fakeClient.get as ReturnType<typeof vi.fn>).mockResolvedValue("###");
    expect(await lookupCachedResult(key)).toBeNull(); // 非 JSON → 守卫拒绝
  });

  it("内存容量上限：200 条 FIFO 淘汰最旧，无界增长被抑制", async () => {
    vi.mocked(getRedisClient).mockResolvedValue(null);
    const ns = await buildCacheNamespace();
    for (let i = 0; i < 202; i++) {
      const key = resultCacheKey(ns, `hash-${i}`);
      await storeCachedResult(key, { result: validModelOutput as never, model: "m" });
    }
    // 最早写入的两条被淘汰（内存路径容量 200）
    expect(await lookupCachedResult(resultCacheKey(ns, "hash-0"))).toBeNull();
    expect(await lookupCachedResult(resultCacheKey(ns, "hash-1"))).toBeNull();
    expect(await lookupCachedResult(resultCacheKey(ns, "hash-201"))).not.toBeNull();
  });
});

describe("R1 内容寻址缓存：内存清理器", () => {
  it("过期条目由 60s 定期清理器回收（假时钟驱动 cleaner 回调）", async () => {
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.useFakeTimers();
    try {
      const ns = await buildCacheNamespace();
      const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
      await storeCachedResult(key, { result: validModelOutput as never, model: "m" });
      // 推进越过条目 TTL 与清理周期：条目先过期，60s 清理器随后将其从内存回收
      vi.advanceTimersByTime(3600_000 + 60_001);
      expect(await lookupCachedResult(key)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------- 第 6 轮 R3/F3：绝对死线——兑现 /privacy 的「最多 1 小时」 ----------

describe("第 6 轮 R3：缓存绝对死线（写透不续期）", () => {
  /** 带 KV 存储的伪 Redis：模拟跨实例共享的缓存层 */
  function kvRedisClient() {
    const store = new Map<string, string>();
    return {
      store,
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
        return "OK";
      }),
    };
  }

  it("2×TTL 边界（核心断言）：t=0 写入 → t=59min 跨实例写透 → t=61min 必 MISS（修复前写透按完整 TTL 续期，t=61min 仍命中，实测留存 121 分钟）", async () => {
    const fake = kvRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.useFakeTimers();
    try {
      const ns = await buildCacheNamespace();
      const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
      await storeCachedResult(key, { result: validModelOutput as never, model: "m" });

      vi.advanceTimersByTime(59 * 60_000); // 内存副本缺失的场景：实例 B 首次见到该图
      resetResultCacheForTests(); // 清内存 → 强制走 Redis 分支（跨实例写透路径）
      expect(await lookupCachedResult(key)).not.toBeNull(); // Redis 侧仍剩 60s 寿命，命中合法

      vi.advanceTimersByTime(2 * 60_000); // t=61min：首次写入的 TTL 已过
      expect(await lookupCachedResult(key)).toBeNull(); // 修复前：写透已把内存死线推到 t=119min

      vi.advanceTimersByTime(58 * 60_000); // t=119min 同样为 null（坐实 2×TTL 不再可能）
      expect(await lookupCachedResult(key)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("写透后内存死线 = 首次写入时刻 + TTL，不因加载而后移（直接断言内部 expiresAt）", async () => {
    const fake = kvRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    vi.useFakeTimers();
    try {
      const t0 = Date.now();
      const ns = await buildCacheNamespace();
      const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
      await storeCachedResult(key, { result: validModelOutput as never, model: "m" });

      vi.advanceTimersByTime(59 * 60_000);
      resetResultCacheForTests();
      await lookupCachedResult(key); // 触发写透
      const entry = peekCacheEntryForTests(key);
      expect(entry).not.toBeNull();
      expect(entry!.expiresAt).toBe(t0 + 3600_000); // 不是「写透时刻 t0+59min + TTL」
    } finally {
      vi.useRealTimers();
    }
  });

  it("对外契约不变：lookup 返回值不含 expiresAt（响应体逐字节等价）", async () => {
    const fake = kvRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    const ns = await buildCacheNamespace();
    const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
    await storeCachedResult(key, { result: validModelOutput as never, model: "m" });
    resetResultCacheForTests();
    const cached = await lookupCachedResult(key);
    expect(cached).not.toBeNull();
    expect(cached && "expiresAt" in cached).toBe(false);
    expect(JSON.stringify(cached)).not.toContain("expiresAt");
  });

  it("旧版本（v1 无 expiresAt）条目按未命中处理且不抛错；KEY_VERSION 已升到 v2", async () => {
    const fake = kvRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    const ns = await buildCacheNamespace();
    const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
    // 伪造第 5 轮写入的存量值（无 expiresAt 字段）：不猜测死线，按未命中让其自然过期
    fake.store.set(key, JSON.stringify({ result: validModelOutput, model: "m" }));
    await expect(lookupCachedResult(key)).resolves.toBeNull();
    // 键版本升级后，新写入的键不再落在 v1 命名空间
    expect(key.startsWith("cache:v2:")).toBe(true);
  });

  it("序列化产物含数字型 expiresAt，且不含图片字节与 base64（红线 4）", async () => {
    const fake = kvRedisClient();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    const ns = await buildCacheNamespace();
    const key = resultCacheKey(ns, hashImageBytes(jpegBuffer));
    await storeCachedResult(key, { result: validModelOutput as never, model: "m" });
    const raw = fake.store.get(key) ?? "";
    expect(raw).toMatch(/"expiresAt":[0-9]+/);
    expect(raw).not.toContain(jpegBuffer.toString("base64").slice(0, 64));
    expect(raw).not.toContain("data:image");
  });
});

// ---------- 第 6 轮 R6/F6：recordCacheHit 补 TTL ----------

describe("第 6 轮 R6/F6：recordCacheHit 的 Redis 键契约", () => {
  it("Redis 路径 multi 原子发出 HINCRBY + EXPIRE 两条（修复前只有 HINCRBY，会留下永不过期键，断言必失败）", async () => {
    const ops: string[] = [];
    const fake = {
      multi: () => {
        const chain = {
          hincrby(key: string, field: string) {
            ops.push(`HINCRBY ${key} ${field}`);
            return chain;
          },
          expire(key: string, ttl: number) {
            ops.push(`EXPIRE ${key} ${ttl}`);
            return chain;
          },
          async exec() {
            return [[null, 1], [null, 1]];
          },
        };
        return chain;
      },
    };
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await recordCacheHit();
    expect(ops.filter((o) => o.startsWith("HINCRBY stat:analyze:"))).toHaveLength(1);
    const expireOps = ops.filter((o) => o.startsWith("EXPIRE stat:analyze:"));
    expect(expireOps).toHaveLength(1);
    const ttl = Number(expireOps[0]?.split(" ")[2]);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30 * 86400); // PRD 4：stat:analyze:{yyyymmdd} TTL 30 天
  });
});

// ---------- 第 7 轮 R1/F2：写透容量统一（rememberEntry 唯一写入入口） ----------

describe("第 7 轮 R1：写透路径的 FIFO 容量上限", () => {
  /** 伪 Redis：预置 count 个带 tag 前缀的有效 v2 条目（expiresAt 在未来） */
  function presetRedis(tag: string, count: number): unknown {
    const store = new Map<string, string>();
    const future = Date.now() + 3600_000;
    for (let i = 0; i < count; i++) {
      store.set(
        resultCacheKey("ns-r7", `${tag}-${i}`),
        JSON.stringify({ result: validModelOutput, model: "m", expiresAt: future }),
      );
    }
    return {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
        return "OK";
      }),
    };
  }

  it("写透走上限（核心断言）：伪 Redis 预置 300 个有效 v2 条目逐个 lookup 写透后，key0 已被 FIFO 淘汰（修复前写透绕过容量上限，key0 仍驻留，断言必失败）", async () => {
    vi.mocked(getRedisClient).mockResolvedValue(presetRedis("hash", 300) as never);
    for (let i = 0; i < 300; i++) {
      await lookupCachedResult(resultCacheKey("ns-r7", `hash-${i}`));
    }
    // 300 条写透 + 容量 200 → 最早 100 条（hash-0..99）被淘汰
    expect(peekCacheEntryForTests(resultCacheKey("ns-r7", "hash-0"))).toBeNull();
    expect(peekCacheEntryForTests(resultCacheKey("ns-r7", "hash-99"))).toBeNull();
    expect(peekCacheEntryForTests(resultCacheKey("ns-r7", "hash-100"))).not.toBeNull();
    expect(peekCacheEntryForTests(resultCacheKey("ns-r7", "hash-299"))).not.toBeNull();
  });

  it("store 与写透共用同一 FIFO 序列：store 150 条 + 写透 100 条 → 最早的 store 条目被淘汰（两个写入点在同一序列，不是两套账）", async () => {
    // 先走 store 路径写入 150 条（内存路径）
    vi.mocked(getRedisClient).mockResolvedValue(null);
    for (let i = 0; i < 150; i++) {
      await storeCachedResult(resultCacheKey("ns-r7", `store-${i}`), {
        result: validModelOutput as never,
        model: "m",
      });
    }
    // 再走写透路径 100 条：总计 250 > 200 → 最旧的 50 条（全部是 store 批次）被淘汰
    vi.mocked(getRedisClient).mockResolvedValue(presetRedis("wt", 100) as never);
    for (let i = 0; i < 100; i++) {
      await lookupCachedResult(resultCacheKey("ns-r7", `wt-${i}`));
    }
    expect(peekCacheEntryForTests(resultCacheKey("ns-r7", "store-0"))).toBeNull();
    expect(peekCacheEntryForTests(resultCacheKey("ns-r7", "store-49"))).toBeNull();
    expect(peekCacheEntryForTests(resultCacheKey("ns-r7", "store-50"))).not.toBeNull();
    expect(peekCacheEntryForTests(resultCacheKey("ns-r7", "store-149"))).not.toBeNull();
    expect(peekCacheEntryForTests(resultCacheKey("ns-r7", "wt-0"))).not.toBeNull();
    expect(peekCacheEntryForTests(resultCacheKey("ns-r7", "wt-99"))).not.toBeNull();
  });
});
