import { z } from "zod";
import { incr } from "./metrics";
import { logEvent } from "./logger";
import type {
  AgeStage,
  BcsInfo,
  Confidence,
  FoodAdvice,
  NutritionRisk,
  PetAnalysisResult,
  Species,
  Supplement,
} from "./types";

/** 提供给模型的输出 JSON Schema（同时作为运行时校验的契约说明） */
export const petAnalysisSchemaJson = JSON.stringify(
  {
    species: "cat | dog | unknown",
    breed: { name: "string", confidence: "high | medium | low", note: "string" },
    body_type: "string",
    age_stage: { stage: "string", evidence: "string" },
    bcs: { score: "number(1-9)", interpretation: "string" },
    coat_skin: "string",
    nutrition_risks: [{ item: "string", basis: "photo_signal | general_inference" }],
    food_advice: { type: "string", criteria: ["string"], amount_range: "string" },
    supplements: [{ name: "string", reason: "string", priority: "high | medium | low" }],
    missing_info: ["string"],
    need_vet: "boolean",
    summary: "string",
  },
  null,
  2,
);

/** 核心字段（species/breed/summary）缺失或非法时抛出，由上层触发重试（PRD 附录 B） */
export class SchemaParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaParseError";
  }
}

// ---------- 容错辅助 ----------

/** 字符串清洗：null / 非字符串 / 纯空白 → undefined（禁止空字符串冒充缺失，PRD 12.1） */
function cleanText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

const optionalText = z.preprocess(cleanText, z.string().optional());

/** 枚举匹配前归一化：trim + 小写。仅用于匹配，输出值仍为 PRD 12.1 规定的全小写（R3.3） */
function normalizeEnumKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** 枚举非法值兜底：confidence → medium（PRD 6.2）；大小写容错（切换供应商场景） */
const confidenceField = z.preprocess(
  (v): Confidence => {
    const s = normalizeEnumKey(v);
    return s === "high" || s === "low" ? s : "medium";
  },
  z.enum(["high", "medium", "low"]),
);

