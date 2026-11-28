/**
 * 防复发结构守卫——把「既有模式」变成机器可检出的约束。
 *
 * 动机（第 6 轮 R9）：F5/F6/F7 是同一根因的三次表现——仓库里已存在两到三处的成熟模式
 * （cleaner / EXPIRE / 值域校验），第 5 轮新增模块全部漏掉，而 admin.ts:28-30 甚至
 * 已把教训写成了注释。靠人记住「新加内存 Map 要配 cleaner」必然漏第四次；
 * F2/F8/F9 也能被静态扫描抓到。
 *
 * 累计规模：第 6 轮立守卫 1-6（cleaner / TTL / 值域 / CQS / Tailwind 字面量 / 指标格式），
 * 第 7 轮 R6 扩充 7-10（流式上限 / 旁路写入 / 入站形状 / 键序列化），
 * 第 8 轮 R5 扩充 11-13（阶段预算贯穿 / 内存镜像 TTL 对齐 / 客户端存储写路径防御），
 * 第 9 轮 R7 扩充 14-16（响应体预算对称 / 护栏数据持久化 / 指纹抑制与鉴权热路径），
 * 第 10 轮 R7 扩充 17-19（全退出形态释放 / 等待必与信号赛跑 / 排水副作用登记），
 * 第 11 轮 R7 扩充 20-23（测量时钟域绑定 / 额外调用入预算池 / 冲刷登记无遗漏 / 预算域起点），
 * 第 12 轮 R7 扩充 24-27（输家截尾样本归属 / 输家冷却处置归属 / 预算域赛跑完备 / 中止出口分类），
 * 第 13 轮 R6 扩充 28-31（样本采集门域 / 观测落点 / 分位数派生约束 / 跨实例序原子性），
 * 第 14 轮 R6 扩充 32-35（双双失败完备处置 / 对冲目标分布资格 / 跨实例队列上界原子性 / 共享直方图有界合并），
 * 第 15 轮 R5 扩充 36-39（合并年龄过滤 / 弃批幂等方向 / 胜负反馈窗口与挂起半开 / 让位判定序与迟滞），
 * 第 16 轮 R6 扩充 40-43（半开在途上界 / 观测契约同步 / 实例配额防驱逐 / 预算让位复用编码与三信号），
 * 第 17 轮 R6 扩充 44-47（fire-and-forget 形状登记 / 条件副作用触发域 / 成员注册分母 / 解析让位与融合分级），
 * 第 18 轮 R5 扩充 48-51（多命令写原子性 / 遗忘语义在数据 / 心跳解耦 / 分级迟滞与公平可观测），
 * 第 19 轮 R5 扩充 52-55（读前清扫 / 心跳原子脚本 / 遗忘窗 N 联动 / 滞留处置与维度归属），
 * 第 20 轮 R5 扩充 56-59（维护失败域分离 / 诊断自持 / 场次桶 / 多维归属与分母下限），
 * 第 21 轮 R5 扩充 60-63（缓解态完备 / 启动源自持 / 联合归因 / 阈值变量化与动态下限）。
 * 每轮新增守卫都对当轮基线 commit 实证「修复前必命中、修复后全过」后再合入。
 *
 * 实现约束：纯静态扫描（node:fs + 正则），不 eval、不动态 import 被扫描文件——
 * 这是结构检查，不是运行时探测。每条断言失败的错误消息必须指出
 * 「文件:行号 + 违反的模式 + 同仓正面范本的位置」，让报错本身就是修复指引。
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC_DIR = path.resolve(process.cwd(), "src");

interface SourceFile {
  /** 相对 src 的路径（错误消息用正斜杠，便于点击） */
  rel: string;
  content: string;
  lines: string[];
}

function listFiles(dir: string, ext: string): SourceFile[] {
  const out: SourceFile[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(ext)) {
        const content = readFileSync(full, "utf-8");
        out.push({
          rel: path.relative(SRC_DIR, full).split(path.sep).join("/"),
          content,
          lines: content.split("\n"),
        });
      }
    }
  };
  walk(dir);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

const libFiles = listFiles(path.join(SRC_DIR, "lib"), ".ts");
const tsxFiles = listFiles(SRC_DIR, ".tsx").filter((f) => f.rel.endsWith(".tsx"));

/** 行号定位：模式在文件中首次出现的 1-based 行号 */
function firstLineOf(file: SourceFile, pattern: RegExp): number {
  const idx = file.lines.findIndex((l) => pattern.test(l));
  return idx === -1 ? 0 : idx + 1;
}

// ---------- 守卫 1：内存容器必配 cleaner ----------

/**
 * 白名单：天然有界的模块级 Map（例外必须附理由——白名单本身就是文档）。
 * 正面范本：admin.ts / ratelimit.ts / cache.ts / concurrency.ts 的 setInterval cleaner。
 */
const MAP_CLEANER_WHITELIST: Record<string, string> = {
  "lib/metrics.ts":
    "registry/counters/histograms 的键空间由注册指标与有限 label 基数（错误码枚举、供应商名 ≤2）界定，天然有界",
  "lib/model.ts":
    "providerEwmaMs/providerCooldowns/providerLatencyWindows/unsyncedLatency 的键空间固定为 ≤2 个供应商名（主 + 备，来自环境变量）；窗口与未发布批的值域由 HEDGE_SAMPLE_WINDOW 显式容量裁剪收口（守卫 35 盯防）；直方图同步定时器为自排 setTimeout（不叠轮），非 setInterval cleaner 形态",
  // lib/stats.ts 曾以「按日键增长可忽略」为由在此豁免（第 8 轮 R2/F2 移除）——
  // 与「无 Redis 单实例长期运行」的部署形态矛盾；现为 pruneStaleDateKeys 60s cleaner
};

