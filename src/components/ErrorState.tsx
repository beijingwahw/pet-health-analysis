"use client";

import { useEffect, useState } from "react";

interface ErrorStateProps {
  code: string;
  message: string;
  requestId?: string;
  retryAfterSec?: number;
  onRetry: () => void;
  onChangePhoto: () => void;
}

/** 标题映射以数字错误码为 key（PRD 8.1）；TIMEOUT/NETWORK_ERROR 为前端本地态 */
const TITLES: Record<string, string> = {
  "40001": "照片无法识别",
  "40002": "照片太大了",
  "42901": "操作太频繁",
  "50201": "分析失败",
  "50301": "服务繁忙",
  "50401": "分析超时",
  "50001": "服务出错了",
  TIMEOUT: "分析超时",
  NETWORK_ERROR: "网络连接异常",
  CANCELED: "已取消",
};

export default function ErrorState({
  code,
  message,
  requestId,
  retryAfterSec,
  onRetry,
  onChangePhoto,
}: ErrorStateProps) {
  const [waitLeft, setWaitLeft] = useState(retryAfterSec ?? 0);

  useEffect(() => {
    if (!retryAfterSec) return;
    setWaitLeft(retryAfterSec);
    const timer = setInterval(() => {
      setWaitLeft((s) => (s <= 1 ? 0 : s - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAfterSec]);

  return (
    <section className="animate-fade-in-up rounded-3xl border border-red-100 bg-white p-8 text-center shadow-sm">
      <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-red-50 text-3xl">
        ⚠️
      </div>
      <h2 className="mt-4 text-lg font-semibold text-slate-900">
        {TITLES[code] ?? "分析失败"}
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-500">{message}</p>
      <p className="mt-1 font-mono text-[11px] text-slate-400">
        错误码 {code}
        {requestId && <> · 反馈时请提供编号 {requestId}</>}
      </p>

      <div className="mt-6 grid grid-cols-2 gap-3">
        <button
          type="button"
          onClick={onRetry}
          disabled={waitLeft > 0}
          className="rounded-2xl bg-orange-500 px-4 py-3 text-sm font-medium text-white shadow-sm transition active:scale-[0.98] hover:bg-orange-600 disabled:opacity-60"
        >
          {waitLeft > 0 ? `⏳ ${waitLeft}s 后可重试` : "🔄 重试"}
        </button>
        <button
          type="button"
          onClick={onChangePhoto}
          className="rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm font-medium text-slate-600 transition active:scale-[0.98] hover:bg-slate-50"
        >
          🖼️ 换一张照片
        </button>
      </div>
    </section>
  );
}