function enumWithFallback<T extends string>(allowed: readonly T[], fallback: T) {
  return z.preprocess(
    (v): T => {
      const s = normalizeEnumKey(v);
      return (allowed as readonly string[]).includes(s) ? (s as T) : fallback;
    },
    z.enum(allowed as [T, ...T[]]),
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 数组字段：非数组 → undefined；数组内逐项过滤非法元素（PRD 6.2） */
const stringArrayField = z.preprocess(
  (v) =>
    Array.isArray(v)
      ? v.flatMap((item) => {
          const text = cleanText(item);
          return text ? [text] : [];
        })
      : undefined,
  z.array(z.string()).optional(),
);

const nutritionRisksField = z.preprocess(
  (v) =>
    Array.isArray(v)
      ? v.flatMap((item): NutritionRisk[] => {
          const rec = asRecord(item);
          const text = cleanText(rec?.item);
          if (!rec || !text) return [];
          return [
            {
              item: text,
              basis: normalizeEnumKey(rec.basis) === "photo_signal" ? "photo_signal" : "general_inference",
            },
          ];
        })
      : undefined,
  z.array(z.object({ item: z.string(), basis: z.enum(["photo_signal", "general_inference"]) })).optional(),
);

const supplementsField = z.preprocess(
  (v) =>
    Array.isArray(v)
      ? v.flatMap((item): Supplement[] => {
          const rec = asRecord(item);
          const name = cleanText(rec?.name);
          if (!rec || !name) return [];
          const reason = cleanText(rec.reason);
          const rawPriority = normalizeEnumKey(rec.priority);
          const priority: Supplement["priority"] =
            rawPriority === "high" || rawPriority === "low" ? rawPriority : "medium";
          return reason ? [{ name, reason, priority }] : [{ name, priority }];
        })
      : undefined,
  z.array(z.object({ name: z.string(), reason: z.string().optional(), priority: z.enum(["high", "medium", "low"]) })).optional(),
);

/** bcs.score 无法转为 1-9 的数字 → 整个 bcs 置 undefined，不判失败（PRD 6.2 / S1.1） */
const bcsField = z.preprocess((v): BcsInfo | undefined => {
  const rec = asRecord(v);
  if (!rec) return undefined;
  const raw = rec.score;
  const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return undefined;
  const score = Math.min(9, Math.max(1, Math.round(num)));
  const interpretation = cleanText(rec.interpretation);
  return interpretation ? { score, interpretation } : { score };
}, z.object({ score: z.number().int().min(1).max(9), interpretation: z.string().optional() }).optional());

const ageStageField = z.preprocess((v): AgeStage | undefined => {
  const rec = asRecord(v);
  if (!rec) return undefined;
  const stage = cleanText(rec.stage);
  const evidence = cleanText(rec.evidence);
  if (!stage && !evidence) return undefined;
  return { ...(stage ? { stage } : {}), ...(evidence ? { evidence } : {}) };
}, z.object({ stage: z.string().optional(), evidence: z.string().optional() }).optional());

const foodAdviceField = z.preprocess((v): FoodAdvice | undefined => {
  const rec = asRecord(v);
  if (!rec) return undefined;
  const type = cleanText(rec.type);
  const amountRange = cleanText(rec.amount_range);
  const criteria = Array.isArray(rec.criteria)
    ? rec.criteria.flatMap((item) => {
        const text = cleanText(item);
        return text ? [text] : [];
      })
    : undefined;
  const hasCriteria = criteria !== undefined && criteria.length > 0;
  if (!type && !amountRange && !hasCriteria) return undefined;
  const advice: FoodAdvice = {};
  if (type) advice.type = type;
  if (hasCriteria) advice.criteria = criteria;
  if (amountRange) advice.amount_range = amountRange;
  return advice;
}, z.object({ type: z.string().optional(), criteria: z.array(z.string()).optional(), amount_range: z.string().optional() }).optional());

// ---------- 两层 Schema（PRD 6.2 / 附录 B） ----------

/** 核心层：species / breed / summary 缺失或非法 → SchemaParseError → 重试 */
const coreSchema = z.object({
  species: enumWithFallback<Species>(["cat", "dog", "unknown"], "unknown"),
  breed: z.preprocess(
    (v) => {
      const rec = asRecord(v);
      if (!rec) return undefined;
      return {
        name: typeof rec.name === "string" ? rec.name.trim() : "",
        confidence: rec.confidence,
        note: rec.note,
      };
    },
    z.object({
      name: z.string().min(1),
      confidence: confidenceField,
      note: optionalText,
    }),
  ),
  summary: z.preprocess(cleanText, z.string().min(1)),
});

/** 可选层：任何字段解析失败 → 该字段置 undefined，不抛错（部分成功） */
const optionalFields = {
  body_type: optionalText,
  age_stage: ageStageField,
  bcs: bcsField,
  coat_skin: optionalText,
  nutrition_risks: nutritionRisksField,
  food_advice: foodAdviceField,
  supplements: supplementsField,
  missing_info: stringArrayField,
  need_vet: z.preprocess((v) => {
    // 本字段是就医提醒横幅的唯一触发器，假阴性有健康风险（该提示就医的没提示），
    // 故容错范围宽于其他枚举字段且偏向真阳性：宁可多提示，不可漏提示（R5.4/P2-4）
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    const s = normalizeEnumKey(v);
    return ["true", "1", "yes", "是", "需要", "需就医"].includes(s);
  }, z.boolean()),
} as const;

function parseOptionalField<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> | undefined {
  const result = schema.safeParse(value);
  return result.success ? result.data : undefined;
}

// ---------- 从模型原始输出中提取 JSON ----------

// ---------- 截断 JSON 最小修复（第 5 轮 R6a，JSON_REPAIR=true 时启用） ----------

/** 帧内期待状态：对象帧走 key→colon→value→after；数组帧走 value→after */
type FrameExpect = "key" | "colon" | "value" | "after";
interface RepairFrame {
  kind: "{" | "[";
  expect: FrameExpect;
}

/** number / true / false / null 字面量可能出现的字符（宽松集合，解析兜底由 JSON.parse 把关） */
const LITERAL_CHARS = /^[0-9eE+\-.tfaulsnr]$/;

/**
 * 对截断的 JSON 文本做最小修复：单趟扫描器跟踪「括号栈 + 字符串/转义状态 +
 * 帧内期待」，记录最后一个完整值的边界；截去残尾后按栈补齐闭合符。
 * 覆盖场景：截断在字符串值/数字/键的中部、嵌套容器深处、尾随逗号之后。
 * 只救格式不救内容：至少要有一个完整成员，修复产物照走两层校验，
 * 核心字段不全照样判失败。不可修复返回 null。
 */
export function repairTruncatedJson(text: string): string | null {
  const stack: RepairFrame[] = [];
  let inString = false;
  let escaped = false;
  /** 最后一个完整值的结束边界（exclusive）——安全截断点 */
  let lastValueEnd = -1;
  /** 边界处的开括号栈快照：截断点可能在嵌套内部，其补齐闭合符与 EOF 时的栈无关 */
  let lastValueStack: string[] = [];
  /** 正在扫描的字面量起始位置（-1 = 无） */
  let literalStart = -1;

  const completeValueAt = (end: number): void => {
    if (stack.length === 0) return; // 根级无容器（防御，实际不会发生）
    lastValueEnd = end;
    lastValueStack = stack.map((f) => f.kind);
    stack[stack.length - 1].expect = "after";
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') {
        inString = false;
        const frame = stack[stack.length - 1];
        if (frame?.expect === "value") completeValueAt(i + 1); // 字符串值完整结束
        else if (frame?.expect === "key") frame.expect = "colon"; // 键结束，不是值边界
      }
      i++;
      continue;
    }

    if (literalStart >= 0) {
      if (LITERAL_CHARS.test(ch)) {
        i++;
        continue;
      }
      // 字面量被分隔符终结：期待值态下视为完整值（边界在分隔符前）
      const frame = stack[stack.length - 1];
      if (frame?.expect === "value") completeValueAt(i);
      literalStart = -1;
      // 不推进 i：当前分隔符交给状态机
    }

    if (ch === '"') {
      inString = true;
      i++;
      continue;
    }
    if (/[0-9\-]/.test(ch) || ch === "t" || ch === "f" || ch === "n") {
      const frame = stack[stack.length - 1];
      if (frame?.expect === "value") literalStart = i;
      i++;
      continue;
    }
    if (ch === "{") {
      stack.push({ kind: "{", expect: "key" });
      i++;
      continue;
    }
    if (ch === "[") {
      stack.push({ kind: "[", expect: "value" });
      i++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      stack.pop();
      // 容器作为父帧的值完整结束
      if (stack.length > 0) completeValueAt(i + 1);
      else {
        // 根容器闭合：其后若还有垃圾文本也会被截掉
        lastValueEnd = i + 1;
        lastValueStack = [];
      }
      i++;
      continue;
    }
    if (ch === ":") {
      const frame = stack[stack.length - 1];
      if (frame) frame.expect = "value";
      i++;
      continue;
    }
    if (ch === ",") {
      const frame = stack[stack.length - 1];
      if (frame) frame.expect = frame.kind === "{" ? "key" : "value";
      i++;
      continue;
    }
    i++; // 空白与其他字符
  }

  // EOF 仍在字面量中：截断恰好落在数字/字面量尾部——乐观视为完整值
  if (literalStart >= 0 && stack[stack.length - 1]?.expect === "value") {
    completeValueAt(text.length);
  }

  if (lastValueEnd <= 0) return null; // 没有任何完整成员，无从修复
  const prefix = text.slice(0, lastValueEnd).replace(/,\s*$/, ""); // 截去悬空逗号
  let candidate = prefix;
  for (let k = lastValueStack.length - 1; k >= 0; k--) {
    candidate += lastValueStack[k] === "{" ? "}" : "]";
  }
  return candidate;
}

