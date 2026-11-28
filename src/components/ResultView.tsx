"use client";

import type { Confidence, PetAnalysisResult, Priority, RiskBasis, Species } from "@/lib/types";

interface ResultViewProps {
  result: PetAnalysisResult;
  onRetake: () => void;
}

const SPECIES_LABEL: Record<Species, string> = {
  cat: "猫咪",
  dog: "狗狗",
  unknown: "未能识别",
};

const SPECIES_EMOJI: Record<Species, string> = { cat: "🐱", dog: "🐶", unknown: "🐾" };

const CONFIDENCE_LABEL: Record<Confidence, { label: string; className: string }> = {
  high: { label: "置信度较高", className: "bg-green-100 text-green-700" },
  medium: { label: "置信度中等", className: "bg-amber-100 text-amber-700" },
  low: { label: "置信度较低", className: "bg-slate-100 text-slate-500" },
};

/** PRD 5.4：basis=general_inference 用浅色标注「基于品种年龄推断」 */
const BASIS_LABEL: Record<RiskBasis, { label: string; className: string }> = {
  photo_signal: { label: "照片信号", className: "bg-sky-100 text-sky-700" },
  general_inference: { label: "基于品种年龄推断", className: "bg-slate-100 text-slate-400" },
};

const PRIORITY_LABEL: Record<Priority, { label: string; className: string }> = {
  high: { label: "优先级 高", className: "bg-red-100 text-red-600" },
  medium: { label: "优先级 中", className: "bg-amber-100 text-amber-700" },
  low: { label: "优先级 低", className: "bg-slate-100 text-slate-500" },
};

/** BCS 分区配色（PRD 5.4）。
 *  ⚠️ 类名必须是完整字面量：Tailwind JIT 扫描的是源码文本，运行时字符串拼接
 *  （把 bg- 前缀替换成 text- 一类的做法）产出的类名不会进构建产物 CSS——
 *  第 6 轮 R7/F8 实测四个 text-* 类在生产 CSS 中全部缺失，评分数字的色彩编码静默失效。 */
const BCS_COLORS: ReadonlyArray<{ max: number; bar: string; text: string }> = [
  { max: 3, bar: "bg-sky-400", text: "text-sky-400" }, // 偏瘦
  { max: 5, bar: "bg-green-500", text: "text-green-500" }, // 理想
  { max: 7, bar: "bg-amber-400", text: "text-amber-400" }, // 偏胖
  { max: 9, bar: "bg-red-500", text: "text-red-500" }, // 肥胖
];

/** 按评分取分区配色（纯函数，导出供单测）；越界值（>9）落到最后一档 */
export function bcsPalette(score: number): { bar: string; text: string } {
  const hit = BCS_COLORS.find((c) => score <= c.max);
  const fallback = BCS_COLORS[BCS_COLORS.length - 1]!;
  const c = hit ?? fallback;
  return { bar: c.bar, text: c.text };
}

function Card({
  icon,
  title,
  children,
}: {
  icon: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="animate-fade-in-up rounded-3xl border border-slate-200 bg-white p-5 shadow-sm">
      <h3 className="flex items-center gap-2 text-base font-semibold text-slate-900">
        <span className="text-lg">{icon}</span>
        {title}
      </h3>
      <div className="mt-4 space-y-4 text-sm leading-relaxed text-slate-600">{children}</div>
    </section>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium text-slate-400">{label}</dt>
      <dd className="mt-1">{children}</dd>
    </div>
  );
}

function Badge({ label, className }: { label: string; className: string }) {
  return (
    <span className={`ml-1 inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${className}`}>
      {label}
    </span>
  );
}

function BcsSection({ score, interpretation }: { score: number; interpretation?: string }) {
  const { bar, text } = bcsPalette(score);
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <dt className="text-xs font-medium text-slate-400">体态评分（BCS 1-9）</dt>
        <dd className={`font-semibold ${text}`}>{score} / 9</dd>
      </div>
      <div className="mt-2 flex gap-1">
        {Array.from({ length: 9 }, (_, i) => i + 1).map((n) => (
          <div
            key={n}
            className={`h-2.5 flex-1 rounded-full ${n <= score ? bar : "bg-slate-200"}`}
          />
        ))}
      </div>
      {interpretation !== undefined && <p className="mt-2 text-xs text-slate-500">{interpretation}</p>}
    </div>
  );
}

