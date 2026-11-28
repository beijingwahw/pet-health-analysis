/**
 * R5.4 验收测试：need_vet 的容错偏向真阳性。
 * 该字段是就医提醒横幅的唯一触发器（ResultView），假阴性意味着「该提示就医的
 * 没提示」——全项目唯一有健康风险后果的字段，此前容错却最弱
 * （"True"/1/"是"/"yes" 全部静默变 false）。
 */
import { describe, expect, it } from "vitest";
import { parseAndValidateModelOutput } from "@/lib/schema";

const baseOutput = {
  species: "dog",
  breed: { name: "金毛寻回犬", confidence: "high" },
  summary: "测试摘要。",
};

function needVetOf(raw: unknown): boolean {
  const result = parseAndValidateModelOutput(JSON.stringify({ ...baseOutput, need_vet: raw }));
  return result.need_vet;
}

describe("R5.4 need_vet 容错偏向真阳性", () => {
  it("各种真值形态 → true", () => {
    for (const truthy of [true, "true", "True", "TRUE", 1, 2, "1", "yes", "是", "需要", "需就医", " true "]) {
      expect(needVetOf(truthy)).toBe(true);
    }
  });

  it("各种假值形态 → false", () => {
    for (const falsy of [false, "false", "False", 0, "0", "no", "否", null]) {
      expect(needVetOf(falsy)).toBe(false);
    }
  });

  it("字段缺失时仍默认 false（?? false 兜底不得改变）", () => {
    const result = parseAndValidateModelOutput(JSON.stringify(baseOutput));
    expect(result.need_vet).toBe(false);
  });
});