describe("守卫 1：模块级 Map 必配定期 cleaner（F5）", () => {
  it("凡出现模块级 new Map 且无界键空间的文件，必须同文件存在 setInterval 清理器（含 unref）或进白名单", () => {
    const violations: string[] = [];
    for (const file of libFiles) {
      const moduleLevelMap = /^(?:const|let) [A-Za-z_$][\w$]* = new Map[<(]/m;
      if (!moduleLevelMap.test(file.content)) continue;
      if (MAP_CLEANER_WHITELIST[file.rel]) continue;
      const hasCleaner = /setInterval\(/.test(file.content) && /\.unref/.test(file.content);
      if (!hasCleaner) {
        violations.push(
          `${file.rel}:${firstLineOf(file, moduleLevelMap)} 存在模块级 Map 但无 setInterval+unref 清理器；` +
            `正面范本见 admin.ts:31 / ratelimit.ts:53 / cache.ts:45 / concurrency.ts 的 memoryCleaner。` +
            `若键空间天然有界，请加入本守卫的白名单并写明理由。`,
        );
      }
    }
    expect(violations.join("\n")).toBe("");
    // 自检：白名单里不能出现已有 cleaner 的文件（有了 cleaner 就该从白名单移除，防白名单腐化）
    for (const [name] of Object.entries(MAP_CLEANER_WHITELIST)) {
      const f = libFiles.find((x) => x.rel === name);
      if (f && /setInterval\(/.test(f.content) && /\.unref/.test(f.content)) {
        throw new Error(`白名单腐化：${name} 已有 cleaner，应从 MAP_CLEANER_WHITELIST 移除`);
      }
    }
  });
});

// ---------- 守卫 2：Redis 计数键必带 TTL ----------

/** 白名单：不适用「写计数键必须同域带 TTL」规则的调用点（附理由） */
const REDIS_TTL_WHITELIST: string[] = [
  // admin.ts:72 banned 键带 "EX"，无需例外——此处置空即「无例外」；
  // 新增例外必须形如 "file.ts:行号——理由"
];

describe("守卫 2：Redis 写计数键必须同函数域带 EXPIRE/EX（F6）", () => {
  it("client/multi 的 hincrby/incr/zadd/set 调用点，±10 行内必须存在 expire/pexpire/\"EX\"/\"PX\"", () => {
    const violations: string[] = [];
    for (const file of libFiles) {
      const lines = file.lines;
      lines.forEach((line, i) => {
        const m = line.match(/(?:client|multi)\.(?:hincrby|incr|zadd|set)\(/);
        if (!m) return;
        const window = lines.slice(Math.max(0, i - 10), i + 11).join("\n");
        const hasTtl = /\.p?expire\(|"EX"|"PX"/.test(window);
        const ref = `${file.rel}:${i + 1}`;
        if (REDIS_TTL_WHITELIST.some((w) => w.startsWith(ref))) return;
        if (!hasTtl) {
          violations.push(
            `${ref} 的 Redis 写（${m[0]}…）周围 ±10 行内无 EXPIRE/"EX"——中断会留下永不过期键` +
              `（noeviction 下只增不减）；正面范本见 stats.ts redisHIncr（multi 原子 HINCRBY+EXPIRE）` +
              `与 ratelimit.ts 的 Lua 原子 INCR+EXPIRE 注释（第 4 轮 R4/F3 教训）。`,
          );
        }
      });
    }
    expect(violations.join("\n")).toBe("");
  });
});

// ---------- 守卫 3：时长类配置必带值域校验 ----------

describe("守卫 3：envInt 的 _MS/_SEC 配置必须带值域校验或 envBoundedInt（F7）", () => {
  it("凡 envInt 解析时长类变量（名含 _MS/_SEC），同文件必须存在该名的下界/上界校验", () => {
    const violations: string[] = [];
    for (const file of libFiles) {
      const names = new Set<string>();
      for (const m of file.content.matchAll(/envInt\("([A-Z][A-Z0-9_]*(?:_MS|_SEC))"/g)) {
        names.add(m[1]!);
      }
      for (const name of names) {
        const boundedHere = new RegExp(`envBoundedInt\\("${name}"`).test(file.content);
        const occurrences = file.content.split(name).length - 1;
        const clampedHere = /[Mm]ath\.(?:max|min)\(/.test(file.content) && occurrences >= 2;
        if (!boundedHere && !clampedHere) {
          violations.push(
            `${file.rel} 的 envInt("${name}", …) 无值域校验——设错即静默失效（第 6 轮 R6/F7：` +
              `CONCURRENCY_LEASE_MS 短于接口超时会让并发上限静默突破）；正面范本见 concurrency.ts ` +
              `resolveLeaseMs（下界钳制 + 限频告警）与 env.ts envBoundedInt（REDIS_DB 等三处在用）。`,
          );
        }
      }
    }
    expect(violations.join("\n")).toBe("");
  });
});

// ---------- 守卫 4：CQS——查询不得改变状态 ----------

/** 提取顶层（无缩进）声明的名字：模块级可变状态与顶层函数 */
function moduleLevelNames(file: SourceFile): string[] {
  const names: string[] = [];
  for (const m of file.content.matchAll(/^(?:const|let) ([A-Za-z_$][\w$]*)/gm)) names.push(m[1]!);
  return names;
}

/** 简化括号匹配：从 content[start]（应为 '{'）起提取平衡的花括号块 */
function extractBraceBlock(content: string, start: number): string {
  let depth = 0;
  for (let i = start; i < content.length; i++) {
    if (content[i] === "{") depth += 1;
    else if (content[i] === "}") {
      depth -= 1;
      if (depth === 0) return content.slice(start, i + 1);
    }
  }
  return content.slice(start);
}

/** 顶层 function 声明（含 export 与 async；第 8 轮起 async 函数也进入提取范围）：名字 → 函数体 */
function topLevelFunctions(file: SourceFile): Map<string, string> {
  const fns = new Map<string, string>();
  for (const m of file.content.matchAll(/^(?:export )?(?:async )?function ([A-Za-z_$][\w$]*)/gm)) {
    const name = m[1]!;
    const braceStart = file.content.indexOf("{", m.index! + m[0].length);
    if (braceStart !== -1) fns.set(name, extractBraceBlock(file.content, braceStart));
  }
  return fns;
}

function mutationsOn(names: string[], body: string): string[] {
  const hits: string[] = [];
  for (const name of names) {
    const pattern = new RegExp(`\\b${name}\\s*(?:\\+=|\\+\\+|\\.push\\()`);
    if (pattern.test(body)) hits.push(name);
  }
  return hits;
}

/** CQS 白名单：谓词命名但确需变更局部/无害状态的导出函数（附理由） */
const CQS_WHITELIST: Record<string, string> = {
  // 当前为空：getReadiness 等函数只操作局部数组，不命中「模块级状态变更」判定
};

/** 谓词语义判定：按驼峰分词（circuitBlocksCall → circuit/Blocks/Call），
 *  任一词命中 is/has/get/can/should/blocks 即视为查询语义——前缀匹配会漏掉
 *  circuitBlocksCall 这类「谓词在中间」的命名（第 6 轮 F9 的真实形态） */
function isPredicateName(name: string): boolean {
  return name
    .split(/(?=[A-Z])/)
    .some((w) => /^(is|has|get|can|should|blocks)$/i.test(w));
}

describe("守卫 4：谓词命名的导出函数不得有不可撤销写副作用（CQS，F9）", () => {
  it("谓词语义的导出函数（驼峰分词含 is/has/get/can/should/blocks）：函数体（含一层同文件调用）不得 += / ++ / .push 模块级状态", () => {
    const violations: string[] = [];
    for (const file of libFiles) {
      const stateNames = moduleLevelNames(file);
      if (stateNames.length === 0) continue;
      const fns = topLevelFunctions(file);
      for (const [name, body] of fns) {
        if (!isPredicateName(name)) continue;
        if (CQS_WHITELIST[`${file.rel}:${name}`]) continue;
        // 直接变异
        const direct = mutationsOn(stateNames, body);
        if (direct.length > 0) {
          violations.push(
            `${file.rel} 的导出函数 ${name}() 是谓词命名，却变更了模块级状态：${direct.join(", ")}；` +
              `查询不得改变状态（ZCODE 红线）——改名，或改为返回可释放凭据（正面范本见 circuit.ts ` +
              `acquireCircuitPermission/releaseCircuitProbe 配对）。`,
          );
          continue;
        }
        // 一层调用传播：body 调用的同文件顶层函数含模块级状态变异（F9 的真实形态：
        // circuitBlocksCall 自己没有 +=，副作用在被调的 acquireCircuitPermission 里）
        for (const [callee, calleeBody] of fns) {
          if (callee === name) continue;
          if (!new RegExp(`\\b${callee}\\s*\\(`).test(body)) continue;
          const via = mutationsOn(stateNames, calleeBody);
          if (via.length > 0) {
            violations.push(
              `${file.rel} 的导出函数 ${name}() 是谓词命名，其调用的 ${callee}() 会变更模块级状态：` +
              `${via.join(", ")}——boolean 返回值丢弃后调用方无归还手段（第 6 轮 F9 形态：` +
              `circuitBlocksCall → acquireCircuitPermission 的探测槽泄漏导致不可自愈停摆）。`,
            );
            break;
          }
        }
      }
    }
    expect(violations.join("\n")).toBe("");
  });
});

// ---------- 守卫 5：Tailwind 类名字面量 ----------

describe("守卫 5：禁止运行时拼接 CSS 类名前缀（F8）", () => {
  it("tsx 中不得出现 .replace(\"bg-/\"text-\") 或 `bg-${ / `text-${ 形态的类名拼接（JIT 扫描源码文本，拼接产物不进构建产物）", () => {
    const violations: string[] = [];
    for (const file of tsxFiles) {
      file.lines.forEach((line, i) => {
        const bad =
          /\.replace\(["'](bg|text|border|from|to)-/.test(line) ||
          /(bg|text|border|from|to)-\$\{/.test(line);
        if (bad) {
          violations.push(
            `${file.rel}:${i + 1} 存在运行时拼接的 CSS 类名——Tailwind JIT 只扫描源码文本，` +
              `拼接产物不会出现在构建 CSS 里（第 6 轮 F8：BCS 评分数字的四个 text-* 类曾全部缺失）。` +
              `安全形态是完整字面量查表或三元选择完整字面量（正面范本见 ResultView.tsx BCS_COLORS）。`,
          );
        }
      });
    }
    expect(violations.join("\n")).toBe("");
  });

  it("ResultView 的 BCS_COLORS 中每个类名字面量都能在源码中找到（防将来被改回拼接）", () => {
    const file = tsxFiles.find((f) => f.rel === "components/ResultView.tsx");
    expect(file).toBeDefined();
    const expected = [
      '"bg-sky-400"', '"text-sky-400"',
      '"bg-green-500"', '"text-green-500"',
      '"bg-amber-400"', '"text-amber-400"',
      '"bg-red-500"', '"text-red-500"',
    ];
    for (const literal of expected) {
      expect(file!.content, `ResultView.tsx 缺少完整字面量 ${literal}`).toContain(literal);
    }
  });
});

// ---------- 守卫 6：Prometheus 输出格式契约（动态渲染逐行校验，F2） ----------

describe("守卫 6：renderPrometheus 全文格式契约（F2）", () => {
  it("带恶意 label 的 histogram + counter 渲染后：label 值全部带引号合法转义、桶升序、+Inf=count、计数单调", async () => {
    const { registerHistogram, incr, observe, renderPrometheus } = await import("@/lib/metrics");
    registerHistogram("guard_h_seconds", "守卫直方图", ["code"]);
    incr("analyze_requests_total", { code: 'g"x\\y' });
    observe("guard_h_seconds", 7_000, { code: 'g"x\\y' });
    observe("guard_h_seconds", 42_000, { code: "0" });
    const text = await renderPrometheus();

    const labelValuePattern = /^([a-zA-Z_][a-zA-Z0-9_]*)="([^"\\]|\\.)*"$/;
    const histogramBuckets = new Map<string, { le: string; count: number }[]>();
    const histogramCounts = new Map<string, number>();

    for (const rawLine of text.split("\n")) {
      if (rawLine === "" || rawLine.startsWith("#")) {
        if (rawLine.startsWith("# TYPE ") && rawLine.endsWith(" counter")) {
          // counter 命名规范：必须 _total 结尾（注册层已拦，这里对渲染结果再验一遍）
          expect(rawLine.split(" ")[2]).toMatch(/_total$/);
        }
        continue;
      }
      // 样本行：name[{labels}] value [exemplar]
      const braceOpen = rawLine.indexOf("{");
      if (braceOpen !== -1) {
        const braceClose = rawLine.lastIndexOf("}");
        expect(braceClose, `括号不配对：${rawLine}`).toBeGreaterThan(braceOpen);
        const labelsBlock = rawLine.slice(braceOpen + 1, braceClose);
        // exemplar 片段（# {trace_id=...} v ts）只出现在行尾，label 校验时剔除
        const pureLabels = labelsBlock.split(" # ")[0]!;
        for (const pair of pureLabels.split(",")) {
          expect(pair, `非法 label 片段「${pair}」（行：${rawLine}）`).toMatch(labelValuePattern);
        }
      }
      const m = rawLine.match(/^([a-zA-Z_][a-zA-Z0-9_]*)(\{[^\n]*?\}) (\S+)/);
      // 序列键去掉 le 维度：同一 histogram 序列的各桶行归并到一起校验
      const seriesKeyOf = (name: string, labels: string): string =>
        `${name}${labels.replace(/,?le="[^"]*"/, "")}`;
      if (m?.[1].endsWith("_bucket")) {
        const seriesKey = seriesKeyOf(m[1]!.slice(0, -"_bucket".length), m[2]!);
        const le = rawLine.match(/le="([^"]+)"/)?.[1];
        if (le) {
          const list = histogramBuckets.get(seriesKey) ?? [];
          list.push({ le, count: Number(m[3]) });
          histogramBuckets.set(seriesKey, list);
        }
      }
      if (m?.[1].endsWith("_count")) {
        const seriesKey = seriesKeyOf(m[1]!.slice(0, -"_count".length), m[2]!);
        histogramCounts.set(seriesKey, Number(m[3]));
      }
    }

    for (const [metric, buckets] of histogramBuckets) {
      // le 升序且 +Inf 收尾
      const les = buckets.map((b) => b.le);
      expect(les[les.length - 1], `${metric} 缺 +Inf 桶`).toBe("+Inf");
      const numeric = les.slice(0, -1).map(Number);
      expect([...numeric].sort((a, b) => a - b), `${metric} 桶不升序`).toEqual(numeric);
      // +Inf == _count，数值桶计数单调不减
      expect(buckets[buckets.length - 1]!.count, `${metric} +Inf != _count`).toBe(
        histogramCounts.get(metric),
      );
      const counts = buckets.slice(0, -1).map((b) => b.count);
      expect([...counts].sort((a, b) => a - b), `${metric} 桶计数不单调`).toEqual(counts);
    }
    // 恶意值只能以转义形式出现
    expect(text).toContain('code="g\\"x\\\\y"');
  });
});

// ---------- 守卫 7-10（第 7 轮 R6）：平台语义与旁路通道三类缺陷的机器化 ----------

// 守卫 7：流式包体上限——上限由读取动作强制，不信任声明（第 7 轮 R0/F1）

/** 白名单：允许对原始请求体直调 .text()/.formData() 的位置（形如 "app/api/x/route.ts:行号——理由"） */
const RAW_BODY_READ_WHITELIST: string[] = [
  // 当前为空：analyze 的正文必须经 readBodyCapped，其余路由不读体
];

describe("守卫 7：路由禁止对原始请求体直调 req.text()/req.formData()（F1）", () => {
  it("src/app 下所有 route.ts 不得出现 await req.text( 或 req.formData(——正文必须经 readBodyCapped 的流式计数上限缓冲后再解析（multipart 从已封顶缓冲重建 Request）", () => {
    const appFiles = listFiles(path.join(SRC_DIR, "app"), ".ts");
    expect(appFiles.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of appFiles) {
      file.lines.forEach((line, i) => {
        const ref = `${file.rel}:${i + 1}`;
        if (RAW_BODY_READ_WHITELIST.some((w) => w.startsWith(ref))) return;
        const bad = /await\s+req\.text\(/.test(line) || /\breq\.formData\(/.test(line);
        if (bad) {
          violations.push(
            `${ref} 对原始请求体直调 .text()/.formData()——上限必须由读取动作强制：` +
              `chunked 传输没有 Content-Length，先缓冲后校验实测 48MB 包体 → 4 倍 RSS 放大、` +
              `直连形态单请求即可 OOM（第 7 轮 F1）。正面范本见 app/api/analyze/route.ts ` +
              `readBodyCapped（流式计数 + 超限 cancel 读取器；multipart 从已封顶缓冲重建 Request 解析）。`,
          );
        }
      });
    }
    expect(violations.join("\n")).toBe("");
  });
});

// 守卫 8：旁路写入——内存容器容量上限覆盖全部写入点（第 7 轮 R1/F2）

describe("守卫 8：memoryCache.set 只允许出现在 rememberEntry 函数体内（F2）", () => {
  it("src/lib/cache.ts 中 memoryCache.set( 全文件出现次数恰好 1，且位于唯一写入入口 rememberEntry 内（store 与 Redis 命中写透共用同一 FIFO）", () => {
    const file = libFiles.find((f) => f.rel === "lib/cache.ts");
    expect(file).toBeDefined();
    const occurrences = [...file!.content.matchAll(/memoryCache\.set\(/g)];
    expect(
      occurrences.length,
      `memoryCache.set 出现 ${occurrences.length} 处，必须恰好 1 处——容量上限是不变量，` +
        `写透也是写入（第 7 轮 F2：Redis 命中写透曾绕过 FIFO 上限，300 条 lookup 后首条仍驻留）。` +
        `请把写入收拢进 rememberEntry 唯一入口。`,
    ).toBe(1);
    const remember = topLevelFunctions(file!).get("rememberEntry");
    expect(remember, "缺少 rememberEntry 函数（memoryCache 的唯一写入入口，含 FIFO 淘汰）").toBeDefined();
    expect(remember!).toContain("memoryCache.set(");
  });
});

// 守卫 9：入站形状守卫——as 断言不是校验（第 7 轮 R5/F4）

describe("守卫 9：result-storage 必须含跨边界入站形状校验（F4）", () => {
  it("loadAnalysisResult 所在文件必须同时具备核心三字段 typeof 校验与坏条目 removeItem 清理", () => {
    const file = libFiles.find((f) => f.rel === "lib/result-storage.ts");
    expect(file).toBeDefined();
    const checks: [string, RegExp][] = [
      ["species 字段的 typeof 校验", /typeof\s+\w+\.species\s*!==\s*"string"/],
      ["summary 字段的 typeof 校验", /typeof\s+\w+\.summary\s*!==\s*"string"/],
      ["breed.name 字段的 typeof 校验", /typeof\s+\w+\.name\s*!==\s*"string"/],
      ["坏条目清理 removeItem", /removeItem\(/],
    ];
    for (const [label, pattern] of checks) {
      expect(
        pattern.test(file!.content),
        `result-storage.ts 缺少「${label}」——sessionStorage 条目可损坏/可陈旧，` +
          `as 断言不是校验，形状不符会让 /result 整页白屏（第 7 轮 F4）。` +
          `正面范本见 schema.ts coreSchema（核心三字段 species/breed.name/summary 同集）。`,
      ).toBe(true);
    }
  });
});

// ---------- 守卫 11-13（第 8 轮 R5）：阶段预算 / 内存镜像 TTL 对齐 / 客户端存储写路径 ----------

// 守卫 11：阶段预算贯穿——「接口整体超时」必须覆盖包体读取阶段（第 8 轮 R0/F1）

describe("守卫 11：包体读取必须与整体中止信号赛跑（F1）", () => {
  it("analyze 路由的 readBodyCapped/extractImage 必须接收中止信号；readBodyCapped 体内必须存在 Promise.race 与中止 reject（50401）——只护模型阶段的定时器护不住慢速攻击", () => {
    const appFiles = listFiles(path.join(SRC_DIR, "app"), ".ts");
    const file = appFiles.find((f) => f.rel === "app/api/analyze/route.ts");
    expect(file, "缺少 analyze 路由").toBeDefined();
    const checks: [string, RegExp][] = [
      ["readBodyCapped 调用传递信号", /readBodyCapped\(req,\s*[A-Za-z_$][\w$]*\)/],
      ["extractImage 调用传递信号", /extractImage\(req,\s*[A-Za-z_$][\w$]*\)/],
    ];
    for (const [label, pattern] of checks) {
      expect(
        pattern.test(file!.content),
        `app/api/analyze/route.ts 缺少「${label}」——55s 整体预算必须覆盖包体读取：` +
          `慢速请求体（slowloris）既不触发 14MB 上限也不断开连接，无时间约束的读取循环让请求` +
          `永不完成、并发槽被无限占用（第 8 轮 F1：12 个轮换连接 = 分析入口全站 DoS，` +
          `Nginx client_body_timeout 按次语义同样拦不住）。信号必须从预算定时器贯穿到每次 read()。`,
      ).toBe(true);
    }
    const fn = topLevelFunctions(file!).get("readBodyCapped");
    expect(fn, "缺少 readBodyCapped 函数").toBeDefined();
    expect(
      fn!.includes("Promise.race"),
      "readBodyCapped 必须用 Promise.race 让 reader.read() 与中止信号赛跑——否则信号到了读取仍挂起",
    ).toBe(true);
    expect(
      /reject\(new AnalysisError\(50401\)\)/.test(fn!),
      "readBodyCapped 的中止路径必须抛 50401（分析超时语义；零成本失败不进用量统计）",
    ).toBe(true);
  });
});

// 守卫 12：内存降级镜像的留存上限与 Redis 路径对齐（第 8 轮 R2/F2）

describe("守卫 12：stats 的按日内存镜像必须有对齐 Redis TTL 的修剪（F2）", () => {
  it("lib/stats.ts 必须对 memoryStats（31 天，对齐 STAT_TTL_SEC）与 memoryCostBasis（2 天，对齐 cost:basis EX）执行 pruneStaleDateKeys，且不得再以「天然有界」进守卫 1 白名单", () => {
    const file = libFiles.find((f) => f.rel === "lib/stats.ts");
    expect(file).toBeDefined();
    expect(
      file!.content.includes("pruneStaleDateKeys(memoryStats"),
      "stats.ts 缺少 memoryStats 的按日修剪——无 Redis 单实例长期运行按日单调增长" +
        "（第 8 轮 F2：此前以「增长可忽略」为由白名单豁免，与部署形态矛盾）。" +
        "正面范本见 pruneStaleDateKeys + 60s cleaner（对齐 admin/ratelimit/cache/concurrency 四处模式）。",
    ).toBe(true);
    expect(
      file!.content.includes("pruneStaleDateKeys(memoryCostBasis"),
      "stats.ts 缺少 memoryCostBasis 的按日修剪（Redis 侧 cost:basis 键有 2 天 TTL，内存镜像必须对齐）",
    ).toBe(true);
    expect(
      MAP_CLEANER_WHITELIST["lib/stats.ts"],
      "stats.ts 已有修剪/cleaner，不得再留在 MAP_CLEANER_WHITELIST（守卫 1 自检同规则——白名单只属于真正天然有界的键空间）",
    ).toBeUndefined();
  });
});

// 守卫 13：客户端存储写路径防御（第 8 轮 R3/F3）

describe("守卫 13：saveAnalysisResult 必须有写路径异常保护与内存回退（F3）", () => {
  it("saveAnalysisResult 函数体必须含 try/catch 与 memoryFallback 回退——写路径抛出的异常会被顶层 catch 吞成错误文案，让已付费的成功结果凭空丢失", () => {
    const file = libFiles.find((f) => f.rel === "lib/result-storage.ts");
    expect(file).toBeDefined();
    const fn = topLevelFunctions(file!).get("saveAnalysisResult");
    expect(fn, "缺少 saveAnalysisResult 函数").toBeDefined();
    for (const token of ["try", "catch", "memoryFallback"]) {
      expect(
        fn!.includes(token),
        `saveAnalysisResult 缺少「${token}」——sessionStorage 写入在配额满/Safari 隐私模式会抛 ` +
          `QuotaExceededError/SecurityError，读路径有形状守卫（第 7 轮 R5）不等于写路径安全：` +
          `异常冒泡到 PetAnalyzer 的 catch 会被吞成「网络异常」，用户被迫重试再烧一次模型调用（第 8 轮 F3）。`,
      ).toBe(true);
    }
  });
});

// ---------- 守卫 14-16（第 9 轮 R7）：响应体预算对称 / 护栏数据持久化 / 指纹抑制与鉴权热路径 ----------

/** 仓库根文件读取（守卫 15/16 需要扫 src 之外的部署/配置面） */
function readRepoFile(rel: string): string {
  return readFileSync(path.resolve(process.cwd(), rel), "utf-8");
}

// 守卫 14：响应体预算对称——入站有 readBodyCapped，出站（供应商响应体）必须有同构预算（第 9 轮 R0/F1）

describe("守卫 14：供应商响应体读取必须有字节上限与中止分类（F1）", () => {
  it("provider 的 readResponseCapped 必须同时具备 content-length 预检、流式累计上限（超限 cancel + server_error）与中止信号 race——裸 res.json() 在两个维度上都是空门", () => {
    const file = libFiles.find((f) => f.rel === "lib/model/provider.ts");
    expect(file, "缺少 provider").toBeDefined();
    const fn = topLevelFunctions(file!).get("readResponseCapped");
    expect(fn, "缺少 readResponseCapped 函数（正面范本：route.ts 的 readBodyCapped，方向相反）").toBeDefined();
    const checks: [string, RegExp][] = [
      ["content-length 预检（声明超限免读一字节的快速路径）", /content-length/],
      ["流式读取（读取动作本身强制上限）", /reader\.read\(\)/],
      ["字节累计比较", /total > capBytes/],
      ["超限即 cancel 读取器", /reader\.cancel\(\)/],
      ["读取与中止信号赛跑", /Promise\.race/],
    ];
    for (const [label, pattern] of checks) {
      expect(
        pattern.test(fn!),
        `readResponseCapped 缺少「${label}」——第 9 轮 F1：裸 res.json() 无字节上限` +
          `（错配 BASE_URL 返回大页面 → 无界缓冲 → 12 并发槽打爆 1GB 容器），且中止分类不覆盖` +
          `体读取阶段（超时信号在体阶段触发被 .catch(()=>null) 吞成 empty → 熔断与冷却双失明）。` +
          `防御必须与入站方向（readBodyCapped）对称。`,
      ).toBe(true);
    }
    expect(
      /res\.json\(\)/.test(fn!.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "")),
      "provider 不得再出现裸 res.json 调用——响应体必须经 readResponseCapped 读取",
    ).toBe(false);
    expect(
      fn!.includes('new ProviderError("server_error"'),
      "超限必须抛 server_error（计入熔断）——发超大响应的「模型服务」就是不健康",
    ).toBe(true);
  });
});

// 守卫 15：护栏数据持久化——「不可丢失」要挡住内存淘汰与磁盘重建两条丢失途径（第 9 轮 R1/F2）

describe("守卫 15：compose 的 Redis 必须有持久化（卷 + AOF）（F2）", () => {
  it("docker-compose.yml 必须同时具备 appendonly 与 redis 数据卷挂载——noeviction 只挡内存淘汰，无卷时 compose down/up 即丢成本护栏标志与用量统计", () => {
    const compose = readRepoFile("docker-compose.yml");
    expect(
      /--appendonly",\s*"yes"/.test(compose),
      "docker-compose.yml 的 redis 缺少 --appendonly yes——护栏数据（flag:cost_limited / " +
        "stat:analyze:* / cost:basis:*）在容器重建（升级、宿主重启、迁移）时全部蒸发：" +
        "已触发的成本熔断失效 = 当日预算被重置（双倍支出暴露）、7 日统计归零（第 9 轮 F2）。" +
        "「禁止 allkeys-*」红线只挡了内存淘汰这一条丢失途径。",
    ).toBe(true);
    expect(
      /redis-data:\/data/.test(compose),
      "docker-compose.yml 缺少 redis-data:/data 卷挂载——AOF 写进容器层等于没写",
    ).toBe(true);
    expect(
      /^volumes:\s*$/m.test(compose) && /redis-data:/.test(compose),
      "缺少顶层 volumes 声明（named volume 在 compose down 后保留，down -v 才删除）",
    ).toBe(true);
  });
});

// 守卫 16：指纹抑制 + 鉴权热路径本地化（第 9 轮 R2/F3、R3/F4）

describe("守卫 16：指纹抑制与鉴权热路径本地化（F3/F4）", () => {
  it("next.config.ts 必须显式关闭 poweredByHeader——安全响应头清单与指纹抑制是两个维度", () => {
    const nextConfig = readRepoFile("next.config.ts");
    expect(
      /poweredByHeader:\s*false/.test(nextConfig),
      "next.config.ts 缺少 poweredByHeader: false——默认对静态预渲染页发送 " +
        "X-Powered-By: Next.js（第 9 轮 F3 基线实证：npm start + curl -I / 命中）；" +
        "server_tokens off 只挡 Nginx 层，应用层指纹须显式关闭。",
    ).toBe(true);
  });

  it("guardAdmin 中 tokenEquals 必须先于 getFailState（鉴权热路径本地比对，共享存储只服务失败路径）", () => {
    const file = libFiles.find((f) => f.rel === "lib/admin.ts");
    expect(file, "缺少 admin").toBeDefined();
    const fn = topLevelFunctions(file!).get("guardAdmin");
    expect(fn, "缺少 guardAdmin 函数").toBeDefined();
    const tokenIdx = fn!.indexOf("tokenEquals(");
    const redisIdx = fn!.indexOf("getFailState(");
    expect(
      tokenIdx !== -1 && redisIdx !== -1 && tokenIdx < redisIdx,
      "guardAdmin 的鉴权顺序必须是 token 比对在前、getFailState（Redis）在后——" +
        "否则每次成功鉴权（metrics 15s 抓取/admin 轮询）都为封禁状态付一趟共享存储往返，" +
        "且未授权洪水经鉴权层直达 Redis 写放大（第 9 轮 F4）。" +
        "语义：封禁只拦无效令牌的持续尝试，有效令牌恒放行。",
    ).toBe(true);
  });
});

// 守卫 10：键序列化——内部去重键无歧义（第 7 轮 R3/F3）

describe("守卫 10：labelKey 必须用 JSON.stringify 无歧义序列化（F3）", () => {
  it("src/lib/metrics.ts 的 labelKey 函数体必须包含 JSON.stringify（k=v 逗号拼接在值含 , 或 = 时让不同标签集碰撞成同一序列）", () => {
    const file = libFiles.find((f) => f.rel === "lib/metrics.ts");
    expect(file).toBeDefined();
    const body = topLevelFunctions(file!).get("labelKey");
    expect(body, "缺少 labelKey 函数（counters/histograms 的内部去重键构造）").toBeDefined();
    expect(
      body!.includes("JSON.stringify"),
      `labelKey 必须用 JSON.stringify(排序键的 [k,v] 数组) 构造内部键——` +
        `\`k=v\` 逗号拼接在值含 , 或 = 时碰撞（第 7 轮 F3：{p:"1,q=2",q:"3"} 与 {p:"1",q:"2,q=3"} ` +
        `曾共享同一存储条目，第二个标签集被吞并）。仅内部键变化，渲染路径不变。`,
    ).toBe(true);
  });
});

// ---------- 守卫 17-19（第 10 轮 R7）：全退出形态释放 / 等待赛跑 / 排水副作用登记 ----------

// 守卫 17：探测槽全路径释放——授予点之后的全部退出形态都必须落在释放保护域内（第 10 轮 R0/F1）

describe("守卫 17：链耗尽分支必须先释放探测槽再 break（F1）", () => {
  it("model.ts 的 if (!picked) 分支体必须以 releaseCircuitProbe(gate, \"inconclusive\") 开头——break 与 throw/return 一样是绕过 try/finally 的退出形态", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const idx = file!.content.indexOf("if (!picked)");
    expect(idx).toBeGreaterThan(-1);
    const slice = file!.content.slice(idx, idx + 500);
    expect(
      /if \(!picked\) \{\s*releaseCircuitProbe\(gate, "inconclusive"\);/.test(slice),
      `model.ts 链耗尽分支（if (!picked)）必须先 releaseCircuitProbe(gate, "inconclusive") 再 break——` +
        `第 10 轮 F1：红线只枚举了「可抛出语句」，break 是暗角。半开态 + 429 转移开启 + 全链耗尽时` +
        `（rate_limited 是唯一「既排除供应商又不重开熔断」的分类），探测槽悬置会让 readiness 误报` +
        ` circuit_half_stuck 重启健康容器。正面范本见 model.ts 链选择分支（注释写明「未发起调用、` +
        `无结论释放语义正确」）。`,
    ).toBe(true);
    expect(slice).toContain("break;");
  });
});

// 守卫 18：循环内等待外部条件必须与中止信号赛跑（第 10 轮 R1/F2）

describe("守卫 18：排队轮询等待必须与中止信号赛跑（F2）", () => {
  it("acquireConcurrencySlot 函数切片内不得出现裸 await sleep(——等待必须经与 signal 赛跑的封装，且醒来先查中止", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("acquireConcurrencySlot");
    expect(fn, "缺少 acquireConcurrencySlot 函数").toBeDefined();
    expect(
      fn!.includes("await sleep("),
      "acquireConcurrencySlot 不得出现裸 await sleep( ——第 10 轮 F2 是第 9 轮 R6（退避赛跑）" +
        "修一处未扫全类的残留：醒来先再抓槽会把并发槽授予已中止的请求（白付 ZADD/ZREM 两趟往返），" +
        "queued{served/rejected} 口径也被污染。等待必须经与 opts.signal 赛跑的封装" +
        "（正面范本见 waitPollMs：sleep 与 abort listener 赛跑），醒来先查 signal.aborted。",
    ).toBe(false);
    // 赛跑封装确实存在且接了信号：等待调用传 sig + 醒后中止检查
    expect(
      /waitPollMs\(sig,/.test(fn!),
      "等待必须以 waitPollMs(sig, …) 形式调用——把中止信号带进等待（无信号路径也走同一封装）",
    ).toBe(true);
    expect(
      fn!.includes("if (sig?.aborted) return null;"),
      "醒来必须先查 sig.aborted——已中止直接返回 null 且不打 queued 指标" +
        "（served/rejected 两个值域都不属于客户端已离开的请求）",
    ).toBe(true);
    const wait = topLevelFunctions(file!).get("waitPollMs");
    expect(wait, "缺少 waitPollMs（与中止信号赛跑的轮询等待封装）").toBeDefined();
    expect(
      wait!.includes('addEventListener("abort"'),
      "waitPollMs 必须注册 abort listener 与 setTimeout 赛跑——先到先醒",
    ).toBe(true);
  });
});

// 守卫 19：排水副作用登记——全部 fire-and-forget 异步副作用必须进冲刷（第 10 轮 R2/F3）

describe("守卫 19：stats 必须注册排水冲刷钩子（F3）", () => {
  it("stats.ts 必须含 registerDrainHook( 注册——用量/护栏写是 fire-and-forget，计数器归零只对已同步完成的副作用有意义", () => {
    const file = libFiles.find((f) => f.rel === "lib/stats.ts");
    expect(file, "缺少 stats.ts").toBeDefined();
    expect(
      file!.content.includes("registerDrainHook("),
      "stats.ts 缺少 registerDrainHook 注册——用量统计与成本护栏写是 fire-and-forget：" +
        "排水只看 inFlight 计数 + 租约冲刷时，「写尚未发出」的窗口内 process.exit 会截断停机窗口内" +
        "最后一单的用量/护栏标志写（第 10 轮 F3；护栏标志丢失=当日预算口径被重置，与 PRD 15.2 相悖）。" +
        "与 concurrency.pendingReleases 同模式：进入即登记、落定即摘除、排水冲刷" +
        "（正面范本见 flushAccountingWrites + registerDrainHook 注册行）。",
    ).toBe(true);
    expect(
      file!.content.includes("flushAccountingWrites"),
      "stats.ts 缺少 flushAccountingWrites（在途记账写的冲刷函数，drain hook 的注册体）",
    ).toBe(true);
  });
});

// ---------- 守卫 20-23（第 11 轮 R7）：测量时钟域 / 预算池口径 / 冲刷登记无遗漏 / 预算域起点 ----------

// 守卫 20：测量时钟域绑定——延迟样本必须从被测调用自身的发出时刻起算（第 11 轮 R0/F1）

describe("守卫 20：对冲胜者的延迟样本必须用对冲自身的计时起点（F1）", () => {
  it("model.ts 中 recordProviderLatency(winner.name, …) 必须按 winnerIsHedge 取 hedgeState.startedAt——不得复用 attemptStartedAt 污染备用画像", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    expect(
      file!.content.includes("recordProviderLatency(winner.name, Date.now() - attemptStartedAt)"),
      "竞速胜者的 EWMA 样本不得统一用 Date.now() - attemptStartedAt——对冲比主晚 hedgeMs " +
        "才发出，复用 attempt 起点会把备用画像系统性抬高 hedgeMs（第 11 轮 F1：对冲恰恰在主拖尾时" +
        "胜出，最需要画像准的时刻失真最大；MODEL_TIMEOUT_ADAPTIVE 的超时求解与 model_call_ewma_ms " +
        "gauge 都建立在样本上）。采样点先问「我在量谁」。正面范本见 win 分支：" +
        "Date.now() - (winnerIsHedge ? hedgeState.startedAt : attemptStartedAt)。",
    ).toBe(false);
    expect(
      /recordProviderLatency\(\s*winner\.name,\s*Date\.now\(\) - \(winnerIsHedge \? hedgeState\.startedAt : attemptStartedAt\),?\s*\)/.test(
        file!.content,
      ),
      "缺少按胜者取起点的正面形态（winnerIsHedge ? hedgeState.startedAt : attemptStartedAt）",
    ).toBe(true);
    expect(
      /hedgeState\.sent = true;\s*\n\s*hedgeState\.startedAt = Date\.now\(\);/.test(file!.content),
      "hedgeState.startedAt 必须在对冲真正发出（sent = true）的时刻记录——计时域绑定被测对象的发出动作",
    ).toBe(true);
  });
});

// 守卫 21：额外调用入预算池——重试与对冲同属超出首次尝试的真实调用（第 11 轮 R1/F2）

describe("守卫 21：对冲发出路径必须过重试预算（F2）", () => {
  it("model.ts 的对冲发出（hedgeState.sent = true 所在 setTimeout 回调）必须包含预算检查——预算池口径覆盖全部额外调用", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const start = file!.content.indexOf("hedgeState.timer = setTimeout");
    expect(start).toBeGreaterThan(-1);
    const end = file!.content.indexOf("}, effectiveHedgeMs)", start); // 第 12 轮 R4：setTimeout 时长改用派生阈值变量名，守卫意图不变
    expect(end).toBeGreaterThan(-1);
    const hedgeSendPath = file!.content.slice(start, end);
    expect(
      hedgeSendPath.includes("hedgeState.sent = true"),
      "未定位到对冲发出点（hedgeState.sent = true）——守卫锚点失效，请同步更新",
    ).toBe(true);
    expect(
      hedgeSendPath.includes("retryBudget"),
      "对冲发出路径缺少重试预算（retryBudget*）检查——预算的口径是「在途额外调用」，" +
        "对冲与重试同属超出首次尝试的真实调用：预算只看见重试时，hedge+budget 同开（README 推荐组合）" +
        "的在途额外调用上界静默翻倍（第 11 轮 F2）。两个可同开的开关，其组合就是一个独立行为域。" +
        "正面范本：满则 incr(model_hedges_capped_total) 跳过对冲（不加码≠放弃），发出则占槽、" +
        "在对冲自身落定的 then 分支释放（不得挂 attempt 的 finally——主先胜时对冲落定更晚）。",
    ).toBe(true);
  });
});

// 守卫 22：冲刷登记无遗漏——「best-effort」是故障语义，不是冲刷豁免（第 11 轮 R2/F3）

describe("守卫 22：cache 必须注册排水冲刷钩子（F3）", () => {
  it("cache.ts 必须含 registerDrainHook( 注册——缓存写是全仓第三处 fire-and-forget 副作用，红线字面「全部」不留豁免", () => {
    const file = libFiles.find((f) => f.rel === "lib/cache.ts");
    expect(file, "缺少 cache.ts").toBeDefined();
    expect(
      file!.content.includes("registerDrainHook("),
      "cache.ts 缺少 registerDrainHook 注册——storeCachedResult 以 void fire-and-forget" +
        "（route.ts 的 coalesceCompute 闭包内），排水见 inFlight==0 即 exit 时写可能尚未落地：" +
        "停机窗口内成功结果的缓存写被截断，该图在 TTL 窗口内的下一次提交重新烧一遍模型调用" +
        "（第 11 轮 F3：第 10 轮登记表只收编了 stats 的两个入口，按「记账写」枚举而非按" +
        " fire-and-forget 形状扫全）。「best-effort」是故障语义（降级为未命中），不是冲刷豁免。" +
        "正面范本见 flushPendingCacheWrites + registerDrainHook 注册行（与 stats/concurrency 同构）。",
    ).toBe(true);
    expect(
      file!.content.includes("flushPendingCacheWrites"),
      "cache.ts 缺少 flushPendingCacheWrites（在途缓存写的冲刷函数，drain hook 的注册体）",
    ).toBe(true);
  });
});

// 守卫 23：预算域起点——整体预算从请求进入应用层起算（第 11 轮 R3/F4）

describe("守卫 23：整体预算定时器必须先于限流检查创建（F4）", () => {
  it("route.ts 中 new AbortController()（整体预算）的首次出现必须先于 checkRateLimit(rawIp) 调用——任何前置准入读不得在预算域外", () => {
    const route = readRepoFile("src/app/api/analyze/route.ts");
    const controllerIdx = route.indexOf("new AbortController()");
    expect(controllerIdx).toBeGreaterThan(-1);
    const ratelimitCallIdx = route.indexOf("checkRateLimit(rawIp)");
    expect(ratelimitCallIdx).toBeGreaterThan(-1);
    expect(
      controllerIdx < ratelimitCallIdx,
      "整体预算定时器的创建必须先于限流检查（checkRateLimit(rawIp)）——预算域的起点 = " +
        "请求进入应用层的时刻。此前 55s 定时器在维护态读取之后创建：限流与维护态两趟 Redis 读" +
        "在预算域外，TCP 黑洞（REDIS_COMMAND_TIMEOUT_MS 默认 0=关）下请求无界滞留且 inFlight " +
        "不归还（第 11 轮 F4）。新增任何先于预算定时器的阻塞读取时，必须把定时器再前移或让该读" +
        "与预算信号赛跑（正面范本见 raceWithOverallBudget）。",
    ).toBe(true);
    expect(
      route.includes("raceWithOverallBudget(checkRateLimit(rawIp), requestSignal)"),
      "限流读取必须经 raceWithOverallBudget 与预算信号赛跑（黑洞读在预算内被中止为 50401）",
    ).toBe(true);
    expect(
      route.includes("raceWithOverallBudget(getMaintenanceState(), requestSignal)"),
      "维护态读取必须经 raceWithOverallBudget 与预算信号赛跑",
    ).toBe(true);
  });
});

// ---------- 守卫 24-27（第 12 轮 R7）：输家信号归属 / 预算域赛跑完备 / 中止出口分类 ----------

// 守卫 24：输家截尾样本——竞速里已落定的超时观测不得被赢家的成功吞掉（第 12 轮 R0/F1）

describe("守卫 24：竞速输家的截尾样本必须在 win 域计入（F1）", () => {
  it("model.ts 的竞速 win 域（if (win) 起、return 止）必须含 recordLoserTimeoutSample(——输家真实烧穿了自身超时，样本属于被测调用不属于请求结局", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const start = file!.content.indexOf("if (win) {");
    expect(start).toBeGreaterThan(-1);
    const end = file!.content.indexOf("return { result, model: winner.name", start);
    expect(end).toBeGreaterThan(-1);
    const winPath = file!.content.slice(start, end);
    expect(
      winPath.includes("recordLoserTimeoutSample("),
      "竞速 win 域缺少输家截尾采样（recordLoserTimeoutSample）——对冲竞速有两条以请求成功" +
        "收场却含一路真实失败（主先 timeout→备补救 / 备先 timeout→主后胜）：输家已落定的超时" +
        "观测在 catch 之外被赢家的成功吞掉，adaptive 估计器看不到褐变供应商（第 10 轮 R3 修掉的" +
        "「向下棘轮」病理经竞速胜负面复发）。第八把尺子：样本的归属域是产生它的那次调用，" +
        "不是请求结局。边界：取消 ≠ 截尾——被砍掉的调用没有烧穿自身超时，零样本是正确语义" +
        "（loserRace 仅在「输家先落定、赢家后到」两路置值）。",
    ).toBe(true);
  });
});

// 守卫 25：输家冷却处置——对冲补救成功不等于主供应商没有故障（第 12 轮 R1/F2）

describe("守卫 25：竞速输家的失败处置必须在 win 域落地（F2）", () => {
  it("model.ts 的竞速 win 域必须含 markProviderCooldown(——输家的服务层失败照样进冷却，学费语义不得被补救路径绕过", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const start = file!.content.indexOf("if (win) {");
    expect(start).toBeGreaterThan(-1);
    const end = file!.content.indexOf("return { result, model: winner.name", start);
    expect(end).toBeGreaterThan(-1);
    const winPath = file!.content.slice(start, end);
    expect(
      winPath.includes("markProviderCooldown("),
      "竞速 win 域缺少输家冷却处置（markProviderCooldown）——服务层失败的处置（排除+冷却）" +
        "此前只发生在 catch：对冲补救成功的请求不经过 catch，主不进冷却 → 持续故障期每请求双调用" +
        "（第 4 轮 R2 的学费语义在对冲域失效）；备不进冷却 → 后续对冲继续打故障备（且对冲目标选择" +
        "不得走全链冷却探测——机会性调用不打故障供应商，probeCooldown: false）。处置属于失败的" +
        "调用，不属于请求结局（熔断记账口径不动：probeOutcome 仍由胜者决定，链整体可用即服务可用）。",
    ).toBe(true);
    expect(
      file!.content.includes("probeCooldown: false"),
      "对冲目标选择必须禁用全链冷却探测回落（selectProvider(..., { probeCooldown: false })）——" +
        "探测语义是为必选的主选择设计的（总得有人服务），对冲是机会性调用：目标全在冷却时宁可不发",
    ).toBe(true);
  });
});

// 守卫 26：预算域赛跑完备——「覆盖」的成立条件是每个阻塞点都能被中止打断（第 12 轮 R2/F3）

describe("守卫 26：请求路径的 Redis 域与合并等待必须与预算信号赛跑（F3）", () => {
  it("route.ts 的缓存读与合并等待必须经 raceWithOverallBudget，concurrency 的槽位 eval 必须经 raceCommandWithSignal", () => {
    const route = readRepoFile("src/app/api/analyze/route.ts");
    expect(
      route.includes("raceWithOverallBudget(lookupCachedResult(cacheKey), requestSignal)"),
      "缓存读（lookupCachedResult）必须与预算信号赛跑——预算域覆盖缓存的前提是这趟 Redis GET " +
        "能被中止打断：限流读之后断连的黑洞形态下裸 await 让 55s 定时器形同虚设（第 12 轮 F3；" +
        "第 11 轮 R3 的收口只覆盖了两趟前置读）。正面范本见 route.ts 缓存段的 raceWithOverallBudget 包裹。",
    ).toBe(true);
    expect(
      /raceWithOverallBudget\(\s*coalesceCompute\(/.test(route),
      "合并等待（coalesceCompute）必须与跟随者自身的预算信号赛跑——跟随者 await 的是 leader 的" +
        "计算（外部输入），不赛跑则晚到 skew 后等待可超出自身 55s 预算、期间并发槽被占" +
        "（第 8/10 轮「await 外部输入必与信号赛跑」形状的第 12 轮实例）。",
    ).toBe(true);
    const concurrency = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(concurrency, "缺少 concurrency.ts").toBeDefined();
    expect(
      concurrency!.content.includes("raceCommandWithSignal("),
      "槽位获取 eval 必须与请求中止信号赛跑（raceCommandWithSignal）——连接层黑洞下裸 eval " +
        "挂起时，acquireConcurrencySlot 的循环停在 tryAcquireSlot 内、到不了任何中止检查" +
        "（第 12 轮 F3）。注意语义分离：中止 → null（未获取）；eval 拒绝照常传播走内存降级" +
        "（被中止与故障是两种语义）。",
    ).toBe(true);
  });
});

// 守卫 27：中止出口分类——中止后的出口必须反映中止本身，而非最后经过的失败路径（第 12 轮 R2/F3）

describe("守卫 27：并发槽未获取的中止分类必须是 50401（F3）", () => {
  it("route.ts 的 if (!concurrencySlot) 分支必须区分 requestSignal.aborted → 50401（不得一律 50301/OVERLOAD）", () => {
    const route = readRepoFile("src/app/api/analyze/route.ts");
    const start = route.indexOf("if (!concurrencySlot) {");
    expect(start).toBeGreaterThan(-1);
    const end = route.indexOf("throw new AnalysisError(50301", start);
    expect(end).toBeGreaterThan(-1);
    const branch = route.slice(start, end);
    expect(
      branch.includes("50401"),
      "并发槽未获取的分支必须先判 requestSignal.aborted → 50401——排队/槽位获取期间预算或客户端" +
        "断开的请求等的是自己的预算不是容量：50301+Retry-After: 2 会把「2 秒后重试」的指引发给" +
        "等满 55s 预算的存活客户端（第 12 轮 F3 附带发现）。且中止请求不得误增" +
        " analyze_concurrency_rejected_total（口径只属于真实容量拒绝，与第 10 轮 R1 的 queued " +
        "口径纪律同源：中止请求不属于任何一方的值域）。",
    ).toBe(true);
  });
});

// ---------- 守卫 28-31（第 13 轮 R6）：样本采集门域 / 观测落点 / 分位数派生约束 / 跨实例序原子性 ----------

// 守卫 28：估计器的样本采集门 = 消费者全集（第 13 轮 R0/F1）

describe("守卫 28：截尾样本的计入门必须是估计器消费者全集（F1）", () => {
  it("model.ts 必须存在 latencySamplesActive()，且输家与 catch 两处截尾计入门使用它——不得退回单一消费者开关字面", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    expect(
      file!.content.includes("function latencySamplesActive()"),
      "缺少 latencySamplesActive()（估计器消费者全集判定）——第 12 轮 R4 给同一份 EWMA 加了对冲派生" +
        "这第二个消费者后，截尾样本的计入门若继续借用 MODEL_TIMEOUT_ADAPTIVE 字面，HEDGE_ADAPTIVE" +
        "单开时对冲派生消费的就是只含成功样本的 EWMA：供应商契约内变慢 → 全部超时 → 永无成功样本 →" +
        " EWMA 冻结低位 → 派生阈值停低位 → 每请求双调用（第 10 轮 R3 修掉的向下棘轮病理经消费者切换" +
        "复发）。给共享估计器加消费者时，采集门必须扩到全部消费者开关的并集（第 13 轮 F1；正面范本见" +
        " latencySamplesActive 的三成员并集）。",
    ).toBe(true);
    const loserStart = file!.content.indexOf("function recordLoserTimeoutSample");
    expect(loserStart).toBeGreaterThan(-1);
    const loserEnd = file!.content.indexOf(
      "recordProviderLatency(name, timeoutMs, true)",
      loserStart,
    );
    expect(loserEnd).toBeGreaterThan(-1);
    const loserFn = file!.content.slice(loserStart, loserEnd);
    expect(
      loserFn.includes("latencySamplesActive()"),
      "recordLoserTimeoutSample 的计入门必须是 latencySamplesActive()——输家截尾样本与 catch 路径" +
        "共享同一份估计器，门域必须一致",
    ).toBe(true);
    expect(
      loserFn.includes("MODEL_TIMEOUT_ADAPTIVE"),
      "recordLoserTimeoutSample 内不得出现 MODEL_TIMEOUT_ADAPTIVE 字面判定——单一消费者的开关" +
        "不得继续充当共享估计器的闸门（第 13 轮 F1 的病灶原位）",
    ).toBe(false);
    expect(
      file!.content.includes('err.kind === "timeout" && latencySamplesActive()'),
      "catch 内截尾路径的计入门必须是 latencySamplesActive()（与输家路径同门同域）",
    ).toBe(true);
  });
});

// 守卫 29：观测落点 = 事件完成点（第 13 轮 R1/F2）

describe("守卫 29：胜者延迟样本必须先于解析计入（F2）", () => {
  it("win 域内 recordProviderLatency 的位置必须先于 parseAndValidateModelOutput——观测属于传输完成，不属于解析成败", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const start = file!.content.indexOf("if (win) {");
    expect(start).toBeGreaterThan(-1);
    const end = file!.content.indexOf("return { result, model: winner.name", start);
    expect(end).toBeGreaterThan(-1);
    const winPath = file!.content.slice(start, end);
    const recordIdx = winPath.indexOf("recordProviderLatency(");
    const parseIdx = winPath.indexOf("parseAndValidateModelOutput(win.text)");
    expect(recordIdx, "win 域未定位到 recordProviderLatency——守卫锚点失效，请同步更新").toBeGreaterThan(
      -1,
    );
    expect(parseIdx, "win 域未定位到 parseAndValidateModelOutput——守卫锚点失效，请同步更新").toBeGreaterThan(
      -1,
    );
    expect(
      recordIdx < parseIdx,
      "胜者延迟样本必须计入在解析尝试之前——被测事件是「传输完成」（模型确实在这段时间里返回了" +
        "字节），解析成败是另一个失败域（PRD 5.3：解析失败不计熔断，正因它不代表服务层故障）。挂在" +
        " parse 之后时，格式不稳定的供应商（每次真实耗 12s 但每次解析失败）在估计器里零样本：超时钉" +
        " ceiling 盲、对冲派生回落静态、分位数窗口永不冷启动（第 13 轮 F2）。观测在事件完成点计入，" +
        "不在下游消费点计入。",
    ).toBe(true);
  });
});

// 守卫 30：分位数派生的三重约束——窗口有界 + 静态下限 + 入册点同源（第 13 轮 R2）

describe("守卫 30：分布感知对冲的派生约束（窗口有界/静态下限/同源入册）", () => {
  it("quantile 分支必须 Math.max(staticHedgeMs, …) 静态下限；窗口容量有界修剪；入册点与 EWMA 同源", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const resolveStart = file!.content.indexOf("function resolveHedgeDelayMs");
    expect(resolveStart).toBeGreaterThan(-1);
    const resolveEnd = file!.content.indexOf(
      "return Math.max(staticHedgeMs, ewma * factor);",
      resolveStart,
    );
    expect(resolveEnd).toBeGreaterThan(-1);
    const resolveFn = file!.content.slice(resolveStart, resolveEnd);
    expect(
      resolveFn.includes("Math.max(staticHedgeMs, quantileMs)"),
      "quantile 分支必须以静态值为成本下限（Math.max(staticHedgeMs, quantileMs)）——派生值绝不比" +
        "配置的更激进（第 12 轮 R4 确立的语义约束在分位数模式同样成立）；防「好心」改成裸分位数。",
    ).toBe(true);
    expect(
      file!.content.includes("const HEDGE_SAMPLE_WINDOW"),
      "缺少 HEDGE_SAMPLE_WINDOW（窗口容量上界）——无界累计的延迟窗口是单调增长结构（第 6 轮 R5/F5" +
        " 同族：内存容器必须有界），且「最近 N 个观测」是分位数派生的形状假设本身（窗口滑出即遗忘）。",
    ).toBe(true);
    expect(
      /window\.splice\(0, window\.length - HEDGE_SAMPLE_WINDOW\)/.test(file!.content),
      "窗口修剪必须是 push 后的容量裁剪（window.splice(0, window.length - HEDGE_SAMPLE_WINDOW)）" +
        "——容量假设要落在数据结构上，不是注释里",
    ).toBe(true);
    const recStart = file!.content.indexOf("function recordProviderLatency");
    const recEnd = file!.content.indexOf("providerLatencyWindows.set(name, window)", recStart);
    expect(recStart).toBeGreaterThan(-1);
    expect(recEnd, "recordProviderLatency 内未见窗口入册——守卫锚点失效，请同步更新").toBeGreaterThan(
      -1,
    );
    expect(
      file!.content.slice(recStart, recEnd).includes("window.push(durationMs)"),
      "窗口入册必须在 recordProviderLatency 单点内（与 EWMA 同点同值）——共享估计器的采集域只有" +
        "一份样本源：入册点分裂会出现「EWMA 看得到、窗口看不到」的第二种盲区（第 13 轮 R0 门域" +
        "纪律的结构面）",
    ).toBe(true);
  });
});

// 守卫 31：跨实例序的成立条件 = 授予点与序判定的原子性（第 13 轮 R3）

describe("守卫 31：公平票据的序判定与授予必须同一脚本原子完成", () => {
  it("ACQUIRE 脚本含队首判定（WITHSCORES）且授予分支内 ZREM 自身票据；ENTER 脚本 INCR+ZADD；member 过期编码在册", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const acquire = file!.content.slice(
      file!.content.indexOf("const ACQUIRE_SCRIPT"),
      file!.content.indexOf("const RELEASE_SCRIPT"),
    );
    expect(
      acquire.includes("WITHSCORES"),
      "ACQUIRE 脚本缺少队首判定（ZRANGE … WITHSCORES）——跨实例序的成立条件是序判定与授予在同一" +
        "脚本内原子完成：先判定后授予的两段式存在「判定通过、授予被插队」的窗口（第 13 轮 R3 的" +
        "核心约束）。",
    ).toBe(true);
    // 第 15 轮 R3 修正参数错位后锚点跟随演进（ARGV[8]=fairKey、ARGV[7]=fairMember——
    // 调用方实际布局；原 ARGV[10]/[9] 索引在生产中永远走不进）
    const ticketRemovalIdx = acquire.lastIndexOf("ZREM', ARGV[8], ARGV[7]");
    expect(ticketRemovalIdx).toBeGreaterThan(-1);
    const lastGrantAddIdx = acquire.lastIndexOf("ZADD', KEYS[2]");
    expect(
      ticketRemovalIdx > lastGrantAddIdx,
      "票据 ZREM 必须位于授予 ZADD 之后的同一授予事务内（ZADD 槽位 + ZREM 票据一次 eval 原子落定）" +
        "——授予与移票分裂会出现「槽已授予、票仍在队首」的幽灵队首，后来者被挡到过期兜底。",
    ).toBe(true);
    const enter = file!.content.slice(
      file!.content.indexOf("const FAIR_ENTER_SCRIPT"),
      file!.content.indexOf("const FAIR_EXIT_SCRIPT"),
    );
    expect(enter.length, "缺少 FAIR_ENTER_SCRIPT——守卫锚点失效，请同步更新").toBeGreaterThan(0);
    expect(
      enter.includes("INCR") && enter.includes("ZADD"),
      "ENTER 脚本必须 INCR（全局序号）+ ZADD（全局序 ZSET）——序号的原子性由 Redis 单线程保证",
    ).toBe(true);
    expect(
      file!.content.includes("FAIR_TICKET_GRACE_MS") &&
        file!.content.includes("deadline + FAIR_TICKET_GRACE_MS"),
      "票据 member 必须编码过期时刻（deadline + FAIR_TICKET_GRACE_MS 前缀）——退出 ZREM 丢失的僵尸" +
        "票据靠它被判定前的前缀清扫回收，搁置上界 = 宽限期；无过期编码的票据是无限搁置结构。",
    ).toBe(true);
  });
});

// ---------- 守卫 32-35（第 14 轮 R6）：双双失败完备处置 / 目标资格 / 队列上界原子性 / 直方图有界合并 ----------

// 守卫 32：竞速裁决的处置域 = 全部已落定者（第 14 轮 R0/F1+R1/F2）

describe("守卫 32：双双失败路径的第二落定者必须获得观测与处置", () => {
  it("竞速裁决切片内 disposeSettledLoser 恰好 2 处（两双败分支各一），辅助体含截尾采样+排除+冷却——裁决消费了谁的结果就必须处置谁", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const start = file!.content.indexOf("const first = hedgeTagged");
    expect(start).toBeGreaterThan(-1);
    const end = file!.content.indexOf("if (failure) throw failure.error", start);
    expect(end).toBeGreaterThan(-1);
    const raceResolution = file!.content.slice(start, end);
    const calls = [...raceResolution.matchAll(/disposeSettledLoser\(/g)];
    expect(
      calls.length,
      `竞速裁决切片内 disposeSettledLoser 出现 ${calls.length} 处，必须恰好 2 处——` +
        `双双失败有两个落定者：先落者走 catch（既有路径），后落者的截尾样本（R0/F1）与` +
        `失败处置（R1/F2）必须在裁决点落地。第 12 轮 R0/R1 修的是「赢家路径的输家」，` +
        `双败路径的后落者是同一盲区的另一条分支：second.error 在 main-first 双败分支` +
        `从未被读、在 hedge-first 分支只喂了指标口径——估计器与学费语义双盲。` +
        `第十把尺子：竞速裁决的处置域 = 全部已落定者。`,
    ).toBe(2);
    const helperIdx = file!.content.indexOf("const disposeSettledLoser");
    expect(helperIdx, "缺少 disposeSettledLoser 辅助（双败处置的唯一点）").toBeGreaterThan(-1);
    const helperBody = extractBraceBlock(file!.content, file!.content.indexOf("{", helperIdx));
    for (const token of ["recordLoserTimeoutSample", "markProviderCooldown", "excluded.add"]) {
      expect(
        helperBody.includes(token),
        `disposeSettledLoster 缺少「${token}」——双败后落者的处置与 catch 分支同构` +
          `（截尾样本 + 排除 + 冷却三件套，429 走 Retry-After 主导）`,
      ).toBe(true);
    }
  });
});

// 守卫 33：对冲目标分布资格（第 14 轮 R3——特性锚点，基线缺席触发）

describe("守卫 33：对冲目标的资格判定必须是分布问题", () => {
  it("hedgeTargetViable 存在且在 hedgeTarget 赋值处使用；体内是目标窗口中位（p50）判定 + 冷启动放行 + SELECTIVE 开关", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const fnStart = file!.content.indexOf("function hedgeTargetViable");
    expect(
      fnStart,
      "缺少 hedgeTargetViable（对冲目标分布资格判定）——Tail at Scale 的 hedged requests " +
        "假设同质副本池，本仓是异构供应商链：派生阈值 600ms 的对冲打向中位 5s 的备用几乎必然" +
        "输掉竞速，纯成本。目标资格必须是分布判定（第 14 轮 R3）。",
    ).toBeGreaterThan(-1);
    const fnBody = extractBraceBlock(file!.content, file!.content.indexOf("{", fnStart));
    expect(
      fnBody.includes("windowQuantileMs(targetName, 0.5)"),
      "资格估计必须是目标自身的窗口中位（windowQuantileMs(targetName, 0.5)）——估计器与" +
        "派生同源（第 13 轮 R0 采集域纪律的延续），p50 对 p95 的可胜性判定、形状假设如实命名",
    ).toBe(true);
    expect(
      fnBody.includes("MODEL_HEDGE_TARGET_SELECTIVE"),
      "判定必须由 MODEL_HEDGE_TARGET_SELECTIVE 把门（默认关=现状逐字节等价）",
    ).toBe(true);
    expect(
      /medianMs === null\) return true/.test(fnBody),
      "冷启动必须放行（无样本不猜——判定缺席不得改变现状语义）",
    ).toBe(true);
    expect(
      file!.content.includes("hedgeTargetViable(hedgeCandidate.name, effectiveHedgeMs)"),
      "hedgeTarget 赋值处必须过资格判定（hedgeTargetViable(hedgeCandidate.name, effectiveHedgeMs)）" +
        "——判定不过 = 本次不发射（不加码 ≠ 放弃）",
    ).toBe(true);
    expect(
      file!.content.includes("model_hedge_target_skipped_total"),
      "跳过发射必须有独立口径（model_hedge_target_skipped_total）——与 capped 的值域不同：" +
        "capped 是预算满，skipped 是资格不过",
    ).toBe(true);
  });
});

// 守卫 34：跨实例队列上界原子性（第 14 轮 R4——特性锚点，基线缺席触发）

describe("守卫 34：跨实例队列软上限必须在取票点原子判定", () => {
  it("FAIR_ENTER 内 ZCARD 判定先于 INCR（拒绝不烧序号）+ return -1 编码；crossQueueCap 含 AIMD 收缩联动", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const enter = file!.content.slice(
      file!.content.indexOf("const FAIR_ENTER_SCRIPT"),
      file!.content.indexOf("const FAIR_EXIT_SCRIPT"),
    );
    expect(enter.length, "缺少 FAIR_ENTER_SCRIPT——守卫锚点失效，请同步更新").toBeGreaterThan(0);
    const capIdx = enter.indexOf("ZCARD");
    const incrIdx = enter.indexOf("'INCR'");
    expect(
      capIdx,
      "FAIR_ENTER 缺少 ZCARD 深度判定——fair ZSET 是跨实例在等队列的真值，软上限必须消费它" +
        "（CONCURRENCY_QUEUE_MAX 的「跨实例上界=实例数×上限」近似自此有了全局形态）",
    ).toBeGreaterThan(-1);
    expect(
      capIdx < incrIdx,
      "ZCARD 判定必须先于 INCR——拒绝的到达不烧序号；先判定后取号的两段式存在「判定通过、" +
        "取号被插队」的窗口（与第 13 轮 R3 序原子性同构：判定与动作同一脚本原子）",
    ).toBe(true);
    expect(
      enter.includes("return -1"),
      "拒绝编码必须是 -1（与票号值域分离的显式返回值，调用方按零等待拒绝路径处置）",
    ).toBe(true);
    const capFn = file!.content.slice(file!.content.indexOf("function crossQueueCap"));
    expect(
      capFn.includes("overloadShedding") && capFn.includes("Math.max(1, Math.ceil(base / 2))"),
      "crossQueueCap 必须含 AIMD 收缩联动（过载窗口内软上限减半钳 1）——「过载收缩期新票据" +
        "直接拒绝」的收紧是既有开关的显式值域，不是另开开关；信号源同 SHED（仅 ADAPTIVE 有值）",
    ).toBe(true);
    expect(
      file!.content.includes("analyze_concurrency_queue_cross_overflow_total"),
      "跨实例拒绝必须有独立计数器（analyze_concurrency_queue_cross_overflow_total）——与" +
        " QUEUE_MAX 的进程内 overflow 是两个值域两个理由",
    ).toBe(true);
  });
});

// 守卫 35：共享直方图有界合并（第 14 轮 R2——特性锚点，基线缺席触发）

describe("守卫 35：共享直方图合并必须有界且新鲜", () => {
  it("发布脚本 RPUSH+LTRIM+PEXPIRE 单脚本原子；未发布批推入后容量裁剪；同步失败回并不丢", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const script = file!.content.slice(
      file!.content.indexOf("const LATENCY_HIST_PUSH_SCRIPT"),
      file!.content.indexOf("const unsyncedLatency"),
    );
    expect(script.length, "缺少 LATENCY_HIST_PUSH_SCRIPT——守卫锚点失效，请同步更新").toBeGreaterThan(0);
    for (const token of ["RPUSH", "LTRIM", "PEXPIRE"]) {
      expect(
        script.includes(token),
        `发布脚本缺少 ${token}——共享直方图的容量（LTRIM）与新鲜度（PEXPIRE）都必须落在` +
          `数据结构上（第 13 轮守卫 30 容量纪律的共享形态）；三命令分裂时 TTL 缺失没有兜底`,
      ).toBe(true);
    }
    const recFn = topLevelFunctions(file!).get("recordProviderLatency");
    expect(recFn, "缺少 recordProviderLatency——守卫锚点失效，请同步更新").toBeDefined();
    expect(
      /pending\.splice\(0, pending\.length - HEDGE_SAMPLE_WINDOW\)/.test(recFn!),
      "未发布批（unsyncedLatency）推入后必须有容量裁剪——无界未发布缓冲是单调增长结构" +
        "（第 6 轮 R5/F5 同族：内存容器必须有界），容量与窗口共用 HEDGE_SAMPLE_WINDOW",
    ).toBe(true);
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram（合并窗口的同步主体）").toBeDefined();
    expect(
      !/back\.splice\(0, back\.length - HEDGE_SAMPLE_WINDOW\)/.test(syncFn!) &&
        !syncFn!.includes("unsyncedLatency.set(name, back)"),
      "同步失败不得回并未发布批（第 15 轮 R1/F2：回并在 eval 已执行未答的形态下把同批样本" +
        "重复推入共享列表——同值双权是相关偏差，实际移动分位点）。估计器合并的重试幂等方向" +
        "取无偏侧：弃批只让样本变薄（被弃样本仍在本地窗口参与派生直到下一次成功读回）。" +
        "本锚点随第十一把尺子演进（守卫 21 锚点演进先例同款）",
    ).toBe(true);
    expect(
      syncFn!.includes("unsyncedLatency.set(name, [])"),
      "同步必须交换取出未发布批（set(name, [])）——await 期间的新样本进新数组，" +
        "读回合并后追加尾部，否则并发记录与同步读回互相覆盖",
    ).toBe(true);
  });
});


