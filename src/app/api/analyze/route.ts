import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { acquireConcurrencySlot, type ConcurrencyGrant } from "@/lib/concurrency";
import {
  buildCacheNamespace,
  coalesceCompute,
  hashImageBytes,
  isResultCacheEnabled,
  lookupCachedResult,
  resultCacheKey,
  storeCachedResult,
} from "@/lib/cache";
import { envNumber } from "@/lib/env";
import { AnalysisError } from "@/lib/errors";
import { assertSize, detectMimeByMagic } from "@/lib/image";
import { getClientIp, logEvent, maskIp, parseTraceparent } from "@/lib/logger";
import { incr, observe } from "@/lib/metrics";
import { analyzePetImage, type AnalyzeOutcome } from "@/lib/model";
import { checkRateLimit } from "@/lib/ratelimit";
import { getMaintenanceState, recordAnalyzeAndCheckCost, recordCacheHit } from "@/lib/stats";
import { beginAnalyze, endAnalyze } from "@/lib/lifecycle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 请求体大小上限 14MB（base64 膨胀余量，PRD 10.1 应用层） */
const MAX_BODY_BYTES = 14 * 1024 * 1024;

/** 环境变量仅用于测试缩短超时（R4.2），生产保持默认 55s（PRD 15.3） */
function routeTimeoutMs(): number {
  // Math.max 防御小数毫秒被 round 成 0（envNumber 只保证 >0）
  return Math.max(1, Math.round(envNumber("ROUTE_TIMEOUT_MS", 55_000)));
}
/** 真实发生过供应商调用的模型阶段失败（modelInvoked）才计入 fail 统计；
 *  维护模式 / 熔断拦截 / 缺 Key 等零成本路径一律跳过记账（R2.2，错误码集合作二次校验） */
const MODEL_PHASE_CODES = new Set([50201, 50301, 50401, 50001]);

/** JSON 通道请求体 Schema（mimeType 必填，PRD 8.1） */
const jsonBodySchema = z.object({
  image: z.string().min(1),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
});

interface ExtractedImage {
  buffer: Buffer;
  mime: string;
}

/**
 * 流式读取请求体并强制 14MB 上限（第 7 轮 R0/F1）。
 * Content-Length 是声明不是约束——chunked 传输没有它；旧实现先整包缓冲后校验，
 * 实测 48MB chunked 包体使服务器 RSS 放大约 4 倍（multipart 解析缓冲 + File +
 * arrayBuffer + Buffer 多次拷贝），直连形态单请求即可打爆 1GB 容器。
 * 上限必须由读取动作本身强制：超限即 cancel 读取器并抛 40002，绝不缓冲超限字节。
 * Content-Length 预检保留为快速路径（声明超限时免读一字节），但不再是唯一防线。
 *
 * 时间预算（第 8 轮 R0/F1）：每次读取与整体中止信号赛跑——慢速请求体（slowloris，
 * 每 N 秒渗 1 字节）既不触发字节上限也不断开连接，无时间约束的读取循环会让请求
 * 永不完成：并发槽（读取前授予）被无限占用，12 个轮换连接 = 分析入口全站 DoS；
 * Nginx 的 client_body_timeout 只约束两次读之间的间隔，拦不住慢速渗透。中止即
 * cancel 读取器并抛 50401（零成本失败，不进用量统计）。
 */
async function readBodyCapped(req: NextRequest, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new AnalysisError(40002);
  }
  const reader = req.body?.getReader();
  if (!reader) throw new AnalysisError(40001);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const aborted = new Promise<never>((_, reject) => {
    const rejectWith = () => reject(new AnalysisError(50401));
    if (signal.aborted) {
      rejectWith();
      return;
    }
    signal.addEventListener("abort", rejectWith, { once: true });
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        // 立即停止读取：reader.cancel 让发送方收到连接层面的终止，不再传输剩余字节
        await reader.cancel().catch(() => undefined);
        throw new AnalysisError(40002);
      }
      chunks.push(value);
    }
  } catch (err) {
    // 中止/超限路径统一兜底停读（cancel 幂等，与已发生的 cancel 竞态无害）
    void reader.cancel().catch(() => undefined);
    throw err;
  }
  // Uint8Array<ArrayBuffer> 可直接作 BodyInit（供 multipart 重建 Request），零视图转换
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * 从 multipart（image/file 字段）或 JSON（base64/dataURL）中提取图片，
 * 做大小与魔数校验。一律以魔数结果为准，不信任 file.type 与 mimeType 字段（PRD 5.1/10.1）。
 */
