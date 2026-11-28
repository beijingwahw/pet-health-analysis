/**
 * 进程内指标注册表 + Prometheus 文本暴露格式渲染（第 5 轮 R4）。
 * 零依赖实现：Prometheus text exposition format 是纯文本契约
 *（https://prometheus.io/docs/instrumenting/exposition_formats/），
 * 指标值存进程内存，重启归零——对 Prometheus 抓取型计数器是常规语义。
 *
 * 红线（ZCODE 第 5 轮新增）：
 * - 注册制：未注册的指标名打点即抛错——指标名是对外契约，拼写漂移必须在开发期炸出来
 * - 命名遵循 Prometheus 规范：snake_case、counter 以 _total 结尾、时间用秒（_seconds）、
 *   gauge 带单位后缀（_ms）；改名即破坏性变更
 * - 本模块是纯基础设施：不 import 任何业务模块（避免循环依赖）；依赖业务状态的 gauge
 *   由 /api/metrics 路由注册并注入惰性采集函数
 *
 * OpenMetrics exemplar（第 6 轮 R4/R8a）：exemplar 是 OpenMetrics 1.0 扩展
 *（`# {trace_id="…"} <value> <ts_ms>` 挂在样本行尾），0.0.4 文本格式不支持——
 * 因此必须靠 /api/metrics 的 Accept 内容协商决定是否输出，默认 0.0.4 逐字节等价现状。
 */

export type MetricKind = "counter" | "histogram" | "gauge";

export interface GaugeSample {
  value: number;
  labels?: Record<string, string>;
}

/** exemplar 打点参数：只用本请求的 traceId（不可信输入，渲染时统一走 escapeLabelValue） */
export interface ExemplarSpec {
  traceId: string;
  /** 样本值（秒）；缺省用观测值本身 */
  value?: number;
}

interface StoredExemplar extends Omit<ExemplarSpec, "value"> {
  /** 样本值（秒）：打点时已确定（缺省用观测值） */
  value: number;
  /** 挂靠的 bucket 上界（字符串化；"+Inf" 表示超出所有桶） */
  le: string;
  ts: number;
}

interface MetricDef {
  name: string;
  help: string;
  kind: MetricKind;
  labelNames: string[];
  /** histogram 桶（秒，升序） */
  bucketsSec?: number[];
  /** gauge 惰性采集（可异步；渲染时求值） */
  collect?: () => GaugeSample[] | Promise<GaugeSample[]>;
}

const registry = new Map<string, MetricDef>();
/** counter 存储：key 为去重键；value 含原始 label 记录（渲染时统一走 formatLabels 转义） */
const counters = new Map<string, { value: number; labels: Record<string, string> }>();
/** histogram 存储：key 同 counter；值为桶计数 + sum + count（第 6 轮 R4 起保存原始 labels，
 *  渲染不再从 key 反解——反解路径曾绕过 escapeLabelValue 产出非法 label） */
const histograms = new Map<
  string,
  { buckets: number[]; count: number; sum: number; labels: Record<string, string>; exemplar?: StoredExemplar }
>();

export const DEFAULT_DURATION_BUCKETS_SEC = [5, 10, 15, 20, 30, 45, 60];

function labelKey(name: string, labels: Record<string, string>): string {
  // 第 7 轮 R3/F3：值必须参与无歧义序列化。`k=v` 逗号拼接在值含 , 或 = 时会让不同
  // 标签集碰撞成同一存储键（实测合并成一条序列、先到者的 labels 冒名渲染）。
  // JSON.stringify 对 [k, v] 数组无歧义且键已排序，任何值域都不碰撞。仅内部键构造
  // 变化，渲染路径（formatLabels + escapeLabelValue）与对外输出格式零变化。
  const keys = Object.keys(labels).sort();
  return `${name}|${JSON.stringify(keys.map((k) => [k, labels[k]]))}`;
}