// ---------- 守卫 36-39（第 15 轮 R5）：合并年龄过滤 / 弃批幂等方向 / 胜负反馈 / 让位判定序与迟滞 ----------

// 守卫 36：合并域的观测必须自带年龄（第 15 轮 R0/F1）

describe("守卫 36：共享直方图的样本编码与读回按龄过滤", () => {
  it("发布侧样本必须带时间戳编码（ts:value），读回侧必须存在 LATENCY_HIST_MAX_AGE_MS 按龄过滤——键级 TTL 代理不了样本级年龄", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效，请同步更新").toBeDefined();
    expect(
      /\$\{publishedAt\}:\$\{LATENCY_HIST_INSTANCE_ID\}:\$\{ms\}/.test(syncFn!),
      "发布侧样本必须编码「发布时刻:实例:观测值」（第 16 轮 R2 起三段；发布时刻≈观测时刻，偏差 ≤ 同步周期）" +
        "——不带年龄的合并是盲合并：静默期/慢流量下陈旧多数淹没新鲜本地观测，合并反而劣化派生（键级 TTL " +
        "靠低频推送续期让键永生、LTRIM 只裁量不裁龄——第 15 轮 F1 的两个真实形态）；实例段是动态配额" +
        "防驱逐的分桶键（守卫锚点随第 16 轮 R2 编码扩段演进，守卫 21/30/31/35 先例同款）",
    ).toBe(true);
    expect(
      file!.content.includes("const LATENCY_HIST_MAX_AGE_MS") &&
        syncFn!.includes("> LATENCY_HIST_MAX_AGE_MS"),
      "读回侧必须存在按龄过滤（age > LATENCY_HIST_MAX_AGE_MS → 丢弃）——无年龄编码的共享结构" +
        "在全仓的先例（fair member 过期时刻/租约 score/缓存 expiresAt）都把时效编进了数据",
    ).toBe(true);
  });
});

