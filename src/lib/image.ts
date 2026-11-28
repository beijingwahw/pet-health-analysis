import { AnalysisError } from "./errors";

/** 支持的图片格式白名单（PRD 5.1：jpg/jpeg/png/webp） */
export const SUPPORTED_MIME = ["image/jpeg", "image/png", "image/webp"] as const;
export type SupportedMime = (typeof SUPPORTED_MIME)[number];

/** 解码后图片大小上限（PRD 5.1） */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function latin1(bytes: Uint8Array, start: number, length: number): string {
  let out = "";
  for (let i = start; i < start + length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/**
 * 按文件头魔数识别真实 MIME（PRD 5.1 / 10.1：不信任扩展名与请求声明的 MIME）。
 * 返回 null 表示不是受支持的格式。
 *
 * 实现约束（R4.5）：入参为 Uint8Array、不依赖 node:Buffer，客户端
 * （src/lib/client-image.ts 前端第一道校验）直接复用本函数——前后端共享
 * 同一份魔数逻辑，杜绝两处实现漂移。Buffer 是 Uint8Array 的子类，服务端调用方无需改动。
 */
export function detectMimeByMagic(bytes: Uint8Array): SupportedMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 8 && PNG_MAGIC.every((byte, i) => bytes[i] === byte)) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    latin1(bytes, 0, 4) === "RIFF" &&
    latin1(bytes, 8, 4) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

/** 校验已解码 Buffer 的大小，超过 10MB 抛出 40002 */
export function assertSize(buffer: Buffer): void {
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new AnalysisError(40002);
  }
}
