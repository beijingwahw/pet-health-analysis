export type Species = "cat" | "dog" | "unknown";
export type Confidence = "high" | "medium" | "low";
export type RiskBasis = "photo_signal" | "general_inference";
export type Priority = "high" | "medium" | "low";

export interface BreedInfo {
  name: string;
  confidence: Confidence;
  note?: string;
}

export interface AgeStage {
  stage?: string;
  evidence?: string;
}

export interface BcsInfo {
  score: number; // 1-9
  interpretation?: string;
}

export interface NutritionRisk {
  item: string;
  basis: RiskBasis;
}

export interface FoodAdvice {
  type?: string;
  criteria?: string[];
  amount_range?: string;
}

export interface Supplement {
  name: string;
  reason?: string;
  priority: Priority;
}

/**
 * 模型输出契约（PRD 附录 B）。
 * 核心字段 species / breed / summary 必定存在；其余字段可能缺失（部分成功语义，PRD 6.2），
 * 缺失时不出现在 JSON 响应中，前端隐藏对应卡片。
 */
export interface PetAnalysisResult {
  species: Species;
  breed: BreedInfo;
  summary: string;
  need_vet: boolean;
  body_type?: string;
  age_stage?: AgeStage;
  bcs?: BcsInfo;
  coat_skin?: string;
  nutrition_risks?: NutritionRisk[];
  food_advice?: FoodAdvice;
  supplements?: Supplement[];
  missing_info?: string[];
}