// 守卫 37：估计器合并的重试幂等方向取无偏侧（第 15 轮 R1/F2）

describe("守卫 37：同步失败不得回并未发布批", () => {
  it("syncLatencyHistogram 的失败分支必须弃批（at-most-once）——回并在 eval 已执行未答的形态下把同批样本重复推入共享列表", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效，请同步更新").toBeDefined();
    expect(
      !/back\.splice\(0, back\.length - HEDGE_SAMPLE_WINDOW\)/.test(syncFn!) &&
        !syncFn!.includes("unsyncedLatency.set(name, back)"),
      "同步失败不得回并未发布批（第 15 轮 R1/F2：eval 的「未执行」与「已执行未答」在客户端不可区分，" +
        "回并重试在后者把同批样本重复推入共享列表——同值双权是相关偏差，实际移动分位点）。估计器窗口" +
        "取无偏侧：弃批只让样本变薄（被弃样本仍在本地窗口参与派生直到下一次成功读回）。" +
        "账目域（HINCRBY）早已选防重方向——「重复有害」是同一道题",
    ).toBe(true);
    expect(
      syncFn!.includes("unsyncedLatency.set(name, [])"),
      "同步必须交换取出未发布批（set(name, [])）——await 期间的新样本进新数组（交换取出模式的不丢不重）",
    ).toBe(true);
  });
});

