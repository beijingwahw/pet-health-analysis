"use client";

/**
 * 客户端图片预处理（PRD 5.1 / 10.3）：
 * - 长边 > 1568px 时等比压缩至长边 1568px
 * - 始终经 canvas 重绘再编码为 JPEG（quality 0.85）——重绘天然剥离 EXIF（含 GPS/设备信息），
 *   直通路径也必须重绘，这是合规硬要求，不可因性能省略
 * - 压缩后仍 > 10MB 则报错，不发请求
 *
 * ⚠️ 本文件的 canvas 分支依赖浏览器环境（无 DOM 的 node 测试无法执行），
 * 由 RELEASE_CHECKLIST.md 的人工验收覆盖（微信内实测等）；
 * 纯逻辑部分（魔数校验）复用 image.ts 的 detectMimeByMagic——前后端单一真相源（R4.5）。
 */

import { detectMimeByMagic } from "./image";

const MAX_LONG_EDGE = 1568;
const JPEG_QUALITY = 0.85;
const MAX_BYTES = 10 * 1024 * 1024;

export const ACCEPTED_MIME = ["image/jpeg", "image/png", "image/webp"] as const;
export const ACCEPT_ATTR = "image/jpeg,image/png,image/webp";

/** 带「用户可见文案」的错误，由 UploadZone 直接展示 */
export class ClientImageError extends Error {}

function fail(message: string): never {
  throw new ClientImageError(message);
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("canvas encode failed"))),
      "image/jpeg",
      JPEG_QUALITY,
    );
  });
}

export interface PreparedImage {
  file: File;
  previewUrl: string;
}

/** 校验 + 压缩 + EXIF 剥离；失败抛 ClientImageError（message 为用户可见文案） */
export async function prepareImage(file: File): Promise<PreparedImage> {
  const header = await file.slice(0, 12).arrayBuffer();
  if (!detectMimeByMagic(new Uint8Array(header))) {
    fail("请上传 JPG/PNG/WebP 格式的真实照片");
  }

  let bitmap: ImageBitmap;
  try {
    // from-image：按 EXIF 方向摆正，剥离 EXIF 后仍保持正确朝向
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    fail("请上传 JPG/PNG/WebP 格式的真实照片");
  }

  try {
    const scale = Math.min(1, MAX_LONG_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    let blob: Blob;
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d");
      if (!ctx) fail("图片处理失败，请更换照片重试");
      ctx.fillStyle = "#ffffff"; // PNG 透明区域填白，避免 JPEG 黑底
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(bitmap, 0, 0, width, height);
      blob = await canvas.convertToBlob({ type: "image/jpeg", quality: JPEG_QUALITY });
    } else {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) fail("图片处理失败，请更换照片重试");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(bitmap, 0, 0, width, height);
      blob = await canvasToBlob(canvas);
    }

    if (blob.size > MAX_BYTES) {
      fail("照片过大，请上传 10MB 以内的图片");
    }

    const name = file.name.replace(/\.[^.]+$/, "") || "photo";
    return {
      file: new File([blob], `${name}.jpg`, { type: "image/jpeg" }),
      previewUrl: URL.createObjectURL(blob),
    };
  } finally {
    bitmap.close();
  }
}
