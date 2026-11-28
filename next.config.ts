import type { NextConfig } from "next";

/** 安全响应头（PRD 10.1 应用层） */
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "no-referrer" },
  // 本地 http 下浏览器自动忽略 HSTS，无副作用
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
  {
    key: "Content-Security-Policy",
    // 前端只调相对路径 /api/...，模型调用在服务端，connect-src 无需放行模型域；
    // 图片预览用 blob:（URL.createObjectURL），不使用 data: URI——不放行可少一个 XSS 载荷通道
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' blob:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
  },
];

const nextConfig: NextConfig = {
  // PRD 17.1：Docker 部署使用 standalone 产物
  output: "standalone",
  // 指纹抑制（第 9 轮 R2/F3）：默认会对静态预渲染页发送 X-Powered-By: Next.js
  // （基线 96b8cad 实证：npm start 后 curl -I / 命中）——server_tokens off 只挡
  // Nginx 层，应用层指纹须显式关闭。安全响应头与指纹抑制是两个维度。
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