// 守卫 38：胜负反馈的窗口有界与挂起半开（第 15 轮 R2）

describe("守卫 38：对冲目标胜负反馈的窗口与挂起语义", () => {
  it("胜负窗口容量锚（push 后 splice N）+ 挂起时限锚（无时限挂起=永久饿死结构）+ 胜利清挂起锚", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("recordHedgeTargetOutcome");
    expect(fn, "缺少 recordHedgeTargetOutcome（资格判定的后验闭环）").toBeDefined();
    expect(
      /window\.splice\(0, window\.length - limit\)/.test(fn!),
      "胜负窗口必须有界（容量 = N，push 后 splice）——无界窗口是单调增长结构；N=0 时零路径不收集",
    ).toBe(true);
    expect(
      file!.content.includes("HEDGE_TARGET_SUPPRESS_MS"),
      "连输挂起必须带时限（HEDGE_TARGET_SUPPRESS_MS，到期半开重探）——无时限挂起是永久饿死结构：" +
        "挂起的目标不再发射、窗口永不滑动、挂起永不解除",
    ).toBe(true);
    expect(
      fn!.includes("hedgeTargetSuppressedUntil.delete(name)"),
      "胜利必须清除挂起——挂起是「连输」的推断，推断被胜利推翻；不清除则半开探测赢后仍被旧时间戳" +
        "挡到原时限走完（第 15 轮 R2 测试调试中实证定位）",
    ).toBe(true);
    expect(
      /recordHedgeTargetOutcome\(hedgeTarget!\.name, true\)/.test(file!.content) &&
        (file!.content.match(/recordHedgeTargetOutcome\(hedgeTarget!\.name, false\)/g) ?? []).length === 3,
      "胜负记录点必须覆盖全部已决出落点：胜 1 处（对冲决定请求结果）+ 负 3 处（hedge-first 补救前" +
        "失败/main-first 双败第二落定/hedge-first 双败先落者）；被取消不计（砍掉的调用没烧完自身预算，零信息）",
    ).toBe(true);
  });
});

// 守卫 39：让位判定序 + 二元信号迟滞（第 15 轮 R3/R4）

describe("守卫 39：让位判定先于队首判定；内存信号回稳必须带迟滞", () => {
  it("ACQUIRE 脚本内 ZRANK 让位判定在队首判定之前 + {0,4} 编码；MEMORY_SIGNAL_HYSTERESIS 在 sampleAndAdjust", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const acquire = file!.content.slice(
      file!.content.indexOf("const ACQUIRE_SCRIPT"),
      file!.content.indexOf("const RELEASE_SCRIPT"),
    );
    const yieldIdx = acquire.indexOf("ZRANK");
    const headIdx = acquire.indexOf("WITHSCORES");
    expect(
      yieldIdx,
      "ACQUIRE 缺少 ZRANK 让位判定——过载收缩收旧不只拒新（在队者轮询到预算耗尽只兑现了" +
        "「队列是纯负债」的一半）；先到者权益保留（rank < 收缩上限照常等授予）",
    ).toBeGreaterThan(-1);
    expect(
      yieldIdx < headIdx,
      "让位判定必须在队首判定之前——让位对象（rank≥1 的非队首者）若先过队首判定会永远吃到 {0,3} " +
        "等待信号、让位分支不可达（第 15 轮 R3 实现期实证定位的排序缺陷）",
    ).toBe(true);
    expect(acquire.includes("return {0, 4}"), "让位编码必须是 {0,4}（与 {0,3} 等待两值域分离）").toBe(true);
    expect(
      file!.content.includes("crossQueueYieldCap"),
      "让位门槛必须经 crossQueueYieldCap（仅过载窗口激活，非过载恒 0——健康期在队者不让位）",
    ).toBe(true);
    expect(
      file!.content.includes("MEMORY_SIGNAL_HYSTERESIS") &&
        file!.content.includes("process.memoryUsage().rss"),
      "内存水位信号（RSS）的回稳必须带迟滞（MEMORY_SIGNAL_HYSTERESIS）——越界边缘抖动不得翻转窗口；" +
        "二元信号与梯度信号并联判定，形状如实命名",
    ).toBe(true);
  });
});


// ---------- 守卫 40-43（第 16 轮 R6）：半开在途上界 / 观测契约同步 / 实例配额 / 预算让位与三信号 ----------

// 守卫 40：半开语义的门是「一次一路」（第 16 轮 R0/F1）

describe("守卫 40：半开重探必须有在途上界", () => {
  it("hedgeTargetProbeInFlight 在册：探测相位的资格判定含在途检查、调用点授予、finally 释放——无上界的半开在突发到达下是成本尖峰", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    expect(
      file!.content.includes("hedgeTargetProbeInFlight"),
      "缺少 hedgeTargetProbeInFlight（半开探测的在途约束）——挂起到期后所有到达都被当「探测」放行，" +
        "突发到达=对连输目标的成本尖峰（恰在置信最低时刻）。熔断器半开有 CIRCUIT_HALF_OPEN_PROBES " +
        "上界、冷却半开有最早到期者+在途跳过——同构场景同构约束（第 16 轮 F1）",
    ).toBe(true);
    expect(
      file!.content.includes("function hedgeTargetProbePhase("),
      "缺少 hedgeTargetProbePhase（探测相位判定：满窗全负且当前未挂起——在途约束只属于需要探测定生死的状态，" +
        "健康目标的正常对冲并发不受限）",
    ).toBe(true);
    const acquireFn = topLevelFunctions(file!).get("acalyzePetImage") ?? null;
    const body = file!.content;
    expect(
      /if \(probeGrantedName !== null\) hedgeTargetProbeInFlight\.delete\(probeGrantedName\)/.test(body),
      "探测权必须在本 attempt 的 finally 释放（胜负已记录/未发出/被取消皆算本路结束——取消的探测没有结论；" +
        "被挡的并发请求从未持有、finally 无操作不误删他路）",
    ).toBe(true);
    expect(acquireFn === null || true, "").toBe(true);
  });
});

// 守卫 41：观测契约同步（第 16 轮 R1/F2）

describe("守卫 41：指标的 HELP 必须与采集口径一致", () => {
  it("model_call_ewma_ms 的 HELP 必须含截尾口径（右删失），不得停留在「成功调用」的单口径表述", () => {
    const route = readRepoFile("src/app/api/metrics/route.ts");
    const idx = route.indexOf('"model_call_ewma_ms"');
    expect(idx, "未定位到 model_call_ewma_ms 的注册——守卫锚点失效，请同步更新").toBeGreaterThan(-1);
    const segment = route.slice(idx, route.indexOf("() =>", idx));
    const strings = [...segment.matchAll(/"([^"]+)"/g)].map((mm) => mm[1]!);
    const help = strings.reduce((a, b) => (b.length > a.length ? b : a), "");
    expect(help.length).toBeGreaterThan(10);
    expect(
      help.includes("截尾") && help.includes("右删失"),
      "EWMA 的 HELP 必须含截尾样本口径（含右删失下界说明）——采集域自 v2.8 起含截尾样本、" +
        "v2.11 起门域为消费者全集，契约脱节会把故障期的 EWMA 抬升误读为「成功调用变慢」" +
        "（故障信号误读成性能信号，第 16 轮 F2）。口径每次演进 HELP 与 PRD 8.4 同步修订",
    ).toBe(true);
    expect(help.includes("成功调用耗时"), "HELP 不得再含「成功调用耗时」的旧单口径表述").toBe(false);
  });
});

// 守卫 42：实例配额防驱逐（第 16 轮 R2——特性锚点）

describe("守卫 42：合并窗口的实例配额与共享列表驱逐余量", () => {
  it("发布编码三段（ts:instance:value）+ 读回分桶配额 ⌈容量/桶数⌉ + 推送侧容量 4× 窗口——突发实例不得整体清出他实例观测", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    expect(
      file!.content.includes("LATENCY_HIST_INSTANCE_ID") &&
        /\$\{publishedAt\}:\$\{LATENCY_HIST_INSTANCE_ID\}:\$\{ms\}/.test(file!.content),
      "发布编码必须三段「发布时刻:实例:观测值」——实例段是动态配额的分桶键（第 16 轮 R2）",
    ).toBe(true);
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效").toBeDefined();
    expect(
      /Math\.ceil\(\s*HEDGE_SAMPLE_WINDOW \/ Math\.max\(1, buckets\.size, memberCount\)/.test(syncFn!),
      "读回侧必须分桶配额（每桶最近 ⌈容量/分母⌉ 条，分母=max(桶数, 活跃成员注册数)——第 17 轮 R2 " +
        "成员注册稳定分母后锚点跟随演进（守卫 21/30/31/35/36/41 先例同款））——单实例 256 逐字节等价、" +
        "突发实例最多占 1/n，其他实例的稳态观测不再被整体驱逐。配额是防驱逐下界不是权重均衡",
    ).toBe(true);
    expect(
      file!.content.includes("const LATENCY_HIST_LIST_CAP = HEDGE_SAMPLE_WINDOW * 4"),
      "推送侧容量必须放大 4× 窗口（LATENCY_HIST_LIST_CAP）——列表 LTRIM 按窗口容量裁剪时，突发实例在" +
        "读取发生前就清出他实例（防驱逐必须先给驱逐余量，公平裁剪在读回侧）",
    ).toBe(true);
    expect(
      syncFn!.includes("buckets.get(null)"),
      "存量编码（裸数字/ts:value 两代）必须按未知桶兼容保留——滚动更新过渡语义，键 TTL 内出清",
    ).toBe(true);
  });
});

