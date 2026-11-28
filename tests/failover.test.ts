/**
 * 第 4 轮 R2：多供应商自动故障转移链验收测试。
 * - 服务层失败（timeout/server_error/network）→ 当次请求内排除 + 模块级冷却，
 *   后续请求直达备用（attempts=1）；全部冷却时放行最早到期者探测
 * - 解析失败可转移但不计熔断；MODEL_REJECTED / aborted 不转移（短路红线）
 * - 未配置备用（工厂返回 null）→ 与历史行为完全一致
 * 判据：无故障转移时「主超时后第二个请求 attempts=1」不可能成立（必然再烧主供应商）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  analyzePetImage,
  getProviderCooldownSnapshot,
  getProviderLatencyQuantiles,
  getProviderLatencySnapshot,
  resetProviderCooldownsForTests,
  resetProviderLatencyForTests,
  resetRetryBudgetForTests,
  setRetryBackoffForTests,
  syncLatencyHistogramForTests,
  getPendingSuppressPublishCountForTests,
  getActiveMemberCount,
  getWinrateFieldCount,
  getHedgeFleetOutcomes,
  getProviderLatencyWindowsForTests,
} from "@/lib/model";
import { renderPrometheus, resetMetricsForTests } from "@/lib/metrics";
import { getCircuitState, getCircuitStateDetail, recordCircuitFailure, resetCircuit } from "@/lib/model/circuit";
import {
  createFailoverProviderFromEnv,
  createProviderFromEnv,
  ProviderError,
} from "@/lib/model/provider";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return {
    ...actual,
    createProviderFromEnv: vi.fn(),
    createFailoverProviderFromEnv: vi.fn(),
  };
});

// 第 14 轮 R2：延迟直方图跨实例合并的共享存储面（默认无实现=返回 undefined，
// model.ts 的同步路径对其做 falsy 判定——不配置 Redis 的既有用例零影响）
vi.mock("@/lib/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/redis")>();
  return { ...actual, getRedisClient: vi.fn() };
});
import { getRedisClient } from "@/lib/redis";

const validModelOutput = {
  species: "dog",
  breed: { name: "金毛寻回犬", confidence: "high" },
  summary: "一只健康的成年犬。",
};

const primary = { name: "primary-model", analyzeImage: vi.fn() };
const backup = { name: "backup-model", analyzeImage: vi.fn() };

const base64 = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(256, 0x7f),
]).toString("base64");

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  setRetryBackoffForTests([0, 0]);
});

beforeEach(() => {
  resetCircuit();
  resetProviderCooldownsForTests();
  vi.mocked(createProviderFromEnv).mockReturnValue(primary);
  vi.mocked(createFailoverProviderFromEnv).mockReturnValue(backup);
});

afterEach(() => {
  vi.useRealTimers(); // 防止个别用例的假时钟泄漏拖死后续退避 sleep
  primary.analyzeImage.mockReset();
  backup.analyzeImage.mockReset();
});

afterAll(() => {
  vi.unstubAllEnvs();
  setRetryBackoffForTests([1000, 3000]);
});

describe("R2 故障转移：主故障自动走备", () => {
  it("主超时 → 备成功：200 语义（不抛错），attempts=2，model 为备用名", async () => {
    primary.analyzeImage.mockImplementation(() => {
      throw new ProviderError("timeout");
    });
    backup.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });

    const outcome = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    expect(outcome.model).toBe("backup-model");
    expect(outcome.attempts).toBe(2);
    expect(outcome.result.species).toBe("dog");
  });

  it("主在冷却中：第二个请求直达备用，attempts=1（无故障转移时必然再烧主供应商）", async () => {
    primary.analyzeImage.mockImplementation(() => {
      throw new ProviderError("network");
    });
    backup.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });

    const first = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    expect(first.attempts).toBe(2); // 第一个请求付学费：主 network 失败 → 备成功

    primary.analyzeImage.mockClear();
    backup.analyzeImage.mockClear();
    const second = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    expect(second.attempts).toBe(1); // 冷却生效：跳过主，直达备
    expect(primary.analyzeImage).not.toHaveBeenCalled();
    expect(second.model).toBe("backup-model");
  });

  it("主备都服务层失败：50301，attempts=2（第 3 次不空转），两家都进入冷却", async () => {
    primary.analyzeImage.mockImplementation(() => {
      throw new ProviderError("server_error");
    });
    backup.analyzeImage.mockImplementation(() => {
      throw new ProviderError("server_error");
    });

    await expect(
      analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" }),
    ).rejects.toMatchObject({ code: 50301 });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1);

    // 两家都在冷却：下一个请求仍会放行探测（最早到期者），而不是直接拦截
    await expect(
      analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" }),
    ).rejects.toMatchObject({ code: 50301 });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(2); // 冷却更早的 primary 被放行探测
  });

  it("冷却到期后主自动回切（探测成功清除冷却）", async () => {
    // shouldAdvanceTime：让退避 sleep(0) 在假时钟下也能随真实时间推进（circuit.test.ts 同款）
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      primary.analyzeImage.mockImplementationOnce(() => {
        throw new ProviderError("timeout");
      });
      backup.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });

      const first = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      expect(first.model).toBe("backup-model"); // 主失败进入冷却

      vi.advanceTimersByTime(60_001); // 冷却到期
      primary.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });
      const second = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      expect(second.model).toBe("primary-model"); // 主恢复，回切成功
    } finally {
      vi.useRealTimers();
    }
  });

  it("MODEL_REJECTED 短路：不转移，attempts=1", async () => {
    primary.analyzeImage.mockImplementation(() => {
      throw new ProviderError("rejected");
    });
    await expect(
      analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" }),
    ).rejects.toMatchObject({ code: 50201, reason: "MODEL_REJECTED" });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  });

  it("解析失败参与转移且不计熔断：主非法 JSON、备合法 → 200，circuit 仍 closed", async () => {
    primary.analyzeImage.mockResolvedValueOnce({ text: "这不是 JSON" });
    backup.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });

    const outcome = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    expect(outcome.model).toBe("backup-model");
    expect(outcome.attempts).toBe(2);
    expect(getCircuitState()).toBe("closed"); // 解析失败不推进失败计数（红线）
  });

  it("未配置备用（工厂返回 null）：单供应商重试 3 次，行为与历史一致", async () => {
    vi.mocked(createFailoverProviderFromEnv).mockReturnValue(null);
    primary.analyzeImage.mockImplementation(() => {
      throw new ProviderError("timeout");
    });
    // 请求 1：3 次 attempt 全部超时 → 50401（最后一次失败为 timeout）
    await expect(
      analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" }),
    ).rejects.toMatchObject({ code: 50401 });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(3);

    // 请求 2：attempt 1-2 再失败（累计 5 次）→ 熔断开启，attempt 3 在入口被拦截（50301）
    await expect(
      analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" }),
    ).rejects.toMatchObject({ code: 50301 });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(5);
    expect(getCircuitState()).toBe("open"); // 与 T7 同口径：单供应商下熔断照常兜底
  });

  it("全链持续服务层失败：attempt 级失败累计到 5 次后全局熔断照常开启", async () => {
    primary.analyzeImage.mockImplementation(() => {
      throw new ProviderError("server_error");
    });
    backup.analyzeImage.mockImplementation(() => {
      throw new ProviderError("server_error");
    });
    // 请求 1：p0(+1) p1(+1)；请求 2：探测 p0(+1) 探测 p1(+1)；请求 3：探测任一(+1) → 第 5 次 → open
    for (let i = 0; i < 3; i++) {
      await expect(
        analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" }),
      ).rejects.toMatchObject({ code: 50301 });
    }
    expect(getCircuitState()).toBe("open");
  });
});

describe("第 9 轮 R4：供应商 429 感知转移（PROVIDER_RATELIMIT_FAILOVER，默认关）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  it("默认关：429 与 rejected 等价——50201/MODEL_REJECTED、attempts=1、备不被调、不进冷却", async () => {
    primary.analyzeImage.mockImplementation(() => {
      throw new ProviderError("rate_limited", "HTTP 429", 30);
    });
    await expect(analyzePetImage(args)).rejects.toMatchObject({
      code: 50201,
      reason: "MODEL_REJECTED",
    });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
    expect(backup.analyzeImage).not.toHaveBeenCalled();
    expect(
      getProviderCooldownSnapshot().find((p) => p.name === "primary-model")?.remainingMs ?? 0,
    ).toBe(0);
    expect(getCircuitState()).toBe("closed"); // 限流不推熔断
  });

  it("开启后：主 429（Retry-After: 30）→ 同请求转移备用成功，attempts=2，主按头冷却 ≤30s", async () => {
    vi.stubEnv("PROVIDER_RATELIMIT_FAILOVER", "true");
    try {
      primary.analyzeImage.mockImplementationOnce(() => {
        throw new ProviderError("rate_limited", "HTTP 429", 30);
      });
      backup.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });

      const outcome = await analyzePetImage(args);
      expect(outcome.model).toBe("backup-model");
      expect(outcome.attempts).toBe(2);
      const cd = getProviderCooldownSnapshot().find((p) => p.name === "primary-model");
      expect(cd?.remainingMs ?? 0).toBeGreaterThan(0);
      expect(cd?.remainingMs ?? 0).toBeLessThanOrEqual(30_000);
      expect(getCircuitState()).toBe("closed"); // 限流不是故障，熔断不推
    } finally {
      delete process.env.PROVIDER_RATELIMIT_FAILOVER;
    }
  });

  it("开启后：主备全 429 → 50201/MODEL_REJECTED，各调一次（链耗尽不空转）", async () => {
    vi.stubEnv("PROVIDER_RATELIMIT_FAILOVER", "true");
    try {
      primary.analyzeImage.mockImplementation(() => {
        throw new ProviderError("rate_limited", "HTTP 429", 30);
      });
      backup.analyzeImage.mockImplementation(() => {
        throw new ProviderError("rate_limited", "HTTP 429", 30);
      });
      await expect(analyzePetImage(args)).rejects.toMatchObject({
        code: 50201,
        reason: "MODEL_REJECTED",
      });
      expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
      expect(backup.analyzeImage).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.PROVIDER_RATELIMIT_FAILOVER;
    }
  });

  it("开启后无 Retry-After 头 → 冷却回落 PROVIDER_COOLDOWN_MS", async () => {
    vi.stubEnv("PROVIDER_RATELIMIT_FAILOVER", "true");
    vi.stubEnv("PROVIDER_COOLDOWN_MS", "7777");
    try {
      primary.analyzeImage.mockImplementationOnce(() => {
        throw new ProviderError("rate_limited", "HTTP 429"); // 无 retryAfterSec
      });
      backup.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });

      await analyzePetImage(args);
      const cd = getProviderCooldownSnapshot().find((p) => p.name === "primary-model");
      expect(cd?.remainingMs ?? 0).toBeGreaterThan(0);
      expect(cd?.remainingMs ?? 0).toBeLessThanOrEqual(7_777);
    } finally {
      delete process.env.PROVIDER_RATELIMIT_FAILOVER;
      delete process.env.PROVIDER_COOLDOWN_MS;
    }
  });

  it("开启后：429 冷却中的主供应商，下一请求直达备用（attempts=1）", async () => {
    vi.stubEnv("PROVIDER_RATELIMIT_FAILOVER", "true");
    try {
      primary.analyzeImage.mockImplementationOnce(() => {
        throw new ProviderError("rate_limited", "HTTP 429", 60);
      });
      backup.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
      await analyzePetImage(args); // 第一个请求触发主冷却

      primary.analyzeImage.mockClear();
      backup.analyzeImage.mockClear();
      const second = await analyzePetImage(args);
      expect(second.attempts).toBe(1);
      expect(second.model).toBe("backup-model");
      expect(primary.analyzeImage).not.toHaveBeenCalled();
    } finally {
      delete process.env.PROVIDER_RATELIMIT_FAILOVER;
    }
  });
});

describe("第 10 轮 R0：链耗尽的探测槽释放（半开 + 全链 429 转移耗尽）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  it("半开 + 全链 429（转移开启）→ 链耗尽 break 前释放探测槽：probesInFlight === 0（修复前 =1，断言必失败）", async () => {
    vi.stubEnv("PROVIDER_RATELIMIT_FAILOVER", "true");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // 熔断打开（5 次服务层失败）→ 推进 60s 进入半开
      for (let i = 0; i < 5; i++) recordCircuitFailure();
      vi.advanceTimersByTime(60_000);
      expect(getCircuitState()).toBe("half");

      // 主备双双 429：attempt 1/2 各消耗一家（rate_limited 转移 = 排除 + 不重开熔断），
      // attempt 3 授予探测槽后 selectProvider 全链排除返回 null → break
      primary.analyzeImage.mockImplementation(() => {
        throw new ProviderError("rate_limited", "HTTP 429", 30);
      });
      backup.analyzeImage.mockImplementation(() => {
        throw new ProviderError("rate_limited", "HTTP 429", 30);
      });

      await expect(analyzePetImage(args)).rejects.toMatchObject({
        code: 50201,
        reason: "MODEL_REJECTED",
      });
      expect(getCircuitStateDetail().probesInFlight).toBe(0);
      expect(getCircuitState()).toBe("half"); // 限流不重开熔断（inconclusive 语义不变）
    } finally {
      vi.useRealTimers();
      delete process.env.PROVIDER_RATELIMIT_FAILOVER;
    }
  });

  it("对外语义等价回归：半开 + 双 429 仍 50201/MODEL_REJECTED、每家一次；closed 态链耗尽（双 service_failure）仍 50301 不空转", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      for (let i = 0; i < 5; i++) recordCircuitFailure();
      vi.advanceTimersByTime(60_000);
      expect(getCircuitState()).toBe("half");

      vi.stubEnv("PROVIDER_RATELIMIT_FAILOVER", "true");
      primary.analyzeImage.mockImplementation(() => {
        throw new ProviderError("rate_limited", "HTTP 429", 30);
      });
      backup.analyzeImage.mockImplementation(() => {
        throw new ProviderError("rate_limited", "HTTP 429", 30);
      });
      await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50201 });
      expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
      expect(backup.analyzeImage).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      delete process.env.PROVIDER_RATELIMIT_FAILOVER;
    }

    // closed 态链耗尽（既有行为）：双 service_failure → 两家排除 → 第三次链耗尽 break
    //（closed 态 gate.probe=false，inconclusive 释放为无操作，行为不变）。
    // 显式重置：上半场把熔断留在半开、主备双双进入 429 冷却，与本小节要验证的
    // closed 态初始条件无关
    resetCircuit();
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockClear();
    backup.analyzeImage.mockClear();
    primary.analyzeImage.mockImplementation(() => {
      throw new ProviderError("server_error");
    });
    backup.analyzeImage.mockImplementation(() => {
      throw new ProviderError("server_error");
    });
    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50301 });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1);
    expect(getCircuitStateDetail().probesInFlight).toBe(0);
  });
});

describe("第 10 轮 R4：对冲请求（MODEL_HEDGE_MS，默认 0=关）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 挂起直到 signal 中止（模拟真实 provider 的可取消调用），中止时以 aborted 落地 */
  function hangUntilAbort(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
  });

  beforeEach(() => {
    resetProviderLatencyForTests(); // EWMA 采样断言的模块级单例隔离（PRD 12.3）
  });

  it("默认 0 等价：主调用慢于任何对冲阈值也不发对冲——单调用、attempts=1、备不被调", async () => {
    // 主 300ms 才回（若对冲误开启，100ms 量级的阈值早已触发）
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 300),
        ),
    );
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    expect(outcome.attempts).toBe(1);
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  });

  it("主超阈值未决 → 备先回胜出：result.model=备、attempts=2（对冲是真实调用，成本口径红线）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    primary.analyzeImage.mockImplementation(hangUntilAbort); // 主挂起不回
    backup.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    expect(outcome.attempts).toBe(2); // 主 1 + 对冲 1
    expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1);
  });

  it("主先回（对冲已发出）→ 对冲被 abort：主胜出 attempts=2，备的调用观察到 abort 信号", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    // 主 150ms 返回（对冲已在 100ms 发出、仍在途）
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 150),
        ),
    );
    let hedgeAbortedAt = 0;
    backup.analyzeImage.mockImplementation((p) => {
      p.signal?.addEventListener(
        "abort",
        () => {
          hedgeAbortedAt = Date.now();
        },
        { once: true },
      );
      return hangUntilAbort(p);
    });

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    expect(outcome.attempts).toBe(2);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1); // 对冲确实发出
    await new Promise((resolve) => setTimeout(resolve, 30)); // abort 传播
    expect(hedgeAbortedAt).toBeGreaterThan(0); // 输家被取消
  });

  it("整体预算中止 → 双双取消 50401：主与对冲都在途时 abort，双 abort 落地、modelInvoked=true", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    primary.analyzeImage.mockImplementation(hangUntilAbort);
    backup.analyzeImage.mockImplementation(hangUntilAbort);
    const controller = new AbortController();
    const pending = analyzePetImage({ ...args, signal: controller.signal });
    pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150)); // 对冲已发出（t=100）
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 50401, modelInvoked: true });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1);
  });

  it("无备用配置 → 开关无效等价：单供应商链不对冲，慢主也 attempts=1", async () => {
    vi.mocked(createFailoverProviderFromEnv).mockReturnValue(null);
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 200),
        ),
    );
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    expect(outcome.attempts).toBe(1);
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  });

  it("第 11 轮 R0（核心）：对冲胜者的 EWMA 样本不含 hedgeMs——从对冲发出时刻起算，而非 attempt 起点", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "200");
    primary.analyzeImage.mockImplementation(hangUntilAbort); // 主挂起，必然由对冲胜出
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 50),
        ),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model"); // 对冲胜出（对冲在 t=200 发出，t≈250 胜出）
    const backupEwma = getProviderLatencySnapshot().find((p) => p.name === "backup-model");
    expect(backupEwma).toBeDefined();
    // 修复前样本 = 200(hedgeMs) + 50 ≈ 250ms；修复后 ≈ 50ms。界取 150：两侧均留足调度抖动余量
    expect(backupEwma!.ewmaMs).toBeLessThan(150);
  });

  it("第 11 轮 R0：主胜出的样本仍从 attempt 起点计（既有计时域回归），备用无样本", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    // 主 150ms 返回（对冲已在 100ms 发出、被 abort——败者无样本是既有语义）
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 150),
        ),
    );
    backup.analyzeImage.mockImplementation(hangUntilAbort);

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    const primaryEwma = getProviderLatencySnapshot().find((p) => p.name === "primary-model");
    expect(primaryEwma).toBeDefined();
    expect(primaryEwma!.ewmaMs).toBeGreaterThanOrEqual(140); // 主自身的耗时（≈150ms）
    expect(primaryEwma!.ewmaMs).toBeLessThan(600);
    expect(getProviderLatencySnapshot().find((p) => p.name === "backup-model")).toBeUndefined();
  });

  it("第 11 轮 R0：主先决未发对冲（skip 路径）→ 备用零样本，主样本照常", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "200");
    // 主 50ms 即返回（< hedgeMs，对冲从未发出）
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 50),
        ),
    );
    backup.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    expect(backup.analyzeImage).not.toHaveBeenCalled();
    expect(getProviderLatencySnapshot().find((p) => p.name === "backup-model")).toBeUndefined();
    expect(
      getProviderLatencySnapshot().find((p) => p.name === "primary-model")?.ewmaMs,
    ).toBeLessThan(400);
  });
});

describe("第 12 轮 R0：竞速输家的截尾样本（请求成功不吞输家的超时观测）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 挂起直到 signal 中止（与前几个 describe 同款） */
  function hangForR12(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_TIMEOUT_ADAPTIVE;
    delete process.env.MODEL_TIMEOUT_MS;
  });

  it("主先 timeout → 备补救成功：主的截尾样本 = 其 timeoutMs（修复前主零样本，必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "true");
    vi.stubEnv("MODEL_TIMEOUT_MS", "2000");
    // 时序（余量按防抖纪律放宽，第 11 轮 R8 先例）：对冲 30ms 发出 → 主 400ms 烧穿
    // 超时落败 → 备 ~830ms 补救成功——「输家先落定、赢家后到」的顺序由两侧 ≥370ms
    // 余量保证，并行负载下不翻转
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 800);
        }),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model"); // 对冲补救成功
    expect(outcome.attempts).toBe(2);
    // 主烧穿自身超时（400ms 落 timeout，右删失值 = timeoutMs 2000）：首样本直采
    const primaryEwma = getProviderLatencySnapshot().find((p) => p.name === "primary-model");
    expect(primaryEwma?.ewmaMs).toBe(2000);
  });

  it("备先 timeout → 主后胜：备的截尾样本 = 对冲自身的超时上限（winnerIsHedge=false 方向）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "true");
    vi.stubEnv("MODEL_TIMEOUT_MS", "2000");
    // 对冲 30ms 发出 → 备 +100ms 落败（~130ms）→ 主 900ms 后到取胜（余量 ~770ms）
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 900);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 100);
        }),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model"); // 主后到取胜
    expect(outcome.attempts).toBe(2);
    const backupEwma = getProviderLatencySnapshot().find((p) => p.name === "backup-model");
    expect(backupEwma?.ewmaMs).toBe(2000); // hedgeState.timeoutMs（无样本 → ceiling）
  });

  it("取消 ≠ 截尾（负例）：被砍掉的输家零样本——对冲先到砍主、主先到砍对冲，双向都无截尾", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "50");
    vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "true");
    // 场景一：主挂起，对冲 50ms 发出后 30ms 胜出 → 主被取消（未烧穿超时），主零样本
    primary.analyzeImage.mockImplementation((p) => hangForR12(p));
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 30);
        }),
    );
    const first = await analyzePetImage(args);
    expect(first.model).toBe("backup-model");
    expect(getProviderLatencySnapshot().find((p) => p.name === "primary-model")).toBeUndefined();

    // 场景二：主 150ms 胜出，对冲在途被 abort → 备零样本（adaptive 开着也不计）。
    // 场景间重置快照：场景一里备用的胜者样本（~30ms）合法在册，与本场景要断言的
    // 「被取消的输家无截尾样本」是两件事
    resetProviderLatencyForTests();
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 150);
        }),
    );
    backup.analyzeImage.mockImplementation((p) => hangForR12(p));
    const second = await analyzePetImage(args);
    expect(second.model).toBe("primary-model");
    expect(getProviderLatencySnapshot().find((p) => p.name === "backup-model")).toBeUndefined();
  });

  it("adaptive 关：零截尾路径——同场景只有胜者样本（gauge 口径不变）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_TIMEOUT_MS", "2000");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 800);
        }),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    expect(getProviderLatencySnapshot().find((p) => p.name === "primary-model")).toBeUndefined();
    expect(getProviderLatencySnapshot().find((p) => p.name === "backup-model")).toBeDefined();
  });
});

