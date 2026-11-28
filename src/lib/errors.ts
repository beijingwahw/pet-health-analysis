/** 对外数字错误码（PRD 8.1 错误码表，用户可见文案逐字一致） */
export type PublicErrorCode = 40001 | 40002 | 42901 | 50201 | 50301 | 50401 | 50001;

/** 内部错误原因枚举（仅用于日志与测试断言，不对外暴露） */
export type InternalReason =
  | "INVALID_IMAGE" // → 40001 图片缺失/魔数不匹配/请求体非法
  | "IMAGE_TOO_LARGE" // → 40002 解码后超过 10MB
  | "RATE_LIMITED" // → 42901 触发限流
  | "PARSE_FAILED" // → 50201 模型输出解析失败（含重试）
  | "MODEL_REJECTED" // → 50201 模型服务拒绝输入（供应商 4xx，不重试）
  | "MODEL_UNAVAILABLE" // → 50301 模型服务不可用/熔断中/维护模式
  | "MODEL_TIMEOUT" // → 50401 模型调用超时
  | "MISSING_API_KEY" // → 50001 服务端未配置 MODEL_API_KEY
  | "PROMPT_MISSING" // → 50001 缺少 prompts/pet-analysis.md
  | "MAINTENANCE_DISABLED" // → 50301 ANALYZE_ENABLED=false / 成本熔断
  | "DRAINING" // → 50301 优雅停机排水中，不再接收新分析（第 4 轮 R3）
  | "OVERLOAD" // → 50301 并发在途超上限（准入控制，第 5 轮 R2）；零成本失败，不进用量统计
  | "INTERNAL_ERROR"; // → 50001 未预期错误

export interface ErrorSpec {
  /** HTTP 状态码 */
  status: number;
  /** 用户可见文案（与 PRD 8.1 表格逐字一致，禁止透传上游原始错误） */
  message: string;
}

export const ERROR_SPECS: Record<PublicErrorCode, ErrorSpec> = {
  40001: { status: 400, message: "请上传 JPG/PNG/WebP 格式的照片" },
  40002: { status: 400, message: "照片过大，请上传 10MB 以内的图片" },
  42901: { status: 429, message: "使用人数较多，请 1 分钟后再试" },
  50201: { status: 502, message: "分析失败，请重试或更换更清晰的照片" },
  50301: { status: 503, message: "当前分析服务繁忙，请稍后再试" },
  50401: { status: 504, message: "分析超时，请重试" },
  50001: { status: 500, message: "服务开小差了，请稍后再试" },
};

const DEFAULT_REASON: Record<PublicErrorCode, InternalReason> = {
  40001: "INVALID_IMAGE",
  40002: "IMAGE_TOO_LARGE",
  42901: "RATE_LIMITED",
  50201: "PARSE_FAILED",
  50301: "MODEL_UNAVAILABLE",
  50401: "MODEL_TIMEOUT",
  50001: "INTERNAL_ERROR",
};

/** 业务错误基类：message 为内部排障信息，对外统一使用 code + userMessage */
export class AnalysisError extends Error {
  /** 对外数字错误码 */
  readonly code: PublicErrorCode;
  /** HTTP 状态码 */
  readonly status: number;
  /** 内部原因（日志/测试断言用） */
  readonly reason: InternalReason;
  /** 用户可见文案（PRD 8.1） */
  readonly userMessage: string;
  /** 429 时建议的等待秒数（响应 Retry-After 头） */
  readonly retryAfterSec?: number;
  /** 是否确实发起过至少一次供应商调用（R2.2 成本记账判据；零成本失败禁止计入用量统计） */
  readonly modelInvoked: boolean;
  /** 本次请求已知的累计 token 用量（第 5 轮 R0/F1：供应商返回过 usage 的调用求和；失败路径据此精确记账，未知为 undefined） */
  readonly tokens?: number;
  /** 模型输出因 max_tokens 截断（finish_reason=length，第 10 轮 R6）：失败日志附注用，不对外暴露 */
  readonly finishReason?: string;

  constructor(
    code: PublicErrorCode,
    reason?: InternalReason,
    retryAfterSec?: number,
    modelInvoked = false,
    tokens?: number,
    finishReason?: string,
  ) {
    const spec = ERROR_SPECS[code];
    super(`[${code}/${reason ?? DEFAULT_REASON[code]}] ${spec.message}`);
    this.name = "AnalysisError";
    this.code = code;
    this.status = spec.status;
    this.reason = reason ?? DEFAULT_REASON[code];
    this.userMessage = spec.message;
    this.retryAfterSec = retryAfterSec;
    this.modelInvoked = modelInvoked;
    this.tokens = tokens;
    this.finishReason = finishReason;
  }
}
