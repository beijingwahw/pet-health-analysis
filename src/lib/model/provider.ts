/**
 * 模型抽象层（PRD 5.3）：通过 OpenAI 兼容协议适配任意多模态模型。
 * 切换供应商只改 MODEL_BASE_URL / MODEL_API_KEY / MODEL_NAME 三个环境变量（PRD 16）。
 */

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface AnalyzeImageParams {
  systemPrompt: string;
  /** 不含 data: 前缀 */
  imageBase64: string;
  mimeType: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  /** 接口整体 55s 超时中止时联动取消单次调用（PRD 15.3） */
  signal?: AbortSignal;
  /**
   * 用户文本追加段（第 9 轮 R5 错误反馈自愈重试）：由编排层在上次解析失败的
   * 重试 attempt 注入（「上次输出错在哪 + 只输出合法 JSON」），拼在基础指令之后。
   * 缺省时请求载荷与历史逐字节等价
   */
  extraUserHint?: string;
}

/**
 * PRD 5.3 接口的返回在其 Promise<string> 基础上扩展携带 token 用量，
 * 供成本统计（PRD 9.4）使用。
 */
export interface AnalyzeImageResult {
  text: string;
  usage?: TokenUsage;
  /**
   * 输出因 max_tokens 上限被截断（finish_reason="length"，第 10 轮 R6）：供编排层在
   * 解析失败时区分「格式病」与「长度病」——反馈「只输出合法 JSON」对截断是误诊。
   * 仅在截断时携带（stop/tool_calls 等其余值对编排层无动作含义，不透传）
   */
  finishReason?: "length";
}

export interface VisionModelProvider {
  name: string;
  analyzeImage(params: AnalyzeImageParams): Promise<AnalyzeImageResult>;
}

/**
 * 调用失败分类：
 * - timeout / server_error / network 属服务层失败，计入熔断（PRD 5.3）
 * - aborted（调用方中止：接口整体超时 / 客户端断开）不是模型故障，不计熔断、不重试（R4.3）
 * - rejected（供应商 4xx，如图片无法解码）与 empty（200 但无内容）不计熔断
 * - rate_limited（供应商 429，第 9 轮 R4）：服务活着、只是限流——默认与 rejected
 *   同语义（50201 立即失败，不重试同一家：立即重试只会加剧限流）；开启
 *   PROVIDER_RATELIMIT_FAILOVER 后由编排层做「转移另一家 + 按 Retry-After 冷却」，
 *   仍不计熔断（限流不是故障）。retryAfterSec 尽力解析上游 Retry-After 头（秒，
 *   值域 (0,600]），供冷却时长使用
 */
export type ProviderFailureKind =
  | "timeout"
  | "server_error"
  | "network"
  | "aborted"
  | "rejected"
  | "rate_limited"
  | "empty";

export class ProviderError extends Error {
  readonly kind: ProviderFailureKind;
  /** rate_limited 专用：上游 Retry-After 头解析出的秒数（缺失为 undefined） */
  readonly retryAfterSec?: number;
  constructor(kind: ProviderFailureKind, message?: string, retryAfterSec?: number) {
    super(message ?? kind);
    this.name = "ProviderError";
    this.kind = kind;
    this.retryAfterSec = retryAfterSec;
  }
}

// ---------- 响应体预算（第 9 轮 R0/F1） ----------

/** 响应体上限地板：3072 token 的合法输出（含 reasoning_content）约几十 KB，1MB 覆盖余量充分 */
const RESPONSE_CAP_FLOOR_BYTES = 1_048_576;

/**
 * 单次调用响应体字节上限：max(1MB 地板, MODEL_MAX_TOKENS × 16)。
 * 大 token 配置自动放大，无需独立环境变量——上限是对「配置推导的合法上界」的防御，
 * 不是新的调优参数。
 */
function responseCapBytes(maxTokens: number): number {
  return Math.max(RESPONSE_CAP_FLOOR_BYTES, maxTokens * 16);
}