/** 兼容 markdown 代码块与前后多余文本 */
function extractJsonObject(raw: string): unknown {
  let text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) text = fenced[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new SchemaParseError("输出中未找到 JSON 对象");
  }
  // 提取顺序（第 5 轮 R6a 重构）：
  // 1) 首选「首个 { 到文本末尾」的整体余量——截断场景末尾没有 }，历史启发式
  //    （截到末个 }）会把残存的真实内容悄悄丢掉，产出「可解析但字段缺失」的子集
  // 2) 整体解析失败且 JSON_REPAIR=true：对整体余量做截断修复（只救格式，产物照走
  //    两层校验，核心字段不全照样失败）
  // 3) 历史启发式兜底：截到末个 } 再解析（模型输出前后夹带说明文字的场景）——
  //    默认行为与历史版本逐字节等价（开关关时 1 失败即到 3）
  const full = text.slice(start);
  try {
    return JSON.parse(full);
  } catch {
    // 落入 2/3
  }
  if (process.env.JSON_REPAIR === "true") {
    const repaired = repairTruncatedJson(full);
    if (repaired !== null) {
      try {
        const parsed = JSON.parse(repaired) as unknown;
        incr("parse_repaired_total");
        logEvent("warn", "schema", { msg: "truncated json repaired" });
        return parsed;
      } catch {
        // 修复候选仍不可解析：走历史兜底
      }
    }
  }
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    throw new SchemaParseError(`JSON 解析失败: ${(err as Error).message}`);
  }
}