function requireDef(name: string): MetricDef {
  const def = registry.get(name);
  if (!def) {
    throw new Error(`metrics: unregistered metric "${name}" — 指标名是对外契约，请先注册（防拼写漂移）`);
  }
  return def;
}

function assertLabels(def: MetricDef, labels: Record<string, string>): void {
  const given = Object.keys(labels).sort().join(",");
  const expected = [...def.labelNames].sort().join(",");
  if (given !== expected) {
    throw new Error(`metrics: "${def.name}" 需要 labels {${expected}}，实际 {${given}}`);
  }
}

// ---------- 注册 ----------

export function registerCounter(name: string, help: string, labelNames: string[] = []): void {
  if (!name.endsWith("_total")) {
    throw new Error(`metrics: counter "${name}" 必须以 _total 结尾（Prometheus 规范）`);
  }
  registry.set(name, { name, help, kind: "counter", labelNames });
}

export function registerHistogram(
  name: string,
  help: string,
  labelNames: string[] = [],
  bucketsSec: number[] = DEFAULT_DURATION_BUCKETS_SEC,
): void {
  if (bucketsSec.some((b, i) => i > 0 && b <= bucketsSec[i - 1])) {
    throw new Error(`metrics: histogram "${name}" 桶必须严格升序`);
  }
  registry.set(name, { name, help, kind: "histogram", labelNames, bucketsSec });
}

export function registerGauge(
  name: string,
  help: string,
  collect: () => GaugeSample[] | Promise<GaugeSample[]>,
): void {
  registry.set(name, { name, help, kind: "gauge", labelNames: [], collect });
}

// ---------- 打点 ----------

export function incr(name: string, labels: Record<string, string> = {}, by = 1): void {
  const def = requireDef(name);
  if (def.kind !== "counter") throw new Error(`metrics: "${name}" 不是 counter`);
  assertLabels(def, labels);
  const key = labelKey(name, labels);
  const entry = counters.get(key) ?? { value: 0, labels };
  entry.value += by;
  counters.set(key, entry);
}

export function observe(
  name: string,
  valueMs: number,
  labels: Record<string, string> = {},
  exemplar?: ExemplarSpec,
): void {
  const def = requireDef(name);
  if (def.kind !== "histogram") throw new Error(`metrics: "${name}" 不是 histogram`);
  assertLabels(def, labels);
  const bucketsSec = def.bucketsSec ?? DEFAULT_DURATION_BUCKETS_SEC;
  const key = labelKey(name, labels);
  const entry = histograms.get(key) ?? { buckets: bucketsSec.map(() => 0), count: 0, sum: 0, labels };
  const seconds = valueMs / 1000;
  bucketsSec.forEach((le, i) => {
    if (seconds <= le) entry.buckets[i] += 1;
  });
  entry.count += 1;
  entry.sum += seconds;
  if (exemplar) {
    // 每序列只留最新一个 exemplar（Prometheus 语义即「样本示例」，内存零增长）。
    // 挂靠到本次观测落入的桶（超出所有桶 → +Inf），值与 sum 同单位（秒）。
    const idx = bucketsSec.findIndex((le) => seconds <= le);
    entry.exemplar = {
      traceId: exemplar.traceId,
      value: exemplar.value ?? seconds,
      le: idx === -1 ? "+Inf" : String(bucketsSec[idx]),
      ts: Date.now(),
    };
  }
  histograms.set(key, entry);
}

// ---------- 渲染 ----------

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function formatLabels(labels: Record<string, string>): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  return `{${keys.map((k) => `${k}="${escapeLabelValue(labels[k])}"`).join(",")}}`;
}

function formatValue(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
}

/** exemplar 行尾片段（OpenMetrics 1.0）：` # {trace_id="…"} <value> <ts_ms>`。
 *  traceId 是不可信输入（来自客户端 traceparent 头），必须经 escapeLabelValue——
 *  这是 logger.ts 严格正则白名单（第 5 轮 R5a）之外的第二道防线 */
