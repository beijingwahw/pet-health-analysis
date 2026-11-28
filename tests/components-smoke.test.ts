/**
 * R4.4/R4.5：前端组件的 import 冒烟测试（node 环境，不渲染）。
 * 作用：让组件经 vite 转换后被测试进程加载，从而进入 v8 覆盖率报告——
 * 此前 src/components/** 完全不在统计范围内，0% 覆盖无人察觉。
 * 渲染与 canvas 行为依赖浏览器环境，由 RELEASE_CHECKLIST.md 人工验收覆盖。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import AnalyzingState from "@/components/AnalyzingState";
import Disclaimer from "@/components/Disclaimer";
import ErrorState from "@/components/ErrorState";
import PetAnalyzer from "@/components/PetAnalyzer";
import ResultView, { bcsPalette } from "@/components/ResultView";
import UploadZone from "@/components/UploadZone";
import {
  clearAnalysisResult,
  loadAnalysisResult,
  RESULT_STORAGE_KEY,
  saveAnalysisResult,
} from "@/lib/result-storage";

describe("前端组件 import 冒烟（覆盖率可见性）", () => {
  it("六个组件均可在 node 环境安全加载（模块级无 DOM 访问）", () => {
    for (const component of [
      AnalyzingState,
      Disclaimer,
      ErrorState,
      PetAnalyzer,
      ResultView,
      UploadZone,
    ]) {
      expect(typeof component).toBe("function");
    }
  });
});

describe("第 6 轮 R7/F8：BCS 配色字面量化", () => {
  it("bcsPalette 为纯函数且四档配色各自完整（评分数字与进度条使用同一档的两套字面量）", () => {
    // 1-3 偏瘦 / 4-5 理想 / 6-7 偏胖 / 8-9 肥胖（PRD 5.4 四步分区）
    expect(bcsPalette(1)).toEqual({ bar: "bg-sky-400", text: "text-sky-400" });
    expect(bcsPalette(3)).toEqual({ bar: "bg-sky-400", text: "text-sky-400" });
    expect(bcsPalette(4)).toEqual({ bar: "bg-green-500", text: "text-green-500" });
    expect(bcsPalette(5)).toEqual({ bar: "bg-green-500", text: "text-green-500" });
    expect(bcsPalette(6)).toEqual({ bar: "bg-amber-400", text: "text-amber-400" });
    expect(bcsPalette(7)).toEqual({ bar: "bg-amber-400", text: "text-amber-400" });
    expect(bcsPalette(8)).toEqual({ bar: "bg-red-500", text: "text-red-500" });
    expect(bcsPalette(9)).toEqual({ bar: "bg-red-500", text: "text-red-500" });
    // 越界兜底：>9 落到最后一档（与实现约定一致）
    expect(bcsPalette(11)).toEqual({ bar: "bg-red-500", text: "text-red-500" });
  });
});

// ---------- 第 7 轮 R5/F4：sessionStorage 形状守卫（/result 白屏封死） ----------

describe("第 7 轮 R5：loadAnalysisResult 形状守卫", () => {
  /** node 环境的 sessionStorage 桩（Map 支撑，行为同源存储） */
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map();
    Object.defineProperty(globalThis, "sessionStorage", {
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
        clear: () => {
          store.clear();
        },
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "sessionStorage");
  });

  const fullResult = {
    species: "dog",
    breed: { name: "金毛寻回犬", confidence: "high", note: "毛色与耳形特征明显" },
    body_type: "大型",
    summary: "一只体态标准的幼年大型犬。",
    need_vet: false,
    missing_info: [],
  };

  it("形状守卫（核心）：存入 \"{}\"（合法 JSON 但形状不符）→ 返回 null 且条目被清除（修复前原样返回 {}，ResultView 解引用 breed.name 即 TypeError 白屏，断言必失败）", () => {
    store.set(RESULT_STORAGE_KEY, "{}");
    expect(loadAnalysisResult()).toBeNull();
    expect(store.has(RESULT_STORAGE_KEY)).toBe(false); // 坏条目被清掉，下次不再撞
  });

  it.each([
    ["缺 species", { breed: { name: "金毛" }, summary: "x" }],
    ["缺 summary", { species: "dog", breed: { name: "金毛" } }],
    ["breed 非 {name:string}", { species: "dog", breed: "金毛", summary: "x" }],
    ["breed.name 非字符串", { species: "dog", breed: { name: 5 }, summary: "x" }],
    ["顶层非对象（数组）", [1, 2, 3]],
  ])("残缺条目：%s → null + 清条目", (_label, bad) => {
    store.set(RESULT_STORAGE_KEY, JSON.stringify(bad));
    expect(loadAnalysisResult()).toBeNull();
    expect(store.has(RESULT_STORAGE_KEY)).toBe(false);
  });

  it("完整对象原样通过；多余未知字段宽容通过（向前兼容新增字段）", () => {
    const withExtra = { ...fullResult, future_field: { nested: true } };
    store.set(RESULT_STORAGE_KEY, JSON.stringify(withExtra));
    const loaded = loadAnalysisResult();
    expect(loaded).not.toBeNull();
    expect(loaded?.species).toBe("dog");
    expect(loaded?.breed.name).toBe("金毛寻回犬");
    expect(loaded?.summary).toContain("大型犬");
  });

  it("语法损坏（\"{not json\"）/ 空串 / 无条目 → null（既有语义零回归）", () => {
    store.set(RESULT_STORAGE_KEY, "{not json");
    expect(loadAnalysisResult()).toBeNull();
    store.set(RESULT_STORAGE_KEY, "");
    expect(loadAnalysisResult()).toBeNull();
    expect(loadAnalysisResult()).toBeNull(); // 无条目
  });

  it("saveAnalysisResult → loadAnalysisResult 往返一致；clearAnalysisResult 后为 null", () => {
    saveAnalysisResult(fullResult as never);
    const loaded = loadAnalysisResult();
    expect(loaded).toEqual(fullResult);
    clearAnalysisResult();
    expect(loadAnalysisResult()).toBeNull();
  });
});