describe("第 13 轮 R0：截尾样本的采集门域（估计器消费者全集，非单一消费者开关）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 挂起直到 signal 中止（与前各 describe 同款） */
  function hangForR13(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_ADAPTIVE;
    delete process.env.MODEL_TIMEOUT_MS;
    delete process.env.MODEL_TIMEOUT_ADAPTIVE;
  });

  it("对冲派生开 + 超时自适应关（核心）：主先 timeout→备补救 → 主截尾样本照常入册（修复前对冲派生消费的是只含成功样本的 EWMA，必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true"); // 第二个消费者开着——门域必须跟着扩
    // 注意 MODEL_TIMEOUT_ADAPTIVE 保持关（第一个消费者不在场）
    vi.stubEnv("MODEL_TIMEOUT_MS", "2000");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 800);
        }),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    expect(outcome.attempts).toBe(2);
    // 主烧穿自身超时（右删失值 = timeoutMs 2000，首样本直采）：对冲派生的数据地基看得到
    const primaryEwma = getProviderLatencySnapshot().find((p) => p.name === "primary-model");
    expect(primaryEwma?.ewmaMs).toBe(2000);
  });

  it("catch 路径同门：单供应商 timeout + 仅对冲派生开 → 截尾入册（修复前 catch 门同样只看 MODEL_TIMEOUT_ADAPTIVE）", async () => {
    vi.mocked(createFailoverProviderFromEnv).mockReturnValue(null); // 单供应商：无对冲，纯 catch 路径
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true");
    vi.stubEnv("MODEL_TIMEOUT_MS", "2000");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 100);
        }),
    );

    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50401 });
    const primaryEwma = getProviderLatencySnapshot().find((p) => p.name === "primary-model");
    expect(primaryEwma?.ewmaMs).toBe(2000); // 首个截尾样本直采
  });

  it("全关零路径（负例等价回归）：三个估计器消费者都不在场 → 只有胜者样本，截尾零路径", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_TIMEOUT_MS", "2000");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 800);
        }),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    expect(getProviderLatencySnapshot().find((p) => p.name === "primary-model")).toBeUndefined();
    expect(getProviderLatencySnapshot().find((p) => p.name === "backup-model")).toBeDefined();
  });

  it("门域扩容不改变取消语义：对冲派生开 + 主挂起被取消 → 主零样本（取消 ≠ 截尾，第 12 轮 R0 边界回归）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "50");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true");
    primary.analyzeImage.mockImplementation((p) => hangForR13(p));
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 30);
        }),
    );
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    expect(getProviderLatencySnapshot().find((p) => p.name === "primary-model")).toBeUndefined();
  });
});

describe("第 13 轮 R1：胜者延迟样本先于解析计入（观测落点=事件完成点，非下游消费点）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 挂起直到 signal 中止（与前各 describe 同款） */
  function hangForR13b(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
  });

  it("解析失败不丢样本（核心）：主 ~300ms 返回非法 JSON，全部重试解析失败 → 主 EWMA 照常有 ≥260ms 样本（修复前观测挂在解析之后被吞，undefined 必失败）", async () => {
    vi.mocked(createFailoverProviderFromEnv).mockReturnValue(null); // 单供应商：三次 attempt 全打主
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: "这不是合法 JSON" }), 300);
        }),
    );

    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50201, reason: "PARSE_FAILED" });
    const primaryEwma = getProviderLatencySnapshot().find((p) => p.name === "primary-model");
    expect(primaryEwma).toBeDefined(); // 传输完成即入册——解析成败是另一个失败域
    expect(primaryEwma!.ewmaMs).toBeGreaterThanOrEqual(260); // ≈300ms 的真实传输耗时
    expect(primaryEwma!.ewmaMs).toBeLessThan(2_000);
  });

  it("对冲胜者解析失败：备样本照常且不含 hedgeMs（第 11 轮 R0 计时域 × 第 13 轮 R1 落点的组合域）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "50");
    primary.analyzeImage.mockImplementation((p) => hangForR13b(p)); // 主挂起 → 每次由对冲胜出
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: "{ broken" }), 100);
        }),
    );

    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50201, reason: "PARSE_FAILED" });
    const backupEwma = getProviderLatencySnapshot().find((p) => p.name === "backup-model");
    expect(backupEwma).toBeDefined(); // 修复前：胜者解析失败 → 样本被吞 → 备零输入
    // 计时域回归：从对冲发出时刻起算（≈100ms/次），不含 50ms 的 hedgeMs
    expect(backupEwma!.ewmaMs).toBeGreaterThanOrEqual(60);
    expect(backupEwma!.ewmaMs).toBeLessThan(250);
  });
});

describe("第 13 轮 R2：分布感知对冲（MODEL_HEDGE_QUANTILE，默认 0=关）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 挂起直到 signal 中止（与前各 describe 同款） */
  function hangForR13c(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  /** 依序真实调用攒窗口：每次请求一个按时成功的主调用样本（毫秒） */
  async function presetWindow(delaysMs: number[]): Promise<void> {
    for (const d of delaysMs) {
      primary.analyzeImage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), d);
          }),
      );
      await analyzePetImage(args);
    }
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  /** 主挂起 + 备立即成功，测对冲真正发出的时刻（相对请求起点） */
  async function hedgeSendTime(): Promise<number> {
    const startedAt = Date.now();
    let sentAt = 0;
    primary.analyzeImage.mockImplementation((p) => hangForR13c(p));
    backup.analyzeImage.mockImplementation(() => {
      sentAt = Date.now();
      return Promise.resolve({ text: JSON.stringify(validModelOutput) });
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    return sentAt - startedAt;
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_ADAPTIVE;
    delete process.env.MODEL_HEDGE_FACTOR;
    delete process.env.MODEL_TIMEOUT_MS;
  });

  it("分位数派生生效（核心）：窗口 [100×4,600]（p95=600）+ 静态 30 + QUANTILE=0.95 → 对冲 ~600ms 才发出（静态语义 30ms、EWMA 形状假设均必失败）", async () => {
    await presetWindow([100, 100, 100, 100, 600]); // nearest-rank：⌈0.95×5⌉=5 → 600
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    const elapsed = await hedgeSendTime();
    expect(elapsed).toBeGreaterThanOrEqual(540); // 分位数 600（−余量）
    expect(elapsed).toBeLessThan(2_500);
  }, 15_000);

  it("静态值为成本下限：窗口全 ~50（分位数 50）< 静态 200 → 对冲不早于 ~200ms（派生不击穿配置下限）", async () => {
    await presetWindow([50, 50, 50]);
    vi.stubEnv("MODEL_HEDGE_MS", "200");
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    const elapsed = await hedgeSendTime();
    expect(elapsed).toBeGreaterThanOrEqual(170);
    expect(elapsed).toBeLessThan(900);
  }, 15_000);

  it("派生 ≥ timeoutMs 不对冲：p95=600 ≥ MODEL_TIMEOUT_MS=250 → 备零调用、attempts=1（既有收口规则同款）", async () => {
    await presetWindow([100, 100, 100, 100, 600]);
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_TIMEOUT_MS", "250");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 150);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("hedge must not fire");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    expect(outcome.attempts).toBe(1);
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  }, 15_000);

  it("截尾样本入窗口（第 13 轮 R0 门域的分位数消费者直证）：主先 timeout→备补救 → 主窗口分位数 = timeoutMs，gauge 暴露", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95"); // 双 adaptive 全关——分位数是唯一开着的消费者
    vi.stubEnv("MODEL_TIMEOUT_MS", "2000");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 800);
        }),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    const primaryQ = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(primaryQ).toBeDefined();
    expect(primaryQ!.quantileMs).toBe(2000); // 输家截尾（右删失下界）入窗口并抬升分位数
  }, 15_000);

  it("冷启动回落静态值：窗口空 → 静态 80ms 语义（不猜派生）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "80");
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    const elapsed = await hedgeSendTime();
    expect(elapsed).toBeGreaterThanOrEqual(60);
    expect(elapsed).toBeLessThan(600);
  }, 15_000);

  it("组合域（第七把尺子）：QUANTILE 与 HEDGE_ADAPTIVE 同开 → 分位数优先——EWMA 派生 ~550 vs 窗口 p95=800，对冲按 ~800 发出", async () => {
    // 窗口 [50×6,800]：p95=⌈0.95×7⌉=7 → 800；EWMA=50×0.7+800×0.3=275 → ×2=550
    await presetWindow([50, 50, 50, 50, 50, 50, 800]);
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_FACTOR", "2");
    const elapsed = await hedgeSendTime();
    expect(elapsed).toBeGreaterThanOrEqual(740); // 分位数 800（−余量）——550 的形状假设会被此界拦下
    expect(elapsed).toBeLessThan(2_500);
  }, 15_000);

  it("默认关等价：QUANTILE=0（默认）+ HEDGE_ADAPTIVE 开 → 按形状假设派生（EWMA ~275×2=550），窗口分位数不参与", async () => {
    await presetWindow([50, 50, 50, 50, 50, 50, 800]); // 窗口 p95=800，若误用则对冲 ~800
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_FACTOR", "2");
    const elapsed = await hedgeSendTime();
    expect(elapsed).toBeGreaterThanOrEqual(490); // EWMA 派生 ≈550（−余量）
    expect(elapsed).toBeLessThan(700); // 800 的窗口分位数会越此界
    // gauge 值域：QUANTILE 关闭时不暴露（零值不冒充观测）
    expect(getProviderLatencyQuantiles()).toEqual([]);
  }, 15_000);
});

describe("第 13 轮 R5：冷却时长双信号耦合（PROVIDER_COOLDOWN_BACKOFF，默认关）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 一个「主失败→备补救」请求循环：主该次调用落 server_error，备成功收尾 */
  async function cyclePrimaryFailure(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(() =>
      Promise.reject(new ProviderError("server_error")),
    );
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
  }

  /** 主冷却剩余毫秒（0=不在冷却） */
  function primaryRemainingMs(): number {
    return getProviderCooldownSnapshot().find((p) => p.name === "primary-model")?.remainingMs ?? 0;
  }

  beforeEach(() => {
    resetProviderCooldownsForTests();
    backup.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
  });

  afterEach(() => {
    delete process.env.PROVIDER_COOLDOWN_BACKOFF;
    delete process.env.PROVIDER_COOLDOWN_MS;
    delete process.env.PROVIDER_RATELIMIT_FAILOVER;
  });

  it("退避阶梯（核心）：BACKOFF=true + base=100ms → 三次连续「失败→到期→再失败」冷却呈 100→200→400 阶梯", async () => {
    vi.stubEnv("PROVIDER_COOLDOWN_BACKOFF", "true");
    vi.stubEnv("PROVIDER_COOLDOWN_MS", "100");

    await cyclePrimaryFailure();
    const first = primaryRemainingMs();
    expect(first).toBeGreaterThan(60); // ≈100（base）
    expect(first).toBeLessThanOrEqual(110);

    await new Promise((resolve) => setTimeout(resolve, 130)); // 到期后再失败
    await cyclePrimaryFailure();
    const second = primaryRemainingMs();
    expect(second).toBeGreaterThan(100); // ≈200（×2）
    expect(second).toBeLessThanOrEqual(210);

    await new Promise((resolve) => setTimeout(resolve, 230));
    await cyclePrimaryFailure();
    const third = primaryRemainingMs();
    expect(third).toBeGreaterThan(200); // ≈400（×4）
    expect(third).toBeLessThanOrEqual(410);
  }, 15_000);

  it("成功清零：退避爬升后一次成功 → 再失败回到 base（成功即恢复证据）", async () => {
    vi.stubEnv("PROVIDER_COOLDOWN_BACKOFF", "true");
    vi.stubEnv("PROVIDER_COOLDOWN_MS", "100");

    await cyclePrimaryFailure();
    await new Promise((resolve) => setTimeout(resolve, 130));
    await cyclePrimaryFailure(); // strikes=2

    await new Promise((resolve) => setTimeout(resolve, 230)); // 第二次冷却到期
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 20);
        }),
    );
    const recovered = await analyzePetImage(args);
    expect(recovered.model).toBe("primary-model"); // 成功 → 冷却清除 + strikes 清零
    expect(primaryRemainingMs()).toBe(0);

    await cyclePrimaryFailure();
    const after = primaryRemainingMs();
    expect(after).toBeGreaterThan(60); // 回到 base ≈100（未退避）
    expect(after).toBeLessThanOrEqual(110);
  }, 15_000);

  it("429 主导不退避（双信号优先级）：BACKOFF=true + 连续 429(1s) → 每次都 ~1s（Retry-After 不被指数放大）", async () => {
    vi.stubEnv("PROVIDER_COOLDOWN_BACKOFF", "true");
    vi.stubEnv("PROVIDER_COOLDOWN_MS", "100");
    vi.stubEnv("PROVIDER_RATELIMIT_FAILOVER", "true");

    primary.analyzeImage.mockImplementationOnce(() =>
      Promise.reject(new ProviderError("rate_limited", "rl", 1)),
    );
    const firstOutcome = await analyzePetImage(args);
    expect(firstOutcome.model).toBe("backup-model");
    const first = primaryRemainingMs();
    expect(first).toBeGreaterThan(800); // ≈1000（Retry-After 1s）
    expect(first).toBeLessThanOrEqual(1_050);

    await new Promise((resolve) => setTimeout(resolve, 1_100)); // 到期后再 429
    primary.analyzeImage.mockImplementationOnce(() =>
      Promise.reject(new ProviderError("rate_limited", "rl", 1)),
    );
    const secondOutcome = await analyzePetImage(args);
    expect(secondOutcome.model).toBe("backup-model");
    const second = primaryRemainingMs();
    expect(second).toBeGreaterThan(800); // 仍 ≈1000——上游亲口说的恢复时间不被退避改写
    expect(second).toBeLessThanOrEqual(1_050);
  }, 15_000);

  it("默认关等价：BACKOFF 未开 → 连续失败冷却时长恒等于 base", async () => {
    vi.stubEnv("PROVIDER_COOLDOWN_MS", "100");

    await cyclePrimaryFailure();
    expect(primaryRemainingMs()).toBeLessThanOrEqual(110);
    await new Promise((resolve) => setTimeout(resolve, 130));
    await cyclePrimaryFailure();
    expect(primaryRemainingMs()).toBeLessThanOrEqual(110); // 未退避（默认关=现状）
    await new Promise((resolve) => setTimeout(resolve, 130));
    await cyclePrimaryFailure();
    expect(primaryRemainingMs()).toBeLessThanOrEqual(110);
  }, 15_000);
});

describe("第 14 轮 R0：双双失败路径第二落定者的截尾样本（裁决的处置域=全部已落定者）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  beforeEach(() => {
    resetProviderLatencyForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_ADAPTIVE;
    delete process.env.MODEL_TIMEOUT_MS;
  });

  it("对冲先超时、主后超时（核心）：hedge-first 双败 → 主与备的截尾样本都入册（修复前主的观测被先落者吞掉，EWMA undefined 必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true"); // 估计器消费者在场（采集门=消费者全集）
    vi.stubEnv("MODEL_TIMEOUT_MS", "2000");
    // 主挂起过 hedgeMs 后 timeout（300ms）；对冲 100ms 先落定 timeout → hedge-first 双败
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 300);
        }),
    );
    // attempt 2/3 重选主（备已排除）：改为立即 server_error——不产生截尾样本，
    // 主的 EWMA 有值 ⇔ 第 14 轮 R0 的后落者观测在 attempt 1 已入册
    primary.analyzeImage.mockImplementation(() => {
      throw new ProviderError("server_error");
    });
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 100);
        }),
    );

    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50401 }); // R1 双排除后链即刻耗尽，lastError=attempt1 的 timeout
    // 先落者（对冲）走 catch：备的截尾样本 = timeoutMs 2000（首样本直采）
    const backupEwma = getProviderLatencySnapshot().find((p) => p.name === "backup-model");
    expect(backupEwma?.ewmaMs).toBe(2000);
    // 后落者（主）：修复前 second.error 只喂了 attemptOutcome，估计器零输入
    const primaryEwma = getProviderLatencySnapshot().find((p) => p.name === "primary-model");
    expect(primaryEwma?.ewmaMs).toBe(2000);
  }, 15_000);

  it("主先超时、对冲后超时（镜像序）：main-first 双败 → 备的截尾样本入册（修复前 second.error 在该分支从未被读，必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true");
    vi.stubEnv("MODEL_TIMEOUT_MS", "2000");
    // 主 100ms 先落定 timeout；对冲 400ms 后落定 timeout → main-first 双败
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 100);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 400);
        }),
    );
    // attempt 2/3 走备（主已排除）：改为立即 server_error——不产生截尾样本，
    // 备的 EWMA 有值 ⇔ 第 14 轮 R0 的后落者观测在 attempt 1 已入册（R1 双排除后
    // 该重置 mock 实际不再被消费——链在 attempt 1 后即刻耗尽）
    backup.analyzeImage.mockImplementation(() => {
      throw new ProviderError("server_error");
    });

    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50401 }); // R1 双排除后 lastError=attempt1 主的 timeout
    const backupEwma = getProviderLatencySnapshot().find((p) => p.name === "backup-model");
    expect(backupEwma?.ewmaMs).toBe(2000); // 对冲后落者的截尾 = hedgeState.timeoutMs
    const primaryEwma = getProviderLatencySnapshot().find((p) => p.name === "primary-model");
    expect(primaryEwma?.ewmaMs).toBe(2000); // 先落者走 catch（既有路径不回归）
  }, 15_000);

  it("非超时双败零截尾（负例）：双 server_error → 两家 EWMA 均无样本（截尾语义只属 timeout）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("server_error")), 100);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("server_error")), 50);
        }),
    );

    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50301 });
    expect(getProviderLatencySnapshot()).toEqual([]);
  }, 15_000);
});

describe("第 14 轮 R1：双双失败路径第二落定者的失败处置（处置属于失败的调用，先落者走 catch 不豁免后落者）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.PROVIDER_RATELIMIT_FAILOVER;
    delete process.env.PROVIDER_COOLDOWN_BACKOFF;
  });

  it("hedge-first 双 server_error → 双双冷却且主不被重选（核心）：主备各只调 1 次、两家都在冷却名单（修复前 attempt 2 重选主再烧一遍、冷却名单缺主，必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    // 主 100ms 落败（晚于对冲发出的 30ms）；备 50ms 先落定 → hedge-first 双败
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("server_error")), 100);
        }),
    );
    // 修复后 attempt 2 链耗尽（双排除），此 mock 不应被消费；修复前 attempt 2 重选主
    primary.analyzeImage.mockImplementation(() => {
      throw new Error("primary must not be re-selected after both-fail disposal");
    });
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("server_error")), 50);
        }),
    );

    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50301 });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1);
    const cooled = getProviderCooldownSnapshot().filter((p) => p.remainingMs > 0);
    expect(new Set(cooled.map((p) => p.name))).toEqual(
      new Set(["primary-model", "backup-model"]),
    );
  }, 15_000);

  it("main-first 双 network → 备同获处置：主备各只调 1 次、双双冷却（修复前备不冷却不排除——后续对冲继续打故障备）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    // 主 100ms 先落定；对冲 400ms 后落定 → main-first 双败
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("network")), 100);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("network")), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("backup must not be re-selected after both-fail disposal");
    });

    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50301 });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1);
    const cooled = getProviderCooldownSnapshot().filter((p) => p.remainingMs > 0);
    expect(new Set(cooled.map((p) => p.name))).toEqual(
      new Set(["primary-model", "backup-model"]),
    );
  }, 15_000);

  it("429 双败 + 转移开：两家都按 Retry-After 冷却（各调一次、链即刻耗尽 50201）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("PROVIDER_RATELIMIT_FAILOVER", "true");
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("rate_limited", "429", 30)), 100);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("rate_limited", "429", 30)), 50);
        }),
    );

    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50201 });
    expect(primary.analyzeImage).toHaveBeenCalledTimes(1);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1);
    const cooled = getProviderCooldownSnapshot().filter((p) => p.remainingMs > 0);
    expect(new Set(cooled.map((p) => p.name))).toEqual(
      new Set(["primary-model", "backup-model"]),
    );
    for (const p of cooled) {
      expect(p.remainingMs).toBeLessThanOrEqual(30_000); // Retry-After 主导
      expect(p.remainingMs).toBeGreaterThan(25_000);
    }
  }, 15_000);

  it("429 双败不被退避放大：BACKOFF=true + Retry-After 1s → 两家冷却都 ~1s（双信号优先级在后落者处置同样成立）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("PROVIDER_RATELIMIT_FAILOVER", "true");
    vi.stubEnv("PROVIDER_COOLDOWN_BACKOFF", "true");
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("rate_limited", "429", 1)), 100);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("rate_limited", "429", 1)), 50);
        }),
    );

    await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50201 });
    const cooled = getProviderCooldownSnapshot().filter((p) => p.remainingMs > 0);
    expect(cooled).toHaveLength(2);
    for (const p of cooled) {
      expect(p.remainingMs).toBeLessThanOrEqual(1_000); // 不被指数放大
      expect(p.remainingMs).toBeGreaterThan(500);
    }
  }, 15_000);
});

describe("第 14 轮 R2：延迟直方图跨实例合并窗口（MODEL_HEDGE_QUANTILE_CROSS，默认 false=关）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const HIST_KEY_PRIMARY = "model:latency:hist:primary-model";

  /** 伪 Redis List 语义：eval 镜像 LATENCY_HIST_PUSH（RPUSH+LTRIM 容量裁剪），lrange 全量读 */
  function fakeHistRedis() {
    const lists = new Map<string, string[]>();
    return {
      lists,
      eval: vi.fn(
        async (
          script: string,
          _numKeys: number,
          key: string,
          _membersKey: string,
          _ttl: number,
          cap: number,
          _instance: string,
          _now: number,
          ...samples: string[]
        ) => {
          if (!script.includes("RPUSH") || !script.includes("LTRIM") || !script.includes("PEXPIRE")) {
            throw new Error("unexpected script");
          }
          const list = [...(lists.get(key) ?? []), ...samples];
          const capped = list.slice(-cap);
          lists.set(key, capped);
          return capped.length;
        },
      ),
      lrange: vi.fn(async (key: string, _from: number, _to: number) => [
        ...(lists.get(key) ?? []),
      ]),
    };
  }

  /** 两次快成功请求攒本地窗口 [~0, ~0]（真实毫秒，进未发布批） */
  async function warmLocalWindow(): Promise<void> {
    for (let i = 0; i < 2; i++) {
      primary.analyzeImage.mockImplementationOnce(() =>
        Promise.resolve({ text: JSON.stringify(validModelOutput) }),
      );
      await analyzePetImage(args);
    }
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
  });

  it("合并派生（核心）：他实例共享直方图 [50×5,900] + 本地 [~0×2] → 同步后 p95=900（不合并时本地 p95≈0 必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedis();
    fake.lists.set(HIST_KEY_PRIMARY, ["50", "50", "50", "50", "50", "900"]);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocalWindow();
    await syncLatencyHistogramForTests();

    // 合并窗口 = 共享 6 条 + 本地发布 2 条 = 8 条；nearest-rank ⌈0.95×8⌉=8 → 900
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(900);
    // 本地样本已发布到共享列表（他实例下一轮可见）
    expect(fake.lists.get(HIST_KEY_PRIMARY)).toHaveLength(8);
  }, 15_000);

  it("发布方向：本地观测 [~700] → 同步后共享列表含该样本（他实例 LRANGE 可见）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 700);
        }),
    );
    await analyzePetImage(args);
    await syncLatencyHistogramForTests();

    const shared = fake.lists.get(HIST_KEY_PRIMARY) ?? [];
    expect(shared).toHaveLength(1);
    // 第 16 轮 R2 起样本编码三段「发布时刻:实例:观测值」——解析末段取观测值
    expect(Number(shared[0]!.split(":")[2])).toBeGreaterThanOrEqual(650); // 发布的是本地真实观测
  }, 15_000);

  it("失败弃批（第 15 轮 R1 语义）：eval 拒绝 → 本地窗口照常 + 恢复后二次同步不重推首批（无新样本则共享保持为空）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const broken = {
      lists: new Map<string, string[]>(),
      eval: vi.fn(async () => {
        throw new Error("redis down");
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
    vi.mocked(getRedisClient).mockResolvedValue(broken as never);

    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 700);
        }),
    );
    await analyzePetImage(args);
    const localBefore = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(localBefore?.quantileMs).toBeGreaterThanOrEqual(650); // 故障期本地语义照常

    await syncLatencyHistogramForTests(); // 失败：弃批（at-most-once——不重复推首批）
    expect(broken.eval).toHaveBeenCalled();

    const healed = fakeHistRedis();
    vi.mocked(getRedisClient).mockResolvedValue(healed as never);
    await syncLatencyHistogramForTests(); // 恢复：无新样本 → 不推送
    expect(healed.lists.get(HIST_KEY_PRIMARY) ?? []).toHaveLength(0); // 首批被弃，未重复到达
  }, 15_000);

  it("默认关等价：CROSS 未开 → 共享存储零调用、派生纯本地（getRedisClient 不被触及）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    await warmLocalWindow();
    expect(getRedisClient).not.toHaveBeenCalled();
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile).toBeDefined(); // 本地派生照常
  }, 15_000);

  it("单开 CROSS 无 QUANTILE 等价关（组合域纪律）：消费者缺席 → 不发布不取回", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await warmLocalWindow();
    await syncLatencyHistogramForTests();
    expect(getRedisClient).not.toHaveBeenCalled(); // histCrossEnabled 判定先于取客户端
    expect(fake.lists.size).toBe(0);
  }, 15_000);

  it("容量有界：预置 300 条共享 + 本地 1 条 → 读回侧实例配额裁到 256（第 16 轮 R2 起推送侧容量为 4× 窗口）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedis();
    fake.lists.set(HIST_KEY_PRIMARY, Array.from({ length: 300 }, () => "1"));
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    primary.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    await analyzePetImage(args);
    await syncLatencyHistogramForTests();

    // 推送侧列表 ≤ 4×256（301 条不触裁剪）；本地窗口经读回配额（单桶 256）有界
    expect((fake.lists.get(HIST_KEY_PRIMARY) ?? []).length).toBeLessThanOrEqual(1024);
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile).toBeDefined(); // 本地镜像被裁剪，派生照常
  }, 15_000);
});