function exemplarSuffix(exemplar: StoredExemplar | undefined, le: string, openmetrics: boolean): string {
  if (!openmetrics || !exemplar || exemplar.le !== le) return "";
  return ` # {trace_id="${escapeLabelValue(exemplar.traceId)}"} ${formatValue(exemplar.value)} ${exemplar.ts}`;
}

/**
 * 渲染为 Prometheus 文本暴露格式（0.0.4）。gauge 的惰性采集在此刻求值（可异步）。
 * openmetrics=true 时输出 OpenMetrics 1.0 形态（exemplar 生效、正文以 `# EOF` 结尾），
 * 由 /api/metrics 按 Accept 头协商调用——0.0.4 抓取器不认识 exemplar，混输会解析失败。
 */
export async function renderPrometheus(openmetrics = false): Promise<string> {
  const lines: string[] = [];
  for (const def of registry.values()) {
    lines.push(`# HELP ${def.name} ${def.help}`);
    lines.push(`# TYPE ${def.name} ${def.kind}`);

    if (def.kind === "counter") {
      for (const [key, entry] of counters) {
        if (!key.startsWith(`${def.name}|`)) continue;
        lines.push(`${def.name}${formatLabels(entry.labels)} ${entry.value}`);
      }
      continue;
    }

    if (def.kind === "histogram") {
      const bucketsSec = def.bucketsSec ?? DEFAULT_DURATION_BUCKETS_SEC;
      for (const [key, entry] of histograms) {
        if (!key.startsWith(`${def.name}|`)) continue;
        // 第 6 轮 R4/F2：必须与 counter 分支共用同一 formatLabels（含 escapeLabelValue）。
        // 此前从 key 反解再手工拼接，产出 {code=0,le="5"} 这类未加引号的非法 label，
        // Prometheus 解析器会中止整个 scrape——一个指标的格式错误会带走全部指标，
        // 且含换行的 label 值可借此伪造任意指标行。le 与业务 label 走同一条转义路径。
        const base = formatLabels(entry.labels);
        bucketsSec.forEach((le, i) => {
          lines.push(
            `${def.name}_bucket${formatLabels({ ...entry.labels, le: String(le) })} ${entry.buckets[i]}${exemplarSuffix(entry.exemplar, String(le), openmetrics)}`,
          );
        });
        lines.push(
          `${def.name}_bucket${formatLabels({ ...entry.labels, le: "+Inf" })} ${entry.count}${exemplarSuffix(entry.exemplar, "+Inf", openmetrics)}`,
        );
        lines.push(`${def.name}_sum${base} ${formatValue(entry.sum)}`);
        lines.push(`${def.name}_count${base} ${entry.count}`);
      }
      continue;
    }

    // gauge：惰性采集
    const samples = def.collect ? await def.collect() : [];
    for (const sample of samples) {
      lines.push(`${def.name}${formatLabels(sample.labels ?? {})} ${formatValue(sample.value)}`);
    }
  }
  return openmetrics ? `${lines.join("\n")}\n# EOF\n` : `${lines.join("\n")}\n`;
}

// ---------- 内建静态指标（业务模块打点用；依赖业务状态的 gauge 见 /api/metrics 路由） ----------

let builtinsRegistered = false;