/**
 * 带预算的响应体读取（第 9 轮 R0/F1，方向对称性）：
 * 入站方向（route.ts readBodyCapped）第 7/8 轮已有流式字节上限 + 时间预算，
 * 出站方向此前是裸 `await res.json()`——两格全空：
 * - 无字节上限：MODEL_BASE_URL 错配到返回大页面的端点（200 + 数 MB HTML）时，
 *   每个在途请求无界缓冲全量响应，12 并发槽即可打爆 1GB 容器（第 7 轮 F1 的响应方向镜像）
 * - 中止分类不覆盖：单次超时信号在响应体阶段触发时，res.json() 抛的 AbortError 族
 *   被调用方 `.catch(() => null)` 吞成 null → ProviderError("empty")——不计熔断、
 *   不进冷却、还消耗重试预算，「滴流响应体」的上游让熔断器全盲
 *
 * 语义与 readBodyCapped 同构（方向相反）：content-length 预检为快速路径（声明不是约束，
 * 但声明超限可免读一字节）；流式累计超限即 cancel 并抛 server_error（计入熔断——
 * 发超大响应的「模型服务」就是不健康）；每次 read 与两个中止信号赛跑，
 * timeout 信号 → timeout（模型故障，计入熔断）、调用方信号 → aborted（不计熔断不重试），
 * 分类次序与 fetch 阶段一致（timeout 先判）。
 */
async function readResponseCapped(
  res: Response,
  capBytes: number,
  timeoutSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > capBytes) {
    void res.body?.cancel().catch(() => undefined);
    throw new ProviderError("server_error", `response body ${declared}B exceeds cap ${capBytes}B`);
  }
  const reader = res.body?.getReader();
  if (!reader) return await res.text(); // 无流式体形态（理论上不可达；undici Response 必有 body）
  const aborted = new Promise<never>((_, reject) => {
    const rejectWith = (kind: ProviderFailureKind) => () => reject(new ProviderError(kind));
    if (timeoutSignal.aborted) {
      reject(new ProviderError("timeout"));
      return;
    }
    if (callerSignal?.aborted) {
      reject(new ProviderError("aborted"));
      return;
    }
    timeoutSignal.addEventListener("abort", rejectWith("timeout"), { once: true });
    callerSignal?.addEventListener("abort", rejectWith("aborted"), { once: true });
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > capBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ProviderError("server_error", `response body exceeds cap ${capBytes}B`);
      }
      chunks.push(value);
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    throw err;
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

export const DEFAULT_BASE_URL = "https://open.bigmodel.cn/api/paas/v4";
export const DEFAULT_MODEL = "glm-4v-plus";

interface ChatResponse {
  choices?: {
    finish_reason?: string;
    message?: { content?: string; reasoning_content?: string };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

export class OpenAICompatibleProvider implements VisionModelProvider {
  readonly name: string;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    modelName: string,
  ) {
    this.name = modelName;
  }

  async analyzeImage(params: AnalyzeImageParams): Promise<AnalyzeImageResult> {
    const timeoutSignal = AbortSignal.timeout(params.timeoutMs);
    const signal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.name,
          // JSON Mode（第 4 轮 R5）：MODEL_JSON_MODE=true 时请求结构化输出，从源头压低
          // PARSE_FAILED 重试率。仅供应商支持时开启（不支持 response_format 的端点会 4xx，
          // 表现为 MODEL_REJECTED）；默认关闭，行为与历史版本一致
          ...(process.env.MODEL_JSON_MODE === "true"
            ? { response_format: { type: "json_object" } }
            : {}),
          temperature: params.temperature,
          max_tokens: params.maxTokens,
          messages: [
            { role: "system", content: params.systemPrompt },
            {
              role: "user",
              // 图片只经 image_url 通道传入，不拼接进文本（PRD 6.3 注入防护）
              content: [
                {
                  type: "image_url",
                  image_url: { url: `data:${params.mimeType};base64,${params.imageBase64}` },
                },
                {
                  type: "text",
                  text: `请分析这张宠物照片，并严格按照系统提示中的 JSON Schema 输出结果。${
                    params.extraUserHint ? `\n${params.extraUserHint}` : ""
                  }`,
                },
              ],
            },
          ],
        }),
        signal,
      });
    } catch (err) {
      // 区分两种中止（R4.3）：本函数用 AbortSignal.any 合并了两个语义不同的信号——
      // timeoutSignal（单次调用超时，模型故障，应计入熔断）与 params.signal
      //（接口整体超时 / 客户端断开，不是模型故障，不得计入熔断）。
      // 两者抛的都是 AbortError 族错误，靠错误名 + 信号状态区分：
      // 真实超时 → name "TimeoutError" 且 timeoutSignal.aborted；
      // 调用方中止 → name "AbortError" 且 params.signal.aborted。
      const name = err instanceof Error ? err.name : "";
      if (name === "TimeoutError" || timeoutSignal.aborted) {
        throw new ProviderError("timeout");
      }
      if (params.signal?.aborted || name === "AbortError") {
        throw new ProviderError("aborted");
      }
      throw new ProviderError("network");
    }

    if (!res.ok) {
      // 429 单列（第 9 轮 R4）：限流是暂时状态而非服务故障，与 rejected 分道。
      // 默认行为与历史逐字节等价（50201 立即失败）；Retry-After 头尽力解析，
      // 供 PROVIDER_RATELIMIT_FAILOVER 开启时的冷却时长使用（值域 (0,600] 防上游恶意长值）
      if (res.status === 429) {
        const raw = Number(res.headers.get("retry-after"));
        const retryAfterSec =
          Number.isFinite(raw) && raw > 0 && raw <= 600 ? raw : undefined;
        throw new ProviderError("rate_limited", "HTTP 429", retryAfterSec);
      }
      // 5xx 是模型服务故障（计入熔断）；其余 4xx 按「供应商拒绝输入」处理：
      // 显式决策——立即重试会加剧供应商压力、且按 PRD 5.2 的退避节奏等待后再试
      // 等价于让用户多等一轮才拿到确定失败，收益为负，故不重试、不计熔断，
      // 由用户侧重试。
      if (res.status >= 500) throw new ProviderError("server_error", `HTTP ${res.status}`);
      throw new ProviderError("rejected", `HTTP ${res.status}`);
    }

    // 响应体读取纳入预算与中止分类（第 9 轮 R0/F1）：超限 server_error（计入熔断）；
    // 体读取阶段被信号中止 → timeout/aborted 正确归类，不再被吞成 empty
    const text = await readResponseCapped(
      res,
      responseCapBytes(params.maxTokens),
      timeoutSignal,
      params.signal,
    );
    let data: ChatResponse | null = null;
    try {
      data = JSON.parse(text) as ChatResponse;
    } catch {
      // 与历史 res.json().catch(()=>null) 同语义：非法 JSON → null → empty 分类
    }
    const message = data?.choices?.[0]?.message;
    // 兼容推理型模型把正文放进 reasoning_content 的场景
    const content = message?.content?.trim() ? message.content : message?.reasoning_content;
    if (typeof content !== "string" || !content.trim()) {
      throw new ProviderError("empty");
    }

    const usage = data?.usage;
    return {
      text: content,
      usage:
        usage &&
        typeof usage.prompt_tokens === "number" &&
        typeof usage.completion_tokens === "number" &&
        typeof usage.total_tokens === "number"
          ? {
              promptTokens: usage.prompt_tokens,
              completionTokens: usage.completion_tokens,
              totalTokens: usage.total_tokens,
            }
          : undefined,
      // 截断感知（第 10 轮 R6）：finish_reason=length 时输出被 max_tokens 上限截断
      finishReason: data?.choices?.[0]?.finish_reason === "length" ? "length" : undefined,
    };
  }
}

