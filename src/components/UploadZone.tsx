"use client";

import { useRef, useState } from "react";
import { ACCEPT_ATTR, ClientImageError, prepareImage } from "@/lib/client-image";

interface UploadZoneProps {
  onSelect: (file: File, previewUrl: string) => void;
}

/**
 * 上传预检（第 5 轮 R5b/F4）：只挡「明显不是图片」的输入（非 image/* 且非空）。
 * 权威格式判定是 prepareImage 的魔数校验——部分安卓来源会产生非标准的
 * `image/jpg`（无 IANA 注册但真实存在），精确匹配三值会把它错杀在魔数之前，
 * 与 image.ts「不信任声明 MIME、以魔数为准」的原则漂移。
 */
export function passesUploadPrecheck(type: string): boolean {
  return type === "" || type.startsWith("image/");
}

export default function UploadZone({ onSelect }: UploadZoneProps) {
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const albumInputRef = useRef<HTMLInputElement>(null);
  const [localError, setLocalError] = useState("");
  const [processing, setProcessing] = useState(false);

  const handleFiles = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    if (!passesUploadPrecheck(file.type)) {
      setLocalError("请上传 JPG / PNG / WebP 格式照片");
      return;
    }
    setLocalError("");
    setProcessing(true);
    try {
      // 魔数校验 + 长边 1568px 压缩 + EXIF 剥离（PRD 5.1 / 10.3）
      const prepared = await prepareImage(file);
      onSelect(prepared.file, prepared.previewUrl);
    } catch (err) {
      setLocalError(
        err instanceof ClientImageError ? err.message : "图片处理失败，请更换照片重试",
      );
    } finally {
      setProcessing(false);
    }
  };

  const hiddenInputProps = {
    type: "file",
    accept: ACCEPT_ATTR,
    className: "hidden",
    disabled: processing,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      void handleFiles(e.target.files);
      e.target.value = ""; // 允许再次选择同一张照片
    },
  };

  return (
    <section className="rounded-3xl border border-dashed border-orange-300 bg-white/70 p-6 text-center shadow-sm">
      <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-orange-100 text-4xl">
        🐾
      </div>
      <h2 className="mt-4 text-lg font-semibold text-slate-900">上传宠物照片</h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-500">
        支持 JPG / PNG / WebP，单张不超过 10MB
        <br />
        建议选择光线充足、能看清五官与体态的清晰照片
      </p>

      <div className="mt-6 grid grid-cols-2 gap-3">
        <button
          type="button"
          disabled={processing}
          onClick={() => cameraInputRef.current?.click()}
          className="rounded-2xl bg-orange-500 px-4 py-3 text-sm font-medium text-white shadow-sm transition active:scale-[0.98] hover:bg-orange-600 disabled:opacity-60"
        >
          {processing ? "⏳ 处理中…" : "📷 拍照上传"}
        </button>
        <button
          type="button"
          disabled={processing}
          onClick={() => albumInputRef.current?.click()}
          className="rounded-2xl border border-orange-300 bg-white px-4 py-3 text-sm font-medium text-orange-600 transition active:scale-[0.98] hover:bg-orange-50 disabled:opacity-60"
        >
          🖼️ 相册选择
        </button>
      </div>

      {localError && (
        <p className="mt-4 rounded-xl bg-red-50 px-4 py-2 text-sm text-red-600">{localError}</p>
      )}

      {/* 拍照：移动端调起后置摄像头；桌面端表现为普通文件选择 */}
      <input ref={cameraInputRef} {...hiddenInputProps} capture="environment" />
      <input ref={albumInputRef} {...hiddenInputProps} />
    </section>
  );
}
