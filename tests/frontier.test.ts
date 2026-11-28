/**
 * 第 5 轮 R6：两把默认关闭的前沿开关验收测试。
 * - JSON_REPAIR（R6a）：截断 JSON 最小修复——修复前（开关关/不可修复）必然 50201；
 *   修复只救格式不救内容：核心字段不全照样失败；合法 JSON 永不进入修复路径
 * - MODEL_TIMEOUT_ADAPTIVE（R6b）：EWMA×3 自适应单次调用超时，clamp
 *   [MODEL_TIMEOUT_MIN_MS, MODEL_TIMEOUT_MS]；无样本用上限；开关关与历史逐字节等价
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  analyzePetImage,
  getProviderLatencySnapshot,
  resetProviderCooldownsForTests,
  resetProviderLatencyForTests,
  setRetryBackoffForTests,
} from "@/lib/model";
import { resetCircuit } from "@/lib/model/circuit";
import { parseAndValidateModelOutput, repairTruncatedJson, SchemaParseError } from "@/lib/schema";
import { createProviderFromEnv, ProviderError } from "@/lib/model/provider";
import { renderPrometheus, resetMetricsForTests } from "@/lib/metrics";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

const base64 = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(256, 0x7f),
]).toString("base64");

const mockProvider = { name: "mock-model", analyzeImage: vi.fn() };

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
  setRetryBackoffForTests([0, 0]);
});

beforeEach(() => {
  resetCircuit();
  resetProviderCooldownsForTests();
  resetProviderLatencyForTests();
});

afterEach(() => {
  mockProvider.analyzeImage.mockReset();
  vi.stubEnv("JSON_REPAIR", "");
  vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "");
});

afterAll(() => {
  vi.unstubAllEnvs();
  setRetryBackoffForTests([1000, 3000]);
});

// ---------- R6a：repairTruncatedJson 扫描器（纯函数） ----------

describe("R6a repairTruncatedJson：截断样例", () => {
  it("截断在字符串值中部：截去残尾补齐闭合符，前序完整成员保留", () => {
    const truncated = `{"species":"dog","breed":{"name":"金毛","confidence":"high"},"summary":"健康","supplements":[{"name":"鱼油`;
    const repaired = repairTruncatedJson(truncated);
    expect(repaired).not.toBeNull();
    expect(JSON.parse(repaired!)).toEqual({
      species: "dog",
      breed: { name: "金毛", confidence: "high" },
      summary: "健康",
    });
  });

  it("截断在数字尾部：EOF 字面量乐观视为完整", () => {
    const repaired = repairTruncatedJson(`{"species":"dog","breed":{"name":"金毛","confidence":"high"},"summary":"x","bcs":{"score":5`);
    expect(repaired).not.toBeNull();
    expect((JSON.parse(repaired!) as { bcs?: { score?: number } }).bcs?.score).toBe(5);
  });

  it("截断在键中部：丢弃残尾成员，安全截断点在上一完整值", () => {
    const repaired = repairTruncatedJson(`{"species":"dog","summary":"x","bre`);
    expect(repaired).toBe(`{"species":"dog","summary":"x"}`);
  });

  it("转义引号不误判字符串结束", () => {
    const repaired = repairTruncatedJson(`{"species":"dog","summary":"a\\"b","trailing":"cut`);
    expect(JSON.parse(repaired!)).toEqual({ species: "dog", summary: 'a"b' });
  });

  it("没有任何完整成员 → null（无从修复）", () => {
    expect(repairTruncatedJson(`{"a": `)).toBeNull();
    expect(repairTruncatedJson(`{`)).toBeNull();
  });
});

// ---------- R6a：开关集成（默认关零影响） ----------

describe("R6a JSON_REPAIR 开关", () => {
  const truncatedButCoreComplete =
    `{"species":"dog","breed":{"name":"金毛","confidence":"high"},"summary":"一只健康的成年犬。","missing_info":["a","b`;

  it("默认关：截断输出照常 SchemaParseError（与历史行为逐字节等价）", () => {
    expect(() => parseAndValidateModelOutput(truncatedButCoreComplete)).toThrow(SchemaParseError);
  });

  it("开启后：截断输出修复成功且核心字段齐全 → 通过两层校验", () => {
    vi.stubEnv("JSON_REPAIR", "true");
    const result = parseAndValidateModelOutput(truncatedButCoreComplete);
    expect(result.species).toBe("dog");
    expect(result.summary).toContain("健康");
  });

  it("修复只救格式不救内容：核心字段被截掉照样失败", () => {
    vi.stubEnv("JSON_REPAIR", "true");
    // summary 是核心字段且截断在其字符串中部 → 修复后仍缺 summary → 判失败
    expect(() =>
      parseAndValidateModelOutput(`{"species":"dog","breed":{"name":"金毛"},"summary":"截断`),
    ).toThrow(SchemaParseError);
  });

  it("合法 JSON 永不进入修复路径（行为与开关无关）", () => {
    vi.stubEnv("JSON_REPAIR", "true");
    const result = parseAndValidateModelOutput(
      JSON.stringify({ species: "cat", breed: { name: "英短" }, summary: "一只猫。" }),
    );
    expect(result.species).toBe("cat");
  });

  it("analyzePetImage 集成：开启后截断输出不再重试 3 次白烧 token", async () => {
    vi.stubEnv("JSON_REPAIR", "true");
    mockProvider.analyzeImage.mockResolvedValue({ text: truncatedButCoreComplete });
    const outcome = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    expect(outcome.result.species).toBe("dog");
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1); // 修复成功：不再重试
  });
});

// ---------- R6b：EWMA 自适应超时 ----------

describe("R6b MODEL_TIMEOUT_ADAPTIVE 开关", () => {
  function lastTimeoutMs(): number {
    const calls = mockProvider.analyzeImage.mock.calls;
    return (calls[calls.length - 1]?.[0] as { timeoutMs: number }).timeoutMs;
  }

  it("默认关：timeoutMs 恒等于 MODEL_TIMEOUT_MS（与历史逐字节等价）", async () => {
    vi.stubEnv("MODEL_TIMEOUT_MS", "45000");
    mockProvider.analyzeImage.mockResolvedValue({
      text: JSON.stringify({ species: "dog", breed: { name: "x" }, summary: "y" }),
    });
    await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    expect(lastTimeoutMs()).toBe(45000);
  });

  it("开启：无样本用上限；成功样本后 EWMA×3 生效并 clamp 到下限/上限", async () => {
    vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "true");
    vi.stubEnv("MODEL_TIMEOUT_MS", "45000");
    vi.stubEnv("MODEL_TIMEOUT_MIN_MS", "8000");
    mockProvider.analyzeImage.mockResolvedValue({
      text: JSON.stringify({ species: "dog", breed: { name: "x" }, summary: "y" }),
    });

    // 冷启动无样本：不猜，用上限
    await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    expect(lastTimeoutMs()).toBe(45000);

    // 灌入一个 4s 的成功样本（真实时钟：provider 立即返回，duration≈0 会把 EWMA 压到
    // 下限——改用直接构造：连续两次快速成功后 EWMA≈0ms → timeout = clamp = 下限 8000）
    await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    // 两次 ≈0ms 样本后 EWMA 趋近 0 → clamp 下限生效
    expect(lastTimeoutMs()).toBe(8000);
  });

  it("慢供应商不受自适应豁免：EWMA 高时被上限 clamp", async () => {
    vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "true");
    vi.stubEnv("MODEL_TIMEOUT_MS", "45000");
    vi.stubEnv("MODEL_TIMEOUT_MIN_MS", "8000");
    // provider 挂起 20s 后成功（假时钟推进）——EWMA=20000 → ×3=60000 → clamp 到 45000
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockProvider.analyzeImage.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(
              () => resolve({ text: JSON.stringify({ species: "dog", breed: { name: "x" }, summary: "y" }) }),
              20_000,
            );
          }),
      );
      const pending = analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      pending.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(20_000);
      await pending;

      mockProvider.analyzeImage.mockResolvedValue({
        text: JSON.stringify({ species: "dog", breed: { name: "x" }, summary: "y" }),
      });
      await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      expect(lastTimeoutMs()).toBe(45000); // 上限约束仍在，PRD 15.3 契约不破
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------- 第 10 轮 R3：截尾样本计入 EWMA（F4，MODEL_TIMEOUT_ADAPTIVE 域内） ----------

describe("第 10 轮 R3：超时截尾样本计入 EWMA", () => {
  const validModelOutput = {
    species: "dog",
    breed: { name: "金毛寻回犬", confidence: "high" },
    summary: "一只健康的成年犬。",
  };

  function attemptTimeoutMs(i: number): number {
    return (mockProvider.analyzeImage.mock.calls[i]?.[0] as { timeoutMs: number }).timeoutMs;
  }

  it("超时后超时上限回升（核心）：EWMA 预置 5000 + 全部 attempt 超时 → 截尾样本逐次推高，attempt 2 超时 18000 > 15000（修复前 EWMA 冻结 5000、三次 attempt 全 15000，断言必失败；第 11 轮 R4 起截尾走阻尼系数 0.1，链值随之下调）", async () => {
    vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "true");
    vi.stubEnv("MODEL_TIMEOUT_MS", "45000");
    vi.stubEnv("MODEL_TIMEOUT_MIN_MS", "8000");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // 预置 EWMA=5000：一次真实成功、耗时恰 5000ms（假时钟驱动 mock 内部定时）
      mockProvider.analyzeImage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 5_000);
          }),
      );
      const warmup = analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      warmup.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      await warmup;
      expect(getProviderLatencySnapshot()).toEqual([{ name: "mock-model", ewmaMs: 5_000 }]);

      mockProvider.analyzeImage.mockImplementation(() => {
        throw new ProviderError("timeout");
      });
      await expect(
        analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" }),
      ).rejects.toMatchObject({ code: 50401 });
      // 超时序列（阻尼 0.1）：15000（EWMA 5000×3）→ 18000（截尾计入后 EWMA 6000×3）→ 21600（7200×3）
      expect(attemptTimeoutMs(1)).toBe(15_000);
      expect(attemptTimeoutMs(2)).toBe(18_000);
      expect(attemptTimeoutMs(3)).toBe(21_600);
      // EWMA 链：5000 → 6000 → 7200 → 8640（截尾样本只会抬升，单向保守；速率被阻尼）
      expect(getProviderLatencySnapshot()[0]?.ewmaMs).toBe(8_640);
    } finally {
      vi.useRealTimers();
    }
  });

  it("成功样本照常更新：截尾抬高后的快速成功样本把 EWMA 拉回（回落路径不失效，成功 alpha 不受截尾阻尼影响）", async () => {
    vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "true");
    vi.stubEnv("MODEL_TIMEOUT_MS", "45000");
    try {
      // 首次 attempt 无样本 → 超时=45000 上限 → 截尾计入 EWMA=45000（首样本直采，阻尼不影响）
      mockProvider.analyzeImage.mockImplementationOnce(() => {
        throw new ProviderError("timeout");
      });
      // attempt 2 立即成功（真实时钟 duration≈0）：EWMA = 45000×0.7 + ≈0×0.3 ≈ 31500
      mockProvider.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });
      const outcome = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      expect(outcome.result.species).toBe("dog");
      const ewma = getProviderLatencySnapshot()[0]?.ewmaMs ?? 0;
      expect(ewma).toBeGreaterThan(31_000);
      expect(ewma).toBeLessThan(45_000); // 被成功样本拉回
    } finally {
      vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "");
    }
  });

  it("adaptive 关闭：超时后 snapshot 不变（零路径等价——gauge 口径不受截尾改造影响）", async () => {
    mockProvider.analyzeImage.mockImplementation(() => {
      throw new ProviderError("timeout");
    });
    await expect(analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" })).rejects.toMatchObject(
      { code: 50401 },
    );
    expect(getProviderLatencySnapshot()).toEqual([]); // 无任何样本（成功/截尾均无）
  });
});

// ---------- 第 11 轮 R4：截尾样本置信度阻尼（CENSORED_EWMA_ALPHA） ----------

describe("第 11 轮 R4：截尾样本置信度阻尼", () => {
  const validModelOutput = {
    species: "dog",
    breed: { name: "金毛寻回犬", confidence: "high" },
    summary: "一只健康的成年犬。",
  };

  function attemptTimeoutMsAt(i: number): number {
    return (mockProvider.analyzeImage.mock.calls[i]?.[0] as { timeoutMs: number }).timeoutMs;
  }

  /** 假时钟 warmup：灌入一次恰好 5000ms 的成功样本，EWMA 精确 = 5000 */
  async function warmupEwma5000(): Promise<void> {
    mockProvider.analyzeImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 5_000);
        }),
    );
    const warmup = analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    warmup.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await warmup;
    expect(getProviderLatencySnapshot()[0]?.ewmaMs).toBe(5_000);
    mockProvider.analyzeImage.mockClear();
  }

  it("单次截尾不再一步到顶（核心）：EWMA 5000 + 一次 15000 截尾 → EWMA=6000（修复前 17000）、下一 attempt 超时 18000 ≠ ceiling", async () => {
    vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "true");
    vi.stubEnv("MODEL_TIMEOUT_MS", "45000");
    vi.stubEnv("MODEL_TIMEOUT_MIN_MS", "8000");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await warmupEwma5000();
      // attempt1 超时（截尾样本）→ attempt2 走 rejected 短路（不产生任何延迟样本，
      // EWMA 停在截尾后的值——单次截尾的推高效果得以精确观测）
      mockProvider.analyzeImage
        .mockImplementationOnce(() => {
          throw new ProviderError("timeout");
        })
        .mockImplementationOnce(() => {
          throw new ProviderError("rejected");
        });
      await expect(
        analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" }),
      ).rejects.toMatchObject({ code: 50201, modelInvoked: true });
      // 阻尼链：5000×0.9 + 15000×0.1 = 6000（修复前 alpha 0.3 → 17000，×3=51000 → clamp 45000 一步到顶）
      expect(getProviderLatencySnapshot()[0]?.ewmaMs).toBe(6_000);
      expect(attemptTimeoutMsAt(0)).toBe(15_000); // attempt1：EWMA 5000×3
      expect(attemptTimeoutMsAt(1)).toBe(18_000); // attempt2 的超时求解：6000×3（修复前 45000）
    } finally {
      vi.useRealTimers();
    }
  });

  it("持续截尾仍单调逃逸（阻尼不封顶）：连续两个全超时请求 → 每个截尾样本都推高 EWMA、attempt 超时链严格递增", async () => {
    vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "true");
    vi.stubEnv("MODEL_TIMEOUT_MS", "45000");
    vi.stubEnv("MODEL_TIMEOUT_MIN_MS", "8000");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await warmupEwma5000();
      mockProvider.analyzeImage.mockImplementation(() => {
        throw new ProviderError("timeout");
      });
      await expect(
        analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" }),
      ).rejects.toMatchObject({ code: 50401 });
      const afterFirst = getProviderLatencySnapshot()[0]?.ewmaMs ?? 0;
      expect(afterFirst).toBe(8_640); // 5000→6000→7200→8640，逐次抬升
      resetCircuit(); // 首请求 3 连败已逼近熔断阈值（5）——清熔断计数，EWMA 单例保留
      await expect(
        analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" }),
      ).rejects.toMatchObject({ code: 50401 });
      const afterSecond = getProviderLatencySnapshot()[0]?.ewmaMs ?? 0;
      expect(afterSecond).toBeGreaterThan(afterFirst); // 仍在抬升——向下棘轮病理不回归
      expect(afterSecond).toBeGreaterThan(12_000); // 六个截尾样本后向 45000 收敛的可观测进度
      // 两请求共 6 个 attempt 的超时链严格递增（15000 < 18000 < 21600 < 25920 < …）
      const chain = Array.from({ length: 6 }, (_, i) => attemptTimeoutMsAt(i));
      for (let i = 1; i < chain.length; i++) {
        expect(chain[i]).toBeGreaterThan(chain[i - 1]!);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("成功样本的 alpha 不变（0.3）：两次不同耗时成功 1000→2000ms → EWMA=1300（截尾阻尼不外溢到成功通道）", async () => {
    vi.stubEnv("MODEL_TIMEOUT_ADAPTIVE", "true");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockProvider.analyzeImage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 1_000);
          }),
      );
      const first = analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      first.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      await first;
      expect(getProviderLatencySnapshot()[0]?.ewmaMs).toBe(1_000);

      mockProvider.analyzeImage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ text: JSON.stringify(validModelOutput) }), 2_000);
          }),
      );
      const second = analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      second.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(2_000);
      await second;
      // 成功通道维持 0.3：1000×0.7 + 2000×0.3 = 1300（若误用阻尼 0.1 会得到 1100）
      expect(getProviderLatencySnapshot()[0]?.ewmaMs).toBe(1_300);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------- 第 10 轮 R6：finish_reason=length 截断感知 ----------

