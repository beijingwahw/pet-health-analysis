// Smoke Test（PRD 12.2：开发第一天必做的最小链路验证）
// 用法：node scripts/smoke.mjs [图片路径] [baseUrl]
//   图片路径缺省时自动生成一张仅魔数合法的合成 JPEG（模型大概率返回 species=unknown）
//   baseUrl 缺省为 http://localhost:3000
// 注意：本脚本会发起一次真实模型调用，消耗少量额度。
import { readFileSync } from "node:fs";

const imagePath = process.argv[2];
const base = (process.argv[3] ?? "http://localhost:3000").replace(/\/+$/, "");

function syntheticJpeg() {
  // 最小合法 JPEG 头 + 填充字节，足以通过服务端魔数校验
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...Buffer.alloc(64, 0x7f), 0xff, 0xd9]);
}

function detectMime(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP")
    return "image/webp";
  return null;
}

const buffer = imagePath ? readFileSync(imagePath) : syntheticJpeg();
if (buffer.length > 10 * 1024 * 1024) {
  console.error("[smoke] 图片超过 10MB，测试中止");
  process.exit(1);
}
const mimeType = detectMime(buffer);
if (!mimeType) {
  console.error("[smoke] 图片不是 JPG/PNG/WebP（魔数不匹配），测试中止");
  process.exit(1);
}

console.log(`[smoke] POST ${base}/api/analyze  (${mimeType}, ${buffer.length} bytes)`);

const res = await fetch(`${base}/api/analyze`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ image: buffer.toString("base64"), mimeType }),
});

const body = await res.json().catch(() => null);
console.log(`[smoke] HTTP ${res.status}  requestId=${body?.requestId ?? "-"}`);

if (res.status === 200 && body?.code === 0) {
  const d = body.data;
  console.log(`[smoke] ✅ 成功：species=${d.species} breed=${d.breed?.name} summary=${d.summary ?? ""}`);
  process.exit(0);
}
console.error(`[smoke] ❌ 失败：code=${body?.code} message=${body?.message}`);
process.exit(1);
