/**
 * R0/P0-1 验收测试：熔断器半开探测权必须在探测结束时释放，无论结果如何。
 * 修复前：解析失败 / 整体超时中止 / MODEL_REJECTED / 未预期异常四条路径都不释放
 * halfOpenProbeInFlight，openedAt 非 0 时半开判定恒真 → 永久 blocks=true（不可逆停摆）。
 * 本文件的断言在修复前必然失败（circuitBlocksCall() 会返回 true）。
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/analyze/route";
import {
  acquireCircuitPermission,
  circuitBlocksCall,
  getCircuitState,
  getCircuitStateDetail,
  halfOpenProbeLimit,
  leakProbeSlotsForTests,
  recordCircuitFailure,
  releaseCircuitProbe,
  resetCircuit,
  type CircuitGate,
} from "@/lib/model/circuit";
import { analyzePetImage, setRetryBackoffForTests } from "@/lib/model";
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

const validModelOutput = {
  species: "dog",
  breed: { name: "金毛寻回犬", confidence: "high" },
  summary: "一只健康的成年犬。",
};

const mockProvider = {
  name: "mock-model",
  analyzeImage: vi.fn(),
};

async function callAnalyze(): Promise<{ status: number; code: number }> {
  const res = await POST(
    new NextRequest("http://localhost/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
      body: JSON.stringify({ image: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
    }),
  );
  return { status: res.status, code: ((await res.json()) as { code: number }).code };
}

/** 打开熔断并推进到半开态（探测权空闲）。须在 fake timers 下调用 */
async function openThenHalfOpen(): Promise<void> {
  mockProvider.analyzeImage.mockImplementation(() => {
    throw new ProviderError("timeout");
  });
  await callAnalyze(); // 失败 1-3
  await callAnalyze(); // 失败 4-5 → open，第 3 次尝试被拦截
  expect(getCircuitState()).toBe("open");
  vi.advanceTimersByTime(60_000);
  expect(getCircuitState()).toBe("half");
}

/**
 * 断言半开态仍有空闲探测槽：授予一个栅栏立即以无结论释放。
 * 升级前（探测权泄漏）blocks=true，本断言返回 false——判据不变，API 换代。
 */
function probeSlotFree(): boolean {
  const gate = acquireCircuitPermission();
  if (gate.blocked) return false;
  releaseCircuitProbe(gate, "inconclusive");
  return true;
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", "");
  // 既有 11 用例全部在单探测配置下保持通过（=1 与第 4 轮单探测语义逐条等价）；
  // 多探测行为在本文件末尾的「第 5 轮 R3」describe 中以默认值 3 验证
  vi.stubEnv("CIRCUIT_HALF_OPEN_PROBES", "1");
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0"); // 第 5 轮 R1：既有用例不感知内容寻址缓存
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
  vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
  vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
  setRetryBackoffForTests([0, 0]);
});

