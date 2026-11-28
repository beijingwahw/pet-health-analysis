/** 结构化日志（PRD 10.4）：JSON 单行输出 stdout，输出前统一脱敏 */
import { envBoundedInt } from "./env";

export type LogLevel = "info" | "warn" | "error";

export interface LogFields {
  requestId?: string;
  ip?: string; // 传入前请先经 maskIp 脱敏
  durationMs?: number;
  code?: number;
  model?: string;
  tokens?: number;
  msg?: string;
  [key: string]: unknown;
}

const SECRET_PATTERN = /sk-[A-Za-z0-9]+/g;

export function logEvent(level: LogLevel, route: string, fields: LogFields): void {
  const entry = { ts: new Date().toISOString(), level, route, ...fields };
  // 序列化结果整体脱敏，防密钥意外进入日志（PRD 10.1 密钥层）
  const line = JSON.stringify(entry).replace(SECRET_PATTERN, "sk-***");
  if (level === "info") console.log(line);
  else if (level === "warn") console.warn(line);
  else console.error(line);
}

/** 客户端 IP 信任边界（P0-2 修复）：XFF 左侧段由客户端可控，禁止直接取第一段 */

/** 可信代理层数：1-10 整数（单层 Nginx=1；越界/非整数回退 1） */
function trustedProxyHops(): number {
  return envBoundedInt("TRUSTED_PROXY_HOPS", 1, 1, 10);
}

/** 「客户端 IP 未解析」告警限频（R1/P0-2）：每分钟最多 1 条，防匿名刷请求把日志变成放大面 */
let lastUnresolvedIpLogAt = 0;

function logUnresolvedClientIp(): void {
  // EXPECT_TRUSTED_PROXY=false 表示刻意匿名部署（已知退化），不再告警
  if (process.env.EXPECT_TRUSTED_PROXY === "false") return;
  const now = Date.now();
  if (now - lastUnresolvedIpLogAt < 60_000) return;
  lastUnresolvedIpLogAt = now;
  logEvent("error", "ip", { msg: "client ip unresolved: no trusted proxy header present" });
}

/** 合法 IPv4 / IPv6 校验：不合法的字符串不得拼进限流与封禁的 Redis key */
function isValidIp(value: string): boolean {
  const ipv4 = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) return ipv4.slice(1).every((part) => Number(part) <= 255);
  // IPv6 粗校验（含 :: 缩写与内嵌 v4 尾段）
  return value.includes(":") && value.length <= 45 && /^[0-9a-fA-F:.]+$/.test(value);
}

/**
 * 获取客户端 IP：从 x-forwarded-for 右侧数第 TRUSTED_PROXY_HOPS 段（可信代理追加侧），
 * XFF 缺失或段数不足时回退 x-real-ip，再回退 "unknown"。
 * hops=1 对应「Nginx → app」单层代理：真实客户端 IP 是从右往左第 1 段。
 *
 * 架构事实（R1/P0-2）：Next.js Node Runtime 的 Route Handler 拿不到 socket remote address，
 * 「无代理时取真实客户端 IP」在本技术栈内做不到。因此 "unknown" 不是普通兜底值，
 * 而是「部署形态与信任模型不符」的信号：EXPECT_TRUSTED_PROXY=true（默认）时会写
 * error 日志让配置错误在第一次请求就暴露（所有匿名用户会折叠进同一个限流桶）。
 * 不要把 "unknown" 改成抛错——那会把配置错误升级成全站 50001，比限流失效更糟。
 */
export function getClientIp(headers: Headers): string {
  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const segments = xff.split(",").map((s) => s.trim()).filter(Boolean);
    const candidate = segments[segments.length - trustedProxyHops()];
    if (candidate !== undefined && isValidIp(candidate)) return candidate;
  }
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp && isValidIp(realIp)) return realIp;
  logUnresolvedClientIp();
  return "unknown";
}

/** IP 脱敏：仅保留前两段，如 203.0.x.x（PRD 10.4） */
export function maskIp(ip: string): string {
  if (ip.includes(":")) {
    const parts = ip.split(":").filter(Boolean);
    return parts.length >= 2 ? `${parts[0]}:${parts[1]}:x:x` : "unknown";
  }
  const parts = ip.split(".");
  if (parts.length === 4 && parts.every((p) => p !== "")) return `${parts[0]}.${parts[1]}.x.x`;
  return "unknown";
}

// ---------- W3C Trace Context 传播（第 5 轮 R5a） ----------

/** traceparent 格式：version(2)-trace-id(32)-parent-id(16)-flags(2)，全部十六进制 */
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/**
 * 解析上游 traceparent 头，返回其中的 trace-id（32 位十六进制）。
 * 对标 W3C Trace Context / OpenTelemetry：合法则透传进日志，让本服务的事件
 * 可与 CDN / 网关 / APM 的追踪链路按 traceId 关联。
 * 边界：version `ff` 为规范保留值，拒收；任何格式偏差一律返回 null
 *（调用方自生成 32 位十六进制）——**仅透传关联，绝不信任客户端 traceId 做任何决策**。
 */
export function parseTraceparent(headers: Headers): string | null {
  const raw = headers.get("traceparent");
  if (!raw) return null;
  const match = raw.trim().toLowerCase().match(TRACEPARENT_PATTERN);
  if (!match || match[1] === "ff") return null;
  return match[2];
}
