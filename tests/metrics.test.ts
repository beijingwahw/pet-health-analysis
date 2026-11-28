/**
 * 第 5 轮 R4：/api/metrics Prometheus 文本暴露 + 指标注册表验收测试。
 * 覆盖：文本格式契约（TYPE/HELP 成对、桶单调、+Inf=count、label 转义）、
 * 注册制防拼写漂移、guardAdmin 鉴权、路由级打点自洽、gauge 与模块真值一致。
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as metricsGET } from "@/app/api/metrics/route";
import { POST } from "@/app/api/analyze/route";
import { resetAdminGuardForTests } from "@/lib/admin";
import {
  incr,
  observe,
  registerCounter,
  registerGauge,
  registerHistogram,
  renderPrometheus,
  resetMetricsForTests,
} from "@/lib/metrics";
import { resetCircuit, recordCircuitFailure } from "@/lib/model/circuit";
import { createProviderFromEnv } from "@/lib/model/provider";
import { setRetryBackoffForTests } from "@/lib/model";
import { resetRateLimiterForTests } from "@/lib/ratelimit";
import { resetStatsForTests } from "@/lib/stats";
import { resetConcurrencyForTests, sampleAndAdjust } from "@/lib/concurrency";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

const ADMIN_TOKEN = "metrics-admin-token-0123456789abcdef0123456789";

const jpegBuffer = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(512, 0x7f),
]).toString("base64");

const validModelOutput = {
  species: "dog",
  breed: { name: "金毛寻毛犬", confidence: "high" },
  summary: "一只健康的成年犬。",
};

const mockProvider = { name: "mock-model", analyzeImage: vi.fn() };

function metricsRequest(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/metrics", { headers });
}

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", "");
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0");
  vi.stubEnv("ADMIN_TOKEN", ADMIN_TOKEN);
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
  vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
  vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
  setRetryBackoffForTests([0, 0]);
});

beforeEach(() => {
  resetAdminGuardForTests();
  resetCircuit();
  resetRateLimiterForTests();
  resetStatsForTests();
  resetConcurrencyForTests();
  resetMetricsForTests();
});

afterEach(() => {
  mockProvider.analyzeImage.mockReset();
});

afterAll(() => {
  vi.unstubAllEnvs();
  setRetryBackoffForTests([1000, 3000]);
});

// ---------- 文本格式契约 ----------

describe("R4 metrics：Prometheus 文本格式", () => {
  it("每个指标 TYPE/HELP 成对；counter 带 _total；直方图桶升序且 +Inf=count；label 值转义", async () => {
    incr("analyze_requests_total", { code: `a"b\\c\nd` }); // 恶意 label 值：转义必须生效
    // analyze_duration_seconds 自第 6 轮 R4 起有 code 维度——恶意值同样进入直方图路径
    observe("analyze_duration_seconds", 12_345, { code: `a"b\\c\nd` });
    const text = await renderPrometheus();

    // HELP 与 TYPE 成对出现
    expect(text).toContain("# HELP analyze_requests_total ");
    expect(text).toContain("# TYPE analyze_requests_total counter");
    expect(text).toContain("# TYPE analyze_duration_seconds histogram");

    // label 转义：引号、反斜杠、换行——counter 与 histogram 两条路径都必须生效
    expect(text).toContain(`code="a\\"b\\\\c\\nd"`);
    // 12.345s 落入 le="15" 桶（le="5" 桶计数为 0）
    expect(text).toContain(`analyze_duration_seconds_bucket{code="a\\"b\\\\c\\nd",le="15"} 1`);
    expect(text).toContain(`analyze_duration_seconds_bucket{code="a\\"b\\\\c\\nd",le="5"} 0`);

    // 直方图：桶 le 升序 + +Inf = count，sum 单位为秒
    const leValues = [...text.matchAll(/analyze_duration_seconds_bucket\{[^\}]*?le="([0-9+Inf.]+)"\} (\d+)/g)]
      .map((m) => ({ le: m[1], count: Number(m[2]) }));
    expect(leValues.map((b) => b.le)).toEqual(["5", "10", "15", "20", "30", "45", "60", "+Inf"]);
    const numeric = leValues.filter((b) => b.le !== "+Inf").map((b) => b.count);
    expect([...numeric].sort((a, b) => a - b)).toEqual(numeric); // 桶计数单调不减
    expect(leValues[leValues.length - 1].count).toBe(1); // +Inf = count
    expect(text).toMatch(/analyze_duration_seconds_sum\{code="a\\"b\\\\c\\nd"\} 12\.345/);
    expect(text).toMatch(/analyze_duration_seconds_count\{code="a\\"b\\\\c\\nd"\} 1/);
  });

  it("未注册的指标名打点即抛错（注册制：指标名是对外契约，防拼写漂移）", () => {
    expect(() => incr("not_registered_total")).toThrow(/unregistered/);
    expect(() => observe("not_a_histogram", 1)).toThrow(/unregistered/);
  });

  it("counter 命名不合规（无 _total 后缀）注册即抛错", () => {
    expect(() => registerCounter("bad_name", "help")).toThrow(/_total/);
  });

  it("gauge 惰性采集（含异步）：渲染时求值", async () => {
    registerGauge("test_gauge_ms", "测试 gauge", async () => [{ value: 42 }]);
    const text = await renderPrometheus();
    expect(text).toContain("# TYPE test_gauge_ms gauge");
    expect(text).toContain("test_gauge_ms 42");
  });
});

// ---------- 端点鉴权与响应头 ----------

describe("R4 /api/metrics：鉴权与响应头", () => {
  it("无 Token → 401（guardAdmin 复用，与 admin/stats 同一防线）", async () => {
    const res = await metricsGET(metricsRequest());
    expect(res.status).toBe(401);
  });

  it("正确 Token → 200 + Prometheus Content-Type + no-store，正文含核心指标", async () => {
    const res = await metricsGET(metricsRequest({ authorization: `Bearer ${ADMIN_TOKEN}` }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(res.headers.get("content-type")).toContain("version=0.0.4");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).toContain("analyze_requests_total");
    expect(text).toContain("model_circuit_state");
    expect(text).toContain("analyze_concurrency_in_flight");
    expect(text).toContain("provider_cooldown_remaining_ms");
  });
});

// ---------- 打点自洽（路由级）与 gauge 真值 ----------

describe("R4 metrics：路由打点自洽", () => {
  it("一次成功分析：requests{code=0}=1、duration _count=1、attempts{success}=1", async () => {
    mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
    const res = await POST(
      new NextRequest("http://localhost/api/analyze", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
        body: JSON.stringify({ image: jpegBuffer, mimeType: "image/jpeg" }),
      }),
    );
    expect(res.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const text = await metricsGET(metricsRequest({ authorization: `Bearer ${ADMIN_TOKEN}` })).then(
      (r) => r.text(),
    );
    expect(text).toContain(`analyze_requests_total{code="0"} 1`);
    expect(text).toMatch(/analyze_duration_seconds_count\{code="0"\} 1/);
    expect(text).toContain(`model_attempts_total{outcome="success",provider="mock-model"} 1`);
  });

  it("一次限流拒绝：requests{code=42901}=1 且 rate_limited_total{reason=ip_min}=1", async () => {
    vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "5");
    try {
      for (let i = 0; i < 6; i++) {
        await POST(
          new NextRequest("http://localhost/api/analyze", {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" },
            body: JSON.stringify({ image: jpegBuffer, mimeType: "image/jpeg" }),
          }),
        );
      }
      const text = await metricsGET(
        metricsRequest({ authorization: `Bearer ${ADMIN_TOKEN}` }),
      ).then((r) => r.text());
      expect(text).toContain(`analyze_requests_total{code="42901"} 1`);
      expect(text).toContain(`rate_limited_total{reason="ip_min"} 1`);
    } finally {
      vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
    }
  });

  it("gauge 与模块真值一致：circuit open 时 model_circuit_state=2", async () => {
    for (let i = 0; i < 5; i++) recordCircuitFailure();
    const text = await renderPrometheus();
    expect(text).toContain("model_circuit_state 2");
  });
});

// ---------- 第 6 轮 R4/F2 + R8a：直方图 label 渲染契约 + OpenMetrics exemplar ----------

describe("第 6 轮 R4：带 label 的直方图渲染（F2 核心断言）", () => {
  it("label 值带引号且合法：_bucket{code=\"0\",le=\"5\"}（修复前手工拼接产出 {code=0,le=\"5\"} 非法格式，断言必失败）", async () => {
    registerHistogram("probe_h_seconds", "探针直方图", ["code"]);
    observe("probe_h_seconds", 1_200, { code: "0" });
    const text = await renderPrometheus();
    expect(text).toContain(`probe_h_seconds_bucket{code="0",le="5"} 1`);
    expect(text).toContain(`probe_h_seconds_bucket{code="0",le="+Inf"} 1`);
    expect(text).toContain(`probe_h_seconds_sum{code="0"} 1.2`);
    expect(text).toContain(`probe_h_seconds_count{code="0"} 1`);
  });

  it("label 值转义在 histogram 路径生效（修复前该路径完全绕过 escapeLabelValue）", async () => {
    registerHistogram("probe_esc_seconds", "转义探针", ["code"]);
    observe("probe_esc_seconds", 1_200, { code: `a"b\\c\nd` });
    const text = await renderPrometheus();
    const escaped = `code="a\\"b\\\\c\\nd"`;
    expect(text).toContain(`probe_esc_seconds_bucket{${escaped},le="5"} 1`);
    expect(text).toContain(`probe_esc_seconds_sum{${escaped}} 1.2`);
    expect(text).toContain(`probe_esc_seconds_count{${escaped}} 1`);
  });

  it("全文格式守卫：所有含 { 的样本行，其每个 label 值都必须是带引号的合法转义形式", async () => {
    registerHistogram("probe_guard_seconds", "守卫探针", ["code"]);
    incr("analyze_requests_total", { code: "0" });
    observe("probe_guard_seconds", 2_500, { code: 'x"y' });
    const text = await renderPrometheus();
    // 样本行（非 # 注释）：name{...} value —— 逐行校验每个 k="v" 片段
    const labelValuePattern = /([a-zA-Z_][a-zA-Z0-9_]*)="([^"\\]|\\.)*"/;
    for (const rawLine of text.split("\n")) {
      if (!rawLine.includes("{") || rawLine.startsWith("#")) continue;
      const labelsBlock = rawLine.slice(rawLine.indexOf("{") + 1, rawLine.lastIndexOf("}"));
      for (const pair of labelsBlock.split(",")) {
        expect(pair, `非法 label 片段：${pair}（行：${rawLine}）`).toMatch(labelValuePattern);
      }
    }
    // 恶意值 x"y 只能以转义形式出现，绝不能以裸引号形式破坏行结构
    expect(text).toContain(`code="x\\"y"`);
  });

  it("analyze_duration_seconds 的 code 维度：成功与 42901 各自成序列，_count 之和 == 2", async () => {
    mockProvider.analyzeImage.mockResolvedValue({ text: JSON.stringify(validModelOutput) });
    await POST(
      new NextRequest("http://localhost/api/analyze", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.88" },
        body: JSON.stringify({ image: jpegBuffer, mimeType: "image/jpeg" }),
      }),
    );
    vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "5");
    try {
      for (let i = 0; i < 6; i++) {
        await POST(
          new NextRequest("http://localhost/api/analyze", {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.99" },
            body: JSON.stringify({ image: jpegBuffer, mimeType: "image/jpeg" }),
          }),
        );
      }
      const text = await renderPrometheus();
      const counts = [...text.matchAll(/analyze_duration_seconds_count\{code="(\d+)"\} (\d+)/g)].map(
        (m) => ({ code: m[1], count: Number(m[2]) }),
      );
      expect(counts).toContainEqual({ code: "0", count: 6 }); // 首个成功请求 + 限流组前 5 次
      expect(counts).toContainEqual({ code: "42901", count: 1 }); // 第 6 次被限流
      expect(counts.reduce((s, c) => s + c.count, 0)).toBe(7);
    } finally {
      vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
    }
  });
});

describe("第 6 轮 R8a：OpenMetrics exemplar 内容协商", () => {
  it("无 OpenMetrics Accept → 0.0.4 形态与现状逐字节等价：无 exemplar、无 # EOF", async () => {
    const res = await metricsGET(metricsRequest({ authorization: `Bearer ${ADMIN_TOKEN}` }));
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const text = await res.text();
    expect(text).not.toContain("# {trace_id=");
    expect(text).not.toContain("# EOF");
  });

  it("Accept: application/openmetrics-text → OpenMetrics 1.0：Content-Type 正确、正文以 # EOF 结尾", async () => {
    const res = await metricsGET(
      metricsRequest({
        authorization: `Bearer ${ADMIN_TOKEN}`,
        accept: "application/openmetrics-text; version=1.0.0",
      }),
    );
    expect(res.headers.get("content-type")).toContain("application/openmetrics-text");
    expect(res.headers.get("content-type")).toContain("version=1.0.0");
    const text = await res.text();
    expect(text.endsWith("# EOF\n")).toBe(true);
  });

  it("exemplar 格式：带 traceId 的 observe → 对应 bucket 行尾含 # {trace_id=…} <value> <ts>（值与 sum 同单位秒）", async () => {
    observe("analyze_duration_seconds", 12_000, { code: "0" }, { traceId: "0af7651916cd43dd8448eb211c80319c" });
    const text = await renderPrometheus(true);
    // 12s 落入 le="15" 桶；value 12（秒），ts 为毫秒时间戳
    expect(text).toMatch(
      /analyze_duration_seconds_bucket\{code="0",le="15"\} \d+ # \{trace_id="0af7651916cd43dd8448eb211c80319c"\} 12 \d{13}/,
    );
    // 0.0.4 形态下同一数据不输出 exemplar
    expect(await renderPrometheus(false)).not.toContain("# {trace_id=");
  });

  it("exemplar 注入防护：含引号/反斜杠/换行的伪 traceId 被转义且不产生额外指标行", async () => {
    observe("analyze_duration_seconds", 6_000, { code: "0" }, { traceId: 'evil"\\\nfake_metric 1 #' });
    const om = await renderPrometheus(true);
    // 换行被转义为 \n 字面量——不可能借 exemplar 伪造额外的指标行
    const bucketLines = om.split("\n").filter((l) => l.startsWith("analyze_duration_seconds_bucket{code=\"0\""));
    expect(bucketLines.length).toBe(8); // 7 桶 + +Inf，行数未增加
    const withExemplar = bucketLines.find((l) => l.includes("# {trace_id="));
    expect(withExemplar).toBeDefined();
    expect(withExemplar).toContain('trace_id="evil\\"\\\\\\nfake_metric 1 #"');
  });
});

describe("第 6 轮 R8：自适应并发的两个新 gauge", () => {
  it("analyze_concurrency_limit 与 node_event_loop_delay_p99_seconds 存在且与模块真值一致", async () => {
    const { resolveGlobalLimit, getEventLoopDelayP99Seconds } = await import("@/lib/concurrency");
    const text = await renderPrometheus();
    expect(text).toContain(`analyze_concurrency_limit ${resolveGlobalLimit()}`);
    expect(text).toContain(`node_event_loop_delay_p99_seconds ${getEventLoopDelayP99Seconds()}`);
  });
});

// ---------- 第 7 轮 R3/F3：labelKey 无歧义序列化（防标签集碰撞） ----------

describe("第 7 轮 R3：labelKey 防碰撞", () => {
  it("碰撞断言（核心）：值含 , 与 = 的两组标签各打点 1 次 → 2 条样本序列各值 1（修复前 1 条序列值 2——{p:\"1,q=2\",q:\"3\"} 与 {p:\"1\",q:\"2,q=3\"} 的旧键都是 probe_c_total|p=1,q=2,q=3，断言必失败）", async () => {
    registerCounter("probe_c_total", "碰撞探针 counter", ["p", "q"]);
    incr("probe_c_total", { p: "1,q=2", q: "3" });
    incr("probe_c_total", { p: "1", q: "2,q=3" });
    const text = await renderPrometheus();
    expect(text).toContain(`probe_c_total{p="1,q=2",q="3"} 1`);
    expect(text).toContain(`probe_c_total{p="1",q="2,q=3"} 1`);
    // 序列数 = 2：两组标签各自成序列，不存在值 2 的合并序列
    expect(text).not.toMatch(/probe_c_total\{[^}]*\} 2/);
  });

  it("键变化不泄漏到渲染：正常标签与无 label 指标的输出形态与既有快照一致（零回归）", async () => {
    incr("analyze_requests_total", { code: "0" });
    incr("analyze_concurrency_rejected_total");
    const text = await renderPrometheus();
    expect(text).toContain(`analyze_requests_total{code="0"} 1`);
    expect(text).toContain("analyze_concurrency_rejected_total 1");
  });

  it("直方图同样受益：observe 两组碰撞值 → _count 各 1（修复前共享同一存储条目 count=2）", async () => {
    registerHistogram("probe_k_seconds", "碰撞探针直方图", ["p", "q"]);
    observe("probe_k_seconds", 1_000, { p: "1,q=2", q: "3" });
    observe("probe_k_seconds", 2_000, { p: "1", q: "2,q=3" });
    const text = await renderPrometheus();
    expect(text).toContain(`probe_k_seconds_count{p="1,q=2",q="3"} 1`);
    expect(text).toContain(`probe_k_seconds_count{p="1",q="2,q=3"} 1`);
  });
});

// ---------- 第 7 轮 R4：process 基础指标集（容器内存水位告警的数据源） ----------

describe("第 7 轮 R4：process 基础指标三 gauge", () => {
  async function metricsText(headers: Record<string, string> = {}): Promise<string> {
    return metricsGET(metricsRequest({ authorization: `Bearer ${ADMIN_TOKEN}`, ...headers })).then(
      (r) => r.text(),
    );
  }

  it("/api/metrics 输出含三个指标行且 # TYPE … gauge 齐全", async () => {
    const text = await metricsText();
    expect(text).toContain("# TYPE process_resident_memory_bytes gauge");
    expect(text).toContain("# TYPE nodejs_heap_size_used_bytes gauge");
    expect(text).toContain("# TYPE process_start_time_seconds gauge");
    expect(text).toMatch(/^process_resident_memory_bytes \d+$/m);
    expect(text).toMatch(/^nodejs_heap_size_used_bytes \d+$/m);
    expect(text).toMatch(/^process_start_time_seconds \d+$/m);
  });

  it("值合理性：rss > 0 且 < 物理内存上界（宽松防环境抖动）；heapUsed ≤ rss；start_time 与 Date.now()/1000 - process.uptime() 差 ≤ 2s", async () => {
    const text = await metricsText();
    const rss = Number(text.match(/^process_resident_memory_bytes (\d+)$/m)?.[1]);
    const heap = Number(text.match(/^nodejs_heap_size_used_bytes (\d+)$/m)?.[1]);
    const start = Number(text.match(/^process_start_time_seconds (\d+)$/m)?.[1]);
    expect(rss).toBeGreaterThan(0);
    expect(rss).toBeLessThan(2 ** 42);
    expect(heap).toBeGreaterThan(0);
    expect(heap).toBeLessThanOrEqual(rss);
    expect(Math.abs(start - (Date.now() / 1000 - process.uptime()))).toBeLessThanOrEqual(2);
  });

  it("默认 0.0.4 与 OpenMetrics 两种协商形态都包含三行（gauge 与协商正交）", async () => {
    for (const headers of [
      {},
      { accept: "application/openmetrics-text; version=1.0.0" },
    ] as Record<string, string>[]) {
      const text = await metricsText(headers);
      expect(text).toContain("process_resident_memory_bytes ");
      expect(text).toContain("nodejs_heap_size_used_bytes ");
      expect(text).toContain("process_start_time_seconds ");
    }
  });
});

describe("第 16 轮 R1：EWMA 观测契约与采集口径同步", () => {
  it("model_call_ewma_ms 的 HELP 必须含截尾样本口径——口径演进不同步契约会把故障信号误读成性能信号", async () => {
    // 经鉴权 GET 触发 gauge 注册（路由文件不允许额外导出——注册入口就是端点本身）
    const res = await metricsGET(metricsRequest({ authorization: `Bearer ${ADMIN_TOKEN}` }));
    expect(res.status).toBe(200);
    const text = await res.text();
    const helpLine = text
      .split("\n")
      .find((l) => l.startsWith("# HELP model_call_ewma_ms"));
    expect(helpLine).toBeDefined();
    // 契约三要素：截尾（右删失）、消费者全集、不再是「成功调用」的单口径表述
    expect(helpLine).toContain("截尾");
    expect(helpLine).toContain("右删失");
    expect(helpLine).not.toContain("成功调用耗时");
  });
});

describe("第 16 轮 R5：GC 占比 gauge 在册", () => {
  it("渲染含 node_gc_pause_percent（AIMD 第三信号源的可观测出口）", async () => {
    const res = await metricsGET(metricsRequest({ authorization: `Bearer ${ADMIN_TOKEN}` }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("# HELP node_gc_pause_percent");
    expect(text).toMatch(/^node_gc_pause_percent /m);
  });
});

describe("第 18 轮 R3：公平双 gauge 在册", () => {
  // 第 22 轮 R1 形态演进：head_remaining 空值域缺席（无队首不渲染——0 是滞留签名不是
  // 「没有队首」的真值）；本用例的注册契约收敛为 HELP/TYPE 在册，样本行在场性断言
  // 移入「第 22 轮 R1」（fixture 驱动 depth≥1/空队/CROSS 关三态）。锚点演进先例：守卫 59 十三次
  it("HELP 在册（fair_depth 与 fair_head_remaining_ms 的注册契约）", async () => {
    const res = await metricsGET(metricsRequest({ authorization: `Bearer ${ADMIN_TOKEN}` }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("# HELP analyze_concurrency_fair_depth");
    expect(text).toContain("# HELP analyze_concurrency_fair_head_remaining_ms");
  });
});

// ---------- 第 22 轮 R0：fusion_score gauge 的在场性（缺席空值域） ----------

describe("第 22 轮 R0：fusion_score 空值域（采样器未运行不渲染——0 不冒充阴性）", () => {
  it("未采样 → 无样本行（HELP 行在册）；采样后 → 样本行在", async () => {
    resetConcurrencyForTests();
    let res = await metricsGET(metricsRequest({ authorization: `Bearer ${ADMIN_TOKEN}` }));
    expect(res.status).toBe(200);
    let text = await res.text();
    expect(text).toContain("# HELP analyze_concurrency_fusion_score"); // 定义在册
    expect(text).not.toMatch(/^analyze_concurrency_fusion_score /m); // 无样本——缺席不冒充阴性（修复前恒渲染 0 必失败）

    sampleAndAdjust(); // 首个样本起在场
    res = await metricsGET(metricsRequest({ authorization: `Bearer ${ADMIN_TOKEN}` }));
    text = await res.text();
    expect(text).toMatch(/^analyze_concurrency_fusion_score /m);
    resetConcurrencyForTests();
  });
});