async function extractImage(req: NextRequest, signal: AbortSignal): Promise<ExtractedImage> {
  const contentType = req.headers.get("content-type") ?? "";
  let buffer: Buffer;
  if (contentType.includes("multipart/form-data")) {
    const body = await readBodyCapped(req, signal);
    // 从已封顶的缓冲构造新 Request 解析 multipart（undici 标准 API，无新依赖）；
    // 正文必须经流式上限缓冲后再解析，不得对原始 req 直调 formData（R6 守卫）
    const form = await new Request("http://internal", {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    }).formData();
    const file = form.get("image") ?? form.get("file");
    if (!(file instanceof File)) throw new AnalysisError(40001);
    buffer = Buffer.from(await file.arrayBuffer());
  } else if (contentType.includes("application/json")) {
    const body = await readBodyCapped(req, signal);
    const raw = Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8");
    // 流式上限已由 readBodyCapped 强制，此为纵深（双保险）
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw new AnalysisError(40002);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      throw new AnalysisError(40001);
    }
    const parsed = jsonBodySchema.safeParse(parsedJson);
    if (!parsed.success) throw new AnalysisError(40001);
    let image = parsed.data.image;
    const dataUrlMatch = image.match(/^data:[^;]+;base64,([\s\S]*)$/);
    if (dataUrlMatch) image = dataUrlMatch[1];
    buffer = Buffer.from(image, "base64");
  } else {
    throw new AnalysisError(40001);
  }

  if (buffer.length === 0) throw new AnalysisError(40001);
  assertSize(buffer);
  const mime = detectMimeByMagic(buffer);
  if (!mime) throw new AnalysisError(40001);
  return { buffer, mime };
}

function errorResponse(err: AnalysisError, requestId: string, startedAt: number, traceId: string) {
  // 指标口径（第 5 轮 R4）：RED 的 Rate/Errors/Duration 在所有错误出口统一打点；
  // 第 6 轮 R4 起 Duration 按结果码分维度并携带 exemplar（traceId），OpenMetrics 抓取器
  // 可从 P95 尖刺一键跳到对应 trace
  incr("analyze_requests_total", { code: String(err.code) });
  observe("analyze_duration_seconds", Date.now() - startedAt, { code: String(err.code) }, { traceId });
  const headers: Record<string, string> = { "x-request-id": requestId };
  if (err.retryAfterSec !== undefined) headers["Retry-After"] = String(err.retryAfterSec);
  return NextResponse.json(
    { code: err.code, message: err.userMessage, requestId },
    { status: err.status, headers },
  );
}

/**
 * 前置准入读与整体预算信号赛跑（第 11 轮 R3/F4）：预算中止 → 50401（零成本失败，
 * 不进用量统计——限流/维护态读取都在并发槽与模型调用之前）。竞态语义如实文档化：
 * 中止后 Redis 命令可能已在服务端执行（限流计数多记一次——保守方向，无害）；
 * 后台命令最终落定、结果被丢弃，无泄漏
 */
