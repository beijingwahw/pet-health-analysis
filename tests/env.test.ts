/**
 * 第 4 轮 R1/F2：环境变量解析单一真相源（src/lib/env.ts）。
 * 此前六处私有 envNumber/envInt 拷贝语义漂移——最实际的后果是
 * DAILY_COST_LIMIT=0 想关闭护栏却被解析层悄悄改回 200（判定层 limit>0 分支不可达）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { envBoundedInt, envInt, envNonNegative, envNumber } from "@/lib/env";
import { getMaintenanceState, recordAnalyzeAndCheckCost, resetStatsForTests } from "@/lib/stats";

afterEach(() => {
  vi.unstubAllEnvs();
  resetStatsForTests();
});

describe("envNumber（正数；≤0/非数字/空 → 回退）", () => {
  it.each([
    ["45000", 45000],
    ["0.5", 0.5],
  ])("%s → %s", (raw, expected) => {
    vi.stubEnv("TEST_ENV_NUM", raw);
    expect(envNumber("TEST_ENV_NUM", 55_000)).toBe(expected);
  });

  it.each(["0", "-3", "abc", "", "  "])("%r → 回退默认值", (raw) => {
    vi.stubEnv("TEST_ENV_NUM", raw);
    expect(envNumber("TEST_ENV_NUM", 55_000)).toBe(55_000);
  });

  it("未设置 → 回退默认值", () => {
    expect(envNumber("TEST_ENV_NUM", 55_000)).toBe(55_000);
  });
});

describe("envInt（正整数；非整数视为非法 → 回退）", () => {
  it.each([
    ["5", 5],
    ["60", 60],
  ])("%s → %s", (raw, expected) => {
    vi.stubEnv("TEST_ENV_INT", raw);
    expect(envInt("TEST_ENV_INT", 5)).toBe(expected);
  });

  it.each(["5.5", "0", "-1", "abc"])("%r → 回退默认值（收紧：旧实现接受 5.5）", (raw) => {
    vi.stubEnv("TEST_ENV_INT", raw);
    expect(envInt("TEST_ENV_INT", 5)).toBe(5);
  });
});

describe("envNonNegative（≥0；显式 0 合法）", () => {
  it("0 → 0（不再被悄悄改回默认值）", () => {
    vi.stubEnv("TEST_ENV_NN", "0");
    expect(envNonNegative("TEST_ENV_NN", 200)).toBe(0);
  });

  it.each([
    ["12.5", 12.5],
    ["300", 300],
  ])("%s → %s", (raw, expected) => {
    vi.stubEnv("TEST_ENV_NN", raw);
    expect(envNonNegative("TEST_ENV_NN", 200)).toBe(expected);
  });

  it.each(["-1", "abc"])("%r → 回退默认值", (raw) => {
    vi.stubEnv("TEST_ENV_NN", raw);
    expect(envNonNegative("TEST_ENV_NN", 200)).toBe(200);
  });
});

describe("envBoundedInt（值域整数）", () => {
  it.each([
    ["0", 0],
    ["15", 15],
    ["7", 7],
  ])("%s → %s（REDIS_DB 场景）", (raw, expected) => {
    vi.stubEnv("TEST_ENV_BOUNDED", raw);
    expect(envBoundedInt("TEST_ENV_BOUNDED", 0, 0, 15)).toBe(expected);
  });

  it.each(["16", "-1", "2.5", "abc"])("%r → 回退默认值", (raw) => {
    vi.stubEnv("TEST_ENV_BOUNDED", raw);
    expect(envBoundedInt("TEST_ENV_BOUNDED", 0, 0, 15)).toBe(0);
  });
});

describe("DAILY_COST_LIMIT=0 显式关闭成本护栏（修复前必然失败：0 被解析为 200）", () => {
  it("巨额 token 用量也不触发熔断，getMaintenanceState 保持可用", async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("DAILY_COST_LIMIT", "0");
    const limited = await recordAnalyzeAndCheckCost({
      success: true,
      durationMs: 100,
      tokens: 100_000_000, // 足以击穿任何正阈值的用量
    });
    expect(limited).toBe(false);
    expect((await getMaintenanceState()).enabled).toBe(true);
  });

  it("对照：默认 200 上限下同样用量正常熔断", async () => {
    vi.stubEnv("REDIS_URL", "");
    await recordAnalyzeAndCheckCost({ success: true, durationMs: 100, tokens: 100_000_000 });
    expect((await getMaintenanceState()).enabled).toBe(false);
  });
});