// ---------- 第 8 轮 R3/F3：客户端存储写路径保护与内存回退 ----------

import { resetResultStorageForTests } from "@/lib/result-storage";

describe("第 8 轮 R3：写路径异常保护与内存回退", () => {
  const resultA = {
    species: "cat",
    breed: { name: "橘猫", confidence: "high" },
    summary: "一只橘猫。",
  };
  const resultB = {
    species: "dog",
    breed: { name: "柯基", confidence: "medium" },
    summary: "一只柯基。",
  };

  let store: Map<string, string>;
  let setItemThrows: boolean;

  beforeEach(() => {
    resetResultStorageForTests();
    store = new Map();
    setItemThrows = false;
    Object.defineProperty(globalThis, "sessionStorage", {
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (setItemThrows) throw new DOMException("quota exceeded", "QuotaExceededError");
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
        clear: () => {
          store.clear();
        },
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "sessionStorage");
  });

  it("配额异常回退（核心）：setItem 抛 QuotaExceededError → save 不抛 + load 返回该结果（修复前 save 冒泡到 PetAnalyzer 被吞成网络异常，成功结果丢失，断言必失败）", () => {
    setItemThrows = true;
    expect(() => saveAnalysisResult(resultA as never)).not.toThrow();
    expect(loadAnalysisResult()).toEqual(resultA);
  });

  it("不展示陈旧条目：存储里是旧结果 A，新结果 B 写存储失败 → load 返回 B 而非 A（读取顺序：回退存在即最新）", () => {
    saveAnalysisResult(resultA as never); // A 双写成功
    setItemThrows = true;
    saveAnalysisResult(resultB as never); // B 只写进回退
    expect(store.get(RESULT_STORAGE_KEY)).toContain("橘猫"); // 存储仍是旧 A
    const loaded = loadAnalysisResult();
    expect(loaded?.breed.name).toBe("柯基"); // 展示的是新 B
  });

  it("隐私模式（sessionStorage 属性访问即抛）→ save 不抛；重载后（回退为空）按无数据处理回首页", () => {
    Reflect.deleteProperty(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() {
        throw new DOMException("SecurityError", "SecurityError");
      },
    });
    expect(() => saveAnalysisResult(resultA as never)).not.toThrow();
    // 同页会话内：回退可读
    expect(loadAnalysisResult()).toEqual(resultA);
    // 模拟刷新：模块回退清空后存储不可用 → null（/result 既有回首页分支）
    resetResultStorageForTests();
    expect(loadAnalysisResult()).toBeNull();
  });

  it("刷新语义：回退为空时读存储（重载后仍能取到结果）；clear 双清（回退与条目都清）", () => {
    saveAnalysisResult(resultA as never);
    resetResultStorageForTests(); // 模拟刷新：回退清空，storage 仍在
    expect(loadAnalysisResult()?.breed.name).toBe("橘猫");
    clearAnalysisResult();
    expect(loadAnalysisResult()).toBeNull();
    expect(store.has(RESULT_STORAGE_KEY)).toBe(false);
  });
});
