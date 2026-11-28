"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import ResultView from "@/components/ResultView";
import { clearAnalysisResult, loadAnalysisResult } from "@/lib/result-storage";
import type { PetAnalysisResult } from "@/lib/types";

export default function ResultPage() {
  const router = useRouter();
  const [result, setResult] = useState<PetAnalysisResult | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setResult(loadAnalysisResult());
    setReady(true);
  }, []);

  useEffect(() => {
    // 直接访问 /result 无数据 → 回首页
    if (ready && !result) router.replace("/");
  }, [ready, result, router]);

  if (!ready || !result) {
    return (
      <main className="mx-auto w-full max-w-[720px] px-4 pt-8 pb-28">
        <div className="rounded-3xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-400 shadow-sm">
          正在加载分析结果…
        </div>
      </main>
    );
  }

  const backHome = () => {
    clearAnalysisResult();
    router.push("/");
  };

  return (
    <main className="mx-auto w-full max-w-[720px] px-4 pt-8 pb-28">
      <header className="mb-6 text-center">
        <h1 className="text-2xl font-bold text-slate-900">🐾 分析结果</h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-500">
          结果仅保留在当前页面会话中，关闭页面即丢弃，不会上传保存
        </p>
      </header>
      <ResultView result={result} onRetake={backHome} />
      <p className="mt-6 text-center text-xs text-slate-400">
        <Link href="/privacy" className="underline decoration-slate-300 underline-offset-2">
          隐私声明
        </Link>
      </p>
    </main>
  );
}
