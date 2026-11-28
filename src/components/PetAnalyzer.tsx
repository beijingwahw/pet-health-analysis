"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { PetAnalysisResult } from "@/lib/types";
import { saveAnalysisResult } from "@/lib/result-storage";
import AnalyzingState from "./AnalyzingState";
import ErrorState from "./ErrorState";
import UploadZone from "./UploadZone";

type Phase = "idle" | "analyzing" | "error";

interface ErrorInfo {
  code: string;
  message: string;
  requestId?: string;
  retryAfterSec?: number;
}

/**
 * 前端等待上限 65s（R3.4 超时分级：模型单次 45s < 接口整体 55s < Nginx 60s < 前端 65s）。
 * 前端必须比 Nginx 晚断：确保用户优先收到带 requestId 的 50401，而非网络层截断的 NETWORK_ERROR。
 */
const FRONTEND_TIMEOUT_MS = 65_000;

function MaintenanceNotice() {
  return (
    <section className="rounded-3xl border border-amber-200 bg-amber-50 p-8 text-center shadow-sm">
      <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-amber-100 text-3xl">
        🛠️
      </div>
      <h2 className="mt-4 text-lg font-semibold text-slate-900">服务维护中</h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-500">
        分析服务正在维护或暂时繁忙，请稍后再来。给你带来不便敬请谅解。
      </p>
    </section>
  );
}

export default function PetAnalyzer() {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("idle");
  const [previewUrl, setPreviewUrl] = useState("");
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [maintenance, setMaintenance] = useState(false);
  const fileRef = useRef<File | null>(null);
  // 可取消的在途请求（第 5 轮 R5b）：超时与用户取消共用一个 controller，
  // 以 abort 原因区分——fetch 断开会联动服务端 req.signal 中止供应商调用（第 4 轮 R5b
  // 已接好的链路），取消即省钱，不再白等 45s
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  // L3：启动探测一次维护状态（PRD 5.3 / S3.5），探测失败不阻塞上传
  useEffect(() => {
    fetch("/api/health")
      .then((res) => res.json())
      .then((body: { data?: { analyzeEnabled?: boolean } }) => {
        if (body?.data?.analyzeEnabled === false) setMaintenance(true);
      })
      .catch(() => undefined);
  }, []);

  const analyze = useCallback(
    async (file: File) => {
      setPhase("analyzing");
      setError(null);
      const controller = new AbortController();
      abortRef.current = controller;
      // 超时以 TimeoutError 原因 abort，与用户主动取消（默认 AbortError）区分
      const timeoutTimer = setTimeout(
        () => controller.abort(new DOMException("frontend timeout", "TimeoutError")),
        FRONTEND_TIMEOUT_MS,
      );
      try {
        const form = new FormData();
        form.append("image", file);
        const res = await fetch("/api/analyze", {
          method: "POST",
          body: form,
          signal: controller.signal,
        });
        const retryAfterSec = Number(res.headers.get("retry-after")) || undefined;
        const data = (await res.json().catch(() => null)) as
          | { code?: number; data?: PetAnalysisResult; message?: string; requestId?: string }
          | null;
        if (!res.ok || data?.code !== 0 || !data.data) {
          setError({
            code: data?.code !== undefined && data.code !== 0 ? String(data.code) : "UNKNOWN",
            message: data?.message ?? "分析失败，请稍后重试",
            requestId: data?.requestId,
            retryAfterSec,
          });
          setPhase("error");
          return;
        }
        // 结果经 sessionStorage 传给 /result（PRD 7：客户端状态渲染，不进 URL）
        saveAnalysisResult(data.data);
        router.push("/result");
      } catch (err) {
        const timedOut = err instanceof DOMException && err.name === "TimeoutError";
        const canceled = err instanceof DOMException && err.name === "AbortError";
        if (canceled) {
          // 用户主动取消：保留预览图，可重新分析或换照片（fileRef 未清），不算失败
          setPhase("error");
          setError({ code: "CANCELED", message: "已取消本次分析，可重新分析或更换照片" });
          return;
        }
        setError(
          timedOut
            ? { code: "TIMEOUT", message: "分析超时，请重试" }
            : {
                code: "NETWORK_ERROR",
                message: "网络异常，无法连接分析服务，请检查网络后重试",
              },
        );
        setPhase("error");
      } finally {
        clearTimeout(timeoutTimer);
        abortRef.current = null;
      }
    },
    [router],
  );

  const cancelAnalyze = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleSelect = useCallback(
    (file: File, url: string) => {
      fileRef.current = file;
      setPreviewUrl(url);
      void analyze(file);
    },
    [analyze],
  );

  const reset = useCallback(() => {
    fileRef.current = null;
    setError(null);
    setPreviewUrl("");
    setPhase("idle");
  }, []);

  if (maintenance) {
    return <MaintenanceNotice />;
  }
  if (phase === "idle") {
    return <UploadZone onSelect={handleSelect} />;
  }

  return (
    <div className="space-y-4">
      {previewUrl && (
        <div className="animate-fade-in-up overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          {/* eslint-disable-next-line @next/next/no-img-element -- 本地 blob 预览无需 next/image */}
          <img
            src={previewUrl}
            alt="已上传的宠物照片"
            className="max-h-56 w-full object-contain"
          />
        </div>
      )}

      {phase === "analyzing" && (
        <>
          <AnalyzingState />
          <button
            type="button"
            onClick={cancelAnalyze}
            className="w-full rounded-2xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-500 transition active:scale-[0.98] hover:bg-slate-50"
          >
            ✕ 取消分析
          </button>
        </>
      )}
      {phase === "error" && error && (
        <ErrorState
          code={error.code}
          message={error.message}
          requestId={error.requestId}
          retryAfterSec={error.retryAfterSec}
          onRetry={() => {
            if (fileRef.current) void analyze(fileRef.current);
          }}
          onChangePhoto={reset}
        />
      )}
    </div>
  );
}