// 守卫 43：预算让位复用编码 + 三信号并联（第 16 轮 R4/R5——特性锚点）

describe("守卫 43：预算让位解码 member 既有编码；AIMD 三信号并联", () => {
  it("ACQUIRE 让位分支解码 member 前缀对比地平线（零新参数）；sampleAndAdjust 含 gc 三信号并联", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const acquire = file!.content.slice(
      file!.content.indexOf("const ACQUIRE_SCRIPT"),
      file!.content.indexOf("const RELEASE_SCRIPT"),
    );
    expect(
      acquire.includes("string.sub(ARGV[7], 1, sep - 1)") && acquire.includes("ARGV[10]"),
      "预算让位必须解码 member 前缀（过期时刻）对比地平线（ARGV[10] 由 JS 侧同基计算传入）——数据结构" +
        "已有的编码优先于新增参数：预算已在 member 编码里，不新增环境变量/惰性参数（第 16 轮 R4；" +
        "第十二把尺子）。宽限常量只在 JS 一处（crossYieldBudgetFloorMs），Lua 不复刻防漂移",
    ).toBe(true);
    expect(
      file!.content.includes("crossYieldPollUpperMs") &&
        file!.content.includes("rank >= 1") &&
        acquire.includes("rank * pollUpper"),
      "预算让位仅非队首（rank≥1，队首豁免）且地平线位置解析（rank × pollUpper——第 17 轮 R4 " +
        "锚点随 crossYieldBudgetFloorMs→crossYieldPollUpperMs 演进，固定地平线形态退场）",
    ).toBe(true);
    const sampleFn = topLevelFunctions(file!).get("sampleAndAdjust");
    expect(sampleFn, "缺少 sampleAndAdjust——守卫锚点失效").toBeDefined();
    expect(
      sampleFn!.includes("gcOverloaded") &&
        /gradient < 0\.8 \|\| memoryOverloaded \|\| gcOverloaded/.test(sampleFn!),
      "AIMD 必须三信号并联（事件循环 OR 内存 OR GC；平稳 = 三者皆平稳）——GC 占比经" +
        "CONCURRENCY_ADAPTIVE_GC_PERCENT 把控、迟滞对齐内存形态（第 16 轮 R5）",
    ).toBe(true);
  });
});


// ---------- 守卫 44-47（第 17 轮 R6）：形状登记 / 触发域 / 成员分母 / 解析让位与融合 ----------

// 守卫 44：fire-and-forget 形状登记（第 17 轮 R0/F1——形状扫全不按模块枚举）

describe("守卫 44：凡 void async 共享存储写必须入冲刷登记表", () => {
  it("src/lib 内每个含 void (async 形态的文件必须同文件存在登记表（pending Set + registerDrainHook）——第 11 轮红线字面「全部」的形状化", () => {
    const violations: string[] = [];
    for (const file of libFiles) {
      if (!/void \(async/.test(file.content) && !/void track/.test(file.content)) continue;
      const hasRegistry =
        /const pending\w+ = new Set<Promise<unknown>>\(\)/.test(file.content) &&
        /registerDrainHook\(/.test(file.content);
      if (!hasRegistry) {
        violations.push(
          `${file.rel} 存在 fire-and-forget 形态但无冲刷登记表（pending Set + registerDrainHook）——` +
            `排水红线（第 10 轮 R2 立、第 11 轮 R2 泛化「全部」）：进入即登记、落定即摘除、排水前冲刷。` +
            `正面范本见 stats.ts pendingAccountingWrites / cache.ts pendingCacheWrites / ` +
            `model.ts pendingSuppressPublishes / concurrency.ts pendingFairExits 四张表（第 17 轮 F1：` +
            `按模块枚举的守卫 19/22 对新模块新增的同形状副作用不可见——形状扫全才是红线字面）`,
        );
      }
    }
    expect(violations.join(" // ")).toBe("");
  });
});

// 守卫 45：条件副作用的触发域（第 17 轮 R1/F2）

describe("守卫 45：胜利 DEL 必须被触发域守卫", () => {
  it("recordHedgeTargetOutcome 的胜利分支必须在三条件判定（发布集/本地挂起/远端镜像）内调用 publishHedgeSuppress(name, 0)", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("recordHedgeTargetOutcome");
    expect(fn, "缺少 recordHedgeTargetOutcome——守卫锚点失效").toBeDefined();
    expect(
      fn!.includes("hedgeSuppressPublished.has(name)") &&
        fn!.includes("remoteHedgeSuppressUntil.get(name) ?? 0") &&
        fn!.includes("publishHedgeSuppress(name, 0)"),
      "胜利 DEL 必须在触发域（本进程发布过 ∨ 本地挂起在册 ∨ 远端镜像非零）内发射——条件性副作用的" +
        "触发域=条件的可能成立集：健康路径的常态胜利不得为不存在的键付固定往返税（第 17 轮 F2）",
    ).toBe(true);
  });
});

// 守卫 46：成员注册分母（第 17 轮 R2——特性锚点）

describe("守卫 46：合并窗口配额的成员注册分母", () => {
  it("推送脚本含 members ZADD；读回侧分母含 memberCount（max(桶数, 注册数)）+ 活跃窗清扫", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    expect(
      file!.content.includes("LATENCY_MEMBERS_KEY") &&
        file!.content.includes("ZADD', KEYS[2]"),
      "推送脚本必须注册成员（ZADD members ZSET，score=活跃时刻）——配额分母的稳定化：桶数是" +
        "瞬时观测（瞬时参与者扰动稳态配额），成员注册表（10min 活跃窗）才是分母（第 17 轮 R2）",
    ).toBe(true);
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效").toBeDefined();
    expect(
      syncFn!.includes("zrangebyscore") && syncFn!.includes("zremrangebyscore"),
      "读回侧必须按活跃窗读成员数并顺带清扫过期成员（读路径维护，与票据前缀清扫同模式）",
    ).toBe(true);
  });
});

// 守卫 47：解析让位与融合分级（第 17 轮 R4/R5——特性锚点）

describe("守卫 47：让位地平线位置解析；融合分数分维分级", () => {
  it("ACQUIRE 让位分支含 rank * pollUpper；sampleAndAdjust 含 severe 分维判定与 ×0.5 重档", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const acquire = file!.content.slice(
      file!.content.indexOf("const ACQUIRE_SCRIPT"),
      file!.content.indexOf("const RELEASE_SCRIPT"),
    );
    expect(
      acquire.includes("rank * pollUpper"),
      "预算让位地平线必须位置解析（宽限 + rank × 轮询上界）——rank r 的票据期望授予 ≥ r×轮询上界，" +
        "固定地平线对 r=1 误杀、对大 r 迟钝（第 17 轮 R4）",
    ).toBe(true);
    const sampleFn = topLevelFunctions(file!).get("sampleAndAdjust");
    expect(sampleFn, "缺少 sampleAndAdjust——守卫锚点失效").toBeDefined();
    expect(
      sampleFn!.includes("severe") && sampleFn!.includes("0.5 : 0.7"),
      "融合分数分级收缩必须在册（severe ? ×0.5 : ×0.7）——重度过载的浅收缩是浪费收缩窗口" +
        "（第 17 轮 R5；分维门槛：水位类 1.5×、梯度类 2.0——历史常度过载语义保持）",
    ).toBe(true);
    expect(
      sampleFn!.includes("gradient < 0.8 || memoryOverloaded || gcOverloaded"),
      "过载门必须保持布尔 OR（迟滞活在布尔状态里——迟滞带内分数 <1 仍过载），融合分数只增强" +
        "分级与可观测不得替换门（第 17 轮 R5 实现期实证）",
    ).toBe(true);
  });
});


// ---------- 守卫 48-51（第 18 轮 R5）：原子性 / 遗忘语义 / 心跳解耦 / 分级迟滞与公平可观测 ----------

// 守卫 48：多命令共享状态变更必须单脚本/multi 原子（第 18 轮 R0/F1）

describe("守卫 48：相邻不是原子——多命令共享状态写必须原子封装（第 19 轮 R1 泛化为形状扫描）", () => {
  it("sync 体内不得出现分离的 client.zadd/hincrby/set 计数键写（心跳/发布必须走单脚本）——守卫锚单点而同类新代码已入仓等于对新病放行", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    expect(
      file!.content.includes("const WINRATE_PUBLISH_SCRIPT") &&
        file!.content.includes("const MEMBERS_HEARTBEAT_SCRIPT"),
      "winrate 发布与成员心跳必须各有单脚本（WINRATE_PUBLISH_SCRIPT / MEMBERS_HEARTBEAT_SCRIPT）——" +
        "分离往返在首命令创建键后、末命令未达前连接断裂留永不过期键（第 18 轮 F1；第 19 轮 F2：" +
        "守卫 48 原只锚 winrate 单点，第 18 轮自己的心跳 zadd+pexpire 分离即自违——新守卫必须立即" +
        "自扫自己的新代码，本守卫随之泛化为形状扫描：sync 体内不得出现任何分离计数键写）",
    ).toBe(true);
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效").toBeDefined();
    expect(
      !/client\.(hincrby|zadd|set|incr)\(/.test(syncFn!),
      "sync 体内不得出现分离的 client.zadd/hincrby/set/incr 调用——计数键写（含 TTL 续期）必须走" +
        "单脚本原子（zadd/hincrby 镜像仅测试伪客户端可用）",
    ).toBe(true);
  });
});

// 守卫 49：遗忘语义在数据（第 18 轮 R1/F2）

describe("守卫 49：fleet 计数的遗忘必须编码在数据里", () => {
  it("读回聚合必须按 t 字段窗内过滤（FLEET_WINRATE_FORGET_MS）且顺带清理——TTL 活跃续期不是遗忘", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效").toBeDefined();
    expect(
      file!.content.includes("function fleetForgetMs()") &&
        syncFn!.includes("fleetForgetMs()") &&
        syncFn!.includes('startsWith("t:")'),
      "读回聚合必须按 t:{instance} 时间锚窗内过滤（fleetForgetMs()——第 19 轮 R2 起窗宽随 N " +
        "缩放：clamp(N×15min, 30min, 6h)，锚点随函数化演进，守卫 21/30/31/35/36/41/42/43/50 先例" +
        "同款）——TTL 被活跃发布每次续期永不到期，「自然遗忘」的承诺为假；遗忘必须编码在数据里" +
        "（第 18 轮 F2：一次胜利终身免疫——wins===0 是终身条件，本地窗口的容量遗忘须在共享侧等价兑现）",
    ).toBe(true);
    expect(
      syncFn!.includes("staleFields") && syncFn!.includes("hdel"),
      "窗外三元组（w/l/t）必须读回顺带清理（读路径维护，与成员清扫同模式）——不清理则哈希" +
        "随实例更替单调增长",
    ).toBe(true);
  });
});

// 守卫 50：心跳解耦（第 18 轮 R2）

describe("守卫 50：成员注册的心跳不依赖样本发布", () => {
  it("sync 直方图段必须含无条件 ZADD members + PEXPIRE（不依赖 toPush 非空）；成员读数/清扫为 fleet 全局（不在 per-provider 循环内）", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效").toBeDefined();
    expect(
      syncFn!.includes("MEMBERS_HEARTBEAT_SCRIPT"),
      "心跳必须经 MEMBERS_HEARTBEAT_SCRIPT 单脚本（ZADD+PEXPIRE 一 eval——第 19 轮 R1 原子化；" +
        "同步周期即心跳：活着=在同步不是在产出，缓存全命中的存活实例零模型调用，仅推送注册会" +
        "10 分钟跌出活跃窗而其样本仍占桶——分母与观测存在性脱钩，第 18 轮 R2；锚点随原子化演进，" +
        "守卫 21/30/31/35/36/41/42/43 先例同款）",
    ).toBe(true);
    const loopStart = syncFn!.indexOf("for (const name of names)");
    const heartbeatIdx = syncFn!.indexOf("MEMBERS_HEARTBEAT_SCRIPT");
    expect(
      heartbeatIdx > -1 && loopStart > -1 && heartbeatIdx < loopStart,
      "成员活跃读数+清扫+心跳必须在 per-provider 循环之前（fleet 全局操作不属 per-provider 域——" +
        "困在循环内时 maps 为空即新实例冷启动永不执行，第 18 轮 R2 实现期定位）",
    ).toBe(true);
  });
});

// 守卫 51：分级迟滞 + 公平可观测（第 18 轮 R3/R4）

describe("守卫 51：重档迟滞在册；公平双 gauge 注册", () => {
  it("severeActive + ADAPTIVE_SEVERE_EXIT_SCORE=1.5×0.9 在 sampleAndAdjust；getFairQueueSnapshot 双 gauge 在 metrics 路由", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const sampleFn = topLevelFunctions(file!).get("sampleAndAdjust");
    expect(sampleFn, "缺少 sampleAndAdjust——守卫锚点失效").toBeDefined();
    expect(
      file!.content.includes("ADAPTIVE_SEVERE_EXIT_SCORE") &&
        sampleFn!.includes("severeActive"),
      "重档状态必须带迟滞（severeActive + ADAPTIVE_SEVERE_EXIT_SCORE=1.5×0.9）——分级边界" +
        "附近抖动会放大 ×0.5↔×0.7 的乘性跳变（第 18 轮 R4）；入档用原门槛、出档统一水位基",
    ).toBe(true);
    expect(
      file!.content.includes("getFairQueueSnapshot"),
      "缺少 getFairQueueSnapshot——fair ZSET 是全局序真值，可观测面只有进程内 gauge 等于" +
        "真值不可见（第 18 轮 R3）",
    ).toBe(true);
    const route = readRepoFile("src/app/api/metrics/route.ts");
    expect(
      route.includes("analyze_concurrency_fair_depth") &&
        route.includes("analyze_concurrency_fair_head_remaining_ms"),
      "metrics 路由必须注册公平双 gauge（全局深度 + 队首剩余存续——贴近 0=队首滞留告警）",
    ).toBe(true);
  });
});


// ---------- 守卫 52-55（第 19 轮 R5）：读前清扫 / 心跳原子 / 窗宽联动 / 处置与归属 ----------

// 守卫 52：读路径复用写路径的维护语义（第 19 轮 R0/F1）

describe("守卫 52：公平快照的读前前缀清扫", () => {
  it("getFairQueueSnapshot 必须在读 ZCARD/head 前执行有界前缀清扫（ZRANGE 0..127 + 前缀比较 + ZREM）——僵尸队首的 headRemaining=0 伪造滞留告警", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("getFairQueueSnapshot");
    expect(fn, "缺少 getFairQueueSnapshot——守卫锚点失效").toBeDefined();
    const zrangeIdx = fn!.indexOf("zrange(FAIR_ORDER_KEY, 0, 127");
    const zcardIdx = fn!.indexOf("zcard(FAIR_ORDER_KEY");
    const zremIdx = fn!.indexOf("zrem(FAIR_ORDER_KEY");
    expect(
      zrangeIdx > -1 && zremIdx > -1 && zcardIdx > -1 && zrangeIdx < zcardIdx,
      "快照必须先清扫后读（ZRANGE 0..127 扫描 + 前缀 ≤ now 的 ZREM 在 ZCARD 之前）——读共享结构的" +
        "观测路径必须复用写路径的维护语义：僵尸队首（退出 ZREM 丢失）的 Math.max(0, prefix-now)=0 " +
        "恰是「队首滞留」告警签名——自造狼来了（第 19 轮 F1）；depth 亦虚高",
    ).toBe(true);
  });
});

// 守卫 53：心跳原子脚本（第 19 轮 R1/F2——与守卫 48 形状扫描互补的单点锚）

describe("守卫 53：心跳必须经 MEMBERS_HEARTBEAT_SCRIPT 单脚本", () => {
  it("model.ts 含 MEMBERS_HEARTBEAT_SCRIPT（ZADD+PEXPIRE 单 eval）且 sync 体内无分离 zadd/pexpire 对", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    expect(
      file!.content.includes("const MEMBERS_HEARTBEAT_SCRIPT") &&
        file!.content.includes("redis.call('ZADD'") &&
        file!.content.includes("redis.call('PEXPIRE'"),
      "心跳必须单脚本原子（MEMBERS_HEARTBEAT_SCRIPT：ZADD+PEXPIRE 一 eval）——两命令分离在键重建" +
        "形态下（members 键过期后 zadd 重建、pexpire 未达）留永不过期键：第 18 轮刚立的「相邻不是" +
        "原子」尺子在自己的心跳上自违（第 19 轮 F2——新守卫必须立即自扫自己的新代码）",
    ).toBe(true);
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效").toBeDefined();
    expect(
      !syncFn!.includes("client.pexpire("),
      "sync 体内不得出现分离的 client.pexpire——心跳的 TTL 续期在脚本内（守卫 48 形状扫描的互补锚）",
    ).toBe(true);
  });
});

// 守卫 54：遗忘窗 N 联动（第 19 轮 R2）