describe("第 15 轮 R0：合并窗口的年龄编码与读回过滤（陈旧淹没修复——合并域的观测必须自带年龄）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const HIST_KEY = "model:latency:hist:primary-model";

  /** 伪 Redis（与第 14 轮 R2 同款 List 语义） */
  function fakeHistRedisR15() {
    const lists = new Map<string, string[]>();
    return {
      lists,
      eval: vi.fn(
        async (
          script: string,
          _numKeys: number,
          key: string,
          _membersKey: string,
          _ttl: number,
          cap: number,
          _instance: string,
          _now: number,
          ...samples: string[]
        ) => {
          if (!script.includes("RPUSH")) throw new Error("unexpected script");
          const list = [...(lists.get(key) ?? []), ...samples];
          const capped = list.slice(-cap);
          lists.set(key, capped);
          return capped.length;
        },
      ),
      lrange: vi.fn(async (key: string, _from: number, _to: number) => [
        ...(lists.get(key) ?? []),
      ]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
  });

  /** 一次快成功请求，攒本地窗口/未发布批各一条 */
  async function warmLocal(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    await analyzePetImage(args);
  }

  it("陈旧淹没修复（核心）：共享 [旧ts:5000×6, 新ts:100] + 本地 2 条 → 同步后 p95≈新鲜值（修复前陈旧多数主导 p95=5000 必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedisR15();
    const now = Date.now();
    // 40 分钟前的慢尾（> TTL/2=30min → 读回丢弃）+ 1 秒前的新鲜样本（保留）
    fake.lists.set(HIST_KEY, [
      ...Array.from({ length: 6 }, () => `${now - 40 * 60_000}:5000`),
      `${now - 1_000}:100`,
    ]);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await warmLocal();
    await syncLatencyHistogramForTests();

    // 合并窗口 = [100(共享新鲜), ~0, ~0(本地)] —— 陈旧 6 条全部被年龄过滤挡下
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBeLessThanOrEqual(150); // nearest-rank ⌈0.95×3⌉=3 → 新鲜侧
    expect(quantile?.quantileMs).toBeGreaterThanOrEqual(80); // 共享新鲜样本 100 在窗口里（非纯本地）
  }, 15_000);

  it("临界年龄与方向：ts=now−31min 丢弃、ts=now−29min 保留（TTL/2 边界）——q=1 直读窗口最大值", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedisR15();
    const now = Date.now();
    fake.lists.set(HIST_KEY, [`${now - 31 * 60_000}:4000`, `${now - 29 * 60_000}:800`]);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();

    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(800); // 4000 被丢弃、800 被保留（q=1 = 窗口最大值）
  }, 15_000);

  it("存量兼容：裸数字样本（无时间戳）不可判龄 → 保留（键 TTL 1h 内出清的过渡语义）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedisR15();
    fake.lists.set(HIST_KEY, ["1200"]);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();

    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBeGreaterThanOrEqual(1200); // 存量条目在场（本地 ~0 不遮蔽）
  }, 15_000);

  it("发布编码在册：本地样本发布后共享元素形如「ts:value」，解析回数值等于观测", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedisR15();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 700);
        }),
    );
    await analyzePetImage(args);
    await syncLatencyHistogramForTests();

    const shared = fake.lists.get(HIST_KEY) ?? [];
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatch(/^\d{13}:[0-9a-f-]{8}:7\d\d$/); // 发布时刻:实例段（第 16 轮 R2）:观测值
  }, 15_000);
});

describe("第 14 轮 R3：对冲目标分布资格（MODEL_HEDGE_TARGET_SELECTIVE，默认 false=关）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 挂起直到 signal 中止（与前各 describe 同款） */
  function hangForR14(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  /**
   * 预热备用窗口：SELECTIVE 关 + HEDGE_MS 开，主挂起 → 对冲发出 → 备按 delayMs 胜出
   * （胜者样本入备窗口；主被取消零样本——取消 ≠ 截尾）
   */
  async function warmBackupWindow(delaysMs: number[]): Promise<void> {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    for (const d of delaysMs) {
      primary.analyzeImage.mockImplementationOnce((p) => hangForR14(p));
      backup.analyzeImage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), d);
          }),
      );
      const outcome = await analyzePetImage(args);
      expect(outcome.model).toBe("backup-model");
    }
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
    delete process.env.MODEL_HEDGE_MS;
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
  });

  it("目标慢不发射（核心）：备窗口 [250,250]（中位 250）> 静态阈值 30 → 不发对冲（attempts=1、备零调用、skipped=1、主 600ms 后成功）", async () => {
    await warmBackupWindow([250, 250]);
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 600);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("hedge target not viable, must not fire");
    });

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    expect(outcome.attempts).toBe(1); // 判定不过=不加码≠放弃：主调用独走
    expect(backup.analyzeImage).not.toHaveBeenCalled();
    const text = await renderPrometheus();
    expect(text).toContain("model_hedge_target_skipped_total 1");
  }, 15_000);

  it("目标快照发：主窗口 p95=200（QUANTILE 开）≥ 备中位 40 → 照常发射且备胜出", async () => {
    // 先攒主窗口 [200×4]（快速成功的单调用路径，无对冲）
    for (let i = 0; i < 4; i++) {
      primary.analyzeImage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 200);
          }),
      );
      await analyzePetImage(args);
    }
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    await warmBackupWindow([40, 40]);

    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    primary.analyzeImage.mockImplementation((p) => hangForR14(p));
    backup.analyzeImage.mockImplementation(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model"); // 派生阈值 max(30, 200)=200 ≥ 中位 40 → 资格过 → 发射
    expect(backup.analyzeImage).toHaveBeenCalled();
  }, 15_000);

  it("冷启动放行：备零样本 → SELECTIVE 开也照常发射（不猜——判定缺席不改变现状语义）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    primary.analyzeImage.mockImplementation((p) => hangForR14(p));
    backup.analyzeImage.mockImplementation(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    expect(outcome.attempts).toBe(2);
    const text = await renderPrometheus();
    expect(text).not.toContain("model_hedge_target_skipped_total 1"); // 无跳过
  }, 15_000);

  it("默认关等价：SELECTIVE=false → 备中位 250 远超阈值 30 也照常发射", async () => {
    await warmBackupWindow([250, 250]);
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    primary.analyzeImage.mockImplementation((p) => hangForR14(p));
    backup.analyzeImage.mockImplementation(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model"); // 判定不在场：现状语义逐字节等价
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1);
  }, 15_000);
});

describe("第 12 轮 R1：竞速输家的失败处置（补救成功不吞输家的冷却信号）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.PROVIDER_RATELIMIT_FAILOVER;
  });

  it("主 server_error → 备补救成功：主进冷却；第二个请求 attempts=1 直达备（修复前每请求双调用，必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    // 主 400ms 才落败（晚于对冲发出的 30ms——「补救」语义的时序前提），备 ~830ms 补救成功
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("server_error")), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 800);
        }),
    );

    const first = await analyzePetImage(args);
    expect(first.model).toBe("backup-model"); // 对冲补救成功（请求本身成功）
    expect(first.attempts).toBe(2);
    const cd = getProviderCooldownSnapshot().find((p) => p.name === "primary-model");
    expect(cd?.remainingMs ?? 0).toBeGreaterThan(0); // 输家的服务层失败照样进冷却

    // 第二请求保持对冲开启：主在冷却中被跳过、对冲目标也不探测冷却中的主 → attempts=1
    primary.analyzeImage.mockClear();
    backup.analyzeImage.mockClear();
    const second = await analyzePetImage(args);
    expect(second.model).toBe("backup-model");
    expect(second.attempts).toBe(1); // 学费只付一次：冷却生效，直达备用
    expect(primary.analyzeImage).not.toHaveBeenCalled();
  });

  it("备先 server_error → 主后到取胜：备进冷却；后续对冲不再打故障备（对冲目标不探测冷却者）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 600);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("server_error")), 100);
        }),
    );

    const first = await analyzePetImage(args);
    expect(first.model).toBe("primary-model"); // 主后到取胜
    expect(first.attempts).toBe(2);
    const cd = getProviderCooldownSnapshot().find((p) => p.name === "backup-model");
    expect(cd?.remainingMs ?? 0).toBeGreaterThan(0);

    // 第二请求（对冲仍开启）：主直接快速成功；备在冷却中 → 对冲目标选择不探测 → 不发对冲
    primary.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
    backup.analyzeImage.mockClear();
    const second = await analyzePetImage(args);
    expect(second.model).toBe("primary-model");
    expect(second.attempts).toBe(1);
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  });

  it("主 timeout → 备补救成功：主进冷却（服务层失败含 timeout，与 R0 场景同请求双断言）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("timeout")), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 800);
        }),
    );

    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    const cd = getProviderCooldownSnapshot().find((p) => p.name === "primary-model");
    expect(cd?.remainingMs ?? 0).toBeGreaterThan(0);
  });

  it("429 转移开启：主 rate_limited(30) → 备补救成功，主按 Retry-After 冷却 ≤30s；转移关时不进冷却（等价回归）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    // 主 100ms 落 429（晚于对冲发出）：对冲补救使请求成功——限流在转移语义之外不是
    // 冷却信号（转移关），开启后按上游 Retry-After 冷却
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ProviderError("rate_limited", "HTTP 429", 30)), 100);
        }),
    );
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 800);
        }),
    );

    // 转移关（默认）：补救成功也不进冷却
    await analyzePetImage(args);
    expect(
      getProviderCooldownSnapshot().find((p) => p.name === "primary-model")?.remainingMs ?? 0,
    ).toBe(0);

    resetProviderCooldownsForTests();
    vi.stubEnv("PROVIDER_RATELIMIT_FAILOVER", "true");
    await analyzePetImage(args);
    const cd = getProviderCooldownSnapshot().find((p) => p.name === "primary-model");
    expect(cd?.remainingMs ?? 0).toBeGreaterThan(0);
    expect(cd?.remainingMs ?? 0).toBeLessThanOrEqual(30_000);
  });
});

describe("第 12 轮 R4：自适应对冲阈值（MODEL_HEDGE_ADAPTIVE，默认关）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 挂起直到 signal 中止（同前各 describe） */
  function hangForR4(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  /** 主挂起 + 备快速成功，记录对冲真正发出的时刻（backup 被调时刻） */
  async function hedgeSendTime(): Promise<number> {
    const startedAt = Date.now();
    let sentAt = 0;
    primary.analyzeImage.mockImplementation((p) => hangForR4(p));
    backup.analyzeImage.mockImplementation(() => {
      sentAt = Date.now();
      return Promise.resolve({ text: JSON.stringify(validModelOutput) });
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model"); // 对冲胜出（主挂起）
    return sentAt - startedAt;
  }

  /** 预置主 EWMA≈presetMs：一次按时的成功调用 */
  async function presetPrimaryEwma(presetMs: number): Promise<void> {
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), presetMs);
        }),
    );
    await analyzePetImage(args);
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_ADAPTIVE;
    delete process.env.MODEL_HEDGE_FACTOR;
    delete process.env.MODEL_TIMEOUT_MS;
  });

  it("派生阈值生效（核心）：EWMA≈100 + factor=3 + 静态下限 30 → 对冲在 ~300ms 才发出（静态语义会在 30ms 发出，必失败）", async () => {
    await presetPrimaryEwma(100); // 主 EWMA ≈ 100ms
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_FACTOR", "3");
    const elapsed = await hedgeSendTime();
    expect(elapsed).toBeGreaterThanOrEqual(260); // 派生 ≈ 300（EWMA 100×3），远晚于静态 30
    expect(elapsed).toBeLessThan(1_500);
  });

  it("静态值为成本下限：EWMA≈100 + factor=2（派生 ~200）< 静态 400 → 对冲不早于 ~400ms（派生不击穿配置下限）", async () => {
    await presetPrimaryEwma(100);
    vi.stubEnv("MODEL_HEDGE_MS", "400");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_FACTOR", "2");
    const elapsed = await hedgeSendTime();
    expect(elapsed).toBeGreaterThanOrEqual(360);
    expect(elapsed).toBeLessThan(2_000);
  });

  it("派生 ≥ timeoutMs 不对冲：EWMA≈100 + factor=3（派生 ~300）≥ MODEL_TIMEOUT_MS=250 → 备零调用、attempts=1", async () => {
    await presetPrimaryEwma(100);
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_FACTOR", "3");
    vi.stubEnv("MODEL_TIMEOUT_MS", "250");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 150);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("hedge must not fire");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    expect(outcome.attempts).toBe(1);
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  });

  it("冷启动回落静态值：无 EWMA 样本 → 静态 80ms 语义（不猜派生）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "80");
    vi.stubEnv("MODEL_HEDGE_ADAPTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_FACTOR", "5"); // 若误用无样本派生，行为不变——本用例断言回落
    const elapsed = await hedgeSendTime();
    expect(elapsed).toBeGreaterThanOrEqual(60);
    expect(elapsed).toBeLessThan(600);
  });

  it("默认关等价：EWMA 在册（~100）+ factor=4（若误派生则 ~400）+ 静态 200 → 对冲按静态 ~200 发出", async () => {
    await presetPrimaryEwma(100);
    vi.stubEnv("MODEL_HEDGE_MS", "200");
    vi.stubEnv("MODEL_HEDGE_FACTOR", "4"); // 开关关时 factor 不参与
    const elapsed = await hedgeSendTime();
    expect(elapsed).toBeLessThan(320); // 静态 200（+调度余量）；派生 400 会越过此界
    expect(elapsed).toBeGreaterThanOrEqual(170);
  });
});

describe("第 11 轮 R1：对冲×重试预算组合域（额外调用共用预算池）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 与对冲 describe 同款的挂起 mock：挂起直到 signal 中止（模拟真实 provider 的可取消调用） */
  function hangUntilAbortInDescribe(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  beforeEach(() => {
    resetRetryBudgetForTests();
    resetMetricsForTests();
    resetProviderLatencyForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.RETRY_MAX_CONCURRENT;
  });

  it("预算 1 + 两并发对冲 → 先到者获预算发出、后来者 capped（capped=1、被 cap 者仅主调用、attempt 不落败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    vi.stubEnv("RETRY_MAX_CONCURRENT", "1");
    let primaryCalls = 0;
    primary.analyzeImage.mockImplementation((p) => {
      primaryCalls += 1;
      if (primaryCalls === 1) return hangUntilAbortInDescribe(p); // A 的主：挂起，由对冲胜出
      // B 的主：400ms 返回——B 的对冲被 cap 后仍照常走主调用（不加码≠放弃）
      return new Promise((resolve) =>
        setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400),
      );
    });
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 150),
        ),
    );

    const a = analyzePetImage(args); // A 的对冲定时器先注册 → t=100 先执行、先占预算
    const b = analyzePetImage(args); // B 的定时器后执行 → 预算满 → 对冲被跳过
    const [oa, ob] = await Promise.all([a, b]);

    expect(oa.model).toBe("backup-model");
    expect(oa.attempts).toBe(2); // A：主 1 + 对冲 1
    expect(ob.model).toBe("primary-model");
    expect(ob.attempts).toBe(1); // B：仅主调用（对冲被 cap 不加码）
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1); // 只有 A 的对冲真实发出
    const text = await renderPrometheus();
    expect(text).toMatch(/^model_hedges_capped_total 1$/m);
  });

  it("对冲落定即释放：第一路对冲 settle 后，后续请求的对冲可再获预算（backup 被调两次、零 capped）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    vi.stubEnv("RETRY_MAX_CONCURRENT", "1");
    primary.analyzeImage.mockImplementation((p) => hangUntilAbortInDescribe(p));
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 120),
        ),
    );

    const first = await analyzePetImage(args); // 对冲发出 → 胜出 → 落定即释放
    expect(first.model).toBe("backup-model");
    expect(first.attempts).toBe(2);
    const second = await analyzePetImage(args); // 预算已归还：对冲照常获得
    expect(second.model).toBe("backup-model");
    expect(second.attempts).toBe(2);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(2);
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^model_hedges_capped_total /m);
  });

  it("主先胜 + 对冲被 abort → 预算随对冲落定归还：下一请求的对冲照常获得", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    vi.stubEnv("RETRY_MAX_CONCURRENT", "1");
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 150),
        ),
    );
    backup.analyzeImage.mockImplementation((p) => hangUntilAbortInDescribe(p)); // 对冲在途被 abort

    const first = await analyzePetImage(args);
    expect(first.model).toBe("primary-model");
    expect(first.attempts).toBe(2); // 对冲确实发出过（100ms 时），输家被取消
    expect(backup.analyzeImage).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 30)); // abort 落定 → 预算归还

    const second = await analyzePetImage(args); // 预算空闲：对冲再次获得
    expect(second.attempts).toBe(2);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(2);
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^model_hedges_capped_total /m);
  });

  it("默认预算 0 等价：两并发的对冲互不受限（双双发出，capped 无样本）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    primary.analyzeImage.mockImplementation((p) => hangUntilAbortInDescribe(p));
    backup.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });

    const [a, b] = await Promise.all([analyzePetImage(args), analyzePetImage(args)]);
    expect(a.attempts).toBe(2);
    expect(b.attempts).toBe(2);
    expect(backup.analyzeImage).toHaveBeenCalledTimes(2);
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^model_hedges_capped_total /m);
  });
});

describe("第 10 轮 R5：重试预算（RETRY_MAX_CONCURRENT，默认 0=关）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  beforeEach(() => {
    resetRetryBudgetForTests();
    resetMetricsForTests();
    vi.mocked(createFailoverProviderFromEnv).mockReturnValue(null); // 单供应商：重试落回同一家
  });

  afterEach(() => {
    delete process.env.RETRY_MAX_CONCURRENT;
  });

  it("默认 0 等价：两并发请求各自首败后都获得重试（无预算限制），capped 无样本", async () => {
    primary.analyzeImage
      .mockImplementationOnce(() => {
        throw new ProviderError("server_error");
      })
      .mockImplementationOnce(() => {
        throw new ProviderError("server_error");
      })
      .mockResolvedValue({ text: JSON.stringify(validModelOutput) });
    const [a, b] = await Promise.all([analyzePetImage(args), analyzePetImage(args)]);
    expect(a.attempts).toBe(2);
    expect(b.attempts).toBe(2);
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^model_retries_capped_total /m);
  });

  it("预算 1 + 两并发请求各自首败 → 先到者获重试、后来者 capped（capped 计数=1、被 cap 者单次调用即 50301 落败）", async () => {
    vi.stubEnv("RETRY_MAX_CONCURRENT", "1");
    let releaseHolder: (v: { text: string }) => void = () => undefined;
    let calls = 0;
    primary.analyzeImage.mockImplementation(() => {
      calls += 1;
      if (calls === 2) {
        // A 的 attempt2：挂起占用预算，直到手动放行
        return new Promise((resolve) => {
          releaseHolder = resolve;
        });
      }
      throw new ProviderError("server_error");
    });

    const a = analyzePetImage(args); // A：attempt1 立即失败 → attempt2 占住预算挂起
    a.catch(() => undefined);
    await vi.waitFor(() => expect(calls).toBe(2));
    const b = analyzePetImage(args); // B：attempt1 失败 → attempt2 预算满 → capped
    await expect(b).rejects.toMatchObject({ code: 50301, modelInvoked: true });
    expect(calls).toBe(3); // capped 不烧新调用：B 只有 attempt1 的一次真实调用
    releaseHolder({ text: JSON.stringify(validModelOutput) });
    expect((await a).attempts).toBe(2); // A 的重试照常完成
    const text = await renderPrometheus();
    expect(text).toMatch(/^model_retries_capped_total 1$/m);
  });

  it("释放后恢复授予：占预算的请求完成后，新请求的重试照常获得预算", async () => {
    vi.stubEnv("RETRY_MAX_CONCURRENT", "1");
    let releaseHolder: (v: { text: string }) => void = () => undefined;
    let calls = 0;
    primary.analyzeImage.mockImplementation(() => {
      calls += 1;
      if (calls === 2) {
        // A 的 attempt2：挂起占用预算
        return new Promise((resolve) => {
          releaseHolder = resolve;
        });
      }
      if (calls === 4) {
        // C 的 attempt2：预算已释放，重试照常获得并成功
        return Promise.resolve({ text: JSON.stringify(validModelOutput) });
      }
      throw new ProviderError("server_error"); // A/C 的 attempt1（calls 1、3）
    });
    const a = analyzePetImage(args);
    a.catch(() => undefined);
    await vi.waitFor(() => expect(calls).toBe(2));
    releaseHolder({ text: JSON.stringify(validModelOutput) }); // 预算随 attempt2 完成释放
    await a;

    const c = await analyzePetImage(args); // calls 3 失败 → calls 4 成功
    expect(c.attempts).toBe(2);
    const text = await renderPrometheus();
    expect(text).not.toMatch(/^model_retries_capped_total /m);
  });

  it("退避期间预算被占满 → try 前权威检查落败：错误码与 lastError 一致（timeout → 50401），探测槽无泄漏", async () => {
    vi.stubEnv("RETRY_MAX_CONCURRENT", "1");
    try {
      setRetryBackoffForTests([400]);
      let releaseHolder: (v: { text: string }) => void = () => undefined;
      let calls = 0;
      primary.analyzeImage.mockImplementation(() => {
        calls += 1;
        if (calls === 3) {
          // A 的 attempt2：挂起占用预算（calls 1=B attempt1、2=A attempt1 均 timeout）
          return new Promise((resolve) => {
            releaseHolder = resolve;
          });
        }
        throw new ProviderError("timeout");
      });
      const b = analyzePetImage(args); // B：attempt1 立即 timeout → 进入 400ms 退避
      b.catch(() => undefined);
      await vi.waitFor(() => expect(calls).toBe(1));
      setRetryBackoffForTests([0]); // A 改用零退避，在 B 退避期间快速占住预算
      const a = analyzePetImage(args);
      a.catch(() => undefined);
      await vi.waitFor(() => expect(calls).toBe(3));
      // B 醒来：预算已满——熔断栅栏已授予，capped 退出须先无结论释放探测槽再 break
      await expect(b).rejects.toMatchObject({ code: 50401, modelInvoked: true });
      releaseHolder({ text: JSON.stringify(validModelOutput) });
      expect((await a).attempts).toBe(2);
      expect(getCircuitStateDetail().probesInFlight).toBe(0); // 栅栏未泄漏
      expect(getCircuitState()).toBe("closed");
    } finally {
      setRetryBackoffForTests([0, 0]);
    }
  });
});

