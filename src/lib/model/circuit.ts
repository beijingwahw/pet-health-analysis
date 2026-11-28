import { envBoundedInt } from "../env";
import { logEvent } from "../logger";

/**
 * 熔断器（PRD 5.3）：连续 5 次服务层失败（超时/5xx/网络错误）→ 熔断 60s，
 * 期间直接返回 50301 不发起真实调用；半开态放行探测。
 * 模块级单例；测试间必须调用 resetCircuit()（PRD 12.3）。
 *
 * 渐进恢复（第 5 轮 R3，对标 resilience4j half-open trial requests）：
 * 半开态从「1 次探测定生死」升级为「N 次探测全部成功才关闭」（CIRCUIT_HALF_OPEN_PROBES，
 * 默认 3，1-10；=1 时与历史单探测语义逐条等价）。高错误率下不再「一次侥幸成功即全开、
 * 随即再熔断」抖动——恢复正常流量的置信度由探测数保证；任一探测服务层失败立即重新熔断。
 *
 * 晚到释放的状态错配（第 5 轮新增的一类邻接风险，ZCODE 红线「释放必须对状态错配幂等」）：
 * 多探测并发后，「授予 → 释放」之间熔断器可能已被兄弟探测 reopen 或关闭。释放时用
 * 授予纪元（gate.era）对照当前纪元识别晚到释放——一律不推进状态：
 * 迟到的单个成功不能推翻 reopen 决策，迟到的失败也不重复 reopen。
 */

export type CircuitState = "closed" | "open" | "half";

/**
 * 半开探测结果（R0/P0-1）：
 * - success：本次调用成功 → 计入探测成功数
 * - service_failure：模型仍故障 → 重新熔断 60s
 * - inconclusive：无结论（解析失败/调用方中止/未预期异常）→ 仅归还探测槽，状态不变
 */
export type ProbeOutcome = "success" | "service_failure" | "inconclusive";

const FAILURE_THRESHOLD = 5;
const OPEN_MS = 60_000;
export const DEFAULT_HALF_OPEN_PROBES = 3;

/** 半开态并发探测上限（1-10；1 = 历史单探测语义） */
export function halfOpenProbeLimit(): number {
  return envBoundedInt("CIRCUIT_HALF_OPEN_PROBES", DEFAULT_HALF_OPEN_PROBES, 1, 10);
}

let consecutiveFailures = 0;
let openedAt = 0; // 0 = 未熔断
let halfOpenProbesInFlight = 0;
let halfOpenProbeSuccesses = 0;
/** 授予纪元：每次 open/close 变迁递增，识别晚到释放 */
let probeEra = 0;

export function getCircuitState(): CircuitState {
  if (openedAt === 0) return "closed";
  return Date.now() - openedAt >= OPEN_MS ? "half" : "open";
}

/** 调用前置检查的结果：blocked=拦截；probe=本次放行持有半开探测槽；era=授予纪元 */
export interface CircuitGate {
  blocked: boolean;
  probe: boolean;
  era: number;
}

/**
 * 调用前置检查（原 circuitBlocksCall 的栅栏化演进）：
 * 返回 gate 而非 boolean——释放时需要知道本次是否持有探测槽及其纪元，
 * 这是「释放对状态错配幂等」的前提。
 */
export function acquireCircuitPermission(): CircuitGate {
  const state = getCircuitState();
  if (state === "open") return { blocked: true, probe: false, era: probeEra };
  if (state === "half") {
    if (halfOpenProbesInFlight >= halfOpenProbeLimit()) {
      return { blocked: true, probe: false, era: probeEra };
    }
    halfOpenProbesInFlight += 1; // 放行本次作为探测
    return { blocked: false, probe: true, era: probeEra };
  }
  return { blocked: false, probe: false, era: probeEra };
}

/**
 * 只读判定（CQS，第 6 轮 R1/F9 修正）：回答「此刻发起一次调用是否会被熔断拦截」，
 * 不授予探测槽、不改变任何状态，可安全重复调用。
 *
 * 修复前的实现是 acquireCircuitPermission().blocked——半开态会占用一个探测槽且把
 * gate 丢弃，调用方在类型上就没有归还手段；实测半开态调用 3 次即占满探测槽，
 * 此后永久 blocked=true（探测槽没有 TTL，recordCircuitSuccess/reopen 都需要先能
 * acquire），唯一出路是重启进程。只读谓词不得有不可撤销的写副作用（ZCODE 红线）。
 * 生产路径必须用 acquireCircuitPermission()/releaseCircuitProbe() 配对。
 */
export function circuitBlocksCall(): boolean {
  const state = getCircuitState();
  if (state === "open") return true;
  if (state === "half") return halfOpenProbesInFlight >= halfOpenProbeLimit();
  return false;
}

/**
 * 测试专用（第 6 轮 R1）：显式占用 N 个探测槽且不返回凭据，构造「探测槽滞留」场景。
 * 生产代码禁止调用——泄漏探测槽会导致半开态不可自愈停摆（这正是 F9 的缺陷形态）。
 * 此前 tests 用 circuitBlocksCall() 的副作用构造该场景，等于把缺陷当特性依赖。
 */
export function leakProbeSlotsForTests(count: number): void {
  halfOpenProbesInFlight += count;
}