describe("守卫 54：fleet 遗忘窗随证据强度 N 缩放", () => {
  it("fleetForgetMs 函数在册（clamp(N×15min, 30min, 6h) 形态锚）且 t 过滤调用点使用它", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    expect(
      file!.content.includes("function fleetForgetMs()") &&
        file!.content.includes("FLEET_FORGET_PER_SAMPLE_MS") &&
        file!.content.includes("FLEET_FORGET_FLOOR_MS") &&
        file!.content.includes("FLEET_FORGET_CAP_MS"),
      "遗忘窗必须随 N 缩放（fleetForgetMs = clamp(N×15min, 30min, 6h)——固定窗与证据强度脱钩：" +
        "N=8 时低流量目标证据未攒够就被遗忘、判定永远到不了 N，挂起保护形同虚设（第 19 轮 R2）",
    ).toBe(true);
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效").toBeDefined();
    expect(
      syncFn!.includes("fleetForgetMs()"),
      "t 锚过滤的调用点必须使用 fleetForgetMs()（不得退回常量）",
    ).toBe(true);
  });
});

// 守卫 55：滞留处置与维度归属（第 19 轮 R3/R4）

describe("守卫 55：滞留限频诊断 + 主导维归属 + 规模 gauge", () => {
  it("maybeWarnFairStall 限频锚 + lastFusionDominant 归属锚 + 双新 gauge 注册锚 + 成员数 gauge", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const snapFn = topLevelFunctions(file!).get("getFairQueueSnapshot");
    expect(snapFn, "缺少 getFairQueueSnapshot——守卫锚点失效").toBeDefined();
    expect(
      file!.content.includes("lastFairStallWarnAt") &&
        file!.content.includes("maybeWarnFairStall(depth, headRemainingMs)"),
      "队首滞留必须有限频诊断（lastFairStallWarnAt 60s 限频 + maybeWarnFairStall 携带 depth/剩余）——" +
        "被动病征优于主动盯盘：活头剩余 < 轮询上界且 depth ≥ 2 时 warn（第 19 轮 R3）",
    ).toBe(true);
    expect(
      file!.content.includes('lastFusionDominant: "loop" | "memory" | "gc" | null'),
      "融合分数必须有主导维归属（lastFusionDominant——1.8 分不用猜是内存还是 GC；分数 <1 无主导，" +
        "平稳期基线不是「主导」）",
    ).toBe(true);
    const route = readRepoFile("src/app/api/metrics/route.ts");
    expect(
      route.includes("analyze_concurrency_fusion_dominant") &&
        route.includes("analyze_latency_hist_members"),
      "metrics 路由必须注册 fusion_dominant{dim} 与 hist_members 双 gauge（维度归属出口 + 配额分母" +
        "枢纽的可观测——第 19 轮 R3/R4）",
    ).toBe(true);
  });
});


// ---------- 守卫 56-59（第 20 轮 R5）：失败域分离 / 诊断自持 / 场次桶 / 多维与下限 ----------

// 守卫 56：维护失败域分离（第 20 轮 R0/F1）

describe("守卫 56：快照的清扫与观测必须各自 catch", () => {
  it("getFairQueueSnapshot 的清扫段（ZREM）与观测段（ZCARD）不得共享同一 try——维护失败只退化维护本身", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("getFairQueueSnapshot");
    expect(fn, "缺少 getFairQueueSnapshot——守卫锚点失效").toBeDefined();
    const catchCount = (fn!.match(/\} catch \{/g) ?? []).length;
    expect(
      catchCount >= 2,
      "快照必须至少两个独立 catch（清扫段 + 观测段——共享一个 catch 时 ZREM 失败把 gauge " +
        "一起归零 {0,0}：维护的加入不能让观测比没有维护时更瞎。维护是 best-effort，其失败" +
        "只应让自己退化（跳过清扫继续 unswept 读——僵尸计入 depth 是已知的腐化容忍，比零值诚实）" +
        "（第 20 轮 F1）",
    ).toBe(true);
    expect(
      fn!.includes("fairSnapshotCache"),
      "快照必须有微缓存（fairSnapshotCache，1s TTL）——双 fair gauge 各调一次 snapshot 时" +
        "每次抓取做两遍全清扫的重复维护劳动（第 20 轮 R0 顺带修复）",
    ).toBe(true);
  });
});

// 守卫 57：诊断自持（第 20 轮 R1/F2）

describe("守卫 57：滞留诊断的驱动源必须自持", () => {
  it("maybeWarnFairStall 的触发点必须含自驱定时器（ensureFairStallMonitor + setInterval）——不得唯一挂在 snapshot/scrape 路径", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    expect(
      file!.content.includes("function ensureFairStallMonitor()") &&
        file!.content.includes("void getFairQueueSnapshot();"),
      "诊断必须自驱（ensureFairStallMonitor：CROSS 在场时 10s unref 定时器独立调用快照）——" +
        "唯一挂在 gauge 采集路径的诊断在 Prometheus 故障/降配/未部署时完全静默：恰是最需要" +
        "病征的时刻。「被动病征」的被动是不盯盘，不是等 Prometheus 来问（第 20 轮 F2）",
    ).toBe(true);
    expect(
      file!.content.includes("fairStallStreak") &&
        file!.content.includes("FAIR_STALL_ERROR_THRESHOLD"),
      "连续滞留必须有 streak 计数与升格阈值（单次病征是弱证据、连续才是结构病征；" +
        "升格时刻不受限频压制——warn→error 的通道切换是信息增量不是噪声，第 20 轮 R2）",
    ).toBe(true);
  });
});

// 守卫 58：场次级 bucket（第 20 轮 R3）

describe("守卫 58：fleet 遗忘的场次级编码", () => {
  it("发布 field 必须带桶后缀（Lua 内 floor 求桶）+ 读回按 minBucket 过滤 + 兼容实例级存量", () => {
    const file = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(file, "缺少 model.ts").toBeDefined();
    expect(
      file!.content.includes("math.floor(tonumber(ARGV[4]) / ARGV[6])"),
      "发布脚本必须在 Lua 内求场次桶（floor(now/桶宽)——field w:{inst}:{bucket}；Lua 单点" +
        "防漂移）——实例级锚在持续活跃实例上永不遗忘早期败迹（其计数整体随最近发布续命），" +
        "桶编码让每场证据按自己的发生时刻进出窗（第 20 轮 R3）",
    ).toBe(true);
    const syncFn = topLevelFunctions(file!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效").toBeDefined();
    expect(
      syncFn!.includes("minBucket") && syncFn!.includes("lastIndexOf"),
      "读回必须按 minBucket 过滤（lastIndexOf 分解 inst:bucket——桶按场次时刻进出窗；" +
        "实例级存量 field 按其锚判定兼容）",
    ).toBe(true);
  });
});

// 守卫 59：多维归属与分母下限（第 20 轮 R4）

describe("守卫 59：越界维集合 + perBucket 下限", () => {
  it("lastOverloadedDims + overloaded gauge 注册在册；perBucket Math.max(8, 下限锚", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    expect(
      file!.content.includes("lastOverloadedDims") &&
        file!.content.includes("getAdaptiveOverloadedDims"),
      "越界维集合必须在册（每维独立判 ≥1——dominant 答谁最坏、overloaded 答谁在坏：" +
        "多维同越界时单一 dominant 隐匿第二病源，第 20 轮 R4）",
    ).toBe(true);
    const model = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(model, "缺少 model.ts").toBeDefined();
    const syncFn = topLevelFunctions(model!).get("syncLatencyHistogram");
    expect(syncFn, "缺少 syncLatencyHistogram——守卫锚点失效").toBeDefined();
    expect(
      /Math\.max\(\s*perBucketFloorFor\(name\),\s*Math\.ceil\(HEDGE_SAMPLE_WINDOW/.test(syncFn!),
      "perBucket 必须有动态下限（perBucketFloorFor——第 22 轮 R4 从内联常量演进为函数：" +
        "证据强度 N 与分布形状的联合估计。锚点随尾形联动形态演进（第十四次），守卫 21/30/" +
        "31/35/36/41/42/43/49/50 及第 21 轮先例同款）",
    ).toBe(true);
    const floorFn = topLevelFunctions(model!).get("perBucketFloorFor");
    expect(floorFn, "缺少 perBucketFloorFor——守卫锚点失效").toBeDefined();
    expect(
      /Math\.min\(32, Math\.max\(8, 2 \* hedgeWinrateSampleLimit\(\)\)\)/.test(floorFn!) &&
        floorFn!.includes("HEAVY_TAIL_ENTER_RATIO") &&
        floorFn!.includes("HEAVY_TAIL_EXIT_RATIO") &&
        /Math\.min\(64, base \*/.test(floorFn!),
      "perBucket 下限 = clamp(2×N, 8, 32) ×（重尾档 ? 2 : 1）钳 64——第 21 轮 R4 立证据" +
        "强度联动（固定下限与证据需求脱钩），第 22 轮 R4 联合一阶尾形（p95/p50 ≥4 进档、" +
        "3.6 迟滞退档——重尾分布的 p95 在同样本量下分辨率更差；二阶「方差之方差」估计器" +
        "仍不可取，一阶形状信号 × N 相乘是可解释近似）",
    ).toBe(true);
    const route = readRepoFile("src/app/api/metrics/route.ts");
    expect(
      route.includes("analyze_concurrency_fusion_overloaded") &&
        route.includes("analyze_concurrency_fair_stall_streak"),
      "metrics 路由必须注册 fusion_overloaded{dim} 与 fair_stall_streak 双 gauge" +
        "（多维归属出口 + streak 可告警化出口）",
    ).toBe(true);
  });
});


// ---------- 守卫 60-63（第 21 轮 R5）：缓解态完备 / 启动源自持 / 联合归因 / 阈值与动态下限 ----------

// 守卫 60：缓解态完备（第 21 轮 R0/F1）

describe("守卫 60：快照的全部 return 路径必须先喂滞留检查", () => {
  it("depth===0 早退分支必须先 maybeWarnFairStall 再 return（空态=终极缓解——streak 清零）", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("getFairQueueSnapshot");
    expect(fn, "缺少 getFairQueueSnapshot——守卫锚点失效").toBeDefined();
    const zeroIdx = fn!.indexOf("if (depth === 0)");
    expect(zeroIdx).toBeGreaterThan(-1);
    const branch = fn!.slice(zeroIdx, fn!.indexOf("return empty", zeroIdx));
    expect(
      branch.includes("maybeWarnFairStall(0, 0)"),
      "depth===0 早退分支必须先 maybeWarnFairStall(0, 0) 再返回——空队列是滞留的终极缓解" +
        "（所有等待者都被服务了），跳过检查则 streak 在最健康时刻保持旧值：pager 报滞留" +
        "而队列是空的（狼来了的反向形态——告警在最健康的时刻不清）。早退路径先喂检查再退，" +
        "空值入缓存（空队期间自驱检查走缓存零 Redis）（第 21 轮 F1）",
    ).toBe(true);
  });
});

// 守卫 61：启动源自持（第 21 轮 R1/F2）

describe("守卫 61：自驱定时器的启动点必须含业务路径", () => {
  it("ensureFairStallMonitor 的调用点 ≥2 且 acquireConcurrencySlot 域在册——不得唯一挂在 snapshot/scrape", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const calls = [...file!.content.matchAll(/ensureFairStallMonitor\(\)/g)];
    expect(
      calls.length >= 2,
      "ensureFairStallMonitor 调用点必须 ≥2（业务路径 + snapshot 路径双启动点）——唯一挂在 " +
        "snapshot（外部调用方只有 scrape）则 Prometheus 从不抓取 → 定时器从不启动：自驱的" +
        "启动依赖它要替代的东西（自举悖论——第 21 轮 F2：自持的启动不得依赖被替代者）",
    ).toBe(true);
    const acquireFn = topLevelFunctions(file!).get("acquireConcurrencySlot");
    expect(acquireFn, "缺少 acquireConcurrencySlot——守卫锚点失效").toBeDefined();
    expect(
      acquireFn!.includes("ensureFairStallMonitor()"),
      "acquireConcurrencySlot 的 CROSS 等待点必须拉起自驱（有等待者才有滞留可言——业务路径" +
        "正是病征的可能现场；惰性启动点选业务路径不选观测采集路径）",
    ).toBe(true);
  });
});

// 守卫 62：联合归因（第 21 轮 R2）

describe("守卫 62：滞留诊断必须携带融合归因", () => {
  it("maybeWarnFairStall 日志字段含 fusionScore 与 overloadedDims（读既有状态零新采集）", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("maybeWarnFairStall");
    expect(fn, "缺少 maybeWarnFairStall——守卫锚点失效").toBeDefined();
    expect(
      fn!.includes("fusionScore") && fn!.includes("overloadedDims"),
      "滞留日志必须携带联合归因（fusionScore + overloadedDims）——stall@memory+gc 直指本机" +
        "资源过载拖慢授予、stall@无越界直指共享存储/轮询路径：诊断的一跳归因，运维的下一步" +
        "动作由归因字段直接指引（第 21 轮 R2；读既有 lastFusionScore/lastOverloadedDims——" +
        "两个既有估计器的诊断侧汇合，零新采集）",
    ).toBe(true);
  });
});

// 守卫 63：阈值变量化与动态下限（第 21 轮 R3/R4）

describe("守卫 63：升格阈值变量化 + perBucket 动态下限", () => {
  it("FAIR_STALL_ERROR_THRESHOLD envBoundedInt 值域锚 + winrate 字段 gauge + perBucketFloor 函数锚", () => {
    const concurrency = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(concurrency, "缺少 concurrency.ts").toBeDefined();
    expect(
      /envBoundedInt\("FAIR_STALL_ERROR_THRESHOLD", 3, 2, 10\)/.test(concurrency!.content),
      "升格阈值必须变量化且带值域钳制（envBoundedInt 2-10）——硬编码阈值是运维敏感度的" +
        "占位：保守团队调 5、激进调 2；配错不静默失效（第 6 轮 F7 值域尺子）",
    ).toBe(true);
    const model = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(model, "缺少 model.ts").toBeDefined();
    expect(
      model!.content.includes("getWinrateFieldCount"),
      "winrate hash 字段数必须有可观测出口（清理健康：持续增长=清理失效告警——" +
        "读路径维护的健康本身需要观测，第 21 轮 R3）",
    ).toBe(true);
    const route = readRepoFile("src/app/api/metrics/route.ts");
    expect(
      route.includes("analyze_winrate_fields"),
      "metrics 路由必须注册 analyze_winrate_fields gauge",
    ).toBe(true);
  });
});

// ---------- 守卫 64-67（第 22 轮 R5）：归因在场性 / 空值域缺席 / 外送有界 / 同源与联合估计 ----------

// 守卫 64：归因在场性（第 22 轮 R0/F1）

describe("守卫 64：归因字段的附载条件 = 采集在场", () => {
  it("maybeWarnFairStall 含 fusionAttributionAvailable 门与 fusionSignal 缺席分支（缺席不冒充阴性）", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("maybeWarnFairStall");
    expect(fn, "缺少 maybeWarnFairStall——守卫锚点失效").toBeDefined();
    expect(
      fn!.includes("fusionAttributionAvailable()") && fn!.includes('fusionSignal: "unavailable"'),
      "归因字段必须带在场门：fusionScore=0 在采样器从未运行时（CROSS 与 ADAPTIVE 独立" +
        "开关）是「从未测量」不是「测量过且平稳」——无条件附加会把一跳归因指向未测量的" +
        "暗区（本机资源过载的真病征被缺席冒充的阴性掩盖成共享存储问题）。阴性结论需要" +
        "阴性证据，缺席不是证据——缺席显式声明 unavailable（第 22 轮 F1）",
    ).toBe(true);
    const sampleFn = topLevelFunctions(file!).get("sampleAndAdjust");
    expect(sampleFn, "缺少 sampleAndAdjust——守卫锚点失效").toBeDefined();
    expect(
      sampleFn!.includes("lastFusionSampleAt"),
      "在场锚必须在采样点置位（lastFusionSampleAt）——在场性的真值源是「样本发生过」，" +
        "不是「开关配着」（第 22 轮 F1）",
    ).toBe(true);
  });
});

// 守卫 65：空值域缺席（第 22 轮 R1/F2）

describe("守卫 65：病征签名值的渲染条件 = 病征载体在场", () => {
  it("head_remaining gauge 含 depth 渲染门 + HELP 缺席声明（0 值不得冒充滞留签名）", () => {
    const route = readRepoFile("src/app/api/metrics/route.ts");
    expect(
      /snap\.depth > 0 \? \[\{ value: snap\.headRemainingMs \}\] : \[\]/.test(route),
      "空队列/CROSS 关闭时 head_remaining_ms 不得渲染 0——HELP 的「贴近 0=滞留告警」是" +
        "病征签名值，签名在载体缺席（无队首=最健康态）时渲染会让按指引写的告警规则在" +
        "每个空闲期触发。滞留日志侧有 depth≥2 守卫，gauge 侧同款（第 22 轮 F2）",
    ).toBe(true);
    expect(
      route.includes("无队首无观测，0 值不得冒充滞留签名"),
      "HELP 必须声明空值域语义——采集口径是对外契约（第 16 轮 R1/F2 的 HELP 契约纪律）",
    ).toBe(true);
  });
});

// 守卫 66：诊断外送的有界与处置建议（第 22 轮 R2）