// ---------- 入口 ----------

/** 解析 + 校验模型输出：核心字段缺失抛 SchemaParseError，非核心字段缺失按部分成功返回 */
export function parseAndValidateModelOutput(raw: string): PetAnalysisResult {
  return normalizePetAnalysis(extractJsonObject(raw));
}

function normalizePetAnalysis(data: unknown): PetAnalysisResult {
  const root = asRecord(data);
  if (!root) throw new SchemaParseError("模型输出应为 JSON 对象");

  const core = coreSchema.safeParse(root);
  if (!core.success) {
    const paths = core.error.issues.map((issue) => issue.path.join(".") || "(root)").join(", ");
    throw new SchemaParseError(`核心字段校验失败: ${paths}`);
  }

  const optional: Partial<PetAnalysisResult> = {};
  const parsed = {
    body_type: parseOptionalField(optionalFields.body_type, root.body_type),
    age_stage: parseOptionalField(optionalFields.age_stage, root.age_stage),
    bcs: parseOptionalField(optionalFields.bcs, root.bcs),
    coat_skin: parseOptionalField(optionalFields.coat_skin, root.coat_skin),
    nutrition_risks: parseOptionalField(optionalFields.nutrition_risks, root.nutrition_risks),
    food_advice: parseOptionalField(optionalFields.food_advice, root.food_advice),
    supplements: parseOptionalField(optionalFields.supplements, root.supplements),
    missing_info: parseOptionalField(optionalFields.missing_info, root.missing_info),
    need_vet: parseOptionalField(optionalFields.need_vet, root.need_vet) ?? false,
  };
  if (parsed.body_type !== undefined) optional.body_type = parsed.body_type;
  if (parsed.age_stage !== undefined) optional.age_stage = parsed.age_stage;
  if (parsed.bcs !== undefined) optional.bcs = parsed.bcs;
  if (parsed.coat_skin !== undefined) optional.coat_skin = parsed.coat_skin;
  if (parsed.nutrition_risks !== undefined) optional.nutrition_risks = parsed.nutrition_risks;
  if (parsed.food_advice !== undefined) optional.food_advice = parsed.food_advice;
  if (parsed.supplements !== undefined) optional.supplements = parsed.supplements;
  if (parsed.missing_info !== undefined) optional.missing_info = parsed.missing_info;

  return {
    species: core.data.species,
    breed: core.data.breed,
    summary: core.data.summary,
    need_vet: parsed.need_vet,
    ...optional,
  };
}