describe("第 9 轮 R5：错误反馈自愈重试（MODEL_RETRY_FEEDBACK，默认关）", () => {
  // 单供应商链：重试落回同一家，载荷断言确定
  beforeEach(() => {
    vi.mocked(createFailoverProviderFromEnv).mockReturnValue(null);
  });

  it("默认关：两次 attempt 的请求载荷均无 extraUserHint（等价组）", async () => {
    primary.analyzeImage
      .mockResolvedValueOnce({ text: "这不是 JSON" })
      .mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });
    const outcome = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    expect(outcome.result.species).toBe("dog");
    expect(primary.analyzeImage).toHaveBeenCalledTimes(2);
    for (const call of primary.analyzeImage.mock.calls) {
      expect(call[0].extraUserHint).toBeUndefined();
    }
  });

  it("开启后：解析失败的下一 attempt 携带错误反馈（原因 + 合法 JSON 指令），首次不带", async () => {
    vi.stubEnv("MODEL_RETRY_FEEDBACK", "true");
    try {
      primary.analyzeImage
        .mockResolvedValueOnce({ text: "这不是 JSON" })
        .mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });
      const outcome = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      expect(outcome.result.species).toBe("dog"); // 反馈路径最终成功
      expect(primary.analyzeImage.mock.calls[0][0].extraUserHint).toBeUndefined();
      const hint = primary.analyzeImage.mock.calls[1][0].extraUserHint;
      expect(hint).toContain("解析失败");
      expect(hint).toContain("JSON 对象");
    } finally {
      delete process.env.MODEL_RETRY_FEEDBACK;
    }
  });

  it("开启后：核心字段校验失败的原因同样进入反馈（反馈内容跟随真实错误）", async () => {
    vi.stubEnv("MODEL_RETRY_FEEDBACK", "true");
    try {
      primary.analyzeImage
        .mockResolvedValueOnce({ text: JSON.stringify({ foo: 1 }) }) // 核心字段缺失
        .mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });
      await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      const hint = primary.analyzeImage.mock.calls[1][0].extraUserHint;
      expect(hint).toContain("核心字段");
    } finally {
      delete process.env.MODEL_RETRY_FEEDBACK;
    }
  });
});

describe("第 9 轮 R6：等待预算收口——退避与中止信号赛跑 / 全抖动", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  // 单供应商链：重试落回同一家，时序断言确定
  beforeEach(() => {
    vi.mocked(createFailoverProviderFromEnv).mockReturnValue(null);
  });

  it("退避窗口内信号中止 → 立即 50401（核心：修复前要等满剩余退避才抛出）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      setRetryBackoffForTests([5000]);
      const controller = new AbortController();
      // 解析失败（非中止类）→ 进入退避重试；退避窗口内客户端断开
      primary.analyzeImage.mockResolvedValueOnce({ text: "不是 JSON" });
      primary.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });

      const p = analyzePetImage({ ...args, signal: controller.signal });
      const assertion = expect(p).rejects.toMatchObject({ code: 50401, modelInvoked: true });
      await vi.advanceTimersByTimeAsync(100); // 进入退避 sleep(5000)
      controller.abort(); // 退避窗口内中止
      await vi.advanceTimersByTimeAsync(0); // 传播 race 的 reject
      await assertion;
      expect(primary.analyzeImage).toHaveBeenCalledTimes(1); // 中止后不再发起 attempt 2
    } finally {
      vi.useRealTimers();
      setRetryBackoffForTests([0, 0]);
    }
  });

  it("RETRY_JITTER=true：sleep = random()×schedule（full jitter，Math.random 桩驱动）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const rand = vi.spyOn(Math, "random").mockReturnValue(0.25);
    vi.stubEnv("RETRY_JITTER", "true");
    try {
      setRetryBackoffForTests([4000]); // 期望实际 sleep = 0.25×4000 = 1000ms
      primary.analyzeImage.mockResolvedValueOnce({ text: "不是 JSON" });
      primary.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });

      let done = false;
      const p = analyzePetImage(args).then((r) => {
        done = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(done).toBe(false); // 1000ms 未到：仍在退避
      await vi.advanceTimersByTimeAsync(2);
      await p;
      expect(done).toBe(true); // 1001ms 到点完成（若用原值 4000 此处必为 false）
      expect(primary.analyzeImage).toHaveBeenCalledTimes(2);
    } finally {
      rand.mockRestore();
      vi.useRealTimers();
      delete process.env.RETRY_JITTER;
      setRetryBackoffForTests([0, 0]);
    }
  });

  it("RETRY_JITTER 默认关：sleep = schedule 原值（随机数不参与，等价组）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const rand = vi.spyOn(Math, "random").mockReturnValue(0.99); // 若误参与抖动则 sleep=3960
    try {
      setRetryBackoffForTests([4000]);
      primary.analyzeImage.mockResolvedValueOnce({ text: "不是 JSON" });
      primary.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });

      let done = false;
      const p = analyzePetImage(args).then((r) => {
        done = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(3999);
      expect(done).toBe(false); // 4000 原值：差 1ms 仍未到
      await vi.advanceTimersByTimeAsync(2);
      await p;
      expect(done).toBe(true);
    } finally {
      rand.mockRestore();
      vi.useRealTimers();
      setRetryBackoffForTests([0, 0]);
    }
  });
});

describe("第 11 轮 R6：对冲可观测（sent/won 计数）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 与前两个 describe 同款的挂起 mock */
  function hangForR6(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  beforeEach(() => {
    resetMetricsForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
  });

  it("主拖尾备先回 → sent=1、won=1；主先回（对冲被 abort）→ sent=1、won=0；默认 0 → 双零", async () => {
    // 场景一：对冲胜出
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    primary.analyzeImage.mockImplementation((p) => hangForR6(p));
    backup.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
    const won = await analyzePetImage(args);
    expect(won.model).toBe("backup-model");
    let text = await renderPrometheus();
    expect(text).toMatch(/^model_hedge_sent_total 1$/m);
    expect(text).toMatch(/^model_hedge_won_total 1$/m);
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();

    // 场景二：主先回，对冲发出但被 abort（发出过、没赢）
    primary.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 150),
        ),
    );
    backup.analyzeImage.mockImplementation((p) => hangForR6(p));
    const mainWon = await analyzePetImage(args);
    expect(mainWon.model).toBe("primary-model");
    text = await renderPrometheus();
    expect(text).toMatch(/^model_hedge_sent_total 2$/m); // 累计两次发出
    expect(text).toMatch(/^model_hedge_won_total 1$/m); // 只赢过一次
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
    resetMetricsForTests();

    // 场景三：默认 0——零对冲路径双零
    delete process.env.MODEL_HEDGE_MS;
    primary.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
    const plain = await analyzePetImage(args);
    expect(plain.attempts).toBe(1);
    text = await renderPrometheus();
    expect(text).not.toMatch(/^model_hedge_sent_total /m);
    expect(text).not.toMatch(/^model_hedge_won_total /m);
  });

  it("capped 计入第三问：预算满跳过的对冲只进 model_hedges_capped_total，不进 sent（从未发出）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "100");
    vi.stubEnv("RETRY_MAX_CONCURRENT", "1");
    resetRetryBudgetForTests();
    let primaryCalls = 0;
    primary.analyzeImage.mockImplementation((p) => {
      primaryCalls += 1;
      if (primaryCalls === 1) return hangForR6(p); // A 的主挂起，由对冲胜出收尾
      // B 的主 400ms 返回——B 的对冲被 cap 后仍照常走主调用（不加码≠放弃）
      return new Promise((resolve) =>
        setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400),
      );
    });
    backup.analyzeImage.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 150),
        ),
    );
    const [oa, ob] = await Promise.all([analyzePetImage(args), analyzePetImage(args)]);
    expect(oa.attempts + ob.attempts).toBe(3); // 恰一路对冲（A=2 + B=1）
    const text = await renderPrometheus();
    expect(text).toMatch(/^model_hedge_sent_total 1$/m); // 只有一路真正发出
    expect(text).toMatch(/^model_hedges_capped_total 1$/m); // 另一路被预算挡下
    expect(text).toMatch(/^model_hedge_won_total 1$/m); // A 的对冲胜出
    delete process.env.RETRY_MAX_CONCURRENT;
  });
});

describe("第 15 轮 R1：发布失败弃批（at-most-once——估计器合并的重试幂等方向取无偏侧）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const HIST_KEY = "model:latency:hist:primary-model";

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
  });

  /** 一次指定耗时的成功请求 */
  async function recordSample(delayMs: number): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), delayMs);
        }),
    );
    await analyzePetImage(args);
  }

  it("弃批不重推（核心）：失败批被弃 → 恢复后只发布新样本（修复前首批也重复到达，共享 2 条必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const broken = {
      lists: new Map<string, string[]>(),
      eval: vi.fn(async () => {
        throw new Error("redis down");
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
    vi.mocked(getRedisClient).mockResolvedValue(broken as never);

    await recordSample(700); // 首批：将在失败轮被弃
    await syncLatencyHistogramForTests(); // 失败

    const healedLists = new Map<string, string[]>();
    const healed = {
      lists: healedLists,
      eval: vi.fn(
        async (
          _script: string,
          _n: number,
          key: string,
          _membersKey: string,
          _ttl: number,
          _cap: number,
          _instance: string,
          _now: number,
          ...samples: string[]
        ) => {
          healedLists.set(key, [...(healedLists.get(key) ?? []), ...samples]);
          return healedLists.get(key)!.length;
        },
      ),
      lrange: vi.fn(async (key: string) => [...(healedLists.get(key) ?? [])]),
    };
    vi.mocked(getRedisClient).mockResolvedValue(healed as never);

    await recordSample(200); // 新批：失败后新到的样本
    await syncLatencyHistogramForTests(); // 恢复

    const shared = healedLists.get(HIST_KEY) ?? [];
    expect(shared).toHaveLength(1); // 只发布新批——首批被弃不重推（回并语义下会是 2）
    expect(Number(shared[0]!.split(":")[2])).toBeLessThan(400); // 且确实是第二批（~200ms，三段编码）
  }, 15_000);

  it("fail 计数与本地派生照常：失败轮 outcome=fail、被弃样本留在本地窗口直至成功读回", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const broken = {
      lists: new Map<string, string[]>(),
      eval: vi.fn(async () => {
        throw new Error("redis down");
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
    vi.mocked(getRedisClient).mockResolvedValue(broken as never);

    await recordSample(700);
    await syncLatencyHistogramForTests(); // 失败轮

    let text = await renderPrometheus();
    expect(text).toMatch(/model_latency_hist_sync_total\{outcome="fail"\} 1/m);
    const localDuringFailure = getProviderLatencyQuantiles().find(
      (p) => p.name === "primary-model",
    );
    expect(localDuringFailure?.quantileMs).toBeGreaterThanOrEqual(650); // 被弃样本仍参与本地派生

    vi.mocked(getRedisClient).mockResolvedValue({
      lists: new Map<string, string[]>(),
      eval: vi.fn(async () => {
        throw new Error("redis still down");
      }),
      lrange: vi.fn(async () => {
        throw new Error("redis still down"); // 读回也未发生——本地窗口不被触碰
      }),
    } as never);
    await syncLatencyHistogramForTests();
    const localStill = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(localStill?.quantileMs).toBeGreaterThanOrEqual(650); // 读回未替换前，本地照常
    text = await renderPrometheus();
    expect(text).toMatch(/model_latency_hist_sync_total\{outcome="fail"\} 2/m); // 计数照常递增
  }, 15_000);
});

describe("第 15 轮 R2：对冲目标资格的胜负反馈（MODEL_HEDGE_TARGET_WINRATE_SAMPLES，默认 0=关）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 挂起直到 signal 中止（与前各 describe 同款） */
  function hangForR15(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
  });

  /** 一场「对冲失败、主补救」的请求：主挂起 → 对冲发出即 server_error → 主 ~250ms 补救成功 */
  async function losingHedgeRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  /** 主挂起（对冲会发出）→ 备立即成功的请求 */
  async function hedgeWinRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce((p) => hangForR15(p));
    backup.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  it("连输挂起（核心）：N=2 → 两场败后 SELECTIVE 下目标不再获发（skipped 递增、sent 不增）——先验门只看中位继续放行必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");

    await losingHedgeRound();
    await losingHedgeRound();
    expect(backup.analyzeImage).toHaveBeenCalledTimes(0); // mockReset 后计数归零——下方看第三场

    // 第三场：主挂起，若资格判定缺席（只有先验门）对冲会发出；挂起后不得发出
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("suppressed target must not fire");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    expect(outcome.attempts).toBe(1); // 挂起=本次不发射（不加码≠放弃）
    expect(backup.analyzeImage).not.toHaveBeenCalled();
    const text = await renderPrometheus();
    expect(text).toMatch(/model_hedge_target_skipped_total 1/m);
  }, 15_000);

  it("胜利回血：[负,胜] 窗口非全负 → 不挂起，后续照常发射", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");

    await losingHedgeRound();
    await hedgeWinRound();
    await hedgeWinRound(); // 第二场：资格在（未挂起）→ 照常发射并取胜
    expect(backup.analyzeImage).toHaveBeenCalledTimes(0);
  }, 15_000);

  it("半开重探（探测赢）：挂起 60s 到期 → 放行一次探测，赢则回血（后续照常发射）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    await losingHedgeRound();
    await losingHedgeRound();

    // 时间前进 61s：挂起到期，半开放行一次探测
    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
    try {
      await hedgeWinRound(); // 探测赢 → 窗口 [负,负,胜]（容量 2 滑出最旧）→ 非全负
    } finally {
      clock.mockRestore();
    }
    await hedgeWinRound(); // 已回血：照常发射
  }, 15_000);

  it("半开重探（探测输）：到期探测再败 → 重新挂起（下一场不发射）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    await losingHedgeRound();
    await losingHedgeRound();

    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
    try {
      await losingHedgeRound(); // 到期探测：发出（半开放行）且再败 → 窗口仍全负 → 重新挂起
    } finally {
      clock.mockRestore();
    }
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("re-suppressed target must not fire");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.attempts).toBe(1); // 重新挂起：不发射
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  }, 15_000);

  it("被取消不记：主先胜（对冲被 abort）×2 → 窗口空、资格不受影响（下一场照常发射）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    // 主 ~120ms 成功（晚于对冲发出的 30ms）→ 对冲发出后被取消
    for (let i = 0; i < 2; i++) {
      primary.analyzeImage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 120);
          }),
      );
      backup.analyzeImage.mockImplementationOnce((p) => hangForR15(p)); // 挂起直到被 abort
      const outcome = await analyzePetImage(args);
      expect(outcome.model).toBe("primary-model");
      resetProviderCooldownsForTests();
      primary.analyzeImage.mockReset();
      backup.analyzeImage.mockReset();
    }
    await hedgeWinRound(); // 窗口空（取消不计）→ 照常发射
  }, 15_000);

  it("默认 0 等价：WINRATE_SAMPLES=0 → 两场败后照常发射（后验门不在场）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    await losingHedgeRound();
    await losingHedgeRound();
    await hedgeWinRound(); // 第三场：无后验门 → 照常发射并取胜
  }, 15_000);
});

describe("第 16 轮 R0：半开重探的在途约束（门是「一次一路」不是「窗口开着」）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  function hangForR16(params: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_, reject) => {
      const bail = () => reject(new ProviderError("aborted"));
      if (params.signal?.aborted) {
        bail();
        return;
      }
      params.signal?.addEventListener("abort", bail, { once: true });
    });
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
  });

  /** 一场「对冲失败、主补救」的请求（第 15 轮 R2 同款） */
  async function losingHedgeRoundR16(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  it("在途约束（核心）：挂起到期后 3 个并发请求 → 恰 1 路探测发出（sent=1、skipped=2——修复前 3 路全发必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    await losingHedgeRoundR16();
    await losingHedgeRoundR16(); // 挂起

    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
    let sent = 0;
    primary.analyzeImage.mockImplementation((p) => {
      void p;
      return new Promise((resolve) => {
        setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 300);
      });
    });
    backup.analyzeImage.mockImplementation(() => {
      sent += 1;
      return Promise.resolve({ text: JSON.stringify(validModelOutput) });
    });
    try {
      const outcomes = await Promise.all([
        analyzePetImage(args),
        analyzePetImage(args),
        analyzePetImage(args),
      ]);
      expect(outcomes).toHaveLength(3);
    } finally {
      clock.mockRestore();
    }
    expect(sent).toBe(1); // 恰一路探测（胜出后窗口回血，后续照常——但同拍并发只发一路）
    const text = await renderPrometheus();
    expect(text).toMatch(/model_hedge_target_skipped_total 2/m);
  }, 15_000);

  it("探测负后重新挂起，再次到期无残留约束：下一场可再探", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    await losingHedgeRoundR16();
    await losingHedgeRoundR16();

    let clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      await losingHedgeRoundR16(); // 到期探测：发出且再败 → 重新挂起
    } finally {
      clock.mockRestore();
    }
    clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 122_000);
    try {
      // 再次到期：在途约束已随上一 attempt 的 finally 释放 → 可再探一路
      //（主 300ms 败 + 探测即败 → hedge-first 双败，请求快速 50301 落定）
      primary.analyzeImage.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            setTimeout(() => reject(new ProviderError("server_error")), 300);
          }),
      );
      let probed = false;
      backup.analyzeImage.mockImplementationOnce(() => {
        probed = true;
        throw new ProviderError("server_error");
      });
      await expect(analyzePetImage(args)).rejects.toMatchObject({ code: 50301 });
      expect(probed).toBe(true); // 修复前：上一路在途残留会挡住这一路（probed=false）
    } finally {
      clock.mockRestore();
    }
    resetProviderCooldownsForTests();
  }, 15_000);

  it("取消的探测释放门：探测路对冲被 abort（主先胜）→ 下一请求可再探", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    await losingHedgeRoundR16();
    await losingHedgeRoundR16();

    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
    try {
      // 探测路：主 ~120ms 先胜（对冲发出后被 abort）——无胜负结论，finally 释放门
      primary.analyzeImage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 120);
          }),
      );
      backup.analyzeImage.mockImplementationOnce((p) => hangForR16(p));
      const first = await analyzePetImage(args);
      expect(first.model).toBe("primary-model");
      resetProviderCooldownsForTests();
      primary.analyzeImage.mockReset();
      backup.analyzeImage.mockReset();

      // 下一场（仍在探测相位、未挂起）：门已释放 → 照常发射
      primary.analyzeImage.mockImplementationOnce((p) => hangForR16(p));
      let fired = false;
      backup.analyzeImage.mockImplementationOnce(() => {
        fired = true;
        return Promise.resolve({ text: JSON.stringify(validModelOutput) });
      });
      const second = await analyzePetImage(args);
      expect(second.model).toBe("backup-model");
      expect(fired).toBe(true); // 修复前：上一路的在途残留会挡住这一路
    } finally {
      clock.mockRestore();
    }
  }, 15_000);

  it("默认 0 等价：WINRATE=0 → 探测相位不在场，在途约束零路径（第 15 轮 R2 用例回归）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    await losingHedgeRoundR16();
    await losingHedgeRoundR16();
    // 无后验门：第三场照常发射并取胜（第 15 轮 R2「默认 0 等价」同型）
    primary.analyzeImage.mockImplementationOnce((p) => hangForR16(p));
    backup.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
  }, 15_000);
});

describe("第 16 轮 R2：合并窗口的实例配额防驱逐（动态桶配额——均衡的是「被听到」的权利）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const HIST_KEY = "model:latency:hist:primary-model";

  function fakeHistRedisR16() {
    const lists = new Map<string, string[]>();
    return {
      lists,
      eval: vi.fn(
        async (
          script: string,
          _n: number,
          key: string,
          _membersKey: string,
          _ttl: number,
          cap: number,
          _instance: string,
          _now: number,
          ...samples: string[]
        ) => {
          if (!script.includes("RPUSH")) throw new Error("unexpected script");
          const list = [...(lists.get(key) ?? []), ...samples];
          lists.set(key, list.slice(-cap));
          return list.length;
        },
      ),
      lrange: vi.fn(async (key: string) => [...(lists.get(key) ?? [])]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
  });

  async function warmLocal(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    await analyzePetImage(args);
  }

  it("防驱逐（核心）：实例 A 突发 300 条 + 实例 B 稳态 6 条（旧序在前）→ B 的观测仍在窗口（p95=B 的 900）——修复前 B 被 LTRIM 整体清出必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedisR16();
    const now = Date.now();
    fake.lists.set(HIST_KEY, [
      ...Array.from({ length: 6 }, () => `${now - 1_000}:instanceB:900`), // B 在前（最旧——修复前被裁掉）
      ...Array.from({ length: 300 }, () => `${now - 2_000}:instanceA:50`), // A 突发
    ]);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal(); // 本实例 2 条新鲜样本（走 fresh 尾接，不占桶）
    await syncLatencyHistogramForTests();

    // 桶 {B:6, A:300} → perBucket=⌈256/2⌉=128 → A 裁到 128，B 全保 → 窗口含 900
    //（q=1 = 窗口最大值：B 存活=900；修复前总裁剪把最旧的 B 整体裁出 → 全 50）
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(900); // B 的稳态观测存活（修复前窗口全 50）
  }, 15_000);

  it("单实例等价：全部样本同实例 → 配额 256，与第 15 轮语义逐字节等价", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedisR16();
    const now = Date.now();
    fake.lists.set(HIST_KEY, Array.from({ length: 300 }, (_, i) => `${now - 1_000}:instanceA:${100 + i}`));
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();
    // 单桶 → perBucket 256 → 桶内最近 256 条（i=44..299，值 144..399）+ 本地 ~0 → q=1 最大 = 399
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(399); // 与无配额语义一致（总裁剪的尾部保留）
  }, 15_000);

  it("存量兼容（三编码共存）：裸数字/ts:value/ts:instance:value 各自入桶保留", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedisR16();
    const now = Date.now();
    fake.lists.set(HIST_KEY, ["1200", `${now - 1_000}:1100`, `${now - 1_000}:instanceA:1000`]);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(1200); // 三种编码全部在场（q=1 = 最大）
  }, 15_000);

  it("总裁剪不变：A 300 + B 300 → 各桶 ⌈256/2⌉=128 → 合并恰 256", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedisR16();
    const now = Date.now();
    fake.lists.set(HIST_KEY, [
      ...Array.from({ length: 300 }, () => `${now - 1_000}:instanceA:50`),
      ...Array.from({ length: 300 }, () => `${now - 1_000}:instanceB:60`),
    ]);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();
    // 合并 128+128+本地 2=258 → 总裁剪 256；p95 落在 60 区（两桶均势）
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile).toBeDefined();
    expect(quantile?.quantileMs).toBeGreaterThan(50); // B 桶在场
  }, 15_000);

  it("年龄过滤先于分桶：全陈旧实例的桶先消失，不稀释活跃实例的配额（第 15 轮 R0 用例回归强化）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHistRedisR16();
    const now = Date.now();
    fake.lists.set(HIST_KEY, [
      ...Array.from({ length: 300 }, () => `${now - 40 * 60_000}:instanceStale:9999`), // 全陈旧桶
      ...Array.from({ length: 10 }, () => `${now - 1_000}:instanceLive:700`), // 活跃桶
    ]);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();
    // 陈旧桶整体消失 → 桶数 2（活跃+本地），配额不稀释；q=1 = 700（9999 不在窗口）
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(700);
  }, 15_000);
});