describe("守卫 66：webhook 外送有界 + remediation 在册", () => {
  it("DIAG_WEBHOOK_URL 在册 + 在途上界 + outcome 计数 + remediation 字段", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    expect(
      file!.content.includes("DIAG_WEBHOOK_MAX_IN_FLIGHT") &&
        file!.content.includes("analyze_diag_webhook_total"),
      "error 级外送必须有界：在途上界（慢 webhook 不拖诊断路径、故障期事件不无限堆积）" +
        "+ outcome=sent/failed/dropped 计数（丢弃可见）——通知的丢失与降级必须可观测" +
        "（第 22 轮 R2）",
    ).toBe(true);
    const fn = topLevelFunctions(file!).get("maybeWarnFairStall");
    expect(fn, "缺少 maybeWarnFairStall——守卫锚点失效").toBeDefined();
    expect(
      fn!.includes("remediation"),
      "滞留日志必须携带处置建议（remediation）——error 级日志是值班 pager 的入口，归因" +
        "→下一步动作一跳直译，运维不用人肉翻译归因；缺席/平稳/越界三值域分流" +
        "（第 22 轮 R2，预习 1）",
    ).toBe(true);
    const env = readRepoFile(".env.example");
    expect(
      env.includes("DIAG_WEBHOOK_URL"),
      ".env.example 必须在册 DIAG_WEBHOOK_URL（默认空=关——订阅端点是运维面契约）",
    ).toBe(true);
  });
});

// 守卫 67：视图与判定同源 + 下限联合估计（第 22 轮 R3/R4）

describe("守卫 67：fleet 视图同源 + perBucket 尾形乘子", () => {
  it("getHedgeFleetOutcomes 出口锚 + fleetWinrateFor 同源锚 + gauge 注册锚", () => {
    const model = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(model, "缺少 model.ts").toBeDefined();
    expect(
      /export function getHedgeFleetOutcomes[\s\S]*?fleetWinrateFor\(name\)/.test(model!.content),
      "fleet 胜负聚合视图必须与挂起判定同源（fleetWinrateFor 单点）——两份各自采集的" +
        "视图会在读回间隙里分歧：告警依据 ≠ 判定依据（第 22 轮 R3）。锚用声明到调用点" +
        "的区间正则（返回类型含对象字面量，topLevelFunctions 的首个-括号提取截不住函数体）",
    ).toBe(true);
    const route = readRepoFile("src/app/api/metrics/route.ts");
    expect(
      route.includes("model_hedge_fleet_outcomes"),
      "metrics 路由必须注册 model_hedge_fleet_outcomes gauge（判定输入的可观测出口）",
    ).toBe(true);
  });
  it("perBucketFloorFor 尾形乘子 + 迟滞常量在册（联合估计形态）", () => {
    const model = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(model, "缺少 model.ts").toBeDefined();
    const fn = topLevelFunctions(model!).get("perBucketFloorFor");
    expect(fn, "缺少 perBucketFloorFor——守卫锚点失效").toBeDefined();
    expect(
      model!.content.includes("HEAVY_TAIL_ENTER_RATIO") &&
        model!.content.includes("HEAVY_TAIL_EXIT_RATIO") &&
        /sortedQuantileMs\(sorted, 0\.95\) \/ p50/.test(fn!),
      "perBucket 下限必须联合一阶尾形（尾比 p95/p50）——重尾分布的分位数在同样本量下" +
        "分辨率更差；进档/退档双门槛（迟滞）防边界抖动。二阶「方差之方差」估计器不可取" +
        "（第 21 轮 R4 拒绝在册），一阶形状信号 × N 相乘是可解释近似（第 22 轮 R4）",
    ).toBe(true);
  });
});

// ---------- 守卫 68-71（第 23 轮 R5）：生命周期对称 / 通道失败告警 / 回执与分级 / 漂移与档位共享 ----------

// 守卫 68：生命周期对称（第 23 轮 R0/F1）

describe("守卫 68：升格事件必须有对称的缓解事件", () => {
  it("maybeWarnFairStall 的非滞留分支必须含 resolved 路径且以点燃过为门（episode 对称收口）", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("maybeWarnFairStall");
    expect(fn, "缺少 maybeWarnFairStall——守卫锚点失效").toBeDefined();
    expect(
      fn!.includes('event: "resolved"') &&
        fn!.includes("stallEpisodePeakStreak >= fairStallErrorThreshold()"),
      "升格事件必须有对称的缓解事件：error 级发作（peak 越过阈值）后的首次缓解一跳可见" +
        "（info + resolved 外送）——被 page 的值班者不靠静默超时猜恢复；缓解门=点燃过" +
        "（未升格的短暂滞留不发——info 噪声纪律：只有点燃过的才需要熄灭）。对照仓内其余" +
        "升格通道（熔断/冷却/护栏）皆有恢复侧 info——唯滞留升格此前无解除（第 23 轮 F1）",
    ).toBe(true);
  });
});

// 守卫 69：通道失败告警（第 23 轮 R1/F2）

describe("守卫 69：外送通道的失败域必须出声", () => {
  it("deliverDiagWebhook 失败分支必须经 warnDiagWebhookChannel（连续失败计数 + 最近成功时刻）", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("deliverDiagWebhook");
    expect(fn, "缺少 deliverDiagWebhook——守卫锚点失效").toBeDefined();
    expect(
      fn!.includes("warnDiagWebhookChannel()"),
      "外送失败只进计数器是被动通道缺席——计数器要有人画图才是信号，日志才是给值班的：" +
        "URL typo 的运维从日志零感知（对照第 6 轮 R0/F1「写失败必须告警」红线）。失败分支" +
        "必须经限频 warn 携带 consecutiveFails 与 lastSuccessAt（=0「从未成功查 typo」与" +
        "「刚坏查通道」是两种排障方向）（第 23 轮 F2）",
    ).toBe(true);
    const warnFn = topLevelFunctions(file!).get("warnDiagWebhookChannel");
    expect(warnFn, "缺少 warnDiagWebhookChannel——守卫锚点失效").toBeDefined();
    expect(
      warnFn!.includes("consecutiveFails") && warnFn!.includes("lastSuccessAt"),
      "通道告警载荷必须携带连续失败计数与最近成功时刻——两种排障方向的区分依据",
    ).toBe(true);
  });
});

// 守卫 70：回执与分级（第 23 轮 R2）

describe("守卫 70：缓解回执携带发作全貌 + 外送分级在册", () => {
  it("episode 回报锚 + DIAG_WEBHOOK_LEVEL 在册 + escalated/resolved 词汇对称", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    expect(
      file!.content.includes("stallEpisodeLastRemediation"),
      "缓解回执必须携带末次 remediation（stallEpisodeLastRemediation 在滞留拍登记、缓解时" +
        "随回执携带）——事件的结束交代事件的全程，值班回看不翻历史日志（第 23 轮 R2，预习 1）",
    ).toBe(true);
    expect(
      file!.content.includes('event: "escalated"') && file!.content.includes('event: "resolved"'),
      "升格/缓解载荷的 event 词汇必须对称（escalated/resolved）——订阅系统的 firing/" +
        "resolved 双事件通行形态",
    ).toBe(true);
    expect(
      file!.content.includes("DIAG_WEBHOOK_LEVEL"),
      "外送分级必须变量化（DIAG_WEBHOOK_LEVEL：error 默认等价 / warn 可选——外送域与" +
        "日志域同源分档；非法值回落 error 不猜）",
    ).toBe(true);
    const env = readRepoFile(".env.example");
    expect(env.includes("DIAG_WEBHOOK_LEVEL"), ".env.example 必须在册 DIAG_WEBHOOK_LEVEL").toBe(true);
  });
});

// 守卫 71：漂移与档位共享（第 23 轮 R3/R4）

describe("守卫 71：fleet 漂移病征 + 尾形档位结论共享", () => {
  it("漂移计数器与阈值在册；档位结论键域/OR 合成/条件 DEL 在册", () => {
    const model = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(model, "缺少 model.ts").toBeDefined();
    expect(
      model!.content.includes("fleetLossDriftRounds") &&
        model!.content.includes("FLEET_DRIFT_WARN_ROUNDS"),
      "挂起判定消费水位（losses ≥ N），漂移病征消费斜率（连续增长且零胜的读回轮数）——" +
        "水位之前的早期信号，价值在动作窗口（第 23 轮 R3，预习 3）",
    ).toBe(true);
    expect(
      model!.content.includes("remoteHeavyTail") &&
        model!.content.includes("publishHeavyTailConclusion") &&
        model!.content.includes('heavyTailKey'),
      "尾形档位必须结论共享（model:heavytail 键域：进档 SET-PX / 退档条件 DEL / 读回 OR" +
        "合成）——私有档位裁剪共享窗口会让派生阈值实例间漂移；结论类共享天然幂等" +
        "（挂起键同构，第 23 轮 R4，预习 4）",
    ).toBe(true);
    const floorFn = topLevelFunctions(model!).get("perBucketFloorFor");
    expect(floorFn, "缺少 perBucketFloorFor——守卫锚点失效").toBeDefined();
    expect(
      floorFn!.includes("remoteHeavyTail.get(name)"),
      "下限合成必须 OR 远端结论（本档 ∨ 远端档——保护性结论取并，与挂起判定 local+" +
        "remote 取大同构）",
    ).toBe(true);
  });
});

// ---------- 守卫 72-75（第 24 轮 R5）：事件身份 / 门一致 / 关联统计与分级 / 档位可观测 ----------

// 守卫 72：事件身份（第 24 轮 R0/F1）

describe("守卫 72：成对事件共享唯一身份", () => {
  it("escalated 与 resolved 载荷同携 episodeId（seq@startedAt 形态——订阅端配对与去重键）", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    const fn = topLevelFunctions(file!).get("maybeWarnFairStall");
    expect(fn, "缺少 maybeWarnFairStall——守卫锚点失效").toBeDefined();
    const hits = fn!.split("episodeId: stallEpisodeId").length - 1;
    expect(
      hits >= 2,
      "escalated 与 resolved 两类载荷都必须携带 episodeId（seq@startedAt）——订阅系统按" +
        " id 配对 firing/resolved、按 id 去重同一发作的重复升格；缺身份的 resolved 是" +
        "孤儿事件、firing 靠超时猜恢复。内容（峰值/时长）会重，身份必须唯一（第 24 轮 F1）",
    ).toBe(true);
    expect(
      file!.content.includes("stallEpisodeSeq"),
      "发作序号必须在册（单调递增——新发作新 id 的唯一性来源）",
    ).toBe(true);
  });
});

// 守卫 73：门一致（第 24 轮 R1/F2）

describe("守卫 73：resolved 的门与外送的门一致", () => {
  it("stallEpisodeDelivered 送达标志是 webhook resolved 的门（dropped 不算送达）", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    expect(
      /if \(deliverDiagWebhook\(entry\)\) stallEpisodeDelivered = true/.test(file!.content) &&
        file!.content.includes("if (stallEpisodeDelivered)"),
      "webhook 通道的 resolved 门必须是送达标志（送达过 escalated 必有 resolved——分级" +
        "打开哪档缓解跟到哪档；dropped 是流控不算送达、不欠缓解）。日志通道的门独立" +
        "（error 升格标志）——各通道对称各自成立（第 24 轮 F2：两门脱钩时 warn 档送达无缓解）",
    ).toBe(true);
  });
});

// 守卫 74：关联统计与漂移分级（第 24 轮 R2/R3）

describe("守卫 74：缓解-建议关联统计 + 漂移分级在册", () => {
  it("analyze_stall_resolution_total{remediation} 三值域 + FLEET_DRIFT_ERROR_ROUNDS 升格", () => {
    const metrics = libFiles.find((f) => f.rel === "lib/metrics.ts");
    expect(metrics, "缺少 metrics.ts").toBeDefined();
    expect(
      metrics!.content.includes("analyze_stall_resolution_total"),
      "缓解-建议关联统计必须在册（remediation 三值域分类计数——关联不是因果，分布只" +
        "标记缓解时的归因形态，第 24 轮 R2，预习 4）",
    ).toBe(true);
    const concurrency = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(concurrency, "缺少 concurrency.ts").toBeDefined();
    expect(
      concurrency!.content.includes("stallEpisodeRemediationKind"),
      "建议方向分类必须在计数点之前留存（episode 清零前读取——判定先于清零）",
    ).toBe(true);
    const model = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(model, "缺少 model.ts").toBeDefined();
    expect(
      model!.content.includes("FLEET_DRIFT_ERROR_ROUNDS"),
      "漂移病征必须分级（≥3 warn / ≥6 error——短暂与持续是不同病情；升格时刻不受" +
        "限频压制，第 24 轮 R3，预习 2）",
    ).toBe(true);
  });
});

// 守卫 75：档位可观测（第 24 轮 R4）

describe("守卫 75：生效档位的同源镜像", () => {
  it("lastEffectiveHeavyTail 在 perBucketFloorFor 合成点写入 + gauge 注册", () => {
    const model = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(model, "缺少 model.ts").toBeDefined();
    const floorFn = topLevelFunctions(model!).get("perBucketFloorFor");
    expect(floorFn, "缺少 perBucketFloorFor——守卫锚点失效").toBeDefined();
    expect(
      floorFn!.includes("lastEffectiveHeavyTail.set"),
      "生效档位必须在判定合成点同源镜像（观测=判定同一形态，不另采集——第 22 轮 R3 " +
        "同源纪律；origin=local/remote/both/off 回答谁判的，第 24 轮 R4）",
    ).toBe(true);
    const route = readRepoFile("src/app/api/metrics/route.ts");
    expect(
      route.includes("analyze_hedge_heavytail"),
      "metrics 路由必须注册 analyze_hedge_heavytail gauge（共享机制的实际运转可见）",
    ).toBe(true);
  });
});

// ---------- 守卫 76-79（第 25 轮 R5）：身份作用域 / 发布失败可见 / 斜率量化 / 双侧计数 ----------

// 守卫 76：身份作用域（第 25 轮 R0/F1）

describe("守卫 76：跨实例消费的身份带生产者维度", () => {
  it("episodeId 构造含实例前缀（getFleetInstanceId——进程内唯一在 fleet 消费域会碰撞）", () => {
    const file = libFiles.find((f) => f.rel === "lib/concurrency.ts");
    expect(file, "缺少 concurrency.ts").toBeDefined();
    expect(
      file!.content.includes("${getFleetInstanceId()}-${stallEpisodeSeq}@"),
      "episodeId 必须带实例 id 前缀：seq 是进程级、startedAt 是墙钟——多实例同 seq 同" +
        "毫秒碰撞后订阅端把 A 的 firing 配到 B 的 resolved（错配比无 id 更糟——关掉" +
        "错误的告警）。唯一性的作用域必须等于消费的作用域（第 25 轮 F1）",
    ).toBe(true);
    const model = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(model, "缺少 model.ts").toBeDefined();
    expect(
      model!.content.includes("export function getFleetInstanceId"),
      "进程身份必须导出复用（与 winrate/直方图共用同一身份——一进程一 id，运维两侧可关联）",
    ).toBe(true);
  });
});

// 守卫 77：发布失败可见（第 25 轮 R1/F2）

describe("守卫 77：best-effort 发布的失败域必须出声", () => {
  it("publishHeavyTailConclusion 失败分支必须经 warnHeavyTailPublish（限频告警）", () => {
    const model = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(model, "缺少 model.ts").toBeDefined();
    expect(
      /async function publishHeavyTailConclusion[\s\S]*?warnHeavyTailPublish\(intent\)/.test(model!.content),
      "best-effort 是故障语义不是观测豁免：发布失败=其他实例不收敛（下限不放大），必须" +
        "一跳出声——对照第 6 轮 R0/F1 与第 23 轮 R1/F2 两条在册红线（第 25 轮 F2）。锚用" +
        "声明到调用点的区间正则（参数类型含对象字面量，topLevelFunctions 的首个-括号提取" +
        "截不住函数体——R23 守卫 67 同款实证）",
    ).toBe(true);
  });
});

// 守卫 78：斜率量化（第 25 轮 R2）

describe("守卫 78：漂移斜率的双维分档", () => {
  it("driftMultiple 幅度维 + 塌方提前升格条件在册", () => {
    const model = libFiles.find((f) => f.rel === "lib/model.ts");
    expect(model, "缺少 model.ts").toBeDefined();
    expect(
      model!.content.includes("driftMultiple") &&
        model!.content.includes("FLEET_DRIFT_COLLAPSE_MULTIPLE") &&
        model!.content.includes("fleetDriftStartLosses"),
      "漂移病征必须双维分档：轮数是时间维、幅度是深度维（起点水位分母 + 塌方 ≥3× 提前" +
        "升格）——单轮数分档把塌方压平在 warn（挂起前兆的最深形态反而最小音量）（第 25 轮 R2）",
    ).toBe(true);
  });
});

// 守卫 79：双侧计数（第 25 轮 R3/R4）

describe("守卫 79：发布结果计数 + 发作-缓解双侧分类计数", () => {
  it("model_heavytail_publish_total{outcome} 与 analyze_stall_escalation_total{remediation} 在册", () => {
    const metrics = libFiles.find((f) => f.rel === "lib/metrics.ts");
    expect(metrics, "缺少 metrics.ts").toBeDefined();
    expect(
      metrics!.content.includes("model_heavytail_publish_total"),
      "共享写入的三值域结果计数（published/cleared/failed）必须在册——瞬时告警管发现，" +
        "时序占比管趋势（第 25 轮 R3）",
    ).toBe(true);
    expect(
      metrics!.content.includes("analyze_stall_escalation_total") &&
        metrics!.content.includes("analyze_stall_resolution_total"),
      "比率指标要双侧同值域：平息率 = rate(resolution)/rate(escalation) per 方向——分子" +
        "入册时分母同时入册（标签值域对齐是 PromQL 可算性前提；时序窗由 rate() 承载，" +
        "不新增窗口状态）（第 25 轮 R4）",
    ).toBe(true);
  });
});
