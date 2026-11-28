import { envNumber } from "./env";
import { logEvent } from "./logger";

/**
 * 优雅停机与在途请求排水（第 4 轮 R3）。
 * 此前 docker stop / 滚动更新发 SIGTERM 时，在途模型调用（最长 55s）被直接砍断：
 * 用户看到网络错误、供应商费用已花、用量统计可能丢失。
 * 排水流程：SIGTERM/SIGINT → 置 draining（readiness 立即 503，LB 停止路由新请求；
 * analyze 入口拒绝新请求）→ 等待在途归零或 DRAIN_TIMEOUT_MS 超时 → 主动退出。
 *
 * 状态机自检（对照 ZCODE 红线「置位必有释放」）：
 * beginAnalyze 的在途计数由 route.ts 的外层 try/finally 保证 endAnalyze，
 * 授予点（beginAnalyze 返回 true）与 try 入口之间无可抛出语句。
 */

let draining = false;
let inFlight = 0;

export function isDraining(): boolean {
  return draining;
}

export function getDrainState(): { draining: boolean; inFlight: number } {
  return { draining, inFlight };
}

/** analyze 入口登记：draining 中返回 false（调用方返回 50301/DRAINING，不发起模型调用） */
export function beginAnalyze(): boolean {
  if (draining) return false;
  inFlight += 1;
  return true;
}

/** analyze 出口归还（route.ts 外层 finally 调用，任何退出路径都会经过） */
export function endAnalyze(): void {
  if (inFlight > 0) inFlight -= 1;
}

/**
 * 排水阶段（第 6 轮 R2 起独立导出）：置 draining → 等待在途归零或超时。
 * 与退出动作（process.exit）分离后，轮询循环本身可被假时钟驱动的测试覆盖。
 */
export async function runDrainPhase(signal: string): Promise<{ drainedMs: number; timedOut: boolean }> {
  draining = true;
  const startedAt = Date.now();
  const timeoutMs = envNumber("DRAIN_TIMEOUT_MS", 10_000);
  logEvent("warn", "lifecycle", {
    msg: "drain started, waiting for in-flight requests",
    signal,
    inFlight,
    timeoutMs,
  });
  const deadline = Date.now() + timeoutMs;
  while (inFlight > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const timedOut = inFlight > 0;
  logEvent("warn", "lifecycle", {
    msg: "drain complete, exiting",
    signal,
    inFlight,
    drainedMs: Date.now() - startedAt,
  });
  return { drainedMs: Date.now() - startedAt, timedOut };
}

async function drainAndExit(signal: string): Promise<void> {
  await runDrainPhase(signal);
  // 计数器归零 ≠ 副作用完成（第 6 轮 R2/F4）：inFlight 归零只代表「响应已发出」，
  // route.ts 的 void release() 是异步在途的——此刻直接 exit 会把租约残留给新实例，
  // 滚动更新窗口内新实例被幽灵槽占满至租约到期（默认 60s），
  // 且 analyze_concurrency_in_flight 会显示为真实高负载，排障方向被误导。
  await flushDrainHooks();
  process.exit(0);
}

// ---------- 排水收尾钩子（第 6 轮 R2：依赖倒置，避免循环依赖） ----------

/**
 * 排水完成、进程退出前的收尾钩子：返回「未完成的异步副作用数」，超时由注册方自带
 * （Redis 不可达时不得让排水卡死到被 SIGKILL——租约 TTL 是最终兜底）。
 *
 * 依赖倒置：lifecycle 不 import 任何业务模块（保持纯基础设施地位）。已存在的依赖边
 * 是 stats.ts → lifecycle.ts 与 concurrency.ts → ratelimit.ts → redis.ts；若 lifecycle
 * 反向 import concurrency 即成环。因此由持有异步副作用的模块（concurrency 的租约释放）
 * 在自己的模块加载时调用 registerDrainHook 注册冲刷函数。
 */
type DrainHook = () => Promise<number>;
const drainHooks: DrainHook[] = [];

export function registerDrainHook(fn: DrainHook): void {
  drainHooks.push(fn);
}

/** 冲刷全部排水钩子：>0 的残留数记 warn（租约由 TTL 兜底回收）；钩子异常不得阻塞退出路径 */
export async function flushDrainHooks(): Promise<void> {
  for (const hook of drainHooks) {
    try {
      const left = await hook();
      if (left > 0) {
        // 第 10 轮 R2 起冲刷域从并发租约泛化到全部 fire-and-forget 副作用
        //（租约释放、用量/护栏记账写）——残留的最终兜底分别是租约 TTL 与下一次
        // 请求的重新判定
        logEvent("warn", "lifecycle", {
          msg: "exiting with unfinished async side effects (leases/accounting writes); lease TTL / next-request recheck is the final backstop",
          unfinished: left,
        });
      }
    } catch (e) {
      logEvent("warn", "lifecycle", {
        msg: "drain hook failed, continuing exit",
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

// 仅非测试环境注册（vitest 的 NODE_ENV=test；防止测试进程被信号处理器劫持退出）。
// process.once 而非 on：第二次信号（运维等不及再发一次）走默认行为立即终止
if (process.env.NODE_ENV !== "test") {
  process.once("SIGTERM", () => void drainAndExit("SIGTERM"));
  process.once("SIGINT", () => void drainAndExit("SIGINT"));
}

// ---------- 测试隔离钩子 ----------

/** 模拟停机排水开始（不注册信号、不退出进程） */
export function beginDrainForTests(): void {
  draining = true;
}

/** 恢复初态 */
export function resetLifecycleForTests(): void {
  draining = false;
  inFlight = 0;
}