export function recordCircuitSuccess(): void {
  consecutiveFailures = 0;
  openedAt = 0;
  halfOpenProbesInFlight = 0;
  halfOpenProbeSuccesses = 0;
  probeEra += 1;
}

export function recordCircuitFailure(): void {
  consecutiveFailures += 1;
  if (getCircuitState() === "half") {
    // 半开探测失败 → 重新熔断 60s
    reopen();
    return;
  }
  if (consecutiveFailures >= FAILURE_THRESHOLD && openedAt === 0) {
    reopen();
  }
}

function reopen(): void {
  const firstOpen = openedAt === 0;
  openedAt = Date.now();
  halfOpenProbesInFlight = 0;
  halfOpenProbeSuccesses = 0;
  probeEra += 1;
  if (firstOpen) {
    logEvent("error", "circuit", {
      msg: "circuit opened: 5 consecutive model failures",
      consecutiveFailures,
    });
  } else {
    logEvent("error", "circuit", { msg: "circuit re-opened: half-open probe failed" });
  }
}

/**
 * 探测/尝试释放入口（R0/P0-1）：调用方（model.ts）用 try/finally 保证所有退出路径都经过这里，
 * 不得依赖各失败分支显式调用。
 *
 * 两条释放路径：
 * - 非探测栅栏（closed 态常规 attempt）：success 归零失败计数 / service_failure 递增并可能
 *   首次开启熔断 / inconclusive 无操作——与历史语义一致
 * - 探测栅栏（half 态）：纪元已变迁（兄弟探测触发了 reopen 或凑满成功关闭）或状态已不在
 *   half → 晚到释放，仅记 warn，不推进状态；纪元一致且仍在 half → success 计入成功数
 *   （凑满 N 个才关闭）、service_failure 立即 reopen、inconclusive 仅归还槽位
 */
export function releaseCircuitProbe(gate: CircuitGate, outcome: ProbeOutcome): void {
  if (!gate.probe) {
    if (outcome === "success") {
      recordCircuitSuccess();
      return;
    }
    if (outcome === "service_failure") {
      recordCircuitFailure();
      return;
    }
    return; // inconclusive：无结论，无操作
  }

  if (gate.era !== probeEra || getCircuitState() !== "half") {
    // 晚到释放：授予之后熔断器已被兄弟探测 reopen / 关闭。迟到的成功不得推翻
    // reopen 决策，迟到的失败也不得重复 reopen——对状态错配幂等
    logEvent("warn", "circuit", {
      msg: "stale probe release ignored, circuit state changed since grant",
      outcome,
    });
    return;
  }

  if (outcome === "success") {
    halfOpenProbesInFlight -= 1;
    halfOpenProbeSuccesses += 1;
    if (halfOpenProbeSuccesses >= halfOpenProbeLimit()) {
      const probes = halfOpenProbeSuccesses;
      recordCircuitSuccess();
      logEvent("info", "circuit", { msg: "circuit closed after successful half-open probes", probes });
    }
    return;
  }
  if (outcome === "service_failure") {
    recordCircuitFailure(); // half 态 → reopen（清零探测计数 + 纪元递增）
    return;
  }
  // inconclusive：本次探测没有得出「模型已恢复」或「模型仍故障」的结论
  //（解析失败/调用方中止/未预期异常），保持熔断状态不变，仅归还探测槽。
  // 不递增 consecutiveFailures（无结论不得推高失败计数）；
  // 不修改 openedAt（半开判定仍由 OPEN_MS 推进，下一个请求可再次探测）。
  halfOpenProbesInFlight -= 1;
  logEvent("warn", "circuit", { msg: "half-open probe inconclusive, probe slot released" });
}

/** 测试隔离钩子（PRD 12.3：熔断器为模块级单例） */
export function resetCircuit(): void {
  consecutiveFailures = 0;
  openedAt = 0;
  halfOpenProbesInFlight = 0;
  halfOpenProbeSuccesses = 0;
  probeEra = 0;
}

// ---------- 半开态卡死的可观测判定（R2/P1-1） ----------

/** 半开探测卡死阈值：探测槽超过 5 分钟未归还视为状态机异常（正常单次探测 ≤55s） */
export const HALF_OPEN_STUCK_MS = 5 * 60_000;

export interface CircuitStateDetail {
  state: CircuitState;
  /** 距熔断开启经过的毫秒数（未熔断为 0） */
  openForMs: number;
  /** 当前在途探测数（第 5 轮 R3：boolean → 计数，多探测并发） */
  probesInFlight: number;
  /** 本轮半开已累计的探测成功数 */
  probeSuccesses: number;
}

/**
 * 供 /api/ready 判定「半开态卡死」（R2）：探测槽不应长期滞留，
 * 但若未来再次引入同类泄漏，readiness 返回 503 可让 Docker 重启容器、LB 摘除实例——
 * 把「永久静默停摆」降级为「自动重启 + 有告警」。
 */
export function getCircuitStateDetail(): CircuitStateDetail {
  return {
    state: getCircuitState(),
    openForMs: openedAt === 0 ? 0 : Date.now() - openedAt,
    probesInFlight: halfOpenProbesInFlight,
    probeSuccesses: halfOpenProbeSuccesses,
  };
}
