/**
 * R4.2 验收测试：真实 provider 实现层（此前 87 行生产代码零覆盖——所有测试
 * 都 vi.mock 了 createProviderFromEnv，验证的是接口契约而非实现）。
 * 直接实例化 OpenAICompatibleProvider，用 vi.stubGlobal 替换 fetch，不引入新依赖。
 * 另含 R4.3：客户端中止（aborted）与单次超时（timeout）的分类区分。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProviderFromEnv,
  OpenAICompatibleProvider,
  ProviderError,
} from "@/lib/model/provider";

const validChat = {
  choices: [{ message: { content: "hello world" } }],
  usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 },
};

function okResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface FetchCall {
  url: unknown;
  init: { method?: string; headers?: Record<string, string>; body?: string };
}

function callsOf(mock: ReturnType<typeof vi.fn>): FetchCall[] {
  return mock.mock.calls.map(([url, init]) => ({ url, init: init as FetchCall["init"] }));
}

function baseParams(): Parameters<OpenAICompatibleProvider["analyzeImage"]>[0] {
  return {
    systemPrompt: "sys",
    imageBase64: "aGk=",
    mimeType: "image/jpeg",
    temperature: 0.3,
    maxTokens: 3072,
    timeoutMs: 45_000,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("R4.2 正常路径与请求形状", () => {
  it("200 + 合法 content + 完整 usage → text 与三个 token 字段正确映射", async () => {
    const fetchMock = vi.fn(async () => okResponse(validChat));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "mock-model");

    const result = await provider.analyzeImage(baseParams());
    expect(result.text).toBe("hello world");
    expect(result.usage).toEqual({ promptTokens: 11, completionTokens: 22, totalTokens: 33 });
  });

  it("请求体形状：图片只经 image_url 通道（PRD 6.3 注入防护实证），不拼进文本", async () => {
    const fetchMock = vi.fn(async () => okResponse(validChat));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "mock-model");

    await provider.analyzeImage(baseParams());
    const [call] = callsOf(fetchMock);
    expect(call.url).toBe("https://mock.local/v4/chat/completions");
    expect(call.init.method).toBe("POST");

    const body = JSON.parse(call.init.body ?? "{}") as {
      model?: string;
      temperature?: number;
      max_tokens?: number;
      messages?: {
        role?: string;
        content?: unknown;
      }[];
    };
    expect(body.model).toBe("mock-model");
    expect(body.temperature).toBe(0.3);
    expect(body.max_tokens).toBe(3072);
    expect(body.messages?.[0]?.role).toBe("system");
    expect(typeof body.messages?.[0]?.content).toBe("string");

    const userMsg = body.messages?.[1];
    expect(userMsg?.role).toBe("user");
    const rawContent = userMsg?.content;
    expect(Array.isArray(rawContent)).toBe(true);
    const parts = (Array.isArray(rawContent) ? rawContent : []) as {
      type?: string;
      image_url?: { url?: string };
      text?: string;
    }[];
    // 核心：图片必须走独立 image_url 通道且为 data URI，不得拼接进文本（防提示词注入）
    expect(parts[0]?.type).toBe("image_url");
    expect(parts[0]?.image_url?.url).toBe("data:image/jpeg;base64,aGk=");
    expect(parts[1]?.type).toBe("text");
    expect(typeof parts[1]?.text).toBe("string");
  });

  it("Authorization 头为 Bearer sk-test", async () => {
    const fetchMock = vi.fn(async () => okResponse(validChat));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "mock-model");

    await provider.analyzeImage(baseParams());
    const [call] = callsOf(fetchMock);
    expect(call.init.headers?.Authorization).toBe("Bearer sk-test");
    expect(call.init.headers?.["Content-Type"]).toBe("application/json");
  });

  it("MODEL_BASE_URL 尾部斜杠归一化：请求 URL 不出现 //chat/completions", async () => {
    vi.stubEnv("MODEL_BASE_URL", "https://mock.local/v4/");
    vi.stubEnv("MODEL_API_KEY", "sk-test");
    vi.stubEnv("MODEL_NAME", "mock-model");
    const fetchMock = vi.fn(async () => okResponse(validChat));
    vi.stubGlobal("fetch", fetchMock);

    const provider = createProviderFromEnv();
    await provider.analyzeImage(baseParams());
    const [call] = callsOf(fetchMock);
    expect(call.url).toBe("https://mock.local/v4/chat/completions");
  });
});

describe("R4.2 HTTP 状态分类", () => {
  it("5xx → server_error（计入熔断的服务层失败）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okResponse({}, 503)));
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({
      kind: "server_error",
    });
  });

  it("4xx → rejected（不重试）；429 第 9 轮 R4 起单列 rate_limited（默认对外语义与 rejected 等价：50201 立即失败）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okResponse({}, 400)));
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    await expect(provider.analyzeImage(baseParams())).rejects.toBeInstanceOf(ProviderError);
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({ kind: "rejected" });

    vi.stubGlobal("fetch", vi.fn(async () => okResponse({}, 429)));
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({
      kind: "rate_limited",
    });
  });

  it("第 9 轮 R4：429 的 Retry-After 头解析为 retryAfterSec（供冷却时长）；非法/缺失/超上限为 undefined", async () => {
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    // 合法值
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("{}", { status: 429, headers: { "retry-after": "30" } }),
      ),
    );
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({
      kind: "rate_limited",
      retryAfterSec: 30,
    });
    // 非数字
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("{}", { status: 429, headers: { "retry-after": "abc" } }),
      ),
    );
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({
      kind: "rate_limited",
      retryAfterSec: undefined,
    });
    // 超上限（>600 防上游恶意长值）
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("{}", { status: 429, headers: { "retry-after": "9999" } }),
      ),
    );
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({
      kind: "rate_limited",
      retryAfterSec: undefined,
    });
  });
});

describe("R4.2 响应体与 usage 解析", () => {
  it("响应体非法 JSON → data 为 null → ProviderError(empty)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not-json {{{", { status: 200 })),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({ kind: "empty" });
  });

  it("content 为空但 reasoning_content 有值 → 回退到 reasoning_content（推理型模型）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        okResponse({ choices: [{ message: { content: "", reasoning_content: "推理正文" } }] }),
      ),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    const result = await provider.analyzeImage(baseParams());
    expect(result.text).toBe("推理正文");
    expect(result.usage).toBeUndefined();
  });

  it("content 与 reasoning_content 均为空/纯空白 → ProviderError(empty)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        okResponse({ choices: [{ message: { content: "   ", reasoning_content: "" } }] }),
      ),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({ kind: "empty" });
  });

  it("usage 缺字段（只有 prompt_tokens）→ usage 为 undefined（三字段联合校验）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        okResponse({
          choices: [{ message: { content: "hi" } }],
          usage: { prompt_tokens: 5 },
        }),
      ),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    const result = await provider.analyzeImage(baseParams());
    expect(result.text).toBe("hi");
    expect(result.usage).toBeUndefined();
  });

  it("finish_reason=length → result.finishReason 携带 length；stop → 不携带（第 10 轮 R6）", async () => {
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        okResponse({
          choices: [{ finish_reason: "length", message: { content: '{"species":"dog"' } }],
        }),
      ),
    );
    const truncated = await provider.analyzeImage(baseParams());
    expect(truncated.finishReason).toBe("length");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        okResponse({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
      ),
    );
    const complete = await provider.analyzeImage(baseParams());
    expect(complete.finishReason).toBeUndefined();
  });
});

describe("R4.2/R4.3 异常与中止分类", () => {
  it("网络错误（TypeError: fetch failed）→ network", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({ kind: "network" });
  });

  it("超时（TimeoutError）→ timeout（模型故障，计入熔断）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const err = new Error("The operation timed out");
        err.name = "TimeoutError";
        throw err;
      }),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({ kind: "timeout" });
  });

  it("仅调用方 signal 中止（timeoutSignal 未中止）→ aborted（不计熔断、不重试）", async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        throw err;
      }),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    await expect(
      provider.analyzeImage({ ...baseParams(), signal: controller.signal }),
    ).rejects.toMatchObject({ kind: "aborted" });
  });
});

describe("第 9 轮 R0/F1：响应体预算——上限与中止分类覆盖下行方向", () => {
  /** 自造 ReadableStream：每 pull 产 chunkSize 字节，共 chunks 块后结束 */
  function streamOf(chunkSize: number, chunks: number, chunk = 0x78): ReadableStream<Uint8Array> {
    let produced = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= chunks) {
          controller.close();
          return;
        }
        produced += 1;
        controller.enqueue(new Uint8Array(chunkSize).fill(chunk));
      },
    });
  }

  /** 永不结束的滴流：每 20ms 渗 1 字节（cancel 时清定时器，防测试进程滞留） */
  function drippingStream(): ReadableStream<Uint8Array> {
    let timer: ReturnType<typeof setInterval> | undefined;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        timer = setInterval(() => controller.enqueue(new Uint8Array([0x78])), 20);
      },
      cancel() {
        if (timer) clearInterval(timer);
      },
    });
  }

  it("响应体超上限 → server_error（计入熔断的服务层失败），且流被 cancel", async () => {
    // 上限 = max(1MB, 3072×16=49152) = 1MB；产 6 个 512KB chunk——第 3 块后超限，
    // 流此时仍未 close（还有 3 块未产），cancel 必然触达源 cancel 回调
    let cancelSeen = false;
    let produced = 0;
    const huge = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= 6) {
          controller.close();
          return;
        }
        produced += 1;
        controller.enqueue(new Uint8Array(512 * 1024).fill(0x78));
      },
      cancel() {
        cancelSeen = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(huge, { status: 200, headers: { "content-type": "application/json" } })),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({
      kind: "server_error",
    });
    expect(cancelSeen).toBe(true); // 读取被终止，不缓冲剩余字节
  });

  it("content-length 预检：声明超限 → 立即 server_error（快速路径，不依赖读满上限）", async () => {
    // 声明 99MB >> 1MB 上限：免等流式累计到 1MB 才拒绝——响应头一到达即失败
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024).fill(0x78));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(big, {
            status: 200,
            headers: { "content-length": "99999999", "content-type": "application/json" },
          }),
      ),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    const startedAt = Date.now();
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({
      kind: "server_error",
    });
    // 快速路径：不等 1MB 累计（读了 1-2 块就返回），耗时远小于读满 99MB
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("慢速滴流响应体 + 单次超时 → timeout（不是 empty；修复前被吞成 null → empty，熔断全盲）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(drippingStream(), { status: 200 })),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    const startedAt = Date.now();
    await expect(
      provider.analyzeImage({ ...baseParams(), timeoutMs: 80 }),
    ).rejects.toMatchObject({ kind: "timeout" });
    expect(Date.now() - startedAt).toBeLessThan(2_000); // 80ms 超时生效，不是空等
  });

  it("调用方信号在体读取阶段中止 → aborted（不计熔断不重试语义自动生效）", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        controller.abort(); // 响应头到达后、体读取前中止
        return new Response(drippingStream(), { status: 200 });
      }),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    await expect(
      provider.analyzeImage({ ...baseParams(), timeoutMs: 5_000, signal: controller.signal }),
    ).rejects.toMatchObject({ kind: "aborted" });
  });

  it("上限随 maxTokens 放大：max(1MB, maxTokens×16)——大 token 配置不被误杀", async () => {
    // maxTokens=131072 → 上限 2MB；1.5MB 响应合法
    const bigJson = JSON.stringify({
      choices: [{ message: { content: "x".repeat(1_500_000) } }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    });
    const bytes = new TextEncoder().encode(bigJson);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(bytes, { status: 200, headers: { "content-type": "application/json" } }),
      ),
    );
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    const result = await provider.analyzeImage({ ...baseParams(), maxTokens: 131_072 });
    expect(result.text.length).toBeGreaterThan(1_400_000);
  });

  it("正常小响应经流式路径读取：与 res.json() 时代逐字节等价（等价性回归）", async () => {
    // new Response(string) 的 body 是流——正常路径本就走 getReader 分支
    const fetchMock = vi.fn(async () => okResponse(validChat));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "mock-model");
    const result = await provider.analyzeImage(baseParams());
    expect(result.text).toBe("hello world");
    expect(result.usage?.totalTokens).toBe(33);
  });

  it("多 chunk 流式响应正确拼接（分块到达不丢字节）", async () => {
    const full = JSON.stringify(validChat);
    const bytes = new TextEncoder().encode(full);
    const mid = Math.floor(bytes.length / 2);
    const twoChunks = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, mid));
        controller.enqueue(bytes.slice(mid));
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(twoChunks, { status: 200 })));
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    const result = await provider.analyzeImage(baseParams());
    expect(result.text).toBe("hello world");
  });

  it("streamOf 辅助自检：正常结束的流不受预算影响", async () => {
    const small = streamOf(1024, 2);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(small, { status: 200 })));
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");
    // 2KB 非 JSON → empty（证明读满并交给解析，上限未误伤）
    await expect(provider.analyzeImage(baseParams())).rejects.toMatchObject({ kind: "empty" });
  });
});

// beforeEach 占位：本文件无跨用例状态，仅保持与仓库其他测试文件一致的结构
beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("第 4 轮 R5：JSON Mode（MODEL_JSON_MODE）", () => {
  it("默认关闭：请求体不含 response_format（行为与历史一致）", async () => {
    const fetchMock = vi.fn(async () => okResponse(validChat));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");

    await provider.analyzeImage(baseParams());
    const [call] = callsOf(fetchMock);
    const body = JSON.parse(call.init.body ?? "{}") as Record<string, unknown>;
    expect(body.response_format).toBeUndefined();
  });

  it("开启后：请求体携带 response_format json_object", async () => {
    vi.stubEnv("MODEL_JSON_MODE", "true");
    const fetchMock = vi.fn(async () => okResponse(validChat));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider("https://mock.local/v4", "sk-test", "m");

    await provider.analyzeImage(baseParams());
    const [call] = callsOf(fetchMock);
    const body = JSON.parse(call.init.body ?? "{}") as { response_format?: { type?: string } };
    expect(body.response_format).toEqual({ type: "json_object" });
  });
});