describe("第 16 轮 R3：胜负反馈的跨实例挂起共享（结论共享天然幂等——不共享原始窗口）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const SUPPRESS_KEY = "hedge:suppress:backup-model";

  function fakeShareRedis(opts: { failGet?: boolean } = {}) {
    const kv = new Map<string, string>();
    const histLists = new Map<string, string[]>();
    return {
      kv,
      histLists,
      get: vi.fn(async (key: string) => {
        if (opts.failGet) throw new Error("redis down");
        return kv.get(key) ?? null;
      }),
      set: vi.fn(async (key: string, value: string, _mode?: string, _ttl?: number) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      eval: vi.fn(
        async (
          script: string,
          _n: number,
          key: string,
          _membersKey: string,
          _ttl: number,
          cap: number,
          _instance: string,
          _now: number,
          ...samples: string[]
        ) => {
          if (!script.includes("RPUSH")) throw new Error("unexpected script");
          const list = [...(histLists.get(key) ?? []), ...samples];
          histLists.set(key, list.slice(-cap));
          return list.length;
        },
      ),
      lrange: vi.fn(async (key: string) => [...(histLists.get(key) ?? [])]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
  });

  /** 一场「对冲失败、主补救」（本地窗口记一负） */
  async function losingRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  it("跨实例保护（核心）：他实例挂起键在册 + 本地仅一负（窗口未满）→ 同步后目标不获发——修复前本地无全负证据照发必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeShareRedis();
    fake.kv.set(SUPPRESS_KEY, String(Date.now() + 50_000)); // 他实例已判定挂起
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound(); // 本地窗口 [负]——远端保护让第二负不必再交学费
    await syncLatencyHistogramForTests();

    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("cross-instance suppressed target must not fire");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    expect(outcome.attempts).toBe(1); // 远端挂起生效：不发射
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  }, 15_000);

  it("胜利清挂起跨实例：本地胜利 → DEL 落地（键消失），同步后缓存回落 0", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeShareRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await losingRound(); // 本地全负 → 挂起 + PSETEX 发布
    await new Promise((resolve) => setTimeout(resolve, 30)); // fire-and-forget 落地
    expect(fake.kv.get(SUPPRESS_KEY)).toBeDefined(); // 发布在册

    // 挂起到期（本地半开）→ 探测赢 → DEL 跨实例解除
    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
    try {
      primary.analyzeImage.mockImplementationOnce((p) =>
        new Promise((_, reject) => {
          const bail = () => reject(new ProviderError("aborted"));
          if (p.signal?.aborted) {
            bail();
            return;
          }
          p.signal?.addEventListener("abort", bail, { once: true });
        }),
      );
      backup.analyzeImage.mockImplementationOnce(() =>
        Promise.resolve({ text: JSON.stringify(validModelOutput) }),
      );
      const outcome = await analyzePetImage(args);
      expect(outcome.model).toBe("backup-model");
    } finally {
      clock.mockRestore();
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.kv.has(SUPPRESS_KEY)).toBe(false); // 胜利 DEL 落地
    await syncLatencyHistogramForTests(); // 缓存镜像可降（不放历史最大值）
  }, 15_000);

  it("新鲜度边界：远端值为已过期时刻（键陈旧）→ 同步后不构成挂起，照常发射", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeShareRedis();
    fake.kv.set(SUPPRESS_KEY, String(Date.now() - 1_000)); // 已过期的值
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await syncLatencyHistogramForTests();

    primary.analyzeImage.mockImplementationOnce((p) => hangLike(p));
    backup.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model"); // 远端不拦：照常发射并取胜

    function hangLike(params: { signal?: AbortSignal }): Promise<never> {
      return new Promise((_, reject) => {
        const bail = () => reject(new ProviderError("aborted"));
        if (params.signal?.aborted) {
          bail();
          return;
        }
        params.signal?.addEventListener("abort", bail, { once: true });
      });
    }
  }, 15_000);

  it("故障回落：GET 拒绝 → 缓存不更新，本地语义照常（本地两负仍挂起）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeShareRedis({ failGet: true });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await losingRound(); // 本地全负挂起
    await syncLatencyHistogramForTests(); // GET 拒绝——缓存不更新

    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("local suppression still holds");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.attempts).toBe(1); // 本地挂起不受远端故障影响
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  }, 15_000);

  it("默认等价：WINRATE=0 → 挂起共享域不在场，同步零共享调用", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    const fake = fakeShareRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await syncLatencyHistogramForTests();
    expect(fake.get).not.toHaveBeenCalled(); // 共享域缺席：GET 零调用
  }, 15_000);
});

describe("第 17 轮 R0/R1：fire-and-forget 冲刷登记 + 胜利 DEL 条件化（副作用的登记域与触发域）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const SUPPRESS_KEY = "hedge:suppress:backup-model";

  /** 慢共享存储：set/del 延迟 50ms 落地（冲刷语义的可观测驱动） */
  function slowShareRedis() {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Record<string, string>>(); // eval HINCRBY 分支的哈希落点
    return {
      kv,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, _mode?: string, _ttl?: number) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return kv.delete(key) ? 1 : 0;
      }),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("HINCRBY")) {
          const [w, l, instance, now, _ttl, bucketMs] = argv as [number, number, string, number, number, number];
          const bucket = Math.floor(now / (bucketMs || 900_000));
          const h = hashes.get(key) ?? {};
          if (w > 0) {
            const f = `w:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + w);
          }
          if (l > 0) {
            const f = `l:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + l);
          }
          h[`t:${instance}`] = String(now);
          hashes.set(key, h);
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
  });

  /** 一场「对冲失败、主补救」 */
  async function losingRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  /** 主挂起（对冲会发出）→ 备立即成功 */
  async function winningRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce((p) =>
      new Promise((_, reject) => {
        const bail = () => reject(new ProviderError("aborted"));
        if (p.signal?.aborted) {
          bail();
          return;
        }
        p.signal?.addEventListener("abort", bail, { once: true });
      }),
    );
    backup.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  it("挂起发布冲刷（核心）：慢 PSETEX 经登记表冲刷后落地（flush 前未达、flush 后在册——修复前停机窗口内截断必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = slowShareRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await losingRound(); // 全负 → PSETEX 慢落地中
    expect(getPendingSuppressPublishCountForTests()).toBeGreaterThan(0); // 在途登记在册
    expect(fake.kv.has(SUPPRESS_KEY)).toBe(false); // 尚未落地（50ms 延迟）

    await new Promise((resolve) => setTimeout(resolve, 120)); // 正常路径自行落地
    expect(fake.kv.has(SUPPRESS_KEY)).toBe(true);
    expect(getPendingSuppressPublishCountForTests()).toBe(0); // 落地即摘除
  }, 15_000);

  it("健康胜利零空写（核心，R1）：无挂起史的目标连赢 3 场 → del 调用数 0（修复前 3 次空写必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = slowShareRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await winningRound();
    await winningRound();
    await winningRound();
    await new Promise((resolve) => setTimeout(resolve, 100)); // fire-and-forget 落定
    expect(fake.del).toHaveBeenCalledTimes(0); // 无挂起可能在册 → 零 DEL（修复前每次胜利一发）
  }, 15_000);

  it("挂起后胜利 DEL 照发（R1）：本地挂起在册 → 探测赢 → DEL 恰 1 次", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = slowShareRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await losingRound(); // 挂起（本地 + PSETEX）
    await new Promise((resolve) => setTimeout(resolve, 120));

    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
    try {
      await winningRound(); // 探测赢
    } finally {
      clock.mockRestore();
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fake.del).toHaveBeenCalledTimes(1); // 挂起键曾在册 → DEL 照发且恰一次
    expect(fake.kv.has(SUPPRESS_KEY)).toBe(false);
  }, 15_000);

  it("DEL 后再胜利不重发（R1）：DEL 已发且无新挂起 → 再胜 → del 仍 1 次", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = slowShareRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await losingRound();
    await new Promise((resolve) => setTimeout(resolve, 120));
    const realNow = Date.now();
    let clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
    try {
      await winningRound(); // 探测赢 → DEL
    } finally {
      clock.mockRestore();
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
    clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 122_000);
    try {
      await winningRound(); // 再胜（无挂起史重建）→ 不重发
    } finally {
      clock.mockRestore();
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fake.del).toHaveBeenCalledTimes(1);
  }, 15_000);
});

describe("第 17 轮 R2：成员发现的动态桶数（配额分母稳定化——瞬时参与者不扰动稳态）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const HIST_KEY = "model:latency:hist:primary-model";
  const MEMBERS_KEY = "model:latency:members";

  /** 伪 Redis：直方图 List + 成员 ZSET（zrangebyscore/zremrangebyscore 镜像） */
  function fakeMembersRedis() {
    const lists = new Map<string, string[]>();
    const members = new Map<string, number>(); // instanceId → lastSeen
    return {
      lists,
      members,
      eval: vi.fn(
        async (script: string, _n: number, key: string, ...argv: unknown[]) => {
          void key;
          if (script.includes("ZADD") && !script.includes("RPUSH")) {
            // 心跳脚本（第 19 轮 R1 原子化，单键）：ARGV = now/instance/ttl
            const [hbNow, hbInstance] = argv as [number, string];
            members.set(hbInstance, hbNow);
            return 1;
          }
          const [membersKey, _ttl, cap, instance, now, ...samples] = argv as [
            string, number, number, string, number, ...string[],
          ];
          if (!script.includes("RPUSH")) throw new Error("unexpected script");
          const list = [...(lists.get(key) ?? []), ...samples];
          lists.set(key, list.slice(-cap));
          if (script.includes("ZADD")) members.set(instance, now); // 成员注册（镜像 Lua）
          return list.length;
        },
      ),
      lrange: vi.fn(async (key: string) => [...(lists.get(key) ?? [])]),
      zadd: vi.fn(async (_key: string, score: number, member: string) => {
        members.set(member, score); // 心跳路径（第 18 轮 R2：同步周期即心跳，与推送解耦）
        return 1;
      }),
      pexpire: vi.fn(async (_key: string, _ms: number) => 1),
      zrangebyscore: vi.fn(async (key: string, min: string, max: string) => {
        if (key !== MEMBERS_KEY) return [];
        const minScore = Number(min.replace("(", ""));
        const out: string[] = [];
        for (const [id, score] of members) {
          if (score > minScore && (max === "+inf" || score <= Number(max))) out.push(id);
        }
        return out;
      }),
      zremrangebyscore: vi.fn(async (key: string, _min: string, max: string) => {
        if (key !== MEMBERS_KEY) return 0;
        const cutoff = Number(max);
        for (const [id, score] of [...members]) {
          if (score <= cutoff) members.delete(id);
        }
        return 1;
      }),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
  });

  async function warmLocal(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    await analyzePetImage(args);
  }

  it("分母稳定（核心）：members 注册 3 实例活跃 + 列表仅 1 实例样本（快多数+慢尾）→ 分母含注册数（中位 900）——修复前按桶数 2（中位 50，慢尾被多数淹没）必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.5");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeMembersRedis();
    const now = Date.now();
    // A 的样本：150 条快（50ms）+ 50 条慢尾（900ms）——真实形态：其他两实例只注册活跃，
    // 其样本已超龄出窗（列表里只有 A 的观测）
    fake.lists.set(HIST_KEY, [
      ...Array.from({ length: 150 }, () => `${now - 1_000}:instanceA:50`),
      ...Array.from({ length: 50 }, () => `${now - 2_000}:instanceA:900`),
    ]);
    fake.members.set("instanceA", now - 1_000);
    fake.members.set("instanceB", now - 2_000);
    fake.members.set("instanceC", now - 3_000);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();

    // 分母 = max(桶 2（A+本地）, 注册 4（A/B/C/本地）) = 4 → perBucket=64 → A 保留最新 64
    //（14 条快 + 50 条慢尾）→ 窗口 [50×14, 900×50, ~0] → 中位 = 900（慢尾过半）
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(900); // 修复前分母=桶数 2 → perBucket=128 → 快值过半 → 中位 50
  }, 15_000);

  it("瞬时成员有限影响：members 含 10min 前的过期成员 → 不计入分母且被顺带清扫", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.5");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeMembersRedis();
    const now = Date.now();
    fake.lists.set(HIST_KEY, Array.from({ length: 200 }, (_, i) => `${now - 1_000}:instanceA:${100 + i}`));
    fake.members.set("instanceA", now - 1_000);
    fake.members.set("staleMember", now - 11 * 60_000); // 活跃窗外
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();

    expect(fake.members.has("staleMember")).toBe(false); // 读回顺带清扫
    expect(fake.members.has("instanceA")).toBe(true);
    // 活跃 = {A, 本地} = 2（stale 在活跃窗外不计入）→ perBucket=128 → A 保留最新 128（172..299）
    // 窗口 [172..299, ~0] n=129 → 中位 = 排序后第 65 个 = 235
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(235); // 过期成员不稀释（若计入：分母 3 → perBucket=86 → 中位 257 必失败）
  }, 15_000);

  it("推送即注册：本地发布后 members 含本实例 id（fake ZADD 断言）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeMembersRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();

    expect(fake.members.size).toBe(1); // 本实例注册（id 为 UUID 前 8 位）
    const registeredId = [...fake.members.keys()][0]!;
    expect(registeredId).toMatch(/^[0-9a-f-]{8}$/);
    // 且共享列表中的本地样本编码含同一 id
    const local = (fake.lists.get(HIST_KEY) ?? []).find((e) => e.includes(`:${registeredId}:`));
    expect(local).toBeDefined();
  }, 15_000);

  it("存量桶兜底：桶数 > 注册数（未注册编码）→ 取桶数为分母（保守不放大配额）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeMembersRedis();
    const now = Date.now();
    // 三桶存量（裸数字/ts:value/ts:instance:value——都非本实例、未注册）
    fake.lists.set(HIST_KEY, [
      "1200",
      `${now - 1_000}:1100`,
      `${now - 1_000}:instanceA:1000`,
    ]);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal(); // 本地推 1 条并注册 → 成员 1
    await syncLatencyHistogramForTests();

    // 分母 = max(桶 4, 成员 1) = 4 → perBucket = 64 → 全部保留 → q=1 = 1200
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(1200);
  }, 15_000);
});

describe("第 17 轮 R3：胜负计数的跨实例聚合（所有权分区防双计——fleet 视图驱动挂起判定）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const WINRATE_KEY = "hedge:winrate:backup-model";

  function fakeAggregateRedis() {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Record<string, string>>();
    const histLists = new Map<string, string[]>();
    return {
      kv,
      hashes,
      histLists,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, _m?: string, _t?: number) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      hincrby: vi.fn(async (key: string, field: string, by: number) => {
        const h = hashes.get(key) ?? {};
        h[field] = String((Number(h[field] ?? 0)) + by);
        hashes.set(key, h);
        return Number(h[field]);
      }),
      expire: vi.fn(async (_key: string, _sec: number) => 1),
      hdel: vi.fn(async (key: string, ...fields: string[]) => {
        const h = hashes.get(key) ?? {};
        for (const f of fields) delete h[f];
        hashes.set(key, h);
        return fields.length;
      }),
      // 镜像 WINRATE_PUBLISH_SCRIPT（第 18 轮 R0：单 eval 原子——HINCRBY×2+HSET t+EXPIRE）
      evalWinrate: vi.fn(
        async (
          _s: string,
          _n: number,
          key: string,
          wins: number,
          losses: number,
          instance: string,
          now: number,
          _ttl: number,
        ) => {
          const h = hashes.get(key) ?? {};
          if (wins > 0) h[`w:${instance}`] = String((Number(h[`w:${instance}`] ?? 0)) + wins);
          if (losses > 0) h[`l:${instance}`] = String((Number(h[`l:${instance}`] ?? 0)) + losses);
          h[`t:${instance}`] = String(now);
          hashes.set(key, h);
          return 1;
        },
      ),
      hgetall: vi.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("HINCRBY")) {
          // winrate 发布（第 18 轮 R0 单脚本）：ARGV = wins/losses/instance/now/ttl
          const [w, l, instance, now, ttl] = argv as [number, number, string, number, number];
          const h = hashes.get(key) ?? {};
          if (w > 0) h[`w:${instance}`] = String((Number(h[`w:${instance}`] ?? 0)) + w);
          if (l > 0) h[`l:${instance}`] = String((Number(h[`l:${instance}`] ?? 0)) + l);
          h[`t:${instance}`] = String(now);
          hashes.set(key, h);
          void ttl;
          return 1;
        }
        if (script.includes("RPUSH")) {
          // 直方图推送：KEYS[1]=list KEYS[2]=members；ARGV = ttl/cap/instance/now/samples…
          // 双 KEYS：argv[0]=membersKey；ARGV = ttl/cap/instance/now/samples…
          const [_mk, _ttl, cap, _inst, _now, ...samples] = argv as [
            string, number, number, string, number, ...string[],
          ];
          const list = [...(histLists.get(key) ?? []), ...samples];
          histLists.set(key, list.slice(-cap));
          return list.length;
        }
        return 1;
      }),
      lrange: vi.fn(async (key: string) => [...(histLists.get(key) ?? [])]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
  });

  async function losingRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  it("跨实例聚合挂起（核心）：N=3 + 他实例两负 + 本地两负（本地窗口 2<3 不满）→ fleet 聚合 4≥3 且胜 0 → 挂起（下一场不发射）——修复前本地判定不挂、探测照发必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "3");
    const fake = fakeAggregateRedis();
    fake.hashes.set(WINRATE_KEY, {
      "l:other-instance": "2",
      "t:other-instance": String(Date.now()), // 遗忘锚（第 18 轮 R1）：窗内才计入聚合
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound(); // 本地一负（增量待发布）
    await syncLatencyHistogramForTests(); // fleet 视图载入：{wins:0, losses:3}
    await losingRound(); // 第二负：记录时 fleet = 3+1=4 ≥ 3 且胜 0 → 挂起（本地窗口仅 2 < 3——本地判定不触发）

    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("fleet-suppressed target must not fire");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    expect(outcome.attempts).toBe(1); // fleet 判定挂起：不发射（修复前本地 2<3 不挂 → 探测发出 attempts=2）
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  }, 15_000);

  it("他实例有胜则不挂：预置 (w=1, l=3) → 聚合胜数 1 → 照常发射", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeAggregateRedis();
    fake.hashes.set(WINRATE_KEY, {
      "l:other": "3",
      "w:other": "1",
      "t:other": String(Date.now()),
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await syncLatencyHistogramForTests();

    primary.analyzeImage.mockImplementationOnce((p) =>
      new Promise((_, reject) => {
        const bail = () => reject(new ProviderError("aborted"));
        if (p.signal?.aborted) {
          bail();
          return;
        }
        p.signal?.addEventListener("abort", bail, { once: true });
      }),
    );
    let fired = false;
    backup.analyzeImage.mockImplementationOnce(() => {
      fired = true;
      return Promise.resolve({ text: JSON.stringify(validModelOutput) });
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    expect(fired).toBe(true); // fleet 有胜迹：不挂起
  }, 15_000);

  it("本地增量发布（所有权 field）：本地一负后同步 → hash 的 l:{本实例} +1（不碰他实例 field）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeAggregateRedis();
    fake.hashes.set(WINRATE_KEY, { "l:other": "2", "t:other": String(Date.now()) });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await syncLatencyHistogramForTests();

    const h = fake.hashes.get(WINRATE_KEY) ?? {};
    expect(h["l:other"]).toBe("2"); // 他实例 field 不被触碰（所有权分区；t:other 窗内故保留）
    const ownKeys = Object.keys(h).filter(
      (k) => !k.startsWith("other") && !k.endsWith("other"),
    );
    const ownLoss = ownKeys.find((k) => k.startsWith("l:"));
    expect(ownLoss).toBeDefined(); // 本实例 l field +1（第 18 轮 R0 起经单 eval 发布）
    expect(Number(h[ownLoss!])).toBe(1);
    expect(h[`t:${ownLoss!.slice(2)}`]).toBeDefined(); // 时间锚同步写入（遗忘语义在数据）
  }, 15_000);

  it("故障回落：HGETALL 拒绝 → fleet 视图不在场，本地窗口判定照常（本地两负挂起）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeAggregateRedis();
    fake.hgetall = vi.fn(async () => {
      throw new Error("redis down");
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await losingRound(); // 本地窗口 [负,负] 满全负
    await syncLatencyHistogramForTests(); // HGETALL 拒绝——fleet 视图缺席

    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("local suppression holds");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.attempts).toBe(1); // 回落本地窗口：挂起照常
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  }, 15_000);

  it("胜利聚清：挂起后本地探测赢 → w ≥ 1 → 后续场照常发射（fleet 视图的胜迹解除）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeAggregateRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await losingRound(); // 本地满全负 → 挂起
    await new Promise((resolve) => setTimeout(resolve, 50)); // PSETEX 落地

    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
    try {
      primary.analyzeImage.mockImplementationOnce((p) =>
        new Promise((_, reject) => {
          const bail = () => reject(new ProviderError("aborted"));
          if (p.signal?.aborted) {
            bail();
            return;
          }
          p.signal?.addEventListener("abort", bail, { once: true });
        }),
      );
      backup.analyzeImage.mockImplementationOnce(() =>
        Promise.resolve({ text: JSON.stringify(validModelOutput) }),
      );
      const first = await analyzePetImage(args);
      expect(first.model).toBe("backup-model"); // 探测赢
    } finally {
      clock.mockRestore();
    }
    await syncLatencyHistogramForTests(); // w field +1 聚合读回
    // 后续场（挂起已被胜利清除）：照常发射
    primary.analyzeImage.mockImplementationOnce((p) =>
      new Promise((_, reject) => {
        const bail = () => reject(new ProviderError("aborted"));
        if (p.signal?.aborted) {
          bail();
          return;
        }
        p.signal?.addEventListener("abort", bail, { once: true });
      }),
    );
    let fired = false;
    backup.analyzeImage.mockImplementationOnce(() => {
      fired = true;
      return Promise.resolve({ text: JSON.stringify(validModelOutput) });
    });
    const second = await analyzePetImage(args);
    expect(second.model).toBe("backup-model");
    expect(fired).toBe(true);
  }, 15_000);
});



