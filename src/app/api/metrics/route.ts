import { NextRequest, NextResponse } from "next/server";
import { guardAdmin } from "@/lib/admin";
import {
  getConcurrencySnapshot,
  getEventLoopDelayP99Seconds,
  fusionAttributionAvailable,
  getAdaptiveFusionScore,
  getAdaptiveFusionDominant,
  getAdaptiveOverloadedDims,
  getFairQueueSnapshot,
  getFairStallStreak,
  getGcPausePercent,
  getQueueDepth,
  resolveGlobalLimit,
} from "@/lib/concurrency";
import { getDrainState, isDraining } from "@/lib/lifecycle";
import { getActiveMemberCount, getHedgeFleetOutcomes, getHeavyTailEffective, getProviderCooldownSnapshot, getProviderLatencyQuantiles, getProviderLatencySnapshot, getWinrateFieldCount } from "@/lib/model";
import { getCircuitState } from "@/lib/model/circuit";
import { registerGauge, renderPrometheus } from "@/lib/metrics";
import { getCostFlagHealth } from "@/lib/stats";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Prometheus 指标暴露端点（第 5 轮 R4）。
 * guardAdmin 鉴权（与 /api/admin/stats 同一 Bearer Token）；文本暴露格式 0.0.4，
 * 供 Prometheus / Grafana Agent / VictoriaMetrics 直接抓取——单机 JSON 探活之外的
 * RED（Rate/Errors/Duration）与容量水位在这里成为一等公民。
 *
 * Accept 内容协商（第 6 轮 R4/R8a）：请求头含 application/openmetrics-text 时输出
 * OpenMetrics 1.0 形态（exemplar 挂 traceId、正文以 # EOF 结尾），否则保持 0.0.4
 * 与现状逐字节等价——Prometheus 2.x+ 原生按 Accept 协商，exemplar 只在协商后输出。
 *
 * 依赖业务状态的 gauge 在本路由注册（metrics.ts 保持纯基础设施、无循环依赖），
 * 渲染时惰性求值（含异步快照）。指标清单见 PRD 8.4。
 */

