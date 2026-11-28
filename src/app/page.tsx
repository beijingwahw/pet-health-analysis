import Link from "next/link";
import PetAnalyzer from "@/components/PetAnalyzer";

export default function Home() {
  return (
    <main className="mx-auto w-full max-w-[720px] px-4 pt-8 pb-28">
      <header className="mb-6 text-center">
        <h1 className="text-2xl font-bold text-slate-900">🐾 宠物健康分析</h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-500">
          上传一张清晰的猫 / 狗照片，AI 将识别品种、评估营养状况并给出喂养建议
        </p>
      </header>
      <PetAnalyzer />
      <p className="mt-6 text-center text-xs text-slate-400">
        照片仅用于本次分析且不会存储 ·{" "}
        <Link href="/privacy" className="underline decoration-slate-300 underline-offset-2">
          隐私声明
        </Link>
      </p>
    </main>
  );
}
