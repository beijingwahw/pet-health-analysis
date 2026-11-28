import type { Metadata, Viewport } from "next";
import Disclaimer from "@/components/Disclaimer";
import "./globals.css";

export const metadata: Metadata = {
  title: "宠物健康分析",
  description:
    "上传猫/狗照片，获取品种识别、营养状况评估与喂养建议（仅供参考，不构成医疗诊断）",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#f97316",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body className="min-h-dvh bg-gradient-to-b from-orange-50 via-slate-50 to-slate-100 text-slate-800 antialiased">
        {children}
        {/* 页面底部固定免责声明（PRD 5.4） */}
        <Disclaimer />
      </body>
    </html>
  );
}