let gaugesRegistered = false;
function registerGauges(): void {
  if (gaugesRegistered) return;
  gaugesRegistered = true;
  registerGauge("model_circuit_state", "熔断器状态：0=closed 1=half 2=open", () => {
    const state = getCircuitState();
    return [{ value: state === "closed" ? 0 : state === "half" ? 1 : 2 }];
  });
  registerGauge("analyze_in_flight", "在途分析请求数（优雅停机排水计数）", () => [
    { value: getDrainState().inFlight },
  ]);
  registerGauge("draining", "优雅停机排水中：1=是 0=否", () => [{ value: isDraining() ? 1 : 0 }]);
  // 护栏标志持久化健康（第 6 轮 R0/F1）：0 = 本实例已触发护栏但 Redis 写失败——
  // 多实例下其他实例仍在放行付费调用，这是需人工介入（查 Redis maxmemory/noeviction）的告警态
  registerGauge("cost_flag_persisted", "成本护栏标志持久化：1=已持久化或未触发，0=本实例已触发但写失败", () => [
    { value: getCostFlagHealth().persisted ? 1 : 0 },
  ]);
  registerGauge("analyze_concurrency_in_flight", "全局并发槽占用数（准入控制）", async () => [
    { value: (await getConcurrencySnapshot()).globalInFlight },
  ]);
  // AIMD 自适应并发（第 6 轮 R8b）：当前生效上限 + 信号源本身——没有这两个 gauge，
  // 运维无法判断「上限为什么在变」；上限持续贴地板 = 本机资源不足，该扩容而非调参
  registerGauge("analyze_concurrency_limit", "当前生效的全局并发上限（自适应关闭时即 MAX_CONCURRENT_ANALYZE）", () => [
    { value: resolveGlobalLimit() },
  ]);
  // 排队准入上限（第 11 轮 R5）：等待者数是 CONCURRENCY_QUEUE_MAX 的信号源——
  // 持续贴顶 = 过载在向共享存储转嫁轮询压力，该扩容或调小上限
  registerGauge("analyze_concurrency_queue_depth", "准入排队等待者数（进程内；CONCURRENCY_QUEUE_MAX 的信号源）", () => [
    { value: getQueueDepth() },
  ]);
  // 跨实例公平队列全局视图（第 18 轮 R3）：全局在等深度（与进程内 queueDepth 口径分离）+
  // 队首票据剩余存续——持续贴近 0 = 队首滞留（容量恢复不足/授予路径阻塞）的告警形态
  // 滞留 streak（第 20 轮 R2）：连续滞留检查数——运维可告警化（≥5 触发 pager）
  registerGauge("analyze_concurrency_fair_stall_streak", "公平队列连续滞留检查数（缓解即清零；连续 ≥3 日志升格 error——结构性病征）", () => [
    { value: getFairStallStreak() },
  ]);
  registerGauge("analyze_concurrency_fair_depth", "跨实例公平队列全局在等深度（fair ZSET ZCARD；CROSS 关闭时为 0）", async () => {
    const snap = await getFairQueueSnapshot();
    return [{ value: snap.depth }];
  });
  // fleet 规模（第 19 轮 R4）：配额分母的枢纽——扩缩容后保护如何变化、掉线后如何收缩
  // winrate hash 字段数（第 21 轮 R3）：清理健康——持续增长=清理失效告警
  registerGauge("analyze_winrate_fields", "fleet 胜负 hash 的字段数（读回刷新；持续增长=窗外桶清理失效告警，稳定/回落=清理健康；MODEL_HEDGE_TARGET_WINRATE_SAMPLES 关闭时为 0）", () => [
    { value: getWinrateFieldCount() },
  ]);
  // fleet 胜负聚合（第 22 轮 R3）：挂起判定的中心变量出口——与判定同源（fleetWinrateFor
  // 单点——观测视图与判定视图读同一函数，边界时刻不分歧）；跨供应商一屏（全链目标
  // 健康水位一次抓取可见）；WINRATE 关闭空值域（不冒充观测）
  registerGauge("model_hedge_fleet_outcomes", "对冲目标 fleet 胜负聚合（挂起判定消费的中心变量：远端缓存∪待发布增量，Redis 不可达回落本地窗口；与判定同源 fleetWinrateFor 单点；MODEL_HEDGE_TARGET_WINRATE_SAMPLES 关闭时空值域）", () =>
    getHedgeFleetOutcomes().flatMap((p) => [
      { value: p.wins, labels: { provider: p.name, outcome: "win" } },
      { value: p.losses, labels: { provider: p.name, outcome: "loss" } },
    ]),
  );
  // 重尾档位生效状态（第 24 轮 R4）：perBucketFloorFor 同源镜像——共享机制的实际
  // 运转可见（多少实例在消费远端结论：origin=remote/both）；off=未生效；CROSS 关空值域
  registerGauge("analyze_hedge_heavytail", "重尾档位生效状态（第 24 轮 R4：perBucketFloorFor 同源镜像——value 1=下限 ×2 生效/0=未生效；origin=local 本实例判定/remote 他实例结论/both 双源/off 未生效；MODEL_HEDGE_QUANTILE_CROSS 关闭时空值域）", () =>
    getHeavyTailEffective().map((p) => ({
      value: p.origin === "off" ? 0 : 1,
      labels: { provider: p.name, origin: p.origin },
    })),
  );
  registerGauge("analyze_latency_hist_members", "延迟直方图合并的活跃成员数（第 19 轮 R4：心跳读数每同步刷新；CROSS 关闭时为 0——分母中心变量的可观测出口）", () => [
    { value: getActiveMemberCount() },
  ]);
  // 空值域（第 22 轮 R1/F2）：无队首（空队列/CROSS 关）不渲染——HELP 的「贴近 0=滞留
  // 告警」是病征签名值，签名在载体缺席时渲染 0 会在最健康态恒成立（按指引写的告警
  // 规则在每个空闲期触发）。滞留日志侧有 depth≥2 守卫（第 19 轮 R3），gauge 侧同款；
  // fusion_dominant 的空值域先例同形。depth 本身 0 是真值（零等待者）照渲染
  registerGauge("analyze_concurrency_fair_head_remaining_ms", "公平队列队首票据的剩余存续毫秒（member 过期前缀距 now；贴近 0=队首滞留告警；空队列/CROSS 关闭不暴露——无队首无观测，0 值不得冒充滞留签名）", async () => {
    const snap = await getFairQueueSnapshot();
    return snap.depth > 0 ? [{ value: snap.headRemainingMs }] : [];
  });
  // 融合主导维（第 19 轮 R3）：最近采样最坏维度——1.8 分不用猜是内存还是 GC；全平稳空值域
  // 越界维集合（第 20 轮 R4）：dominant 答谁最坏、overloaded 答谁在坏——多维同越界全部可见
  registerGauge("analyze_concurrency_fusion_overloaded", "融合分数越界维集合（每维一个样本、值为该维归一分数 ≥1；全平稳空值域）", () =>
    getAdaptiveOverloadedDims().map((d) => ({ value: d.score, labels: { dim: d.dim } })),
  );
  registerGauge("analyze_concurrency_fusion_dominant", "AIMD 融合分数的主导维（最近采样最坏维度：loop/memory/gc；全平稳时不暴露——空值域不冒充观测）", () => {
    const dominant = getAdaptiveFusionDominant();
    return dominant === null ? [] : [{ value: 1, labels: { dim: dominant } }];
  });
  registerGauge("node_event_loop_delay_p99_seconds", "事件循环延迟 p99（AIMD 信号源；自适应未启用时为 0）", () => [
    { value: getEventLoopDelayP99Seconds() },
  ]);
  // GC 暂停占比（第 16 轮 R5）：AIMD 第三信号源——事件循环/内存之外的 GC 压力维度
  registerGauge("node_gc_pause_percent", "采样窗口内 GC 暂停占比（0-100；AIMD 第三信号源 CONCURRENCY_ADAPTIVE_GC_PERCENT；未启用时为 0）", () => [
    { value: getGcPausePercent() },
  ]);
  // 融合分数（第 17 轮 R5）：三信号归一取最坏——1=过载阈值、1.5=重档收缩分界
  // 在场性门（第 22 轮 R0/F1）：采样器未运行（CONCURRENCY_ADAPTIVE 关或首个采样周期
  // 未到）时不渲染——0 会冒充「测量过且平稳」的阴性，与 dominant/quantile 的空值域
  // 先例同款（缺席要么空值域缺席、要么 HELP 显式声明）
  registerGauge("analyze_concurrency_fusion_score", "AIMD 三信号融合分数（事件循环/内存/GC 各归一到 1=阈值后取最坏；≥1 过载、≥1.5 重度过载 ×0.5 收缩；采样器未运行时不暴露——无样本不冒充阴性）", () =>
    fusionAttributionAvailable() ? [{ value: getAdaptiveFusionScore() }] : [],
  );
  // process 基础指标（第 7 轮 R4，对标 prom-client 默认暴露集的内存/启动子集）：
  // 容器水位告警的数据源——RSS 贴近容器内存限额时该扩容或查泄漏，
  // 与 node_event_loop_delay_p99_seconds（CPU/GC 压力信号）构成进程水位的两个维度
  registerGauge("process_resident_memory_bytes", "进程常驻内存（RSS），字节", () => [
    { value: process.memoryUsage().rss },
  ]);
  registerGauge("nodejs_heap_size_used_bytes", "V8 堆已用字节", () => [
    { value: process.memoryUsage().heapUsed },
  ]);
  registerGauge("process_start_time_seconds", "进程启动时刻（Unix 秒；重启归零可视化）", () => [
    { value: Math.round((Date.now() - process.uptime() * 1000) / 1000) },
  ]);
  registerGauge(
    "provider_cooldown_remaining_ms",
    "供应商冷却剩余毫秒（故障转移；>0 表示该供应商因服务层失败被暂时跳过）",
    () =>
      getProviderCooldownSnapshot().map((p) => ({
        value: p.remainingMs,
        labels: { provider: p.name },
      })),
  );
  registerGauge(
    "model_call_ewma_ms",
    // 采集口径契约（第 16 轮 R1/F2 修订）：v2.8 起截尾样本入册、v2.11 起门域为消费者全集——
    // HELP 与真实口径同步，故障期的 EWMA 抬升不再被误读为「成功调用变慢」
    "供应商调用耗时 EWMA（毫秒；成功样本始终计入，超时截尾样本在任一估计器消费者——自适应超时/对冲派生/分位数窗口——开启时以 timeoutMs 计入右删失下界）",
    () =>
      getProviderLatencySnapshot().map((p) => ({ value: p.ewmaMs, labels: { provider: p.name } })),
  );
  // 分布感知对冲（第 13 轮 R2）：对冲派生的窗口分位数当前值——开启
  // MODEL_HEDGE_QUANTILE 才有值域，关闭时不暴露（零值会冒充观测）
  registerGauge(
    "model_call_hedge_quantile_ms",
    "对冲派生的窗口分位数当前值（毫秒；MODEL_HEDGE_QUANTILE>0 时按供应商暴露，nearest-rank 经验分位）",
    () =>
      getProviderLatencyQuantiles().map((p) => ({
        value: p.quantileMs,
        labels: { provider: p.name },
      })),
  );
}

export async function GET(req: NextRequest) {
  const denied = await guardAdmin(req);
  if (denied) return denied;
  registerGauges();
  const openmetrics = (req.headers.get("accept") ?? "").includes("application/openmetrics-text");
  const body = await renderPrometheus(openmetrics);
  return new NextResponse(body, {
    headers: {
      "Content-Type": openmetrics
        ? "application/openmetrics-text; version=1.0.0; charset=utf-8"
        : "text/plain; version=0.0.4; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
