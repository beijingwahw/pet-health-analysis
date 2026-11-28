// 本地 mock 模型端点（PRD 13.3 压测配套）：OpenAI 兼容 /chat/completions，固定延迟后返回合法结果
// 用法：node scripts/mock-model.mjs [port=9999] [delayMs=5000]
import http from "node:http";

const port = Number(process.argv[2] ?? 9999);
const delayMs = Number(process.argv[3] ?? 5000);

const modelOutput = {
  species: "dog",
  breed: { name: "金毛寻回犬", confidence: "high", note: "毛色与耳形特征明显" },
  body_type: "大型",
  age_stage: { stage: "成年", evidence: "面部轮廓与毛发质感" },
  bcs: { score: 5, interpretation: "标准体态" },
  coat_skin: "毛发有光泽",
  nutrition_risks: [{ item: "关节支持营养素", basis: "general_inference" }],
  food_advice: { type: "大型成犬粮", criteria: ["蛋白质≥24%"], amount_range: "按体重参考" },
  supplements: [],
  missing_info: [],
  need_vet: false,
  summary: "一只体态标准的成年大型犬。",
};

http
  .createServer((req, res) => {
    if (req.method === "POST" && req.url?.includes("/chat/completions")) {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(modelOutput) } }],
            usage: { prompt_tokens: 800, completion_tokens: 300, total_tokens: 1100 },
          }),
        );
      }, delayMs);
      return;
    }
    res.writeHead(404);
    res.end();
  })
  .listen(port, () => console.log(`[mock-model] listening on :${port}, delay ${delayMs}ms`));