function raceWithOverallBudget<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const bail = () => reject(new AnalysisError(50401));
    if (signal.aborted) {
      bail();
      return;
    }
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      bail();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export async function POST(req: NextRequest) {
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const rawIp = getClientIp(req.headers);
  const ip = maskIp(rawIp);
  // W3C Trace Context（第 5 轮 R5a）：合法 traceparent 透传 traceId 进日志，与上游
  // 追踪链路关联；缺失/非法自生成 32 位十六进制。仅关联用途，不参与任何决策
  const traceId = parseTraceparent(req.headers) ?? crypto.randomUUID().replace(/-/g, "");
  const model = process.env.MODEL_NAME ?? "glm-4v-plus";

  // 整体预算域（第 8 轮 R0 前移到准入排队前；第 11 轮 R3/F4 再前移到请求入口）：
  // 此前 55s 定时器在维护态读取之后创建——限流与维护态两趟 Redis 读在预算域外，
  // TCP 黑洞（REDIS_COMMAND_TIMEOUT_MS 默认 0=关，ioredis 无命令超时）下请求
  // 无界滞留且 inFlight 不归还。预算从请求进入应用层起算：限流等待 → 排队 →
  // 包体读取 → 缓存 → 模型调用全程共享，总耗时上界成立（PRD 15.3）。
  // 客户端断开联动（第 4 轮 R5/F4）不变：req.signal 与预算信号合并为同一 requestSignal
  const overallController = new AbortController();
  const overallTimer = setTimeout(() => overallController.abort(), routeTimeoutMs());
  const requestSignal = AbortSignal.any([overallController.signal, req.signal]);

  // 模型阶段失败时补记用量（成功路径在下方 try 内记录）
  let modelPhaseFailure: AnalysisError | null = null;
  // 第 7 轮 R2：single-flight 路径的失败记账已由 leader 在 compute 闭包内独占完成；
  // catch/finally 据此跳过重复记账（跟随者收到同一错误对象但自身是零成本失败）
  let singleFlightCovered = false;
  // 并发槽（第 5 轮 R2）：授予点位于 try 内部——授予后任何 throw 均被 finally 覆盖
  //（对照第 4 轮 F1「授予点与保护域邻接」教训自查）；release 幂等，租约到期兜底
  let concurrencySlot: ConcurrencyGrant | null = null;
  // 在途计数授予标志（第 11 轮 R3）：限流/排水拒绝发生在 beginAnalyze 之前——
  // finally 若无条件 endAnalyze 会误归还其他在途请求的计数（inFlight 是全局标量）
  let began = false;

  try {
    // 1) 限流：必须位于 zod 校验与包体解析之前（PRD 9.3 / S3.3）；读取与预算信号赛跑
    const limit = await raceWithOverallBudget(checkRateLimit(rawIp), requestSignal);
    if (!limit.allowed) {
      incr("rate_limited_total", { reason: limit.reason ?? "unknown" });
      logEvent("warn", "/api/analyze", {
        requestId,
        traceId,
        ip,
        code: 42901,
        reason: limit.reason,
        msg: "rate limited",
      });
      return errorResponse(
        new AnalysisError(42901, undefined, limit.retryAfterSec),
        requestId,
        startedAt,
        traceId,
      );
    }

    // 1.5) 优雅停机排水（第 4 轮 R3）：draining 中不再接收新分析；
    // 在途请求由 finally 的 endAnalyze() 归还计数，排水等待其完整走完。
    // beginAnalyze() 的授予点位于本 try 保护域内（第 11 轮 R3 外扩后）——
    // 授予之后任何 throw 都会被 finally 的 began 条件归还
    if (!beginAnalyze()) {
      logEvent("warn", "/api/analyze", {
        requestId,
        traceId,
        ip,
        code: 50301,
        reason: "DRAINING",
        msg: "draining, new analyze rejected",
      });
      return errorResponse(new AnalysisError(50301, "DRAINING"), requestId, startedAt, traceId);
    }
    began = true;

    // 2) 维护模式 / 成本熔断（L3，PRD 5.3 / 9.4）；读取与预算信号赛跑（第 11 轮 R3）
    const maintenance = await raceWithOverallBudget(getMaintenanceState(), requestSignal);
    if (!maintenance.enabled) {
      throw new AnalysisError(50301, "MAINTENANCE_DISABLED");
    }

    // 2.5) 准入控制（第 5 轮 R2/F2）：并发在途超上限 → 50301/OVERLOAD + Retry-After。
    // 限流管「速率」，并发管「资源占用」——每个在途请求内存驻留 ≥30MB，无硬顶时
    // 12 个 IP × 5 次/分钟即可打出 ~2.1GB 峰值。OVERLOAD 属零成本失败，不进用量统计
    //（MODEL_PHASE_CODES 判定同时要求 modelInvoked=true，天然满足）。
    concurrencySlot = await acquireConcurrencySlot(rawIp, requestId, { signal: requestSignal });
    if (!concurrencySlot) {
      // 中止出口分类（第 12 轮 R2/F3）：排队/槽位获取期间整体预算或客户端断开 →
      // 50401——请求等的不是容量是自己的预算，50301+Retry-After: 2 会把「重试在 2 秒后」
      // 的指引发给等满 55s 的存活客户端。OVERLOAD 计数只属于真实容量拒绝（口径纪律与
      // 第 10 轮 R1 的 queued 口径同源：中止请求不属于任何一方的值域）
      if (requestSignal.aborted) throw new AnalysisError(50401);
      incr("analyze_concurrency_rejected_total");
      throw new AnalysisError(50301, "OVERLOAD", 2);
    }

    // 3) 提取 + 魔数/大小校验（整体预算信号贯穿：慢速包体在预算内被中止为 50401）
    const { buffer, mime } = await extractImage(req, requestSignal);

    // 3.5) 内容寻址结果缓存（第 5 轮 R1）：限流/排水/维护/校验全部通过之后才查——
    // 缓存不是绕过任何防线的旁路；命中 = 0 次模型调用、0 成本，单独计 cache_hit
    //（不进 success/fail/tokens 口径）。RESULT_CACHE_TTL_SEC=0 时整段旁路，等价现状。
    // 维护模式/成本熔断期间缓存同样不服务：运维明确要求入口全关时，免费路径同样关门。
    const imageSha = isResultCacheEnabled() ? hashImageBytes(buffer) : null;
    const cacheKey = imageSha ? resultCacheKey(await buildCacheNamespace(), imageSha) : null;
    if (cacheKey) {
      // 缓存读与预算信号赛跑（第 12 轮 R2/F3）：预算域覆盖缓存的前提是这趟 Redis GET
      // 能被中止打断——限流读之后断连的黑洞形态下裸 await 会让 55s 定时器形同虚设
      //（第 11 轮 R3 的黑洞演练只覆盖了「从头黑」的形态）。中止 → 50401（零成本，
      // 未发生模型调用）；竞态语义同前置读：中止后 GET 可能已在服务端执行，读命令
      // 无副作用，无泄漏
      const cached = await raceWithOverallBudget(lookupCachedResult(cacheKey), requestSignal);
      if (cached) {
        const durationMs = Date.now() - startedAt;
        incr("analyze_requests_total", { code: "0" });
        incr("cache_requests_total", { result: "hit" });
        observe("analyze_duration_seconds", durationMs, { code: "0" }, { traceId });
        logEvent("info", "/api/analyze", {
          requestId,
          traceId,
          ip,
          durationMs,
          code: 0,
          model: cached.model,
          tokens: 0,
          attempts: 0,
          cache: "hit",
        });
        void recordCacheHit().catch(() => undefined);
        return NextResponse.json(
          { code: 0, data: cached.result },
          { headers: { "X-Cache": "HIT", "x-request-id": requestId } },
        );
      }
    }

    // 4) 模型调用：requestSignal 即整体预算信号（55s 从准入前起算，第 8 轮 R0）。
    //    客户端断开联动（第 4 轮 R5/F4）：req.signal 在客户端断开时 abort，与整体超时
    //    合并后，provider/model 层既有的 aborted 分类（不计熔断、不重试、探测权按无结论
    //    释放）自动生效——此前这两个语义只接了 55s 定时器的一半，断开后模型调用仍跑满全程
    const callModelWithBudget = (): Promise<AnalyzeOutcome> =>
      analyzePetImage({
        // 图片仅在本次请求内存中处理，不写盘、不进日志（PRD 5.2/10.1）
        imageBase64: buffer.toString("base64"),
        mimeType: mime,
        signal: requestSignal,
      });

    // 第 7 轮 R2 single-flight：缓存启用时同图在途请求合并——leader 独占模型调用与
    // 55s 预算/中止信号，跟随者等待其结果（用户手滑/重试双击不再各自烧一遍 45s 与
    // token）。跟随者的并发槽照常占用（等待也是资源占用，准入控制真实性优先）；
    // 跟随者不因自身客户端断开取消 leader（leader 由它自己的预算与信号管理）。
    let coalesced = false;
    let outcome: AnalyzeOutcome;
    if (cacheKey) {
      singleFlightCovered = true;
      // 合并等待与跟随者自身的预算信号赛跑（第 12 轮 R2/F3）：跟随者 await 的是 leader
      // 的计算（外部输入），此前不与自身中止赛跑——晚到的跟随者等待可超出自身 55s 预算
      // （leader 按它自己的预算活着），期间并发槽被占、响应无人接收。中止 → 50401
      // （跟随者零成本：模型调用与失败记账都由 leader 独占）；leader 不受影响（它由
      // 自己的预算与信号管理——第 7 轮 R2 的语义不变）
      const merged = await raceWithOverallBudget(
        coalesceCompute(cacheKey, async () => {
        try {
          const o = await callModelWithBudget();
          // 成功路径的缓存写入在闭包内返回前发起：跟随者拿到 value 时写入已在途，
          // 与 leader 共享同一份缓存写入
          void storeCachedResult(cacheKey, { result: o.result, model: o.model }).catch(
            () => undefined,
          );
          return o;
        } catch (err) {
          // leader 独占的失败记账：唯一一次模型调用的用量只记一次（修复「跟随者重复
          // 记账」的口径破坏——modelInvoked 精确记账红线同样适用于合并路径）
          if (err instanceof AnalysisError && err.modelInvoked && MODEL_PHASE_CODES.has(err.code)) {
            void recordAnalyzeAndCheckCost({
              success: false,
              durationMs: Date.now() - startedAt,
              tokens: err.tokens ?? 0,
            }).catch(() => undefined);
          }
          throw err;
        }
      }),
        requestSignal,
      );
      coalesced = merged.coalesced;
      outcome = merged.value;
    } else {
      outcome = await callModelWithBudget();
    }

    // 5) 跟随者的响应路径：与 leader 共享同一结果——0 次模型调用、0 成本。
    //    X-Cache 复用 HIT 值域（语义：本响应未发生模型调用，运维脚本兼容）；
    //    合并不是存储命中，单独计 cache_coalesced_total，不进 cache_requests_total
    //    的 hit/miss 值域、不调 recordCacheHit（「凡旁路必有口径」红线）；
    //    requests/duration 照常打点（它是被服务的请求）
    if (coalesced) {
      const durationMs = Date.now() - startedAt;
      incr("analyze_requests_total", { code: "0" });
      incr("cache_coalesced_total");
      observe("analyze_duration_seconds", durationMs, { code: "0" }, { traceId });
      logEvent("info", "/api/analyze", {
        requestId,
        traceId,
        ip,
        durationMs,
        code: 0,
        model: outcome.model,
        tokens: 0,
        attempts: 0,
        cache: "coalesced",
      });
      return NextResponse.json(
        { code: 0, data: outcome.result },
        { headers: { "X-Cache": "HIT", "x-request-id": requestId } },
      );
    }

    // 5) 用量统计 + 成本护栏（PRD 9.4）：fire-and-forget，统计层异常不得影响已成功的分析（R2.4）
    //    成功结果写入内容寻址缓存（同样 best-effort；R2 起写入移入 coalesceCompute 闭包）；
    //    响应头 X-Cache 供运维 curl 直判
    if (cacheKey) {
      incr("cache_requests_total", { result: "miss" });
    }
    const durationMs = Date.now() - startedAt;
    incr("analyze_requests_total", { code: "0" });
    observe("analyze_duration_seconds", durationMs, { code: "0" }, { traceId });
    void recordAnalyzeAndCheckCost({ success: true, durationMs, tokens: outcome.tokens }).catch(
      () => undefined,
    );

    logEvent("info", "/api/analyze", {
      requestId,
      traceId,
      ip,
      durationMs,
      code: 0,
      model: outcome.model,
      tokens: outcome.tokens,
      attempts: outcome.attempts,
      cache: cacheKey ? "miss" : "off",
    });
    return NextResponse.json(
      { code: 0, data: outcome.result },
      { headers: { "X-Cache": "MISS", "x-request-id": requestId } },
    );
  } catch (err) {
    if (err instanceof AnalysisError) {
      // singleFlightCovered=true 时唯一一次模型调用的失败记账已在 compute 闭包内完成，
      // 此处再记会让跟随者的共享错误被重复计费（modelInvoked 精确记账红线）
      modelPhaseFailure =
        !singleFlightCovered && err.modelInvoked && MODEL_PHASE_CODES.has(err.code) ? err : null;
      // 限流与超时属预期异常降为 warn（PRD 10.4）
      const level = err.code === 42901 || err.code === 50401 ? "warn" : "error";
      logEvent(level, "/api/analyze", {
        requestId,
        traceId,
        ip,
        durationMs: Date.now() - startedAt,
        code: err.code,
        reason: err.reason,
        modelInvoked: err.modelInvoked,
        // 截断附注（第 10 轮 R6）：finish_reason=length 的解析失败排障方向是 max_tokens
        // 配置而非提示词/格式，仅在截断时出现
        ...(err.finishReason ? { finishReason: err.finishReason } : {}),
        model,
      });
      return errorResponse(err, requestId, startedAt, traceId);
    }
    modelPhaseFailure = null;
    logEvent("error", "/api/analyze", {
      requestId,
      traceId,
      ip,
      durationMs: Date.now() - startedAt,
      code: 50001,
      msg: "unexpected error",
      error: err instanceof Error ? err.name : String(err),
      model,
    });
    return errorResponse(new AnalysisError(50001), requestId, startedAt, traceId);
  } finally {
    clearTimeout(overallTimer); // 预算定时器在请求入口创建（第 11 轮 R3），全部退出路径统一清理
    if (concurrencySlot) {
      void concurrencySlot.release().catch(() => undefined);
    }
    if (modelPhaseFailure) {
      // 真实调用过的失败也计入用量与成本护栏；tokens 优先用错误对象携带的已知累计用量
      // （第 5 轮 R0/F1：解析失败重试烧掉的 token 不再记 0），未知（如超时）按 0 计；同样不阻塞响应。
      // 记账发起必须先于 endAnalyze（第 10 轮 R2/F3）：排水以 inFlight 归零为准——若写在
      // 归零之后才发起，「已登记待冲刷」之外还有「写尚未发出」的竞态窗口，process.exit
      // 会把停机窗口内最后一单的用量/护栏标志写截断（recordAnalyzeAndCheckCost 进入即
      // 登记，冲刷由 drain hook 兜底）。响应值已计算完毕，finally 内部顺序重排无对外语义变化
      void recordAnalyzeAndCheckCost({
        success: false,
        durationMs: Date.now() - startedAt,
        tokens: modelPhaseFailure.tokens ?? 0,
      }).catch(() => undefined);
    }
    // 授予标志判归还（第 11 轮 R3）：限流/排水拒绝路径从未登记在途计数，
    // 无条件 endAnalyze 会误归还其他在途请求的全局计数
    if (began) endAnalyze();
  }
}