export default function ResultView({ result, onRetake }: ResultViewProps) {
  // 空值兜底（PRD 5.4 / 12.1）：字段缺失 → 隐藏对应卡片或字段，绝不渲染 undefined/null/NaN/—
  const hasNutritionCard = result.bcs !== undefined || result.coat_skin !== undefined;
  const hasFoodCard = result.food_advice !== undefined || result.supplements !== undefined;
  const missingInfo = result.missing_info ?? [];
  const criteria = result.food_advice?.criteria ?? [];

  return (
    <div className="space-y-4">
      {/* 概览（summary 是核心字段，必定存在） */}
      <section className="animate-fade-in-up rounded-3xl bg-gradient-to-br from-orange-400 to-amber-500 p-5 text-white shadow-sm">
        <div className="flex items-start gap-3">
          <span className="text-3xl">{SPECIES_EMOJI[result.species]}</span>
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-orange-100">
              分析概览 · {SPECIES_LABEL[result.species]}
            </p>
            <p className="mt-1 text-sm leading-relaxed text-white">{result.summary}</p>
          </div>
        </div>
      </section>

      {result.need_vet && (
        <div className="animate-fade-in-up flex items-start gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm leading-relaxed text-red-700">
          <span className="text-xl">🩺</span>
          <p>
            <strong>建议就医：</strong>
            照片中可能存在需要专业检查的症状，请尽快带宠物前往兽医处确认，本结果不能替代诊断。
          </p>
        </div>
      )}

      {/* 移动端单列，桌面端双列（PRD 11） */}
      <div className="grid gap-4 md:grid-cols-2">
        {/* 基础识别 */}
        <Card icon="🏷️" title="基础识别">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-4">
            <Field label="物种">{SPECIES_LABEL[result.species]}</Field>
            {result.body_type !== undefined && <Field label="体型">{result.body_type}</Field>}
            <div className="col-span-2">
              <dt className="text-xs font-medium text-slate-400">品种</dt>
              <dd className="mt-1">
                <span className="flex flex-wrap items-center gap-x-1">
                  <span className="font-medium text-slate-800">{result.breed.name}</span>
                  <Badge {...CONFIDENCE_LABEL[result.breed.confidence]} />
                </span>
                {result.breed.note !== undefined && (
                  <p className="mt-1 text-xs text-slate-500">{result.breed.note}</p>
                )}
              </dd>
            </div>
            {result.age_stage !== undefined && (
              <div className="col-span-2">
                <dt className="text-xs font-medium text-slate-400">
                  {result.age_stage.stage !== undefined ? "年龄段" : "年龄判断依据"}
                </dt>
                <dd className="mt-1">
                  {result.age_stage.stage !== undefined && result.age_stage.stage}
                  {result.age_stage.evidence !== undefined && (
                    <p className="mt-1 text-xs text-slate-500">
                      {result.age_stage.stage !== undefined
                        ? `判断依据：${result.age_stage.evidence}`
                        : result.age_stage.evidence}
                    </p>
                  )}
                </dd>
              </div>
            )}
          </dl>
        </Card>

        {/* 营养状况：bcs 与 coat_skin 均缺失时整卡隐藏 */}
        {hasNutritionCard && (
          <Card icon="⚖️" title="营养状况">
            {result.bcs !== undefined && <BcsSection score={result.bcs.score} interpretation={result.bcs.interpretation} />}
            {result.coat_skin !== undefined && (
              <Field label="毛发与皮肤状态">{result.coat_skin}</Field>
            )}
          </Card>
        )}

        {/* 营养缺口：字段缺失（非空数组）时整卡隐藏 */}
        {result.nutrition_risks !== undefined && (
          <Card icon="🥣" title="营养缺口">
            {result.nutrition_risks.length === 0 ? (
              <p>未发现明显的营养风险，继续保持均衡饮食即可。</p>
            ) : (
              <ul className="space-y-2.5">
                {result.nutrition_risks.map((risk, i) => (
                  <li key={i} className="rounded-2xl bg-slate-50 px-4 py-3">
                    <div className="flex flex-wrap items-center">
                      <span className="font-medium text-slate-800">{risk.item}</span>
                      <Badge {...BASIS_LABEL[risk.basis]} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}

        {/* 喂养建议：food_advice 与 supplements 均缺失时整卡隐藏 */}
        {hasFoodCard && (
          <Card icon="🍖" title="喂养建议">
            {result.food_advice?.type !== undefined && (
              <Field label="主粮类型">{result.food_advice.type}</Field>
            )}
            {criteria.length > 0 && (
              <div>
                <dt className="text-xs font-medium text-slate-400">关键选购标准</dt>
                <dd className="mt-1">
                  <ul className="list-inside list-disc space-y-1 marker:text-orange-400">
                    {criteria.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
            {result.food_advice?.amount_range !== undefined && (
              <Field label="喂食量参考">{result.food_advice.amount_range}</Field>
            )}

            {result.supplements !== undefined && (
              <div className="border-t border-slate-100 pt-4">
                <dt className="text-xs font-medium text-slate-400">营养补充建议</dt>
                {result.supplements.length === 0 ? (
                  <dd className="mt-1">当前阶段暂不需要额外补充营养品。</dd>
                ) : (
                  <ul className="mt-2 space-y-2.5">
                    {result.supplements.map((s, i) => (
                      <li key={i} className="rounded-2xl bg-orange-50/60 px-4 py-3">
                        <div className="flex flex-wrap items-center">
                          <span className="font-medium text-slate-800">{s.name}</span>
                          <Badge {...PRIORITY_LABEL[s.priority]} />
                        </div>
                        {s.reason !== undefined && (
                          <p className="mt-1 text-xs text-slate-500">{s.reason}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Card>
        )}
      </div>

      {/* 信息缺口提示 */}
      {missingInfo.length > 0 && (
        <section className="animate-fade-in-up rounded-3xl border border-sky-100 bg-sky-50/70 p-5 shadow-sm">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-sky-900">
            <span>💡</span> 以下信息无法仅凭照片判断
          </h3>
          <ul className="mt-3 list-inside list-disc space-y-1 text-sm leading-relaxed text-sky-800/80">
            {missingInfo.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        </section>
      )}

      {/* 无状态设计拿不到原图（图片不留存），「重新分析」物理上不可实现，只保留单个按钮（R3.5） */}
      <button
        type="button"
        onClick={onRetake}
        className="w-full rounded-2xl bg-orange-500 px-4 py-3 text-sm font-medium text-white shadow-sm transition active:scale-[0.98] hover:bg-orange-600"
      >
        🐾 再分析一张
      </button>
    </div>
  );
}