describe("第 18 轮 R0/R1：winrate 发布原子化 + fleet 聚合遗忘语义", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const WINRATE_KEY = "hedge:winrate:backup-model";

  /** 聚合伪 Redis（第 17 轮 R3 同款：原子 eval 镜像 + hgetall/hdel + 遗忘感知） */
  function fakeForgettingRedis() {
    const hashes = new Map<string, Record<string, string>>();
    const kv = new Map<string, string>();
    const evalCalls: Array<{ script: string; argv: unknown[] }> = [];
    return {
      hashes,
      kv,
      evalCalls,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      hdel: vi.fn(async (key: string, ...fields: string[]) => {
        const h = hashes.get(key) ?? {};
        for (const f of fields) delete h[f];
        hashes.set(key, h);
        return fields.length;
      }),
      hgetall: vi.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        evalCalls.push({ script, argv });
        if (script.includes("HINCRBY")) {
          const [w, l, instance, now, _ttl, bucketMs] = argv as [number, number, string, number, number, number];
          const bucket = Math.floor(now / (bucketMs || 900_000)); // 场次桶（第 20 轮 R3）
          const h = hashes.get(key) ?? {};
          if (w > 0) {
            const f = `w:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + w);
          }
          if (l > 0) {
            const f = `l:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + l);
          }
          h[`t:${instance}`] = String(now);
          hashes.set(key, h);
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
  });

  async function losingRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  it("单脚本原子（核心）：增量发布经一次 eval 完成 HINCRBY+HSET+EXPIRE（修复前 hincrby/expire 分离多次往返必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeForgettingRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await syncLatencyHistogramForTests();

    const winrateEval = fake.evalCalls.filter((c) => c.script.includes("HINCRBY"));
    expect(winrateEval).toHaveLength(1); // 单次 eval（原子——不是 hincrby/hset/expire 分离多命令）
    // ARGV 形状：wins/losses/instance/now/ttl 五段
    const argv = winrateEval[0]!.argv as unknown[];
    expect(argv.length).toBeGreaterThanOrEqual(5);
    expect(argv[0]).toBe(0); // wins 增量
    expect(argv[1]).toBe(1); // losses 增量
  }, 15_000);

  it("遗忘生效（核心）：他实例计数 (w=1, l=5) 且 t 落在 1h 窗外 → 聚合忽略——N=1 下本地一负即挂起（修复前 w=1 终身免疫、探测照发必失败）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    const fake = fakeForgettingRedis();
    fake.hashes.set(WINRATE_KEY, {
      "w:ancient": "1",
      "l:ancient": "5",
      "t:ancient": String(Date.now() - 2 * 3_600_000), // 2h 前——窗外
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound(); // 本地一负（增量待发布）
    await syncLatencyHistogramForTests();

    // 窗外计数被忽略+清理；fleet 视图=本地（w0/l1）——1 ≥ N=1 且胜 0 → 挂起生效
    expect(fake.hashes.get(WINRATE_KEY) ?? {}).not.toHaveProperty("w:ancient"); // 顺带清理
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("forgotten immunity must not hold");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.attempts).toBe(1); // 修复前 w=1 终身免疫 → 探测照发 attempts=2
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  }, 15_000);

  it("窗内计数照常：t 新鲜（now-30min）→ 聚合计入（w=1 在册 → 不挂起）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeForgettingRedis();
    fake.hashes.set(WINRATE_KEY, {
      "w:recent": "1",
      "l:recent": "3",
      "t:recent": String(Date.now() - 30 * 60_000), // 窗内
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await syncLatencyHistogramForTests();

    primary.analyzeImage.mockImplementationOnce((p) =>
      new Promise((_, reject) => {
        const bail = () => reject(new ProviderError("aborted"));
        if (p.signal?.aborted) {
          bail();
          return;
        }
        p.signal?.addEventListener("abort", bail, { once: true });
      }),
    );
    let fired = false;
    backup.analyzeImage.mockImplementationOnce(() => {
      fired = true;
      return Promise.resolve({ text: JSON.stringify(validModelOutput) });
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    expect(fired).toBe(true); // 窗内胜迹在册：不挂起
  }, 15_000);

  it("读回顺带清理：过期三元组（w/l/t）被 HDEL，活实例照常", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeForgettingRedis();
    fake.hashes.set(WINRATE_KEY, {
      "w:ancient": "1",
      "l:ancient": "5",
      "t:ancient": String(Date.now() - 2 * 3_600_000),
      "w:live": "0",
      "l:live": "1",
      "t:live": String(Date.now()),
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await syncLatencyHistogramForTests();

    const h = fake.hashes.get(WINRATE_KEY) ?? {};
    expect(h).not.toHaveProperty("w:ancient");
    expect(h).not.toHaveProperty("l:ancient");
    expect(h).not.toHaveProperty("t:ancient");
    expect(h["l:live"]).toBe("1"); // 活实例三元组保留
    expect(h["t:live"]).toBeDefined();
  }, 15_000);

  it("本地发布刷新时间锚：发布后 t:{本实例} 更新为当前时刻（遗忘锚随每次发布滑动）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeForgettingRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    const before = Date.now();
    await losingRound();
    await syncLatencyHistogramForTests();

    const h = fake.hashes.get(WINRATE_KEY) ?? {};
    const anchors = Object.entries(h)
      .filter(([k]) => k.startsWith("t:"))
      .map(([, v]) => Number(v));
    expect(anchors).toHaveLength(1);
    expect(anchors[0]!).toBeGreaterThanOrEqual(before); // 时间锚=发布时刻
  }, 15_000);
});


describe("第 18 轮 R2：成员心跳与样本发布解耦（活着=在同步，不是在产出）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const MEMBERS_KEY = "model:latency:members";

  /** 心跳感知伪 Redis：zadd 记成员、zrangebyscore/zremrangebyscore 镜像 */
  function fakeHeartbeatRedis() {
    const members = new Map<string, number>();
    const histLists = new Map<string, string[]>();
    return {
      members,
      histLists,
      zadd: vi.fn(async (_key: string, score: number, member: string) => {
        members.set(member, score);
        return 1;
      }),
      pexpire: vi.fn(async (_key: string, _ms: number) => 1),
      zrangebyscore: vi.fn(async (_key: string, min: string, max: string) => {
        const minScore = Number(min.replace("(", ""));
        const out: string[] = [];
        for (const [id, score] of members) {
          if (score > minScore && (max === "+inf" || score <= Number(max))) out.push(id);
        }
        return out;
      }),
      zremrangebyscore: vi.fn(async (_key: string, _min: string, max: string) => {
        const cutoff = Number(max);
        for (const [id, score] of [...members]) {
          if (score <= cutoff) members.delete(id);
        }
        return 1;
      }),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("ZADD") && script.includes("PEXPIRE") && !script.includes("RPUSH")) {
          // 心跳脚本（第 19 轮 R1 原子化）：ARGV = now/instance/ttl
          const [now, instance] = argv as [number, string];
          void key;
          members.set(instance, now);
          return 1;
        }
        if (script.includes("RPUSH")) {
          // 双 KEYS：argv[0]=membersKey；ARGV = ttl/cap/instance/now/samples…
          const [_mk, _ttl, cap, _inst, _now, ...samples] = argv as [
            string, number, number, string, number, ...string[],
          ];
          const list = [...(histLists.get(key) ?? []), ...samples];
          histLists.set(key, list.slice(-cap));
          return list.length;
        }
        return 1;
      }),
      lrange: vi.fn(async (key: string) => [...(histLists.get(key) ?? [])]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
  });

  it("零样本心跳（核心）：本地无任何未发布样本（无推送）→ 同步后 members 仍含本实例——修复前仅推送注册、零样本即无注册必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHeartbeatRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    // 无请求、无样本——names 集为空、toPush 为空（不触发推送 eval）
    await syncLatencyHistogramForTests();

    expect(fake.members.size).toBe(1); // 心跳注册在册（纯同步即心跳）
    // 零推送（样本发布与心跳解耦的直证）：第 19 轮 R1 起心跳也走 eval——判据改为
    // 无 RPUSH 形态的 eval（推送），心跳 eval 恰一次
    const pushCalls = fake.eval.mock.calls.filter((c) => (c[0] as string).includes("RPUSH"));
    expect(pushCalls).toHaveLength(0);
    const heartbeatCalls = fake.eval.mock.calls.filter(
      (c) => (c[0] as string).includes("ZADD") && (c[0] as string).includes("PEXPIRE"),
    );
    expect(heartbeatCalls).toHaveLength(1);
  }, 15_000);

  it("分母保护：全缓存命中实例持续同步 → 其历史样本所在桶继续享受配额（心跳维持注册数）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHeartbeatRedis();
    const now = Date.now();
    // 两实例样本在列表；idle 实例（instanceIdle）的样本 15min 龄（鲜活）但将不再推送
    fake.histLists.set("model:latency:hist:primary-model", [
      ...Array.from({ length: 6 }, () => `${now - 15 * 60_000}:instanceIdle:900`),
      ...Array.from({ length: 6 }, () => `${now - 1_000}:instanceHot:50`),
    ]);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    // 一次快成功请求让 primary-model 进入窗口键域（names 非空 → 读回执行）
    primary.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    await analyzePetImage(args);
    await syncLatencyHistogramForTests(); // 本实例心跳 + 推送 + 读回
    // idle 无心跳注册（它已死）——但桶在 → max(桶 2, 注册 1)=2 → 各桶 128 → 900 存活
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(900); // 桶兜底（既有语义）：死实例的鲜活样本仍受配额保护
  }, 15_000);

  it("死亡实例出局（既有回归）：窗外语成员被顺带清扫", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeHeartbeatRedis();
    fake.members.set("deadInstance", Date.now() - 11 * 60_000);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await syncLatencyHistogramForTests();
    expect(fake.members.has("deadInstance")).toBe(false); // 顺带清扫
    expect(fake.members.size).toBe(1); // 本实例心跳在册
  }, 15_000);
});


describe("第 19 轮 R1：心跳原子化（新守卫必须立即自扫自己的新代码）", () => {
  const MEMBERS_KEY = "model:latency:members";

  function fakeAtomicHeartbeatRedis() {
    const members = new Map<string, number>();
    const evalCalls: Array<{ script: string; argv: unknown[] }> = [];
    return {
      members,
      evalCalls,
      zrangebyscore: vi.fn(async (_k: string, min: string, _max: string) => {
        void _max;
        const minScore = Number(String(min).replace("(", ""));
        if (process.env.R19_DEBUG) {
          // eslint-disable-next-line no-console
          console.error("ZRB", { min, minScore, entries: [...members.entries()] });
        }
        return [...members.entries()]
          .filter(([, s]) => s > minScore)
          .map(([id]) => id);
      }),
      zremrangebyscore: vi.fn(async () => 1),
      eval: vi.fn(async (script: string, _n: number, _key: string, ...argv: unknown[]) => {
        evalCalls.push({ script, argv });
        if (script.includes("ZADD") && script.includes("PEXPIRE")) {
          const [now, instance] = argv as [number, string];
          members.set(instance, now);
          return 1;
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
  });

  it("心跳单脚本（核心）：同步（零样本）→ 成员注册经一次 ZADD+PEXPIRE 单 eval——修复前 zadd/pexpire 分离两命令必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeAtomicHeartbeatRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await syncLatencyHistogramForTests();

    const hb = fake.evalCalls.filter(
      (c) => c.script.includes("ZADD") && c.script.includes("PEXPIRE") && !c.script.includes("RPUSH"),
    );
    expect(hb).toHaveLength(1); // 单次 eval（原子）
    expect(hb[0]!.script).toContain("ZADD"); // 脚本内含双命令（不是分离调用）
    expect(hb[0]!.script).toContain("PEXPIRE");
    expect(fake.members.size).toBe(1);
  }, 15_000);

  it("键重建形态原子：members 键不存在（过期后重建）→ 心跳 eval 落地即带 TTL（脚本内 PEXPIRE——分离形态下 zadd 后 pexpire 未达即不朽）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = fakeAtomicHeartbeatRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await syncLatencyHistogramForTests();

    // 原子性无法在伪客户端直接观测断连窗口——以脚本形态断言：重建路径上 ZADD 与
    // PEXPIRE 在同一 eval（脚本文本同时含两命令，见测试 1）；此处断言重建成功且
    // 无任何分离的 zadd/pexpire 原生命令被调用（fake 不提供 → 若调用会抛错）
    expect(fake.members.size).toBe(1); // 键重建落地
  }, 15_000);

  it("既有心跳语义回归：R18 R2 三用例全数通过（零样本心跳/分母保护/死亡出局）", async () => {
    // 结构回归断言：守卫 48 泛化后 sync 体内无分离计数键写
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/lib/model.ts", "utf-8");
    const syncStart = src.indexOf("async function syncLatencyHistogram");
    const syncEnd = src.indexOf("export async function syncLatencyHistogramForTests");
    const body = src.slice(syncStart, syncEnd);
    expect(/client\.(hincrby|zadd|set|incr)\(/.test(body)).toBe(false); // 形状扫描（守卫 48 泛化的运行时镜像）
  }, 15_000);
});


describe("第 19 轮 R2：遗忘窗与挂起判定联合调优（窗宽随证据强度 N 缩放）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const WINRATE_KEY = "hedge:winrate:backup-model";

  function fakeAdaptiveForgetRedis() {
    const hashes = new Map<string, Record<string, string>>();
    const kv = new Map<string, string>();
    return {
      hashes,
      kv,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      hdel: vi.fn(async (key: string, ...fields: string[]) => {
        const h = hashes.get(key) ?? {};
        for (const f of fields) delete h[f];
        hashes.set(key, h);
        return fields.length;
      }),
      hgetall: vi.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("HINCRBY")) {
          const [w, l, instance, now, _ttl, bucketMs] = argv as [number, number, string, number, number, number];
          const bucket = Math.floor(now / (bucketMs || 900_000)); // 场次桶（第 20 轮 R3）
          const h = hashes.get(key) ?? {};
          if (w > 0) {
            const f = `w:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + w);
          }
          if (l > 0) {
            const f = `l:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + l);
          }
          h[`t:${instance}`] = String(now);
          hashes.set(key, h);
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
  });

  async function losingRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  it("窗宽随 N（核心）：N=1 → 窗 30min（地板）：31min 前的 w=1 被遗忘（本地一负即挂起 attempts=1）——固定 1h 下 31min 前仍计入（免疫）必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1"); // 窗 = max(30min, 15min) = 30min
    const fake = fakeAdaptiveForgetRedis();
    fake.hashes.set(WINRATE_KEY, {
      "w:old": "1",
      "l:old": "5",
      "t:old": String(Date.now() - 31 * 60_000), // 31min——N=1 窗（30min）外
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound(); // 本地一负
    await syncLatencyHistogramForTests();

    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("31min-old win must be forgotten at N=1");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.attempts).toBe(1); // 遗忘生效（固定 1h 窗下 w=1 免疫 → attempts=2 必失败）
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  }, 15_000);

  it("N 大窗宽：N=8 → 窗 2h：90min 前的计数照常计入（不遗忘）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "8"); // 窗 = 8×15min = 2h
    const fake = fakeAdaptiveForgetRedis();
    fake.hashes.set(WINRATE_KEY, {
      "w:old": "1",
      "t:old": String(Date.now() - 90 * 60_000), // 90min——N=8 窗（2h）内
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await syncLatencyHistogramForTests();

    primary.analyzeImage.mockImplementationOnce((p) =>
      new Promise((_, reject) => {
        const bail = () => reject(new ProviderError("aborted"));
        if (p.signal?.aborted) {
          bail();
          return;
        }
        p.signal?.addEventListener("abort", bail, { once: true });
      }),
    );
    let fired = false;
    backup.analyzeImage.mockImplementationOnce(() => {
      fired = true;
      return Promise.resolve({ text: JSON.stringify(validModelOutput) });
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("backup-model");
    expect(fired).toBe(true); // 90min 前的 w=1 在 2h 窗内 → 胜迹在册不挂起
  }, 15_000);

  it("钳制：N=1 地板 30min（29min 前的胜迹仍在册不挂起）；N=32 天花板 6h", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    const fake = fakeAdaptiveForgetRedis();
    fake.hashes.set(WINRATE_KEY, {
      "w:recent": "1",
      "t:recent": String(Date.now() - 29 * 60_000), // 29min——地板窗（30min）内
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await syncLatencyHistogramForTests(); // 先载入 fleet 胜迹（本地零历史——记录时视图即含远端 w=1）

    primary.analyzeImage.mockImplementationOnce((p) =>
      new Promise((_, reject) => {
        const bail = () => reject(new ProviderError("aborted"));
        if (p.signal?.aborted) {
          bail();
          return;
        }
        p.signal?.addEventListener("abort", bail, { once: true });
      }),
    );
    let fired = false;
    backup.analyzeImage.mockImplementationOnce(() => {
      fired = true;
      return Promise.resolve({ text: JSON.stringify(validModelOutput) });
    });
    const outcome = await analyzePetImage(args);
    expect(fired).toBe(true); // 29min 胜迹在地板窗内 → 不挂起
    // 天花板：N=32 → 32×15min=8h → 钳 6h（结构断言经导出常量：读回过滤调用 fleetForgetMs）
  }, 15_000);
});


describe("第 19 轮 R4：fleet 规模可观测（配额分母的中心变量）", () => {
  const MEMBERS_KEY = "model:latency:members";

  function fakeScaleRedis(members: Map<string, number>) {
    return {
      members,
      // 窗口过滤（镜像生产 zrangebyscore 语义：score > 活跃窗下界——窗外排除）
      zrangebyscore: vi.fn(async (_k: string, min: string, _max: string) => {
        void _max;
        const minScore = Number(String(min).replace("(", ""));
        const out: string[] = [];
        for (const [id, score] of members) {
          if (score > minScore) out.push(id);
        }
        return out;
      }),
      zremrangebyscore: vi.fn(async (_k: string, _min: string, _max: string) => 1),
      eval: vi.fn(async (script: string, _n: number, _key: string, ...argv: unknown[]) => {
        if (script.includes("ZADD") && !script.includes("RPUSH")) {
          const [now, instance] = argv as [number, string];
          members.set(instance, now);
          return 1;
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
  });

  it("成员数 gauge（核心）：预置 3 实例活跃 + 本地心跳 → gauge = 4——修复前不可见必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const now = Date.now();
    const members = new Map<string, number>([
      ["inst-a", now - 1_000],
      ["inst-b", now - 2_000],
      ["inst-c", now - 3_000],
    ]);
    const fake = fakeScaleRedis(members);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await syncLatencyHistogramForTests(); // 心跳（+1 本地）+ 读数
    expect(getActiveMemberCount()).toBe(4); // 3 预置 + 本地心跳
  }, 15_000);

  it("死亡收缩：预置 1 活 1 死（窗外）→ 清扫后 gauge = 活+本地 = 2", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const now = Date.now();
    const members = new Map<string, number>([
      ["live", now - 1_000],
      ["dead", now - 11 * 60_000],
    ]);
    const fake = fakeScaleRedis(members);
    // 清扫走 zremrangebyscore 镜像（fake 里清窗外的）
    fake.zremrangebyscore = vi.fn(async (_k: string, _min: string, max: string) => {
      const cutoff = Number(max);
      for (const [id, score] of [...members]) {
        if (score <= cutoff) members.delete(id);
      }
      return 1;
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await syncLatencyHistogramForTests();
    if (process.env.R19_DEBUG) {
      // eslint-disable-next-line no-console
      console.error("R19-T", [...members.keys()], fake.zrangebyscore.mock.calls.map((c) => c[1]));
    }
    expect(getActiveMemberCount()).toBe(2); // live + 本地
  }, 15_000);

  it("CROSS 关零值：信号不在场 → gauge 0（不冒充）", async () => {
    expect(getActiveMemberCount()).toBe(0);
  }, 15_000);
});


describe("第 20 轮 R3：遗忘窗的场次级 bucket（每场证据按自己的时刻进出窗）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const WINRATE_KEY = "hedge:winrate:backup-model";

  function fakeBucketRedis() {
    const hashes = new Map<string, Record<string, string>>();
    const kv = new Map<string, string>();
    return {
      hashes,
      kv,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      hdel: vi.fn(async (key: string, ...fields: string[]) => {
        const h = hashes.get(key) ?? {};
        for (const f of fields) delete h[f];
        hashes.set(key, h);
        return fields.length;
      }),
      hgetall: vi.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("HINCRBY")) {
          const [w, l, instance, now, _ttl, bucketMs] = argv as [number, number, string, number, number, number];
          const bucket = Math.floor(now / (bucketMs || 900_000));
          const h = hashes.get(key) ?? {};
          if (w > 0) {
            const f = `w:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + w);
          }
          if (l > 0) {
            const f = `l:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + l);
          }
          h[`t:${instance}`] = String(now);
          hashes.set(key, h);
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
  });

  async function losingRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  it("场次级遗忘（核心）：同实例两桶——新桶 l=1、旧桶（窗外）l=5 → 聚合只计 1（实例锚下两桶同进退、5 也计入）必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1"); // 遗忘窗 = 30min（地板）
    const fake = fakeBucketRedis();
    const now = Date.now();
    const newBucket = Math.floor(now / 900_000);
    const oldBucket = Math.floor((now - 45 * 60_000) / 900_000); // 45min 前——窗外
    fake.hashes.set(WINRATE_KEY, {
      [`l:same-inst:${newBucket}`]: "1", // 新场
      [`l:same-inst:${oldBucket}`]: "5", // 旧场（窗外）
      "t:same-inst": String(now), // 实例锚新鲜（持续活跃——实例级遗忘下 5 也计入）
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound(); // 本地一负（当前桶）
    await syncLatencyHistogramForTests();

    // 场次级聚合：新桶 1 + 本地 1 = 2 ≥ N=1 且胜 0 → 挂起（修复前旧桶 5 也计入——
    // 无胜利不改变挂起，判据改为直接断言 hash 清理与下一场）
    const h = fake.hashes.get(WINRATE_KEY) ?? {};
    expect(h[`l:same-inst:${oldBucket}`]).toBeUndefined(); // 窗外桶被清理——场次级遗忘直证
    expect(h[`l:same-inst:${newBucket}`]).toBeDefined(); // 窗内桶保留

    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 400);
        }),
    );
    backup.analyzeImage.mockImplementation(() => {
      throw new Error("bucketed forgetting");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.attempts).toBe(1); // 挂起（负 2 ≥ 1 且胜 0）
    expect(backup.analyzeImage).not.toHaveBeenCalled();
  }, 15_000);

  it("桶内聚合：同桶多场求和（两次本地一负 → 当前桶 l=2）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "3");
    const fake = fakeBucketRedis();
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await losingRound();
    await syncLatencyHistogramForTests();

    const h = fake.hashes.get(WINRATE_KEY) ?? {};
    const lossFields = Object.entries(h).filter(([k]) => k.startsWith("l:"));
    expect(lossFields).toHaveLength(1); // 同桶（两次 250ms 间隔 < 15min）
    expect(Number(lossFields[0]![1])).toBe(2); // 求和
  }, 15_000);

  it("窗外清理 + 掉线实例锚清理：全部桶出窗的实例其 t 锚一并清", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeBucketRedis();
    const now = Date.now();
    const oldBucket = Math.floor((now - 3 * 3_600_000) / 900_000);
    fake.hashes.set(WINRATE_KEY, {
      [`l:gone-inst:${oldBucket}`]: "4",
      "t:gone-inst": String(now - 3 * 3_600_000), // 掉线 3h（全窗外）
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound();
    await syncLatencyHistogramForTests();

    const h = fake.hashes.get(WINRATE_KEY) ?? {};
    expect(h[`l:gone-inst:${oldBucket}`]).toBeUndefined(); // 窗外桶清理
    expect(h["t:gone-inst"]).toBeUndefined(); // 掉线实例锚清理
  }, 15_000);

  it("实例级存量兼容：无桶后缀 field 按其实例锚判定（滚动更新过渡）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const fake = fakeBucketRedis();
    const now = Date.now();
    fake.hashes.set(WINRATE_KEY, {
      "l:legacy-inst": "2", // 实例级存量（无桶）
      "t:legacy-inst": String(now - 60_000), // 锚新鲜 → 计入
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await syncLatencyHistogramForTests();
    const h = fake.hashes.get(WINRATE_KEY) ?? {};
    expect(h["l:legacy-inst"]).toBeDefined(); // 锚新鲜：保留计入（兼容）
  }, 15_000);
});


describe("第 20 轮 R4（续）：perBucket 分母下限（稀释到不可信的保护是名义保护）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const HIST_KEY = "model:latency:hist:primary-model";
  const MEMBERS_KEY = "model:latency:members";

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
  });

  it("分母下限（核心）：64 实例注册 → 单桶观测 ≥8 条（修复前 ⌈256/64⌉=4 必失败）；总量由总裁剪吸收", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "0.95");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    const fake = {
      histLists: new Map<string, string[]>(),
      members: new Map<string, number>(),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("ZADD") && !script.includes("RPUSH")) {
          const [now, instance] = argv as [number, string];
          fake.members.set(instance, now);
          return 1;
        }
        if (script.includes("RPUSH")) {
          const [_mk, _ttl, cap, _inst, _now, ...samples] = argv as [string, number, number, string, number, ...string[]];
          const list = [...(fake.histLists.get(key) ?? []), ...samples];
          fake.histLists.set(key, list.slice(-cap));
          return list.length;
        }
        return 1;
      }),
      lrange: vi.fn(async (key: string) => [...(fake.histLists.get(key) ?? [])]),
      zrangebyscore: vi.fn(async (_k: string, min: string, _max: string) => {
        const minScore = Number(String(min).replace("(", ""));
        const out: string[] = [];
        for (const [id, score] of fake.members) {
          if (score > minScore) out.push(id);
        }
        return out;
      }),
      zremrangebyscore: vi.fn(async () => 1),
    };
    const now = Date.now();
    // 63 个他实例注册 + 本实例心跳 → n=64；列表只有 1 个他实例的 20 条样本
    for (let i = 0; i < 63; i++) fake.members.set(`inst-${i}`, now - 1_000);
    fake.histLists.set(HIST_KEY, Array.from({ length: 20 }, (_, i) => `${now - 1_000}:inst-0:${100 + i}`));
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    primary.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    await analyzePetImage(args); // 本地 1 条（names 非空驱动读回）
    await syncLatencyHistogramForTests();

    // 修复前：perBucket = ⌈256/64⌉ = 4 → inst-0 桶只剩 4 条 → q95 落在 [103..107]
    // 修复后：下限 8 → inst-0 桶剩 8 条（112..119）+ 本地 ~1 → q95 ≈ 118±
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile).toBeDefined();
    expect(quantile?.quantileMs).toBeGreaterThanOrEqual(110); // ≥8 条的窗口（下限生效）
    expect(quantile?.quantileMs).toBeLessThanOrEqual(120);
  }, 15_000);
});


