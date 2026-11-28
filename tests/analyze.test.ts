/**
 * 后端测试 T1 / T2 / T3 / T5 / T6 / T7 / T8 / T10（PRD 13.1）
 * 模型调用全部 mock（vi.mock provider），不消耗真实 API 额度。
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/analyze/route";
import { resetCircuit } from "@/lib/model/circuit";
import { createProviderFromEnv, ProviderError } from "@/lib/model/provider";
import { setRetryBackoffForTests } from "@/lib/model";
import { resetRateLimiterForTests } from "@/lib/ratelimit";
import { resetStatsForTests, getRecentStats } from "@/lib/stats";

vi.mock("@/lib/model/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model/provider")>();
  return { ...actual, createProviderFromEnv: vi.fn() };
});

// ---------- 测试素材 ----------

const jpegBuffer = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(1024, 0x7f),
]);

const fullModelOutput = {
  species: "dog",
  breed: { name: "金毛寻回犬", confidence: "high", note: "毛色与耳形特征明显" },
  body_type: "大型",
  age_stage: { stage: "幼年", evidence: "面部轮廓与毛发质感" },
  bcs: { score: 5, interpretation: "标准体态" },
  coat_skin: "毛发有光泽，未见明显皮屑",
  nutrition_risks: [{ item: "钙磷比与大型犬幼犬骨骼发育", basis: "general_inference" }],
  food_advice: {
    type: "大型犬幼犬粮",
    criteria: ["蛋白质≥28%", "钙磷比1.2:1左右", "含DHA"],
    amount_range: "按体重与粮袋参考表，需随月龄调整",
  },
  supplements: [{ name: "鱼油", reason: "支持皮肤与被毛", priority: "low" }],
  missing_info: [],
  need_vet: false,
  summary: "一只体态标准的幼年大型犬，重点关注骨骼发育相关营养。",
};

const mockProvider = {
  name: "mock-model",
  analyzeImage: vi.fn(),
};

function jsonRequest(body: unknown, ip = "203.0.113.5"): NextRequest {
  return new NextRequest("http://localhost/api/analyze", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });
}

interface CallResult {
  status: number;
  headers: Headers;
  body: AnalyzeResponse;
}

interface AnalyzeResponse {
  code?: number;
  message?: string;
  requestId?: string;
  data?: {
    species?: string;
    breed?: { name?: string; confidence?: string };
    nutrition_risks?: { item?: string; basis?: string }[];
    supplements?: { name?: string; priority?: string }[];
    bcs?: { score?: number };
    summary?: string;
    missing_info?: string[];
    need_vet?: boolean;
    [key: string]: unknown;
  };
}

async function callAnalyze(body: unknown, ip = "203.0.113.5"): Promise<CallResult> {
  const res = await POST(jsonRequest(body, ip));
  return { status: res.status, headers: res.headers, body: (await res.json()) as AnalyzeResponse };
}

// ---------- 环境 ----------

beforeAll(() => {
  vi.stubEnv("MODEL_API_KEY", "sk-test-key");
  vi.stubEnv("REDIS_URL", ""); // 内存降级路径（PRD 12.4 也要求覆盖）
  vi.stubEnv("RESULT_CACHE_TTL_SEC", "0"); // 第 5 轮 R1：既有用例不感知内容寻址缓存
  // 放宽限流避免干扰本组用例（限流专测见 ratelimit.test.ts）
  vi.stubEnv("RATE_LIMIT_PER_IP_MIN", "1000");
  vi.stubEnv("RATE_LIMIT_PER_IP_DAY", "10000");
  vi.stubEnv("RATE_LIMIT_GLOBAL_MIN", "10000");
  vi.mocked(createProviderFromEnv).mockReturnValue(mockProvider);
  setRetryBackoffForTests([0, 0]);
});

afterEach(() => {
  mockProvider.analyzeImage.mockReset();
});

beforeEach(() => {
  resetCircuit();
  resetRateLimiterForTests();
  resetStatsForTests();
});

// ---------- 用例 ----------

describe("T1 合法 jpeg base64 提交", () => {
  it("返回 200 且 data 通过 Schema 校验", async () => {
    mockProvider.analyzeImage.mockResolvedValueOnce({
      text: JSON.stringify(fullModelOutput),
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });
    const { status, body } = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(status).toBe(200);
    expect(body.code).toBe(0);
    expect(body.data?.species).toBe("dog");
    expect(body.data?.breed?.name).toBe("金毛寻回犬");
    expect(body.data?.bcs?.score).toBe(5);
    expect(body.data?.summary).toContain("大型犬");
  });
});

describe("T2 伪造 MIME（文本文件改后缀）", () => {
  it("靠魔数校验拦截，返回 40001", async () => {
    const text = Buffer.from("this is a plain text file pretending to be jpg", "utf-8");
    const { status, body } = await callAnalyze({
      image: text.toString("base64"),
      mimeType: "image/jpeg", // 声明与内容不符，必须以魔数为准
    });
    expect(status).toBe(400);
    expect(body.code).toBe(40001);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
  });
});

describe("T3 解码后超过 10MB", () => {
  it("返回 40002", async () => {
    const big = Buffer.concat([jpegBuffer, Buffer.alloc(10 * 1024 * 1024 + 1, 0x7f)]);
    const { status, body } = await callAnalyze({
      image: big.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(status).toBe(400);
    expect(body.code).toBe(40002);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
  });
});

describe("T5 模型返回带 ```json 围栏的合法 JSON", () => {
  it("正常剥离并解析成功", async () => {
    mockProvider.analyzeImage.mockResolvedValueOnce({
      text: "以下是分析结果：\n```json\n" + JSON.stringify(fullModelOutput) + "\n```\n完毕",
    });
    const { status, body } = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(status).toBe(200);
    expect(body.code).toBe(0);
    expect(body.data?.species).toBe("dog");
  });
});

describe("T6 模型返回非法 JSON", () => {
  it("重试 2 次后返回 50201", async () => {
    mockProvider.analyzeImage.mockResolvedValue({ text: "这不是 JSON，模型坏掉了" });
    const { status, body } = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(status).toBe(502);
    expect(body.code).toBe(50201);
    // 首次调用 + 2 次重试
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(3);
    expect(body.requestId).toBeTruthy();
  });
});

describe("T7 模型连续 5 次超时 → 熔断", () => {
  it("熔断开启后直接 50301，不发起真实调用", async () => {
    mockProvider.analyzeImage.mockImplementation(() => {
      throw new ProviderError("timeout");
    });

    // 请求 A：3 次尝试全部超时（失败计数 1-3）→ 50401
    const first = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(first.body.code).toBe(50401);

    // 请求 B：第 4、5 次超时后熔断开启，第 3 次尝试被熔断拦截 → 50301
    const second = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(second.status).toBe(503);
    expect(second.body.code).toBe(50301);
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(5);

    // 请求 C：熔断期间第 6 次请求不产生任何真实调用
    const third = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(third.status).toBe(503);
    expect(third.body.code).toBe(50301);
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(5); // 仍是 5，未新增调用
  });
});

describe("T8 模型只返回核心字段（部分成功）", () => {
  it("返回 200，缺失字段不出现在响应中", async () => {
    mockProvider.analyzeImage.mockResolvedValueOnce({
      text: JSON.stringify({
        species: "cat",
        breed: { name: "英国短毛猫", confidence: "medium" },
        summary: "一只成年猫，建议关注饮水量。",
        // 缺 body_type / age_stage / bcs / coat_skin / nutrition_risks /
        //    food_advice / supplements / missing_info / need_vet
      }),
    });
    const { status, body } = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(status).toBe(200);
    expect(body.code).toBe(0);
    expect(body.data?.species).toBe("cat");
    expect(body.data?.need_vet).toBe(false);
    // 缺失字段不得以 undefined/null 占位出现在 JSON 中
    for (const key of [
      "body_type",
      "age_stage",
      "bcs",
      "coat_skin",
      "nutrition_risks",
      "food_advice",
      "supplements",
      "missing_info",
    ]) {
      expect(body.data ?? {}).not.toHaveProperty(key);
    }
  });
});

describe("T10 species=unknown 的模型输出", () => {
  it("返回 200，missing_info 非空透传", async () => {
    mockProvider.analyzeImage.mockResolvedValueOnce({
      text: JSON.stringify({
        species: "unknown",
        breed: { name: "疑似混血", confidence: "low", note: "无法判断" },
        summary: "照片无法确认动物类型。",
        missing_info: ["需要一张侧面站姿的清晰照片", "当前体重"],
      }),
    });
    const { status, body } = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(status).toBe(200);
    expect(body.code).toBe(0);
    expect(body.data?.species).toBe("unknown");
    expect(body.data?.missing_info).toHaveLength(2);
    expect(body.data?.missing_info).toContain("需要一张侧面站姿的清晰照片");
  });
});

// ---------- 补充：核心字段缺失必须判失败（PRD 附录 B 反向验证） ----------

describe("核心字段缺失 → 50201（触发重试）", () => {
  it("缺 breed 时按失败处理", async () => {
    mockProvider.analyzeImage.mockResolvedValue({
      text: JSON.stringify({ species: "dog", summary: "缺少品种字段。" }),
    });
    const { status, body } = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(status).toBe(502);
    expect(body.code).toBe(50201);
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(3);
  });
});

// ---------- R4.1：multipart 通道（前端唯一实际使用的通道，此前零覆盖） ----------

function multipartRequest(file: File | string, fieldName = "image"): NextRequest {
  const form = new FormData();
  form.append(fieldName, file);
  // FormData 作为 body 时由运行时自动携带 boundary，不可手工设置 content-type
  return new NextRequest("http://localhost/api/analyze", {
    method: "POST",
    headers: { "x-forwarded-for": "203.0.113.5" },
    body: form,
  });
}

async function callMultipart(file: File | string, fieldName = "image"): Promise<CallResult> {
  const res = await POST(multipartRequest(file, fieldName));
  return { status: res.status, headers: res.headers, body: (await res.json()) as AnalyzeResponse };
}

describe("R4.1 multipart 通道", () => {
  it("image 字段 + JPEG File → 200 且 code 0", async () => {
    mockProvider.analyzeImage.mockResolvedValueOnce({
      text: JSON.stringify(fullModelOutput),
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });
    const file = new File([jpegBuffer], "cat.jpg", { type: "image/jpeg" });
    const { status, body } = await callMultipart(file);
    expect(status).toBe(200);
    expect(body.code).toBe(0);
    expect(body.data?.species).toBe("dog");
  });

  it("字段名为 file（回退分支）同样成功", async () => {
    mockProvider.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(fullModelOutput) });
    const file = new File([jpegBuffer], "cat.jpg", { type: "image/jpeg" });
    const { status, body } = await callMultipart(file, "file");
    expect(status).toBe(200);
    expect(body.code).toBe(0);
  });

  it("multipart 中放非 File 字段（纯字符串）→ 40001", async () => {
    const { status, body } = await callMultipart("just-a-string");
    expect(status).toBe(400);
    expect(body.code).toBe(40001);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
  });

  it("multipart + 伪造 MIME 的文本文件 → 40001（魔数校验同样生效）", async () => {
    const fake = new File([Buffer.from("plain text pretending to be webp", "utf-8")], "fake.webp", {
      type: "image/webp",
    });
    const { status, body } = await callMultipart(fake);
    expect(status).toBe(400);
    expect(body.code).toBe(40001);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
  });
});

// ---------- R4.2：PNG / WebP 魔数覆盖 ----------

describe("R4.2 PNG 与 WebP 魔数", () => {
  it("合法 PNG → 200", async () => {
    mockProvider.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(fullModelOutput) });
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(512, 0x11),
    ]);
    const { status, body } = await callAnalyze({ image: png.toString("base64"), mimeType: "image/png" });
    expect(status).toBe(200);
    expect(body.code).toBe(0);
  });

  it("合法 WebP（RIFF + 偏移 8 的 WEBP）→ 200", async () => {
    mockProvider.analyzeImage.mockResolvedValueOnce({ text: JSON.stringify(fullModelOutput) });
    const webp = Buffer.concat([
      Buffer.from("RIFF", "latin1"),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from("WEBP", "latin1"),
      Buffer.alloc(512, 0x22),
    ]);
    const { status, body } = await callAnalyze({
      image: webp.toString("base64"),
      mimeType: "image/webp",
    });
    expect(status).toBe(200);
    expect(body.code).toBe(0);
  });

  it("RIFF 开头但偏移 8 不是 WEBP（如 WAV）→ 40001（双偏移校验核心价值点）", async () => {
    const wav = Buffer.concat([
      Buffer.from("RIFF", "latin1"),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from("WAVE", "latin1"),
      Buffer.from("fmt ", "latin1"),
      Buffer.alloc(256, 0x33),
    ]);
    const { status, body } = await callAnalyze({ image: wav.toString("base64"), mimeType: "image/webp" });
    expect(status).toBe(400);
    expect(body.code).toBe(40001);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
  });
});

// ---------- R3.3：枚举大小写归一化（切换供应商场景） ----------

describe("R3.3 大写枚举归一化", () => {
  it("species \"DOG\" → \"dog\"（不是 unknown），confidence \"HIGH\" → \"high\"（不是 medium）", async () => {
    mockProvider.analyzeImage.mockResolvedValueOnce({
      text: JSON.stringify({
        species: "DOG",
        breed: { name: "金毛寻回犬", confidence: "HIGH" },
        summary: "测试摘要。",
        nutrition_risks: [{ item: "钙磷比与骨骼发育", basis: "PHOTO_SIGNAL" }],
        supplements: [{ name: "鱼油", priority: "LOW" }],
      }),
    });
    const { status, body } = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(status).toBe(200);
    expect(body.data?.species).toBe("dog");
    expect(body.data?.breed?.confidence).toBe("high");
    expect((body.data?.nutrition_risks as { basis: string }[])[0].basis).toBe("photo_signal");
    expect((body.data?.supplements as { priority: string }[])[0].priority).toBe("low");
  });
});

// ---------- R4.2：接口整体超时（ROUTE_TIMEOUT_MS 可在测试中缩短） ----------

describe("R4.2 接口整体超时 → 50401", () => {
  it("provider 挂起超过 ROUTE_TIMEOUT_MS 时主动中止，而非无限等待", async () => {
    vi.stubEnv("ROUTE_TIMEOUT_MS", "150");
    try {
      // 挂起直到外层 signal 中止（真实 provider 的 abort 行为）
      mockProvider.analyzeImage.mockImplementation(
        (params: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            params.signal?.addEventListener("abort", () => reject(new ProviderError("timeout")));
          }),
      );
      const { status, body } = await callAnalyze({
        image: jpegBuffer.toString("base64"),
        mimeType: "image/jpeg",
      });
      expect(status).toBe(504);
      expect(body.code).toBe(50401);
      expect(body.requestId).toBeTruthy();
    } finally {
      vi.stubEnv("ROUTE_TIMEOUT_MS", "");
    }
  });
});

// ---------- 第 5 轮 R0/F1：失败路径 token 精确记账 ----------

describe("第 5 轮 R0：失败路径 token 精确记账", () => {
  it("三次解析失败（每次都返回 usage）→ stat tokens 记 3×totalTokens（升级前为 0）", async () => {
    mockProvider.analyzeImage.mockResolvedValue({
      text: "这不是 JSON，模型坏掉了",
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });
    const { status, body } = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(status).toBe(502);
    expect(body.code).toBe(50201);
    // route 的记账是 fire-and-forget，等一个宏任务再读内存统计
    await new Promise((resolve) => setTimeout(resolve, 0));
    const [today] = await getRecentStats(1);
    expect(today.fail).toBe(1);
    expect(today.tokens).toBe(90); // 3 次 attempt × 30（升级前为 0，断言必失败）
  });

  it("超时路径（供应商无 usage 可返回）仍记 0，不虚增", async () => {
    mockProvider.analyzeImage.mockImplementation(() => {
      throw new ProviderError("timeout");
    });
    const { body } = await callAnalyze({
      image: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(body.code).toBe(50401);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const [today] = await getRecentStats(1);
    expect(today.fail).toBe(1);
    expect(today.tokens).toBe(0);
  });
});

// ---------- 第 7 轮 R0/F1：流式包体上限（chunked / 无 Content-Length 形态） ----------
//
// 测试资产：pull 驱动的多段字节流——undici 对流式请求体不发 Content-Length（正是 F1 的
// 触发形态，`new Request(url, {body: Buffer/string})` 构造不出）；消耗计数与 cancel
// 观测让「上限由读取动作强制」成为可断言的行为，而不是只看状态码。

const BOUNDARY = "----zcode-r7-boundary";
const MP_HEAD = Buffer.from(
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="image"; filename="cat.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`,
  "utf8",
);
const MP_TAIL = Buffer.from(`\r\n--${BOUNDARY}--\r\n`, "utf8");
const MB = 1024 * 1024;
const MAX_BODY = 14 * MB;

/** 多段字节流：number 段按 chunkSize 分片交出 0x7f 填充，Uint8Array 段原样交出。
 *  highWaterMark 0：不做 HWM 预取，交出的字节严格等于消费者（readBodyCapped）读取的字节 */
