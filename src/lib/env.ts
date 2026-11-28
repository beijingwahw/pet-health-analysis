/**
 * 环境变量解析单一真相源（第 4 轮 R1/F2）。
 * 此前 envNumber/envInt 在 stats/model/ratelimit/redis/logger/route 六处各有一份
 * 私有拷贝，语义细节彼此漂移——最实际的后果是 DAILY_COST_LIMIT=0 想「关闭护栏」
 * 却被「非正数一律回退默认值」的解析层悄悄改回 200，判定层预留的 limit>0 分支
 * 在任何输入下都不可达。收敛后各函数的 0 / 负数 / 非整数语义以本文件为准。
 */

/** 正数：undefined / 空 / 非数字 / ≤0 → 回退默认值（成本单价、超时毫秒等） */
export function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 正整数：非整数（如 5.5）视为非法 → 回退默认值（限流阈值等计数类配置） */
export function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * 非负数：显式 0 合法。DAILY_COST_LIMIT 用——0 = 显式关闭成本护栏
 * （仅建议压测/预热时临时使用），使 stats.ts 的 limit>0 判定分支真正可达。
 */
export function envNonNegative(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 带值域的正/非负整数：越界 → 回退默认值（REDIS_DB 0-15、TRUSTED_PROXY_HOPS 1-10） */
export function envBoundedInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}
