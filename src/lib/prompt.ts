import { readFile } from "node:fs/promises";
import path from "node:path";
import { AnalysisError } from "./errors";

let cached: string | null = null;

/** 测试隔离钩子（PRD 12.3）：清除模块级提示词缓存 */
export function resetPromptCache(): void {
  cached = null;
}

/**
 * 读取 prompts/pet-analysis.md 作为系统提示词（R4.4：不再追加 JSON Schema）。
 * 提示词文件自带完整的输出 Schema 块（含中文说明），程序化追加的第二份 Schema
 * 每次调用多耗 200-300 token 且表述不一致，已移除（P2-2）。
 */
export async function loadSystemPrompt(): Promise<string> {
  if (cached) return cached;
  const file = path.join(process.cwd(), "prompts", "pet-analysis.md");
  try {
    cached = (await readFile(file, "utf-8")).trim();
    return cached;
  } catch {
    throw new AnalysisError(50001, "PROMPT_MISSING");
  }
}
