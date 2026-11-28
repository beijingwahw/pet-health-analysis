/**
 * R4.5 验收测试：魔数检测的单一真相源（image.ts detectMimeByMagic）。
 * 该函数此前在前端（client-image.ts looksLikeSupportedImage）与后端各有一份实现，
 * 已收敛为一份、由前端直接复用；client-image 的 canvas 分支依赖浏览器环境，
 * 由 RELEASE_CHECKLIST.md 人工验收覆盖。
 */
import { describe, expect, it } from "vitest";
import { detectMimeByMagic } from "@/lib/image";

describe("R4.5 detectMimeByMagic（Uint8Array 入参，前后端共用）", () => {
  it("JPEG 头（FF D8 FF）→ image/jpeg", () => {
    expect(detectMimeByMagic(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
  });

  it("PNG 头（89 50 4E 47 0D 0A 1A 0A）→ image/png", () => {
    expect(
      detectMimeByMagic(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)),
    ).toBe("image/png");
  });

  it("WebP 头（RIFF + 偏移 8 的 WEBP）→ image/webp", () => {
    const webp = Uint8Array.of(
      ...Array.from("RIFF", (c) => c.charCodeAt(0)),
      0x24, 0x00, 0x00, 0x00,
      ...Array.from("WEBP", (c) => c.charCodeAt(0)),
    );
    expect(detectMimeByMagic(webp)).toBe("image/webp");
  });

  it("RIFF 开头但偏移 8 是 WAVE（如 WAV 音频）→ null（双偏移校验核心价值点）", () => {
    const wav = Uint8Array.of(
      ...Array.from("RIFF", (c) => c.charCodeAt(0)),
      0x24, 0x00, 0x00, 0x00,
      ...Array.from("WAVE", (c) => c.charCodeAt(0)),
    );
    expect(detectMimeByMagic(wav)).toBeNull();
  });

  it("空 buffer → null", () => {
    expect(detectMimeByMagic(new Uint8Array(0))).toBeNull();
  });

  it("不足 12 字节的截断 RIFF...WEBP → null（长度前置校验）", () => {
    const truncated = Uint8Array.of(
      ...Array.from("RIFF", (c) => c.charCodeAt(0)),
      0x24, 0x00, 0x00, 0x00,
      ...Array.from("WEB", (c) => c.charCodeAt(0)),
    );
    expect(truncated.length).toBe(11); // 4 + 4 + 3，差 1 字节到 12
    expect(detectMimeByMagic(truncated)).toBeNull();
  });

  it("纯文本 → null", () => {
    expect(detectMimeByMagic(new TextEncoder().encode("plain text file"))).toBeNull();
  });
});