describe("第 10 轮 R6：finish_reason=length 截断感知", () => {
  const validModelOutput = {
    species: "dog",
    breed: { name: "金毛寻回犬", confidence: "high" },
    summary: "一只健康的成年犬。",
  };
  const truncatedText = '{"species":"dog","summary":"被截断';

  beforeEach(() => {
    resetMetricsForTests();
  });

  it("截断原因进入反馈文案（开关开）：finishReason=length 的解析失败，重试 extraUserHint 含截断事实与压缩篇幅指令", async () => {
    vi.stubEnv("MODEL_RETRY_FEEDBACK", "true");
    try {
      mockProvider.analyzeImage
        .mockResolvedValueOnce({ text: truncatedText, finishReason: "length" })
        .mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });
      const outcome = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
      expect(outcome.result.species).toBe("dog");
      const hint = mockProvider.analyzeImage.mock.calls[1]?.[0]?.extraUserHint;
      expect(hint).toContain("截断");
      expect(hint).toContain("压缩");
    } finally {
      delete process.env.MODEL_RETRY_FEEDBACK;
    }
  });

  it("默认关等价（除指标打点）：反馈开关关闭时 extraUserHint 不注入，但截断指标照常计数（与开关正交）", async () => {
    mockProvider.analyzeImage
      .mockResolvedValueOnce({ text: truncatedText, finishReason: "length" })
      .mockResolvedValueOnce({ text: JSON.stringify(validModelOutput) });
    const outcome = await analyzePetImage({ imageBase64: base64, mimeType: "image/jpeg" });
    expect(outcome.result.species).toBe("dog");
    expect(mockProvider.analyzeImage.mock.calls[1]?.[0]?.extraUserHint).toBeUndefined();
    const text = await renderPrometheus();
    expect(text).toMatch(/^model_output_truncated_total 1$/m);
  });
});