afterEach(() => {
  mockProvider.analyzeImage.mockReset();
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

// ---------- 核心判据 1：半开探测遇解析失败后能再次探测 ----------

describe("R0 半开探测遇解析失败（50201）后探测权被释放", () => {
  it("推进 60s 后仍可探测，再探测成功可回到 closed", async () => {
    // shouldAdvanceTime：让 sleep(0) 退避在假时钟下也能随真实时间推进
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openThenHalfOpen();

      // 探测请求：模型恢复期输出格式漂移 → 解析失败（修复前的死锁路径之一）
      mockProvider.analyzeImage.mockResolvedValue({ text: "这不是 JSON，模型还在漂移" });
      const probe = await callAnalyze();
      expect(probe.status).toBe(502);
      expect(probe.code).toBe(50201);

      vi.advanceTimersByTime(60_000);
      expect(getCircuitState()).toBe("half");
      // 修复前：探测权泄漏，此处 blocks=true，后续所有请求永久 50301
      expect(probeSlotFree()).toBe(true);

      mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
      const ok = await callAnalyze();
      expect(ok.status).toBe(200);
      expect(getCircuitState()).toBe("closed");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------- 核心判据 2/3/4：其余死锁路径同样释放探测权 ----------

describe("R0 半开探测遇整体超时中止（50401）后探测权被释放", () => {
  it("调用期间 signal 中止 → 50401，探测权已归还", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openThenHalfOpen();

      const controller = new AbortController();
      mockProvider.analyzeImage.mockImplementation(() => {
        controller.abort(); // 模拟接口整体 55s 超时触发 / 客户端断开
        throw new ProviderError("timeout");
      });
      await expect(
        analyzePetImage({
          imageBase64: jpegBuffer.toString("base64"),
          mimeType: "image/jpeg",
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ code: 50401 });

      expect(getCircuitState()).toBe("half");
      expect(probeSlotFree()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("R0 半开探测遇 MODEL_REJECTED（50201）后探测权被释放", () => {
  it("供应商拒绝输入 → 50201 + MODEL_REJECTED，探测权已归还", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openThenHalfOpen();

      mockProvider.analyzeImage.mockImplementation(() => {
        throw new ProviderError("rejected");
      });
      await expect(
        analyzePetImage({ imageBase64: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
      ).rejects.toMatchObject({ code: 50201, reason: "MODEL_REJECTED" });

      expect(getCircuitState()).toBe("half");
      expect(probeSlotFree()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("R0 半开探测遇未预期异常（50001）后探测权被释放", () => {
  it("非 ProviderError/SchemaParseError 的抛错 → 50001，探测权已归还", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openThenHalfOpen();

      mockProvider.analyzeImage.mockImplementation(() => {
        throw new Error("unexpected");
      });
      await expect(
        analyzePetImage({ imageBase64: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
      ).rejects.toMatchObject({ code: 50001 });

      expect(getCircuitState()).toBe("half");
      expect(probeSlotFree()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------- 对照组：既有语义不得回归 ----------

describe("R0 对照组：半开探测遇服务层失败仍重新熔断", () => {
  it("server_error → open（reopen 路径），再推进 60s 可再次探测", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openThenHalfOpen();

      mockProvider.analyzeImage.mockImplementation(() => {
        throw new ProviderError("server_error");
      });
      await expect(
        analyzePetImage({ imageBase64: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
      ).rejects.toMatchObject({ code: 50301 });
      expect(getCircuitState()).toBe("open"); // reopen，而非停在 half

      vi.advanceTimersByTime(60_000);
      expect(getCircuitState()).toBe("half");
      expect(probeSlotFree()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("R0 对照组：半开探测成功关闭熔断并清零失败计数", () => {
  it("探测成功 → closed；此后的失败从 0 重新计数（3 次失败不再触发熔断）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openThenHalfOpen();

      mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
      const outcome = await analyzePetImage({
        imageBase64: jpegBuffer.toString("base64"),
        mimeType: "image/jpeg",
      });
      expect(outcome.result.species).toBe("dog");
      expect(getCircuitState()).toBe("closed");

      // consecutiveFailures 已归零：3 次服务层失败（单请求全部尝试）不足以重新熔断
      mockProvider.analyzeImage.mockImplementation(() => {
        throw new ProviderError("timeout");
      });
      await expect(
        analyzePetImage({ imageBase64: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
      ).rejects.toMatchObject({ code: 50401 });
      expect(getCircuitState()).toBe("closed");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------- R4.3：客户端中止不计入熔断 ----------

describe("R4.3 客户端中止（aborted）不推进熔断失败计数", () => {
  it("连续 6 次 aborted 后熔断器仍 closed，且每次请求只调用一次（不重试）", async () => {
    mockProvider.analyzeImage.mockImplementation(() => {
      throw new ProviderError("aborted");
    });
    for (let i = 0; i < 6; i++) {
      await expect(
        analyzePetImage({ imageBase64: jpegBuffer.toString("base64"), mimeType: "image/jpeg" }),
      ).rejects.toMatchObject({ code: 50401 });
    }
    // aborted 不在 SERVICE_FAILURES：连续 6 次（超过阈值 5）也不得熔断
    expect(getCircuitState()).toBe("closed");
    // 客户端已断开，重试无意义：每个请求恰 1 次调用而非 3 次
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(6);
  });
});

// ---------- 非半开态下的释放入口为无操作 ----------

describe("R0 releaseCircuitProbe(inconclusive) 在非半开态为无操作", () => {
  it("closed 态调用后仍 closed；open 态调用后仍 open（openedAt 未被清零）", () => {
    vi.useFakeTimers();
    try {
      // 非探测栅栏（closed 态常规 attempt 的释放）
      const closedGate: CircuitGate = { blocked: false, probe: false, era: 0 };
      releaseCircuitProbe(closedGate, "inconclusive");
      expect(getCircuitState()).toBe("closed");

      // open 态：closed 期授予的非探测栅栏晚到释放（inconclusive 无操作）
      for (let i = 0; i < 5; i++) recordCircuitFailure();
      expect(getCircuitState()).toBe("open");
      releaseCircuitProbe(closedGate, "inconclusive");
      expect(getCircuitState()).toBe("open"); // openedAt 未被清零（否则会是 closed）
    } finally {
      vi.useRealTimers();
    }
  });

  it("探测进行中时其他请求仍被拦截（探测槽被占用 → blocks=true）", () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 5; i++) recordCircuitFailure();
      vi.advanceTimersByTime(60_000);
      // 第 6 轮 R1：用显式泄漏钩子构造「探测槽被占用」——circuitBlocksCall 已改为
      // 只读判定（CQS），不得再用它的副作用取走探测权
      leakProbeSlotsForTests(1);
      expect(circuitBlocksCall()).toBe(true); // 探测未归还前，其他请求被拦
      expect(getCircuitStateDetail().probesInFlight).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------- 第 6 轮 R1/F9：CQS 守卫——只读判定不得有写副作用 ----------

describe("第 6 轮 R1：circuitBlocksCall 只读判定（CQS）", () => {
  it("半开态连续调用 20 次 → probesInFlight 恒为 0、恒返回 false（修复前第 4 次起返回 true 且 probesInFlight=3，断言必失败）", () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 5; i++) recordCircuitFailure();
      vi.advanceTimersByTime(60_000); // 进入半开态
      for (let i = 0; i < 20; i++) {
        expect(circuitBlocksCall()).toBe(false); // 只读：怎么问都不消耗探测槽
        expect(getCircuitStateDetail().probesInFlight).toBe(0);
      }
      // 对照：真正的授予入口仍然可用——只读化没有破坏探测语义
      const gate = acquireCircuitPermission();
      expect(gate).toMatchObject({ blocked: false, probe: true });
      expect(getCircuitStateDetail().probesInFlight).toBe(1);
      releaseCircuitProbe(gate, "inconclusive");
      expect(getCircuitStateDetail().probesInFlight).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closed 态与 open 态下的只读判定照常工作（open=true / closed=false）", () => {
    vi.useFakeTimers();
    try {
      expect(circuitBlocksCall()).toBe(false); // closed
      for (let i = 0; i < 5; i++) recordCircuitFailure();
      expect(circuitBlocksCall()).toBe(true); // open
      expect(getCircuitStateDetail().probesInFlight).toBe(0); // 判定未留下任何状态
    } finally {
      vi.useRealTimers();
    }
  });

  it("死锁不可自愈的反向断言：泄漏全部探测槽后 acquire 永久 blocked，唯有 resetCircuit 恢复——把 F9 的事实固化成文档性测试", () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 5; i++) recordCircuitFailure();
      vi.advanceTimersByTime(60_000); // half
      leakProbeSlotsForTests(halfOpenProbeLimit());
      expect(acquireCircuitPermission().blocked).toBe(true); // 探测槽占满：无授予
      // 无自愈路径：recordCircuitSuccess 需要一次成功探测，而探测必须先 acquire；
      // 推进时间也不重置任何计数器（HALF_OPEN_STUCK_MS 只报警不重置）
      vi.advanceTimersByTime(10 * 60_000);
      expect(acquireCircuitPermission().blocked).toBe(true);
      expect(getCircuitState()).toBe("half");
      // 唯一出路：进程重启（测试中即 resetCircuit）
      resetCircuit();
      vi.advanceTimersByTime(0);
      expect(acquireCircuitPermission().blocked).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------- 第 4 轮 R0/F1：授予点与保护域之间的顺序缝隙 ----------

describe("第 4 轮 R0：整体中止检查先于探测权授予", () => {
  it("半开态 + 退避期间整体中止 → 50401 且探测权未被泄漏（修复前 blocks=true 永久滞留）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openThenHalfOpen();

      setRetryBackoffForTests([5000, 5000]);
      const controller = new AbortController();
      // attempt 1（半开探测）：解析失败 → inconclusive 归还探测权，状态保持 half
      //（mockClear 只清计数：openThenHalfOpen 留下的 5 次历史不影响本用例判读）
      mockProvider.analyzeImage.mockClear();
      mockProvider.analyzeImage.mockResolvedValueOnce({ text: "不是 JSON，模型还在漂移" });
      const pending = analyzePetImage({
        imageBase64: jpegBuffer.toString("base64"),
        mimeType: "image/jpeg",
        signal: controller.signal,
      });
      // 立即挂接处理，避免拒绝发生在断言 attach 之前造成 unhandled rejection 告警
      pending.catch(() => undefined);
      // 冲刷微任务：确保 attempt 1 完整结束（finally 已归还探测权），请求停在退避 sleep(5000)
      await vi.advanceTimersByTimeAsync(0);
      expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1);

      // 退避期间整体 55s 超时到点（旧顺序：此刻 attempt 2 会先 circuitBlocksCall() 授予探测权，
      // 再被中止检查抛出 50401，探测权从此滞留 → 半开态永久 blocks=true）
      controller.abort();
      await vi.advanceTimersByTimeAsync(5000); // 退避结束，attempt 2 的检查序列执行
      await expect(pending).rejects.toMatchObject({ code: 50401 });

      // 泄漏判定：中止路径不得消耗探测权——半开态仍可探测
      vi.advanceTimersByTime(60_000);
      expect(getCircuitState()).toBe("half");
      expect(probeSlotFree()).toBe(true);
    } finally {
      setRetryBackoffForTests([0, 0]);
      vi.useRealTimers();
    }
  });

  it("进入循环前信号已中止 → 50401 且不发起任何供应商调用", async () => {
    const controller = new AbortController();
    controller.abort();
    mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
    await expect(
      analyzePetImage({
        imageBase64: jpegBuffer.toString("base64"),
        mimeType: "image/jpeg",
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 50401 });
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
    expect(getCircuitState()).toBe("closed");
  });
});


// ---------- 第 5 轮 R3：半开多探测（渐进恢复，resilience4j half-open trial 语义） ----------

describe("第 5 轮 R3：半开多探测（N=3）", () => {
  /** 假时钟下：5 次失败 → open → 推进 60s → half */
  function enterHalfOpen(): void {
    for (let i = 0; i < 5; i++) recordCircuitFailure();
    vi.advanceTimersByTime(60_000);
    expect(getCircuitState()).toBe("half");
  }

  afterEach(() => {
    vi.stubEnv("CIRCUIT_HALF_OPEN_PROBES", "1"); // 恢复本文件其余用例的单探测等价配置
  });

  it("半开态并发放行 3 个探测，第 4 个被拦（单探测版第 2 个即被拦——升级前必失败）", () => {
    vi.stubEnv("CIRCUIT_HALF_OPEN_PROBES", "3");
    vi.useFakeTimers();
    try {
      enterHalfOpen();
      const gates = [
        acquireCircuitPermission(),
        acquireCircuitPermission(),
        acquireCircuitPermission(),
        acquireCircuitPermission(),
      ];
      expect(gates.slice(0, 3).every((g) => !g.blocked && g.probe)).toBe(true);
      expect(gates[3].blocked).toBe(true);
      // 无结论释放：归还槽位，不推进状态——下一个请求仍可探测
      for (const g of gates.slice(0, 3)) releaseCircuitProbe(g, "inconclusive");
      expect(getCircuitState()).toBe("half");
      expect(getCircuitStateDetail().probesInFlight).toBe(0);
      expect(probeSlotFree()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("3 个探测全部成功 → 熔断关闭，失败计数归零", () => {
    vi.stubEnv("CIRCUIT_HALF_OPEN_PROBES", "3");
    vi.useFakeTimers();
    try {
      enterHalfOpen();
      const gates = [
        acquireCircuitPermission(),
        acquireCircuitPermission(),
        acquireCircuitPermission(),
      ];
      releaseCircuitProbe(gates[0], "success");
      releaseCircuitProbe(gates[1], "success");
      expect(getCircuitState()).toBe("half"); // 2 个成功不够
      releaseCircuitProbe(gates[2], "success");
      expect(getCircuitState()).toBe("closed"); // 凑满 N=3 才关闭
      expect(getCircuitStateDetail().probeSuccesses).toBe(0); // 关闭时清零

      // 关闭后失败从 0 重新计数：3 次失败（单请求全部尝试）不再触发熔断
      for (let i = 0; i < 3; i++) recordCircuitFailure();
      expect(getCircuitState()).toBe("closed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("2 成功 + 1 服务层失败 → 立即 reopen；晚到的成功释放不得关闭（状态错配幂等，升级前不存在此路径）", () => {
    vi.stubEnv("CIRCUIT_HALF_OPEN_PROBES", "3");
    vi.useFakeTimers();
    try {
      enterHalfOpen();
      const [g1, g2, g3] = [
        acquireCircuitPermission(),
        acquireCircuitPermission(),
        acquireCircuitPermission(),
      ];
      releaseCircuitProbe(g1, "success");
      releaseCircuitProbe(g3, "success");
      expect(getCircuitStateDetail().probeSuccesses).toBe(2);
      // 第 3 个探测服务层失败 → 立即 reopen（纪元递增，探测计数清零）
      releaseCircuitProbe(g2, "service_failure");
      expect(getCircuitState()).toBe("open");

      // 晚到释放：g1/g3 已释放过；用重开前授予的假想栅栏验证 era 不匹配路径——
      // 构造同 era 的迟到成功（era 已在 reopen 时递增，此处直接复用旧 gate 语义）
      const staleGate: CircuitGate = { blocked: false, probe: true, era: g2.era };
      releaseCircuitProbe(staleGate, "success"); // 迟到的成功：不得推翻 reopen 决策
      expect(getCircuitState()).toBe("open");
      releaseCircuitProbe(staleGate, "service_failure"); // 迟到的失败：不得重复 reopen 刷新 openedAt
      expect(getCircuitState()).toBe("open");

      // 推进 60s → 新一轮半开（新纪元）：3 个新探测全部成功才关闭
      vi.advanceTimersByTime(60_000);
      expect(getCircuitState()).toBe("half");
      const fresh = [
        acquireCircuitPermission(),
        acquireCircuitPermission(),
        acquireCircuitPermission(),
      ];
      expect(fresh.every((g) => g.probe && g.era !== g2.era)).toBe(true);
      for (const g of fresh) releaseCircuitProbe(g, "success");
      expect(getCircuitState()).toBe("closed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("inconclusive 归还槽位但不清成功计数：2 成功 + 1 无结论后新探测可继续凑满", () => {
    vi.stubEnv("CIRCUIT_HALF_OPEN_PROBES", "3");
    vi.useFakeTimers();
    try {
      enterHalfOpen();
      const [g1, g2, g3] = [
        acquireCircuitPermission(),
        acquireCircuitPermission(),
        acquireCircuitPermission(),
      ];
      releaseCircuitProbe(g1, "success");
      releaseCircuitProbe(g2, "inconclusive"); // 无结论：仅归还槽位
      releaseCircuitProbe(g3, "success");
      expect(getCircuitState()).toBe("half");
      expect(getCircuitStateDetail().probeSuccesses).toBe(2);
      expect(getCircuitStateDetail().probesInFlight).toBe(0);

      const g4 = acquireCircuitPermission(); // 槽位已归还，可继续探测
      expect(g4.probe).toBe(true);
      releaseCircuitProbe(g4, "success");
      expect(getCircuitState()).toBe("closed"); // 3 个成功凑满
    } finally {
      vi.useRealTimers();
    }
  });

  it("假时钟全链（N=2）：5 败 → open → 60s → half → 2 探测成功 → closed", () => {
    vi.stubEnv("CIRCUIT_HALF_OPEN_PROBES", "2");
    vi.useFakeTimers();
    try {
      enterHalfOpen();
      const [a, b] = [acquireCircuitPermission(), acquireCircuitPermission()];
      expect(a.probe && b.probe).toBe(true);
      releaseCircuitProbe(a, "success");
      expect(getCircuitState()).toBe("half");
      releaseCircuitProbe(b, "success");
      expect(getCircuitState()).toBe("closed");
    } finally {
      vi.useRealTimers();
    }
  });
});
