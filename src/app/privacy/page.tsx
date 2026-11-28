import Link from "next/link";

/**
 * 隐私政策（PRD 7 / 10.3）。
 * 承诺必须与实现一致：照片仅在单次请求内存中处理、不落盘、不进日志、EXIF 已剥离——
 * 这些均可在代码审查中证实（全仓无对图片的 writeFile / 对象存储调用）。
 */

const SECTIONS: { title: string; items: string[] }[] = [
  {
    title: "照片如何被处理",
    items: [
      "照片仅用于当次分析：请求完成后即在服务器内存中丢弃，不写入磁盘、不写入日志、不上传到任何对象存储。",
      "上传前会自动压缩并重新编码照片，此过程会剥离照片中的 EXIF 信息（包括拍摄位置 GPS、设备型号等）。",
      "分析结果仅保留在你当前浏览器的页面会话中，关闭或刷新标签页即消失，我们不保存任何分析历史。",
      "为避免对同一张照片重复调用付费模型，分析结果会以照片内容的不可逆指纹为键缓存最多 1 小时；缓存只含结果文本，不含照片本身，可通过 RESULT_CACHE_TTL_SEC 配置或关闭。缓存条目携带写入时刻计算的绝对过期时间，跨实例复用不会延长该期限。",
    ],
  },
  {
    title: "数据用途与边界",
    items: [
      "照片与分析结果不会用于训练任何模型。",
      "本站不设置任何追踪 Cookie，不采集广告标识符，无用户账号体系。",
      "为保障服务可用与控制成本，本站基于 IP 地址做请求频率限制（如每分钟次数上限）。这是必要的技术安全措施，仅使用脱敏后的统计计数，不与任何身份信息关联。",
    ],
  },
  {
    title: "第三方服务",
    items: [
      "照片会以数据形式发送给本站使用的多模态大模型服务（AI 供应商），用于完成品种识别与营养评估。供应商按其隐私政策处理请求数据，本站不以任何形式留存照片。",
      "除上述模型调用外，本站不向其他第三方传输你的照片。",
    ],
  },
];

export default function PrivacyPage() {
  return (
    <main className="mx-auto w-full max-w-[720px] px-4 pt-8 pb-28">
      <header className="mb-6 text-center">
        <h1 className="text-2xl font-bold text-slate-900">🔒 隐私声明</h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-500">
          我们对照片的处理原则：只用于这一次分析，不留存、不训练、不追踪
        </p>
      </header>

      <div className="space-y-4">
        {SECTIONS.map((section) => (
          <section
            key={section.title}
            className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm"
          >
            <h2 className="text-base font-semibold text-slate-900">{section.title}</h2>
            <ul className="mt-3 space-y-2.5 text-sm leading-relaxed text-slate-600">
              {section.items.map((item, i) => (
                <li key={i} className="flex gap-2">
                  <span className="mt-0.5 text-orange-400">•</span>
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}

        <section className="rounded-3xl border border-orange-100 bg-orange-50/60 p-5 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">关于分析结果</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            本分析由 AI 生成，仅供参考，不能替代执业兽医面诊。若宠物出现异常症状，请及时前往宠物医院就诊。
          </p>
        </section>
      </div>

      <p className="mt-6 text-center text-xs text-slate-400">
        <Link href="/" className="underline decoration-slate-300 underline-offset-2">
          ← 返回首页
        </Link>
      </p>
    </main>
  );
}