function countingPartsStream(parts: (number | Uint8Array)[], chunkSize = 64 * 1024) {
  let segIdx = 0;
  let segOffset = 0;
  let enqueued = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (segIdx >= parts.length) {
          controller.close();
          return;
        }
        const part = parts[segIdx]!;
        if (typeof part === "number") {
          const size = Math.min(chunkSize, part - segOffset);
          controller.enqueue(new Uint8Array(size).fill(0x7f));
          enqueued += size;
          segOffset += size;
          if (segOffset >= part) {
            segIdx += 1;
            segOffset = 0;
          }
          return;
        }
        controller.enqueue(part);
        enqueued += part.byteLength;
        segIdx += 1;
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, consumed: () => enqueued, wasCancelled: () => cancelled };
}

function streamedRequest(
  contentType: string,
  parts: (number | Uint8Array)[],
  extraHeaders: Record<string, string> = {},
): { req: NextRequest; consumed: () => number; wasCancelled: () => boolean } {
  const src = countingPartsStream(parts);
  const req = new NextRequest("http://localhost/api/analyze", {
    method: "POST",
    headers: { "content-type": contentType, "x-forwarded-for": "203.0.113.5", ...extraHeaders },
    body: src.stream,
    // 流式 body 必需；undici 因此不发 Content-Length（chunked 传输语义）
    duplex: "half",
  });
  return { req, consumed: src.consumed, wasCancelled: src.wasCancelled };
}