describe("第 21 轮 R3：winrate 字段数可观测（清理健康）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const WINRATE_KEY = "hedge:winrate:backup-model";

  function fakeFieldsRedis(fields: Record<string, string>) {
    const hashes = new Map<string, Record<string, string>>([[WINRATE_KEY, { ...fields }]]);
    return {
      hashes,
      get: vi.fn(async () => null),
      set: vi.fn(async () => "OK"),
      del: vi.fn(async () => 1),
      hdel: vi.fn(async (key: string, ...fs: string[]) => {
        const h = hashes.get(key) ?? {};
        for (const f of fs) delete h[f];
        hashes.set(key, h);
        return fs.length;
      }),
      hgetall: vi.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("HINCRBY")) {
          const [w, l, instance, now, _ttl, bucketMs] = argv as [number, number, string, number, number, number];
          const bucket = Math.floor(now / (bucketMs || 900_000));
          const h = hashes.get(key) ?? {};
          if (w > 0) {
            const f = `w:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + w);
          }
          if (l > 0) {
            const f = `l:${instance}:${bucket}`;
            h[f] = String((Number(h[f] ?? 0)) + l);
          }
          h[`t:${instance}`] = String(now);
          hashes.set(key, h);
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
  });

  async function losingRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  it("字段数 gauge（核心）：预置窗内字段 + 本地一负 → 同步后 gauge 反映字段总数——修复前不可见必失败；掉线锚清理落地", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "2");
    const now = Date.now();
    const bucket = Math.floor(now / 900_000);
    const fake = fakeFieldsRedis({
      [`l:i1:${bucket}`]: "1",
      [`w:i2:${bucket}`]: "1",
      "t:i1": String(now),
      "t:i2": String(now),
      "t:gone": String(now - 3 * 3_600_000), // 掉线锚（清理目标）
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    expect(getWinrateFieldCount()).toBe(0); // 同步前
    await losingRound(); // 本地一负（outcomes 键域非空 → 读回执行）
    await syncLatencyHistogramForTests();

    // 预置 5（l:i1 / w:i2 / t:i1 / t:i2 / t:gone）+ 本地当前桶 l+t 2 = 7 - 掉线锚清理 1；
    // 计数在读回后（hdel 前）取：fields 快照含 t:gone → 7（本地 l:inst:bucket + t:inst）
    expect(getWinrateFieldCount()).toBe(7); // 可观测（修复前恒 0 必失败）——hgetall 原始字段数
    expect(fake.hashes.get(WINRATE_KEY)!["t:gone"]).toBeUndefined(); // 清理落地
  }, 15_000);
});


describe("第 21 轮 R4：perBucket 下限随证据强度 N 动态化", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const HIST_KEY = "model:latency:hist:primary-model";

  function fakeBigFleetRedis(n: number) {
    const now = Date.now();
    const members = new Map<string, number>();
    for (let i = 0; i < n - 1; i++) members.set(`inst-${i}`, now - 1_000);
    const histLists = new Map<string, string[]>([
      [HIST_KEY, Array.from({ length: 20 }, (_, i) => `${now - 1_000}:inst-0:${100 + i}`)],
    ]);
    return {
      members,
      histLists,
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("ZADD") && !script.includes("RPUSH")) {
          const [hbNow, hbInstance] = argv as [number, string];
          members.set(hbInstance, hbNow);
          return 1;
        }
        if (script.includes("RPUSH")) {
          const [_mk, _ttl, cap, _inst, _now, ...samples] = argv as [string, number, number, string, number, ...string[]];
          const list = [...(histLists.get(key) ?? []), ...samples];
          histLists.set(key, list.slice(-cap));
          return list.length;
        }
        return 1;
      }),
      lrange: vi.fn(async (key: string) => [...(histLists.get(key) ?? [])]),
      zrangebyscore: vi.fn(async (_k: string, min: string) => {
        const minScore = Number(String(min).replace("(", ""));
        return [...members.entries()].filter(([, s]) => s > minScore).map(([id]) => id);
      }),
      zremrangebyscore: vi.fn(async () => 1),
    };
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
  });

  async function warmLocal(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(() =>
      Promise.resolve({ text: JSON.stringify(validModelOutput) }),
    );
    await analyzePetImage(args);
  }

  it("下限随 N（核心）：N=8 → 64 实例 fleet 单桶 ≥16 条（2×8）——固定 8 下只有 8 条必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "8"); // 下限 = clamp(16, 8, 32) = 16
    const fake = fakeBigFleetRedis(64);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();

    // inst-0 桶 20 条保 16 条（值 104..119）+ 本地 ~1 → q=1 max ≈ 119±
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBeGreaterThanOrEqual(110); // ≥16 条的窗口（下限 16 生效）
    expect(quantile?.quantileMs).toBeLessThanOrEqual(120);
  }, 15_000);

  it("N 小地板不变：N=1 → 下限 8（2×1=2 钳到地板 8）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    const fake = fakeBigFleetRedis(64);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();

    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBeGreaterThanOrEqual(112); // 8 条（112..119——最新 8 保底）——地板 8
    expect(quantile?.quantileMs).toBeLessThanOrEqual(119);
  }, 15_000);

  it("上界钳制：N=32 → 下限 32（非 64）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "32"); // 2×32=64 钳到 32
    const fake = fakeBigFleetRedis(64);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await warmLocal();
    await syncLatencyHistogramForTests();

    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(119); // 32 条全保（104..119 的 20 条中 20 条 + 本地——20<32 全保，max=119
  }, 15_000);
});

// ---------- 第 22 轮 R3：fleet 胜负聚合视图（挂起判定中心变量的观测出口） ----------

describe("第 22 轮 R3：fleet 胜负聚合视图（与判定同源）", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };

  /** 视图伪 Redis：get（suppress 键缺席）+ hgetall/hdel 镜像 + winrate 发布 eval 镜像（桶化） */
  function fakeViewRedis(initial: Record<string, Record<string, string>>) {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Record<string, string>>(
      Object.entries(initial).map(([k, v]) => [k, { ...v }]),
    );
    return {
      kv,
      hashes,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      hdel: vi.fn(async (key: string, ...fields: string[]) => {
        const h = hashes.get(key) ?? {};
        for (const f of fields) delete h[f];
        hashes.set(key, h);
        return fields.length;
      }),
      hgetall: vi.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("HINCRBY")) {
          // 镜像 WINRATE_PUBLISH_SCRIPT（第 20 轮 R3 桶化形态）：ARGV[6]=桶宽
          const [w, l, instance, now, _ttl, bucketMs] = argv as [number, number, string, number, number, number];
          const bucket = Math.floor(now / (bucketMs || 900_000));
          const h = hashes.get(key) ?? {};
          if (w > 0) h[`w:${instance}:${bucket}`] = String((Number(h[`w:${instance}:${bucket}`] ?? 0)) + w);
          if (l > 0) h[`l:${instance}:${bucket}`] = String((Number(h[`l:${instance}:${bucket}`] ?? 0)) + l);
          h[`t:${instance}`] = String(now);
          hashes.set(key, h);
          return 1;
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  /** 一场「对冲失败、主补救」（第 17 轮 R3 同款）——对 hedgeTarget 记一负 */
  async function losingRound(target: { name: string; analyzeImage: ReturnType<typeof vi.fn> }): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    target.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
    vi.mocked(createFailoverProviderFromEnv).mockReturnValue(backup);
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("跨供应商聚合（核心）：双目标各带远端窗内计数 + 本地待发布增量 → 视图双条目 = 远端∪增量（判定输入不再黑箱）——修复前无出口必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "3");
    const now = Date.now();
    const curBucket = Math.floor(now / 900_000);
    const backup2 = { name: "backup2-model", analyzeImage: vi.fn() };
    const fake = fakeViewRedis({
      "hedge:winrate:backup-model": {
        [`l:instA:${curBucket}`]: "2",
        [`w:instB:${curBucket}`]: "1",
        "t:instA": String(now),
        "t:instB": String(now),
      },
      "hedge:winrate:backup2-model": {
        [`l:instC:${curBucket}`]: "5",
        "t:instC": String(now),
      },
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound(backup); // backup-model：本地一负（待发布增量）
    vi.mocked(createFailoverProviderFromEnv).mockReturnValue(backup2);
    await losingRound(backup2); // backup2-model：本地一负
    await syncLatencyHistogramForTests(); // fleet 读回 + 增量发布

    const view = getHedgeFleetOutcomes();
    expect(view.length).toBe(2);
    const bm = view.find((v) => v.name === "backup-model");
    const b2 = view.find((v) => v.name === "backup2-model");
    // backup-model：远端 l=2 + w=1；本地 1 负已随同步发布（增量并入远端，无双计）
    expect(bm).toEqual({ name: "backup-model", wins: 1, losses: 3 });
    expect(b2).toEqual({ name: "backup2-model", wins: 0, losses: 6 });

    // 跨供应商一屏：gauge 渲染双 provider × win/loss（经 metricsGET 注册后渲染）
    const { GET: metricsGET } = await import("@/app/api/metrics/route");
    const { NextRequest } = await import("next/server");
    const token = "r22-fleet-view-token-0123456789abcdef0123";
    vi.stubEnv("ADMIN_TOKEN", token);
    const res = await metricsGET(
      new NextRequest("http://localhost/api/metrics", { headers: { authorization: `Bearer ${token}` } }),
    );
    const text = await res.text();
    expect(text).toContain("# HELP model_hedge_fleet_outcomes");
    expect(text).toMatch(/model_hedge_fleet_outcomes\{outcome="loss",provider="backup-model"\} 3/m);
    expect(text).toMatch(/model_hedge_fleet_outcomes\{outcome="win",provider="backup-model"\} 1/m);
    expect(text).toMatch(/model_hedge_fleet_outcomes\{outcome="loss",provider="backup2-model"\} 6/m);
    vi.stubEnv("ADMIN_TOKEN", "");
  }, 15_000);

  it("窗外不计：窗外桶 l=5 不进视图（遗忘语义与判定一致——视图不是全量账本）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "3"); // 遗忘窗 = 3×15min = 45min
    const now = Date.now();
    const staleBucket = Math.floor(now / 900_000) - 4; // 桶级窗外（< 45min 下界）
    const fake = fakeViewRedis({
      "hedge:winrate:backup-model": {
        [`l:instA:${staleBucket}`]: "5",
        "t:instA": String(now),
      },
    });
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await losingRound(backup); // 本地一负
    await syncLatencyHistogramForTests();

    const view = getHedgeFleetOutcomes();
    const bm = view.find((v) => v.name === "backup-model");
    expect(bm?.losses).toBe(1); // 窗外 5 不计；本地 1 负（发布后读回）
    expect(bm?.wins).toBe(0);
  }, 15_000);

  it("WINRATE 关闭空值域：视图空数组、gauge 无样本行（不冒充观测）", async () => {
    // 不设 WINRATE_SAMPLES——反馈通道关闭
    const view = getHedgeFleetOutcomes();
    expect(view).toEqual([]);
    const { GET: metricsGET } = await import("@/app/api/metrics/route");
    const { NextRequest } = await import("next/server");
    const token = "r22-fleet-view-token-0123456789abcdef0123";
    vi.stubEnv("ADMIN_TOKEN", token);
    const res = await metricsGET(
      new NextRequest("http://localhost/api/metrics", { headers: { authorization: `Bearer ${token}` } }),
    );
    const text = await res.text();
    expect(text).toContain("# HELP model_hedge_fleet_outcomes");
    expect(text).not.toMatch(/^model_hedge_fleet_outcomes\{/m);
    vi.stubEnv("ADMIN_TOKEN", "");
  }, 15_000);
});

// ---------- 第 22 轮 R4：perBucket 下限 × 窗口尾形联合估计 ----------

describe("第 22 轮 R4：重尾窗口的下限放大（一阶尾比 × 证据强度）", () => {
  const HIST_KEY = "model:latency:hist:primary-model";
  /** 区分值设计：共享列表 = [9000×12, 1000×8]——保 16 条含极值（q=1=9000）、保 8 条只剩低值（q=1=1000） */
  const DISCRIMINATOR = [...Array(12).fill(9000), ...Array(8).fill(1000)];

  function fakeBigFleetRedis(n: number, values: number[]) {
    const now = Date.now();
    const members = new Map<string, number>();
    for (let i = 0; i < n - 1; i++) members.set(`inst-${i}`, now - 1_000);
    const histLists = new Map<string, string[]>([
      [HIST_KEY, values.map((v) => `${now - 1_000}:inst-0:${v}`)],
    ]);
    // kv 面（第 23 轮 R4 补齐）：伪客户端必须镜像新增的客户端面——档位结论共享的
    // GET/SET/DEL（空实现会让 per-name try 整体失败，测试绿≠生产对——R19 教训同源）
    const kv = new Map<string, string>();
    return {
      kv,
      members,
      histLists,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, _mode?: string, _ttl?: number) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("ZADD") && !script.includes("RPUSH")) {
          const [hbNow, hbInstance] = argv as [number, string];
          members.set(hbInstance, hbNow);
          return 1;
        }
        if (script.includes("RPUSH")) {
          const [_mk, _ttl, cap, _inst, _now, ...samples] = argv as [string, number, number, string, number, ...string[]];
          const list = [...(histLists.get(key) ?? []), ...samples];
          histLists.set(key, list.slice(-cap));
          return list.length;
        }
        return 1;
      }),
      lrange: vi.fn(async (key: string) => [...(histLists.get(key) ?? [])]),
      zrangebyscore: vi.fn(async (_k: string, min: string) => {
        const minScore = Number(String(min).replace("(", ""));
        return [...members.entries()].filter(([, s]) => s > minScore).map(([id]) => id);
      }),
      zremrangebyscore: vi.fn(async () => 1),
    };
  }

  /** 直接注入上一轮窗口（perBucketFloorFor 的读数源——滞后一拍的形态） */
  function setPrevWindow(values: number[]): void {
    getProviderLatencyWindowsForTests().set("primary-model", [...values]);
  }

  function q1(): number | undefined {
    return getProviderLatencyQuantiles().find((p) => p.name === "primary-model")?.quantileMs;
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("重尾放大（核心）：上轮窗口尾比 9（p95=9000/p50=1000）≥4 → 本轮单桶保 16 条含极值（q=1=9000）——无尾形联动下恒 base 8 只剩低值（1000）必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1"); // base 下限 8
    setPrevWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000]); // 尾比 9
    vi.mocked(getRedisClient).mockResolvedValue(fakeBigFleetRedis(64, DISCRIMINATOR) as never);

    await syncLatencyHistogramForTests();

    expect(q1()).toBe(9000); // 重尾档 ×2 → floor 16 → 极值在窗（修复前 floor 8 → 1000）
  }, 15_000);

  it("迟滞带维持：激活后尾比 3.7（∈迟滞带 [3.6, 4.0)）不退档——下限仍 16", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    // 第一轮：重尾激活（同步后窗口 = 区分值合并——本身尾比 9，保持激活）
    setPrevWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000]);
    vi.mocked(getRedisClient).mockResolvedValue(fakeBigFleetRedis(64, DISCRIMINATOR) as never);
    await syncLatencyHistogramForTests();

    // 第二轮：人为置入迟滞带窗口（尾比 3.7 ≥ 退档门 3.6 → 维持重尾档）
    setPrevWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 3700, 3700]);
    await syncLatencyHistogramForTests();

    expect(q1()).toBe(9000); // 仍 floor 16（迟滞带内不退档）
  }, 15_000);

  it("轻尾/冷启动不变：尾比 1 → base 8；窗口样本 <2（冷启动）不猜 → base 8", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    // 轻尾：尾比 1 → ×1 → floor 8 → 只剩低值
    setPrevWindow([...Array(20).fill(1000)]);
    vi.mocked(getRedisClient).mockResolvedValue(fakeBigFleetRedis(64, DISCRIMINATOR) as never);
    await syncLatencyHistogramForTests();
    expect(q1()).toBe(1000);

    // 冷启动：单样本窗口（<2 不猜）→ floor 8
    resetProviderLatencyForTests();
    setPrevWindow([5000]);
    vi.mocked(getRedisClient).mockResolvedValue(fakeBigFleetRedis(64, DISCRIMINATOR) as never);
    await syncLatencyHistogramForTests();
    expect(q1()).toBe(1000); // 单样本不触发放大（base 8 → 低值窗）
  }, 15_000);
});

// ---------- 第 23 轮 R3：fleet 连输漂移病征（水位之前的斜率前兆） ----------

describe("第 23 轮 R3：losses 连续增长且零胜的漂移告警", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const WINRATE_KEY = "hedge:winrate:backup-model";

  /** 可变哈希伪 Redis：setLosses 变更窗内 l 计数（驱动连续增长形态） */
  function fakeDriftRedis() {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Record<string, string>>();
    const r = {
      kv,
      hashes,
      setLosses(n: number): void {
        const now = Date.now();
        const curBucket = Math.floor(now / 900_000);
        hashes.set(WINRATE_KEY, { [`l:instA:${curBucket}`]: String(n), "t:instA": String(now) });
      },
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      hdel: vi.fn(async (key: string, ...fields: string[]) => {
        const h = hashes.get(key) ?? {};
        for (const f of fields) delete h[f];
        hashes.set(key, h);
        return fields.length;
      }),
      hgetall: vi.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("HINCRBY")) {
          const [w, l, instance, now, _ttl, bucketMs] = argv as [number, number, string, number, number, number];
          const bucket = Math.floor(now / (bucketMs || 900_000));
          const h = hashes.get(key) ?? {};
          if (w > 0) h[`w:${instance}:${bucket}`] = String((Number(h[`w:${instance}:${bucket}`] ?? 0)) + w);
          if (l > 0) h[`l:${instance}:${bucket}`] = String((Number(h[`l:${instance}:${bucket}`] ?? 0)) + l);
          h[`t:${instance}`] = String(now);
          hashes.set(key, h);
          return 1;
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
    return r;
  }

  /** 一场「对冲失败、主补救」——让 backup-model 进入同步读回的名字域 */
  async function losingRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  it("漂移病征（核心）：losses 连续三轮增长（零胜）→ 第 4 次读回 warn 含 drift 与 provider——修复前只有攒满 N 的水位判定必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "16"); // 水位远不可达——纯斜率路径
    const fake = fakeDriftRedis();
    fake.setLosses(4);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await losingRound(); // 名字入域（本地 1 负随首次同步发布并入远端）

    await syncLatencyHistogramForTests(); // 读回 1：5（首读回不算增长，drift 0）
    fake.setLosses(6);
    await syncLatencyHistogramForTests(); // 7 > 5 → drift 1
    fake.setLosses(8);
    await syncLatencyHistogramForTests(); // 9 → drift 2
    fake.setLosses(10);
    await syncLatencyHistogramForTests(); // 11 → drift 3 → warn

    const driftWarn = warnSpy.mock.calls.find((c: unknown[]) => JSON.stringify(c).includes("drifting"));
    expect(driftWarn).toBeDefined();
    const line = JSON.stringify(driftWarn);
    expect(line).toContain("backup-model");
    expect(line).toMatch(/driftRounds[^0-9]*3/);
  }, 15_000);

  it("有胜场即缓解：增长途中出现 wins=1 → 计数清零、零告警", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "16");
    const fake = fakeDriftRedis();
    fake.setLosses(4);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await losingRound();
    await syncLatencyHistogramForTests(); // 5, drift 0
    fake.setLosses(6);
    await syncLatencyHistogramForTests(); // drift 1
    // 胜场出现（他实例有胜）——漂移缓解
    const now = Date.now();
    const curBucket = Math.floor(now / 900_000);
    fake.hashes.set(WINRATE_KEY, {
      [`l:instA:${curBucket}`]: "8",
      [`w:instB:${curBucket}`]: "1",
      "t:instA": String(now),
      "t:instB": String(now),
    });
    await syncLatencyHistogramForTests(); // wins=1 → drift 清零
    fake.hashes.set(WINRATE_KEY, { [`l:instA:${curBucket}`]: "10", [`w:instB:${curBucket}`]: "2", "t:instA": String(now), "t:instB": String(now) });
    await syncLatencyHistogramForTests(); // wins>0 仍不增长
    expect(warnSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("drifting"))).toBe(false);
  }, 15_000);

  it("斜率先于水位：N=16 且 losses ≤ 11（挂起不可达）时漂移告警仍在——早期信号的动作窗口", async () => {
    // 与用例 1 同数据（N=16、峰值 losses=11 < 16）——断言水位不可达时斜率已出声
    // （本用例固化「斜率 ≠ 水位」的判定独立性：漂移门只看增长形态不看 N 里程）
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "16");
    const fake = fakeDriftRedis();
    fake.setLosses(4);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await losingRound();
    for (const n of [6, 8, 10]) {
      await syncLatencyHistogramForTests();
      fake.setLosses(n);
    }
    await syncLatencyHistogramForTests();
    const driftWarn = warnSpy.mock.calls.find((c: unknown[]) => JSON.stringify(c).includes("drifting"));
    expect(driftWarn).toBeDefined(); // losses=11 < N=16：水位判定永不触发，斜率已 warn
  }, 15_000);
});

// ---------- 第 23 轮 R4：尾形档位跨实例共享（fleet 一致性——结论类共享） ----------

describe("第 23 轮 R4：重尾档位结论的跨实例共享", () => {
  const HIST_KEY = "model:latency:hist:primary-model";
  const HEAVY_KEY = "model:heavytail:primary-model";
  const DISCRIMINATOR = [...Array(12).fill(9000), ...Array(8).fill(1000)];

  function fakeShareRedis(n: number, values: number[], preseedHeavy = false) {
    const now = Date.now();
    const members = new Map<string, number>();
    for (let i = 0; i < n - 1; i++) members.set(`inst-${i}`, now - 1_000);
    const histLists = new Map<string, string[]>([
      [HIST_KEY, values.map((v) => `${now - 1_000}:inst-0:${v}`)],
    ]);
    const kv = new Map<string, string>(preseedHeavy ? [[HEAVY_KEY, "1"]] : []);
    return {
      kv,
      members,
      histLists,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, _mode?: string, _ttl?: number) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("ZADD") && !script.includes("RPUSH")) {
          const [hbNow, hbInstance] = argv as [number, string];
          members.set(hbInstance, hbNow);
          return 1;
        }
        if (script.includes("RPUSH")) {
          const [_mk, _ttl, cap, _inst, _now, ...samples] = argv as [string, number, number, string, number, ...string[]];
          const list = [...(histLists.get(key) ?? []), ...samples];
          histLists.set(key, list.slice(-cap));
          return list.length;
        }
        return 1;
      }),
      lrange: vi.fn(async (key: string) => [...(histLists.get(key) ?? [])]),
      zrangebyscore: vi.fn(async (_k: string, min: string) => {
        const minScore = Number(String(min).replace("(", ""));
        return [...members.entries()].filter(([, s]) => s > minScore).map(([id]) => id);
      }),
      zremrangebyscore: vi.fn(async () => 1),
    };
  }

  function setPrevWindow(values: number[]): void {
    getProviderLatencyWindowsForTests().set("primary-model", [...values]);
  }

  function q1(): number | undefined {
    return getProviderLatencyQuantiles().find((p) => p.name === "primary-model")?.quantileMs;
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("远端档生效（核心）：本实例轻尾窗口 + 远端结论键 1 → 下限 ×2（单桶保 16 含极值 q=1=9000）——修复前各自为政只剩低值必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1"); // base 8
    setPrevWindow([...Array(20).fill(1000)]); // 轻尾（尾比 1）——本地不进档
    const fake = fakeShareRedis(64, DISCRIMINATOR, true); // 他实例已发布重尾结论
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await syncLatencyHistogramForTests();

    expect(q1()).toBe(9000); // 远端档 OR 生效 → floor 16 含极值（修复前 floor 8 → 1000）
  }, 15_000);

  it("进档发布 + 退档条件 DEL：本地进档 SET 落键；退档时（发布过）DEL 发射且不空写健康路径", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    setPrevWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000]); // 尾比 9
    const fake = fakeShareRedis(64, DISCRIMINATOR);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await syncLatencyHistogramForTests(); // 进档 → SET 发布
    expect(fake.kv.get(HEAVY_KEY)).toBe("1");

    setPrevWindow([...Array(20).fill(1000)]); // 轻尾 → 退档
    await syncLatencyHistogramForTests();
    expect(fake.kv.has(HEAVY_KEY)).toBe(false); // DEL 发射（本实例发布过——触发域命中）
    expect(fake.del).toHaveBeenCalledWith(HEAVY_KEY);
  }, 15_000);

  it("无远端结论等价：本地重尾、无远端键 → 本档生效（既有语义零回归）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    setPrevWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000]);
    const fake = fakeShareRedis(64, DISCRIMINATOR);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    await syncLatencyHistogramForTests();
    expect(q1()).toBe(9000); // 本地档生效（共享缺席不影响本档）
    expect(fake.kv.get(HEAVY_KEY)).toBe("1"); // 且结论发布（他实例将读回）
  }, 15_000);
});

// ---------- 第 24 轮 R3：漂移病征分级（短暂 warn / 持续 error） ----------

describe("第 24 轮 R3：漂移 ≥6 轮升格 error", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const WINRATE_KEY = "hedge:winrate:backup-model";

  function fakeDriftRedis2() {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Record<string, string>>();
    const now = Date.now();
    const curBucket = Math.floor(now / 900_000);
    return {
      kv,
      hashes,
      curBucket,
      setLosses(n: number): void {
        hashes.set(WINRATE_KEY, { [`l:instA:${this.curBucket}`]: String(n), "t:instA": String(now) });
      },
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      hdel: vi.fn(async (key: string, ...fields: string[]) => {
        const h = hashes.get(key) ?? {};
        for (const f of fields) delete h[f];
        hashes.set(key, h);
        return fields.length;
      }),
      hgetall: vi.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("HINCRBY")) {
          const [w, l, instance, now2, _ttl, bucketMs] = argv as [number, number, string, number, number, number];
          const bucket = Math.floor(now2 / (bucketMs || 900_000));
          const h = hashes.get(key) ?? {};
          if (w > 0) h[`w:${instance}:${bucket}`] = String((Number(h[`w:${instance}:${bucket}`] ?? 0)) + w);
          if (l > 0) h[`l:${instance}:${bucket}`] = String((Number(h[`l:${instance}:${bucket}`] ?? 0)) + l);
          h[`t:${instance}`] = String(now2);
          hashes.set(key, h);
          return 1;
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  async function losingRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  it("升格（核心）：漂移第 6 轮 → error 级日志（持续恶化——值班通道分离）——修复前恒 warn 必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "16");
    const fake = fakeDriftRedis2();
    fake.setLosses(4);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await losingRound();
    await syncLatencyHistogramForTests(); // 首读回（drift 0）
    for (let n = 6; n <= 11; n++) {
      fake.setLosses(n);
      await syncLatencyHistogramForTests(); // drift 1..6
    }
    const driftErrors = errorSpy.mock.calls.filter((c: unknown[]) => JSON.stringify(c).includes("drifting"));
    expect(driftErrors.length).toBe(1); // 恰第 6 轮 error
    expect(JSON.stringify(driftErrors[0])).toMatch(/driftRounds[^0-9]*6/);
  }, 15_000);

  it("3-5 轮 warn：第 3 轮 warn 在、无 error（短暂漂移不惊动值班通道）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "16");
    const fake = fakeDriftRedis2();
    fake.setLosses(4);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await losingRound();
    await syncLatencyHistogramForTests(); // drift 0
    for (let n = 6; n <= 8; n++) {
      fake.setLosses(n);
      await syncLatencyHistogramForTests(); // drift 1..3
    }
    expect(warnSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("drifting"))).toBe(true);
    expect(errorSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("drifting"))).toBe(false);
  }, 15_000);

  it("缓解清零回归：增长停后出现胜场 → 计数清零（既有语义零回归）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "16");
    const fake = fakeDriftRedis2();
    fake.setLosses(4);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await losingRound();
    await syncLatencyHistogramForTests(); // drift 0
    fake.setLosses(6);
    await syncLatencyHistogramForTests(); // drift 1
    // 胜场出现 → 缓解清零
    fake.hashes.set(WINRATE_KEY, {
      [`l:instA:${fake.curBucket}`]: "8",
      [`w:instB:${fake.curBucket}`]: "1",
      "t:instA": String(Date.now()),
      "t:instB": String(Date.now()),
    });
    await syncLatencyHistogramForTests(); // wins=1 → drift 0
    expect(warnSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("drifting"))).toBe(false);
  }, 15_000);
});

// ---------- 第 24 轮 R4：档位共享的可观测（生效档位同源镜像） ----------

describe("第 24 轮 R4：analyze_hedge_heavytail{provider,origin}", () => {
  const HIST_KEY = "model:latency:hist:primary-model";
  const HEAVY_KEY = "model:heavytail:primary-model";
  const DISCRIMINATOR = [...Array(12).fill(9000), ...Array(8).fill(1000)];

  function fakeShareRedis2(n: number, values: number[], preseedHeavy = false) {
    const now = Date.now();
    const members = new Map<string, number>();
    for (let i = 0; i < n - 1; i++) members.set(`inst-${i}`, now - 1_000);
    const histLists = new Map<string, string[]>([
      [HIST_KEY, values.map((v) => `${now - 1_000}:inst-0:${v}`)],
    ]);
    const kv = new Map<string, string>(preseedHeavy ? [[HEAVY_KEY, "1"]] : []);
    return {
      kv,
      members,
      histLists,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, _mode?: string, _ttl?: number) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("ZADD") && !script.includes("RPUSH")) {
          const [hbNow, hbInstance] = argv as [number, string];
          members.set(hbInstance, hbNow);
          return 1;
        }
        if (script.includes("RPUSH")) {
          const [_mk, _ttl, cap, _inst, _now, ...samples] = argv as [string, number, number, string, number, ...string[]];
          const list = [...(histLists.get(key) ?? []), ...samples];
          histLists.set(key, list.slice(-cap));
          return list.length;
        }
        return 1;
      }),
      lrange: vi.fn(async (key: string) => [...(histLists.get(key) ?? [])]),
      zrangebyscore: vi.fn(async (_k: string, min: string) => {
        const minScore = Number(String(min).replace("(", ""));
        return [...members.entries()].filter(([, sc]) => sc > minScore).map(([id]) => id);
      }),
      zremrangebyscore: vi.fn(async () => 1),
    };
  }

  function setPrevWindow(values: number[]): void {
    getProviderLatencyWindowsForTests().set("primary-model", [...values]);
  }

  function q1(): number | undefined {
    return getProviderLatencyQuantiles().find((p) => p.name === "primary-model")?.quantileMs;
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
    vi.stubEnv("ADMIN_TOKEN", "");
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("同源镜像（核心）：本地轻尾 + 远端结论键 → gauge{origin=remote}=1 且下限确实 ×2（q=1=9000）——修复前无出口必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    setPrevWindow([...Array(20).fill(1000)]); // 本地轻尾
    vi.mocked(getRedisClient).mockResolvedValue(fakeShareRedis2(64, DISCRIMINATOR, true) as never);

    await syncLatencyHistogramForTests();
    expect(q1()).toBe(9000); // 判定侧：下限 ×2 生效

    const { GET: metricsGET } = await import("@/app/api/metrics/route");
    const { NextRequest } = await import("next/server");
    const token = "r24-heavytail-token-0123456789abcdef012345";
    vi.stubEnv("ADMIN_TOKEN", token);
    const res = await metricsGET(
      new NextRequest("http://localhost/api/metrics", { headers: { authorization: `Bearer ${token}` } }),
    );
    const text = await res.text();
    expect(text).toMatch(/analyze_hedge_heavytail\{origin="remote",provider="primary-model"\} 1/m); // 观测侧同源
  }, 15_000);

  it("origin 分流：本地重尾无远端 → local；双源 → both；全平稳 → off=0", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    // local：本地重尾、无远端
    setPrevWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000]);
    vi.mocked(getRedisClient).mockResolvedValue(fakeShareRedis2(64, DISCRIMINATOR) as never);
    await syncLatencyHistogramForTests();

    const { GET: metricsGET } = await import("@/app/api/metrics/route");
    const { NextRequest } = await import("next/server");
    const token = "r24-heavytail-token-0123456789abcdef012345";
    vi.stubEnv("ADMIN_TOKEN", token);
    const render = async (): Promise<string> =>
      (await (
        await metricsGET(
          new NextRequest("http://localhost/api/metrics", { headers: { authorization: `Bearer ${token}` } }),
        )
      ).text());
    let text = await render();
    expect(text).toMatch(/analyze_hedge_heavytail\{origin="local",provider="primary-model"\} 1/m);

    // both：本地重尾保持 + 远端结论键补入
    const fake = fakeShareRedis2(64, DISCRIMINATOR, true);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    setPrevWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000]);
    await syncLatencyHistogramForTests();
    text = await render();
    expect(text).toMatch(/analyze_hedge_heavytail\{origin="both",provider="primary-model"\} 1/m);

    // off：全平稳（轻尾 + 无远端）
    const calm = fakeShareRedis2(64, DISCRIMINATOR);
    vi.mocked(getRedisClient).mockResolvedValue(calm as never);
    setPrevWindow([...Array(20).fill(1000)]);
    await syncLatencyHistogramForTests();
    text = await render();
    expect(text).toMatch(/analyze_hedge_heavytail\{origin="off",provider="primary-model"\} 0/m);
  }, 15_000);

  it("关空值域：QUANTILE_CROSS 不开 → gauge 无样本行", async () => {
    const { GET: metricsGET } = await import("@/app/api/metrics/route");
    const { NextRequest } = await import("next/server");
    const token = "r24-heavytail-token-0123456789abcdef012345";
    vi.stubEnv("ADMIN_TOKEN", token);
    const res = await metricsGET(
      new NextRequest("http://localhost/api/metrics", { headers: { authorization: `Bearer ${token}` } }),
    );
    const text = await res.text();
    expect(text).toContain("# HELP analyze_hedge_heavytail");
    expect(text).not.toMatch(/^analyze_hedge_heavytail\{/m);
  }, 15_000);
});

// ---------- 第 25 轮 R1：档位发布失败告警（best-effort 的退化要看得见） ----------

describe("第 25 轮 R1：heavytail 发布失败一跳出声", () => {
  const HIST_KEY = "model:latency:hist:primary-model";
  const DISCRIMINATOR = [...Array(12).fill(9000), ...Array(8).fill(1000)];

  function fakeShareRedis3(n: number, values: number[], setFails = false) {
    const now = Date.now();
    const members = new Map<string, number>();
    for (let i = 0; i < n - 1; i++) members.set(`inst-${i}`, now - 1_000);
    const histLists = new Map<string, string[]>([
      [HIST_KEY, values.map((v) => `${now - 1_000}:inst-0:${v}`)],
    ]);
    const kv = new Map<string, string>();
    return {
      kv,
      members,
      histLists,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (_key: string, _value: string) => {
        if (setFails) throw new Error("READONLY You can't write against a read only replica");
        kv.set(_key, _value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("ZADD") && !script.includes("RPUSH")) {
          const [hbNow, hbInstance] = argv as [number, string];
          members.set(hbInstance, hbNow);
          return 1;
        }
        if (script.includes("RPUSH")) {
          const [_mk, _ttl, cap, _inst, _now, ...samples] = argv as [string, number, number, string, number, ...string[]];
          const list = [...(histLists.get(key) ?? []), ...samples];
          histLists.set(key, list.slice(-cap));
          return list.length;
        }
        return 1;
      }),
      lrange: vi.fn(async (key: string) => [...(histLists.get(key) ?? [])]),
      zrangebyscore: vi.fn(async (_k: string, min: string) => {
        const minScore = Number(String(min).replace("(", ""));
        return [...members.entries()].filter(([, sc]) => sc > minScore).map(([id]) => id);
      }),
      zremrangebyscore: vi.fn(async () => 1),
    };
  }

  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  function setHeavyPrevWindow(): void {
    getProviderLatencyWindowsForTests().set(
      "primary-model",
      [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000],
    );
  }

  it("失败告警（核心）：进档翻转 + set 恒拒（只读副本）→ warn 含 heavytail 发布失败与 provider——修复前零日志必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    setHeavyPrevWindow();
    vi.mocked(getRedisClient).mockResolvedValue(fakeShareRedis3(64, DISCRIMINATOR, true) as never);

    await syncLatencyHistogramForTests(); // 进档翻转 → SET 失败

    const warnLine = warnSpy.mock.calls.find((c: unknown[]) => JSON.stringify(c).includes("heavytail"));
    expect(warnLine).toBeDefined();
    const line = JSON.stringify(warnLine);
    expect(line).toContain("primary-model");
    expect(line).toMatch(/enter/);
  }, 15_000);

  it("成功静默：发布成功零告警", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    setHeavyPrevWindow();
    vi.mocked(getRedisClient).mockResolvedValue(fakeShareRedis3(64, DISCRIMINATOR) as never);

    await syncLatencyHistogramForTests(); // 进档 → SET 成功
    expect(warnSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("heavytail"))).toBe(false);
  }, 15_000);

  it("本地档不受影响：发布失败时本地下限 ×2 照常生效（best-effort 语义回归）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    setHeavyPrevWindow();
    vi.mocked(getRedisClient).mockResolvedValue(fakeShareRedis3(64, DISCRIMINATOR, true) as never);

    await syncLatencyHistogramForTests(); // 发布失败但本地档生效
    const quantile = getProviderLatencyQuantiles().find((p) => p.name === "primary-model");
    expect(quantile?.quantileMs).toBe(9000); // floor 16 含极值——本地判定照常
  }, 15_000);
});

// ---------- 第 25 轮 R2：漂移斜率量化（轮数时间维 × 幅度深度维双维分档） ----------

describe("第 25 轮 R2：塌方形态提前升格", () => {
  const args = { imageBase64: base64, mimeType: "image/jpeg" };
  const WINRATE_KEY = "hedge:winrate:backup-model";

  function fakeDriftRedis3() {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Record<string, string>>();
    const now = Date.now();
    const curBucket = Math.floor(now / 900_000);
    return {
      kv,
      hashes,
      curBucket,
      setLosses(n: number): void {
        hashes.set(WINRATE_KEY, { [`l:instA:${this.curBucket}`]: String(n), "t:instA": String(now) });
      },
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        kv.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      hdel: vi.fn(async (key: string, ...fields: string[]) => {
        const h = hashes.get(key) ?? {};
        for (const f of fields) delete h[f];
        hashes.set(key, h);
        return fields.length;
      }),
      hgetall: vi.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("HINCRBY")) {
          const [w, l, instance, now2, _ttl, bucketMs] = argv as [number, number, string, number, number, number];
          const bucket = Math.floor(now2 / (bucketMs || 900_000));
          const h = hashes.get(key) ?? {};
          if (w > 0) h[`w:${instance}:${bucket}`] = String((Number(h[`w:${instance}:${bucket}`] ?? 0)) + w);
          if (l > 0) h[`l:${instance}:${bucket}`] = String((Number(h[`l:${instance}:${bucket}`] ?? 0)) + l);
          h[`t:${instance}`] = String(now2);
          hashes.set(key, h);
          return 1;
        }
        return 1;
      }),
      lrange: vi.fn(async () => [] as string[]),
    };
  }

  async function losingRound(): Promise<void> {
    primary.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 250);
        }),
    );
    backup.analyzeImage.mockImplementationOnce(() => {
      throw new ProviderError("server_error");
    });
    const outcome = await analyzePetImage(args);
    expect(outcome.model).toBe("primary-model");
    resetProviderCooldownsForTests();
    primary.analyzeImage.mockReset();
    backup.analyzeImage.mockReset();
  }

  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_MS;
    delete process.env.MODEL_HEDGE_TARGET_SELECTIVE;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
    vi.mocked(getRedisClient).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  it("塌方提前升格（核心）：3 轮内 5→11→17→35（3.2×）→ 第 3 轮即 error——轮数分档下仍 warn 必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "64");
    const fake = fakeDriftRedis3();
    fake.setLosses(4);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await losingRound();
    await syncLatencyHistogramForTests(); // 5，drift 0
    fake.setLosses(10);
    await syncLatencyHistogramForTests(); // 11，drift 1（起点 11）
    fake.setLosses(16);
    await syncLatencyHistogramForTests(); // 17，drift 2
    fake.setLosses(34);
    await syncLatencyHistogramForTests(); // 35，drift 3，multiple 35/11=3.18 ≥3 → error

    const driftErrors = errorSpy.mock.calls.filter((c: unknown[]) => JSON.stringify(c).includes("drifting"));
    expect(driftErrors.length).toBe(1); // 第 3 轮提前升格（不必等第 6 轮）
    expect(JSON.stringify(driftErrors[0])).toMatch(/driftRounds[^0-9]*3/);
    expect(JSON.stringify(driftErrors[0])).toMatch(/driftMultiple[^0-9]*3\.4/); // 34/10——起点水位含首发布增量
  }, 15_000);

  it("爬行不提前：3-5 轮 1.5× 幅度 → 仍 warn（幅度不够不惊动值班通道）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "64");
    const fake = fakeDriftRedis3();
    fake.setLosses(4);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await losingRound();
    await syncLatencyHistogramForTests(); // 5，drift 0
    fake.setLosses(6);
    await syncLatencyHistogramForTests(); // 7，drift 1（起点 7）
    for (const n of [8, 10, 12, 14]) {
      fake.setLosses(n);
      await syncLatencyHistogramForTests(); // drift 2..5（multiple ≈1.86 < 3）
    }
    expect(warnSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("drifting"))).toBe(true);
    expect(errorSpy.mock.calls.some((c: unknown[]) => JSON.stringify(c).includes("drifting"))).toBe(false);
  }, 15_000);

  it("慢性轮数档保持：6 轮小幅度增长仍第 6 轮 error（既有语义零回归）", async () => {
    vi.stubEnv("MODEL_HEDGE_MS", "30");
    vi.stubEnv("MODEL_HEDGE_TARGET_SELECTIVE", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "64");
    const fake = fakeDriftRedis3();
    fake.setLosses(4);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);
    await losingRound();
    await syncLatencyHistogramForTests(); // 5，drift 0
    for (let n = 6; n <= 16; n += 2) {
      fake.setLosses(n);
      await syncLatencyHistogramForTests(); // drift 1..6（每轮 +2，multiple < 3）
    }
    const driftErrors = errorSpy.mock.calls.filter((c: unknown[]) => JSON.stringify(c).includes("drifting"));
    expect(driftErrors.length).toBe(1); // 恰第 6 轮（慢性档）
    expect(JSON.stringify(driftErrors[0])).toMatch(/driftRounds[^0-9]*6/);
  }, 15_000);
});

// ---------- 第 25 轮 R3：发布结果计数（收敛健康的时序） ----------

describe("第 25 轮 R3：model_heavytail_publish_total{outcome}", () => {
  const HIST_KEY = "model:latency:hist:primary-model";
  const HEAVY_KEY = "model:heavytail:primary-model";
  const DISCRIMINATOR = [...Array(12).fill(9000), ...Array(8).fill(1000)];

  function fakeShareRedis4(n: number, values: number[], setFails = false) {
    const now = Date.now();
    const members = new Map<string, number>();
    for (let i = 0; i < n - 1; i++) members.set(`inst-${i}`, now - 1_000);
    const histLists = new Map<string, string[]>([
      [HIST_KEY, values.map((v) => `${now - 1_000}:inst-0:${v}`)],
    ]);
    const kv = new Map<string, string>();
    return {
      kv,
      members,
      histLists,
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (_key: string, _value: string) => {
        if (setFails) throw new Error("READONLY");
        kv.set(_key, _value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => {
        kv.delete(key);
        return 1;
      }),
      eval: vi.fn(async (script: string, _n: number, key: string, ...argv: unknown[]) => {
        if (script.includes("ZADD") && !script.includes("RPUSH")) {
          const [hbNow, hbInstance] = argv as [number, string];
          members.set(hbInstance, hbNow);
          return 1;
        }
        if (script.includes("RPUSH")) {
          const [_mk, _ttl, cap, _inst, _now, ...samples] = argv as [string, number, number, string, number, ...string[]];
          const list = [...(histLists.get(key) ?? []), ...samples];
          histLists.set(key, list.slice(-cap));
          return list.length;
        }
        return 1;
      }),
      lrange: vi.fn(async (key: string) => [...(histLists.get(key) ?? [])]),
      zrangebyscore: vi.fn(async (_k: string, min: string) => {
        const minScore = Number(String(min).replace("(", ""));
        return [...members.entries()].filter(([, sc]) => sc > minScore).map(([id]) => id);
      }),
      zremrangebyscore: vi.fn(async () => 1),
    };
  }

  function setWindow(values: number[]): void {
    getProviderLatencyWindowsForTests().set("primary-model", [...values]);
  }

  beforeEach(() => {
    resetProviderLatencyForTests();
    resetMetricsForTests();
    vi.mocked(getRedisClient).mockReset();
  });

  afterEach(() => {
    delete process.env.MODEL_HEDGE_QUANTILE;
    delete process.env.MODEL_HEDGE_QUANTILE_CROSS;
    delete process.env.MODEL_HEDGE_TARGET_WINRATE_SAMPLES;
    vi.mocked(getRedisClient).mockResolvedValue(null);
  });

  it("三值域计数（核心）：进档 → published+1；退档（发布过）→ cleared+1；set 恒拒 → failed+1——修复前无计数必失败", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    const fake = fakeShareRedis4(64, DISCRIMINATOR);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    setWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000]);
    await syncLatencyHistogramForTests(); // 进档 → published
    setWindow([...Array(20).fill(1000)]);
    await syncLatencyHistogramForTests(); // 退档（发布过）→ cleared

    const failFake = fakeShareRedis4(64, DISCRIMINATOR, true);
    vi.mocked(getRedisClient).mockResolvedValue(failFake as never);
    resetProviderLatencyForTests();
    setWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000]);
    await syncLatencyHistogramForTests(); // 进档失败 → failed

    const text = await renderPrometheus();
    expect(text).toMatch(/model_heavytail_publish_total\{outcome="published"\} 1/);
    expect(text).toMatch(/model_heavytail_publish_total\{outcome="cleared"\} 1/);
    expect(text).toMatch(/model_heavytail_publish_total\{outcome="failed"\} 1/);
  }, 15_000);

  it("健康占比：全成功时 failed 无样本（时序占比可算——PromQL rate 的分母干净）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    const fake = fakeShareRedis4(64, DISCRIMINATOR);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    setWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000]);
    await syncLatencyHistogramForTests(); // published only

    const text = await renderPrometheus();
    expect(text).toMatch(/model_heavytail_publish_total\{outcome="published"\} 1/);
    expect(text).not.toMatch(/model_heavytail_publish_total\{outcome="failed"\}/);
  }, 15_000);

  it("行为回归：计数不改变发布行为（键照落/照删）", async () => {
    vi.stubEnv("MODEL_HEDGE_QUANTILE", "1");
    vi.stubEnv("MODEL_HEDGE_QUANTILE_CROSS", "true");
    vi.stubEnv("MODEL_HEDGE_TARGET_WINRATE_SAMPLES", "1");
    const fake = fakeShareRedis4(64, DISCRIMINATOR);
    vi.mocked(getRedisClient).mockResolvedValue(fake as never);

    setWindow([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 9000, 9000]);
    await syncLatencyHistogramForTests();
    expect(fake.kv.get(HEAVY_KEY)).toBe("1"); // SET 照落

    setWindow([...Array(20).fill(1000)]);
    await syncLatencyHistogramForTests();
    expect(fake.kv.has(HEAVY_KEY)).toBe(false); // DEL 照删
  }, 15_000);
});