export function registerBuiltinMetrics(): void {
  if (builtinsRegistered) return;
  builtinsRegistered = true;
  registerCounter("analyze_requests_total", "分析请求总数（按对外数字错误码分维度）", ["code"]);
  registerHistogram(
    "analyze_duration_seconds",
    "分析请求端到端耗时分布（RED 的 Duration，秒；按结果码分维度——成功与超时请求的延迟分布不再混合，第 6 轮 R4）",
    ["code"],
  );
  registerCounter("model_attempts_total", "供应商调用尝试总数（按供应商与结果分类）", [
    "provider",
    "outcome",
  ]);
  registerCounter("rate_limited_total", "限流拒绝总数（按规则分维度）", ["reason"]);
  registerCounter("cache_requests_total", "内容寻址缓存请求总数（hit/miss）", ["result"]);
  // 第 7 轮 R2：同图在途合并的跟随者数——合并不是存储命中，独立口径，不进 hit/miss 值域
  registerCounter("cache_coalesced_total", "同图在途合并跟随者总数（single-flight：等待 leader 结果的被服务请求）");
  registerCounter("analyze_concurrency_rejected_total", "并发上限拒绝（OVERLOAD）总数");
  // 第 8 轮 R1：准入排队口径——outcome=served 等到槽位 / rejected 等满预算仍被拒。
  // 只在真的等待过（首次尝试失败）后打点；零等待被拒走 analyze_concurrency_rejected_total
  registerCounter("analyze_concurrency_queued_total", "准入排队总数（CONCURRENCY_WAIT_MS>0 时满载请求在预算内等槽；outcome=served/rejected）", [
    "outcome",
  ]);
  registerCounter("parse_repaired_total", "截断 JSON 自愈修复成功总数（JSON_REPAIR）");
  // 第 10 轮 R5：重试预算满而被跳过的 attempt——RETRY_MAX_CONCURRENT>0 时在途重试的
  // 进程级硬顶（Envoy max_retries 对标）；capped 的请求 attempts 不变（此前的真实调用
  // 照常计数），只是不再发起注定排队的新 attempt
  registerCounter("model_retries_capped_total", "重试预算满而被跳过的 attempt 总数（RETRY_MAX_CONCURRENT>0 时在途重试进程级硬顶）");
  // 第 10 轮 R6：finish_reason=length 的解析失败——截断病而非格式病，「只输出合法 JSON」
  // 的反馈对此是误诊；无条件打点（可观测与 MODEL_RETRY_FEEDBACK 开关正交）
  registerCounter("model_output_truncated_total", "模型输出被 max_tokens 截断（finish_reason=length）且解析失败的总数");
  // 第 11 轮 R1：重试预算满而被跳过的对冲——预算池口径覆盖全部额外调用（重试+对冲），
  // capped 只意味着「本次不加码」，attempt 仍照常走主调用
  registerCounter("model_hedges_capped_total", "重试预算满而被跳过的对冲总数（对冲与重试共享 RETRY_MAX_CONCURRENT 预算池）");
  // 第 11 轮 R5：排队准入上限（CONCURRENCY_QUEUE_MAX）——超顶到达立即按零等待拒绝
  // 路径返回；从不过度陪轮询共享存储（Envoy max_connection_queue 对标）
  registerCounter("analyze_concurrency_queue_overflow_total", "排队准入上限拒绝总数（CONCURRENCY_QUEUE_MAX>0 时等待者超顶的立即拒绝）");
  // 第 12 轮 R5：AIMD 过载联动卸载（CONCURRENCY_QUEUE_SHED）——过载窗口内满载新到
  // 请求的立即拒绝（先收队列再谈并发收缩：排队者在过载时是纯负债）。与 overflow
  // 的 cap 是两个值域两个原因，不共用计数器
  registerCounter("analyze_concurrency_queue_shed_total", "AIMD 过载联动卸载拒绝总数（CONCURRENCY_QUEUE_SHED>0 且事件循环延迟过载窗口内满载新到的立即拒绝）");
  // 第 11 轮 R6：对冲可观测——发了多少 / 赢了多少（capped 见 model_hedges_capped_total），
  // 运营三问有数可答；sent-won 差值即「对冲发出但没赢」的输家面（被 abort 或先败）
  registerCounter("model_hedge_sent_total", "对冲调用发出总数（MODEL_HEDGE_MS>0 且主调用超阈值未决时）");
  registerCounter("model_hedge_won_total", "对冲胜出总数（先于主调用成功并决定本次结果）");
  // 第 14 轮 R2：延迟直方图跨实例合并的同步健康——后台 best-effort 路径的失败可见性
  //（持续 fail = 窗口退化为纯本地，派生仍在但合并语义失联）
  registerCounter("model_latency_hist_sync_total", "延迟直方图跨实例同步轮次（按供应商计；outcome=ok 合并成功 / fail 发布或读回失败回并本地）", [
    "outcome",
  ]);
  // 第 14 轮 R3：对冲目标资格判定的跳过数——异构链上「打向分布更差目标」的对冲被
  // 止损（不发≠主调用失败；与 capped 的值域不同：capped 是预算满，skipped 是资格不过）
  registerCounter("model_hedge_target_skipped_total", "对冲目标分布资格判定不过而跳过的发射总数（MODEL_HEDGE_TARGET_SELECTIVE 开启且目标窗口中位 > 派生阈值）");
  // 第 14 轮 R4：跨实例队列软上限（CONCURRENCY_QUEUE_CROSS_MAX）——fair ZSET 深度
  // 真值上的全局在等上界；与 QUEUE_MAX 的进程内 overflow 是两个值域两个理由，不共用计数器
  registerCounter("analyze_concurrency_queue_cross_overflow_total", "跨实例队列软上限拒绝总数（CONCURRENCY_QUEUE_CROSS_MAX>0 且取票时全局在等深度已达上限；过载窗口内上限减半）");
  // 第 15 轮 R3：分层让位——过载收缩期在队票据（rank ≥ 收缩上限）的有序退出。
  // 与 overflow 是「收旧 vs 拒新」两个动作面：overflow 挡新到（从未取票），yield
  // 收在队（持票让位，先到者权益保留）
  registerCounter("analyze_concurrency_queue_cross_yield_total", "跨实例队列分层让位总数（过载收缩窗口内 rank ≥ 收缩上限的在队票据立即退出；先到者权益保留）");
  // 第 22 轮 R2：诊断 error 级外送的健康——sent=送达（2xx）/ failed=超时或非 2xx /
  // dropped=在途上界限流丢弃（webhook 故障期事件不无限堆积，丢弃可见）
  registerCounter("analyze_diag_webhook_total", "诊断 error 级 webhook 外送总数（DIAG_WEBHOOK_URL 配置时滞留升格 error 的外送；outcome=sent/failed/dropped）", [
    "outcome",
  ]);
  // 第 24 轮 R2：缓解-建议关联统计——缓解时按末次建议方向分类计数（remediation 三
  // 值域一一对应）；关联不是因果：缓解可能自然发生，分布只标记缓解时的归因形态
  registerCounter("analyze_stall_resolution_total", "滞留发作缓解总数（按缓解时生效的末次建议方向分类：local-resource=查扩本机/shared-store=查共享存储/attribution-absent=归因缺席——关联不是因果，分布标记缓解时的归因形态）", [
    "remediation",
  ]);
  // 第 25 轮 R4：发作侧分类计数（命中率的分母）——值域与缓解侧对齐（标签值域一致是
  // PromQL 可算性前提）：缓解/升格事件比 = 报警平息率 per 方向（低平息率方向 = 更
  // 结构性的问题——重复报警不缓解）；时序窗由 counter 的 rate() 语义承载
  registerCounter("analyze_stall_escalation_total", "滞留升格事件总数（每次发出的 error 级滞留日志，按当次建议方向分类——缓解侧 analyze_stall_resolution_total 的分母：rate(resolution)/rate(escalation) 即报警平息率 per 方向）", [
    "remediation",
  ]);
  // 第 25 轮 R3：档位结论发布的收敛健康时序——published=进档 SET 成功/cleared=退档
  // DEL 成功/failed=发布失败（R1 的 warn 是瞬时告警，计数是趋势：失败占比可算）
  registerCounter("model_heavytail_publish_total", "重尾档位结论发布总数（outcome=published 进档 SET/cleared 退档 DEL/failed 发布失败——fleet 收敛健康的时序）", [
    "outcome",
  ]);
}

// 打点前确保内建指标已注册（业务模块 import 本模块即完成，无需每个调用点操心顺序）
registerBuiltinMetrics();

/** 测试隔离钩子（PRD 12.3：模块级单例） */
export function resetMetricsForTests(): void {
  counters.clear();
  histograms.clear();
}
