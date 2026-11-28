import type { PetAnalysisResult } from "./types";

/** 结果数据经 sessionStorage 传递的键（PRD 7：客户端状态渲染，不进 URL 参数） */
export const RESULT_STORAGE_KEY = "petAnalysisResult";

/**
 * 内存回退（第 8 轮 R3/F3）：sessionStorage 写入在配额满 / Safari 隐私模式等场景
 * 会抛 QuotaExceededError / SecurityError——此前该异常冒泡到 PetAnalyzer 的 catch，
 * 被吞成「网络异常」，已成功的分析结果凭空丢失（用户被迫重试 = 再烧一次模型调用）。
 * 回退条目活在当前页面 JS 上下文：router.push 的 SPA 导航可读，刷新即弃——
 * 与 /result「结果仅保留在当前页面会话中」的文案一致。
 */
let memoryFallback: PetAnalysisResult | null = null;

export function saveAnalysisResult(result: PetAnalysisResult): void {
  // 双写：内存回退先落（必定成功），sessionStorage 失败不阻断跳转
  memoryFallback = result;
  try {
    sessionStorage.setItem(RESULT_STORAGE_KEY, JSON.stringify(result));
  } catch {
    // 写失败（配额/隐私模式/序列化超限）：内存回退仍可支撑本次会话内跳转
  }
}

export function loadAnalysisResult(): PetAnalysisResult | null {
  // 读取顺序（第 8 轮 R3）：每次保存都先写内存回退再写存储——回退存在即不比存储旧
  //（配额满导致新结果写不进存储时，存储里是上一只宠物的旧结果，若存储优先会展示
  // 陈旧条目）。存储仅在回退为空（页面刷新/新标签后的重载）时读取。
  if (memoryFallback !== null) return memoryFallback;
  try {
    const raw = sessionStorage.getItem(RESULT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      // 形状守卫（第 7 轮 R5/F4）：sessionStorage 同源但可损坏/可陈旧（存储配额、
      // 浏览器扩展、发版窗口期跨版本存活的旧 schema 条目）——as 断言不是校验，
      // ResultView 对 breed.name 等字段的直接解引用会让 /result 整页白屏（无 error
      // boundary）。核心三字段与 schema.ts coreSchema 同集（species/breed.name/summary）；
      // 不齐 → 清掉坏条目（下次不再撞）后按无数据处理；
      // 多余字段宽容通过（向前兼容新增字段）。
      const rec =
        typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
      const breed =
        rec !== null && typeof rec.breed === "object" && rec.breed !== null
          ? (rec.breed as Record<string, unknown>)
          : null;
      if (
        rec === null ||
        typeof rec.species !== "string" ||
        typeof rec.summary !== "string" ||
        breed === null ||
        typeof breed.name !== "string"
      ) {
        sessionStorage.removeItem(RESULT_STORAGE_KEY);
        return null;
      }
      return parsed as PetAnalysisResult;
    }
  } catch {
    // sessionStorage 整体不可用（隐私模式属性访问即抛）或 JSON 语法损坏：按无数据处理
  }
  return null;
}

/** 测试隔离钩子：清内存回退（模拟页面刷新后模块重新初始化的状态） */
export function resetResultStorageForTests(): void {
  memoryFallback = null;
}

export function clearAnalysisResult(): void {
  memoryFallback = null;
  try {
    sessionStorage.removeItem(RESULT_STORAGE_KEY);
  } catch {
    // 清理失败无碍：回退条目已清，存储条目将随会话结束丢弃
  }
}