/** 每次调用按当前环境变量构造（测试可 vi.stubEnv 后重建） */
export function createProviderFromEnv(): VisionModelProvider {
  const baseUrl = (process.env.MODEL_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const apiKey = process.env.MODEL_API_KEY ?? "";
  const modelName = process.env.MODEL_NAME ?? DEFAULT_MODEL;
  return new OpenAICompatibleProvider(baseUrl, apiKey, modelName);
}

// ---------- 供应商故障转移链（第 4 轮 R2） ----------

/** 备用供应商是否已配置：MODEL_FAILOVER_URL / _API_KEY / _NAME 三者齐备才启用 */
export function isFailoverConfigured(): boolean {
  return Boolean(
    process.env.MODEL_FAILOVER_URL &&
      process.env.MODEL_FAILOVER_API_KEY &&
      process.env.MODEL_FAILOVER_NAME,
  );
}

/**
 * 备用供应商工厂（第 4 轮 R2）：把 PRD 15.1/16 的「人工换 3 个环境变量切换备用供应商」
 * 升级为单请求内自动转移。任一配置缺失返回 null——主供应商行为与历史版本完全一致，
 * 不配置就零影响。切换语义见 model.ts 编排层注释。
 */
export function createFailoverProviderFromEnv(): VisionModelProvider | null {
  const baseUrl = process.env.MODEL_FAILOVER_URL;
  const apiKey = process.env.MODEL_FAILOVER_API_KEY;
  const modelName = process.env.MODEL_FAILOVER_NAME;
  if (!baseUrl || !apiKey || !modelName) return null;
  return new OpenAICompatibleProvider(baseUrl.replace(/\/+$/, ""), apiKey, modelName);
}