describe("第 7 轮 R0：流式包体上限", () => {
  it("流式 20MB multipart（无 Content-Length）→ 40002 且源流被提前 cancel（修复前整包缓冲后才 40002，消耗 ≈ 20MB，断言必失败）", async () => {
    const { req, consumed, wasCancelled } = streamedRequest(`multipart/form-data; boundary=${BOUNDARY}`, [
      MP_HEAD,
      20 * MB,
      MP_TAIL,
    ]);
    const res = await POST(req);
    const body = (await res.json()) as AnalyzeResponse;
    expect(res.status).toBe(400);
    expect(body.code).toBe(40002);
    expect(wasCancelled()).toBe(true);
    // 上限由读取动作强制：消耗 ≤ 14MB + 单 chunk 余量，绝不接近 20MB
    expect(consumed()).toBeLessThanOrEqual(MAX_BODY + MB);
    expect(consumed()).toBeLessThan(16 * MB);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
  });

  it("流式 20MB JSON 通道同样 40002 且提前 cancel", async () => {
    const { req, consumed, wasCancelled } = streamedRequest("application/json", [20 * MB]);
    const res = await POST(req);
    const body = (await res.json()) as AnalyzeResponse;
    expect(res.status).toBe(400);
    expect(body.code).toBe(40002);
    expect(wasCancelled()).toBe(true);
    expect(consumed()).toBeLessThanOrEqual(MAX_BODY + MB);
  });

  it("Content-Length 快速路径等价：声明 20MB（体只有 1 字节）→ 头部阶段即 40002，源流零消耗", async () => {
    const { req, consumed } = streamedRequest(
      `multipart/form-data; boundary=${BOUNDARY}`,
      [new Uint8Array([0x78])],
      { "content-length": String(20 * MB) },
    );
    const res = await POST(req);
    const body = (await res.json()) as AnalyzeResponse;
    expect(res.status).toBe(400);
    expect(body.code).toBe(40002);
    expect(consumed()).toBe(0);
  });

  it("声明撒谎：声明 100 字节、实际流式发 20MB → 流式上限仍拦（40002，消耗有界）", async () => {
    const { req, consumed, wasCancelled } = streamedRequest(
      `multipart/form-data; boundary=${BOUNDARY}`,
      [MP_HEAD, 20 * MB, MP_TAIL],
      { "content-length": "100" },
    );
    const res = await POST(req);
    const body = (await res.json()) as AnalyzeResponse;
    expect(res.status).toBe(400);
    expect(body.code).toBe(40002);
    expect(wasCancelled()).toBe(true);
    expect(consumed()).toBeLessThanOrEqual(MAX_BODY + MB);
  });

  it("正常流量零回归：流式 8MB 真实 JPEG multipart → 200 且模型被调用一次", async () => {
    mockProvider.analyzeImage.mockResolvedValueOnce({
      text: JSON.stringify(fullModelOutput),
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });
    const { req, consumed, wasCancelled } = streamedRequest(`multipart/form-data; boundary=${BOUNDARY}`, [
      MP_HEAD,
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      8 * MB,
      MP_TAIL,
    ]);
    const res = await POST(req);
    const body = (await res.json()) as AnalyzeResponse;
    expect(res.status).toBe(200);
    expect(body.code).toBe(0);
    expect(body.data?.species).toBe("dog");
    expect(mockProvider.analyzeImage).toHaveBeenCalledTimes(1);
    expect(wasCancelled()).toBe(false);
    expect(consumed()).toBe(MP_HEAD.length + 4 + 8 * MB + MP_TAIL.length);
  });

  it("边界：恰好 14MB（= MAX）不被上限误杀（全量消耗、未 cancel，随后由 assertSize 按既有语义 40002）", async () => {
    const filler = MAX_BODY - MP_HEAD.length - MP_TAIL.length;
    const exact = streamedRequest(`multipart/form-data; boundary=${BOUNDARY}`, [MP_HEAD, filler, MP_TAIL]);
    const exactRes = await POST(exact.req);
    expect((await exactRes.json() as AnalyzeResponse).code).toBe(40002); // assertSize：文件 ≈14MB > 10MB
    expect(exact.wasCancelled()).toBe(false);
    expect(exact.consumed()).toBe(MAX_BODY);

    const over = streamedRequest(`multipart/form-data; boundary=${BOUNDARY}`, [
      MP_HEAD,
      filler + 1,
      MP_TAIL,
    ]);
    const overRes = await POST(over.req);
    expect((await overRes.json() as AnalyzeResponse).code).toBe(40002);
    expect(over.wasCancelled()).toBe(true); // 上限拦截（读取动作强制）
    expect(over.consumed()).toBeLessThanOrEqual(MAX_BODY + MB);
  });

  it("其他 content-type → 40001 且不读体（源流零消耗，现状语义保持）", async () => {
    const { req, consumed } = streamedRequest("text/plain", [20 * MB]);
    const res = await POST(req);
    const body = (await res.json()) as AnalyzeResponse;
    expect(res.status).toBe(400);
    expect(body.code).toBe(40001);
    expect(consumed()).toBe(0);
    expect(mockProvider.analyzeImage).not.toHaveBeenCalled();
  });
});

afterAll(() => {
  vi.unstubAllEnvs();
  setRetryBackoffForTests([1000, 3000]);
});
