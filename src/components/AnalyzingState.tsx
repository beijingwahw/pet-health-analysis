"use client";

import { useEffect, useState } from "react";

const STEPS = [
  "正在识别物种与品种…",
  "正在评估体型与年龄段…",
  "正在分析营养状况…",
  "正在生成喂养建议…",
];

const STEP_INTERVAL_MS = 5000;

export default function AnalyzingState() {
  const [step, setStep] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setStep((s) => Math.min(s + 1, STEPS.length - 1));
    }, STEP_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);

  return (
    <section className="animate-fade-in-up rounded-3xl border border-slate-200 bg-white p-8 text-center shadow-sm">
      <div className="relative mx-auto h-16 w-16">
        <div className="absolute inset-0 animate-spin rounded-full border-4 border-orange-100 border-t-orange-500" />
        <span className="animate-paw absolute inset-0 flex items-center justify-center text-2xl">
          🐾
        </span>
      </div>
      <p className="mt-5 font-medium text-slate-800">{STEPS[step]}</p>
      <div className="mt-3 flex justify-center gap-1.5">
        {STEPS.map((label, i) => (
          <span
            key={label}
            className={`h-1.5 w-6 rounded-full transition-colors ${
              i <= step ? "bg-orange-400" : "bg-slate-200"
            }`}
          />
        ))}
      </div>
      <p className="mt-3 text-xs text-slate-400">通常需要 10~30 秒，请保持页面打开</p>
    </section>
  );
}
