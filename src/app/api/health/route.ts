import { NextResponse } from "next/server";
import { isFailoverConfigured } from "@/lib/model/provider";
import { getCircuitState } from "@/lib/model/circuit";
import { getRedisStatus } from "@/lib/redis";
import { getReadiness } from "@/lib/stats";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 探活端点（PRD 8.2）：liveness——无论业务状态如何都返回 200，只证明「进程还在」。
 *  供前端维护态探测（PetAnalyzer）与外部监控读取 JSON 字段使用。
 *  ⚠️ Docker HEALTHCHECK 与 LB 探活请指向 /api/ready（readiness，业务不可用时 503），
 *  本端点永远 200，无法触发容器重启或实例摘除（R2/P1-1 职责分离）。
 *  no-store 防中间层缓存导致监控读到陈旧状态；不加业务限流（避免健康实例被 LB 误摘除，R3.1）。 */
export async function GET() {
  // readiness 内含维护态明细（R5/F6）：一次探测只读一趟成本标志，
  // 不再 getMaintenanceState + getReadiness 各算一遍（LB 5s 一探时翻倍的 Redis 往返）
  const [redis, readiness] = await Promise.all([getRedisStatus(), getReadiness()]);
  return NextResponse.json(
    {
      code: 0,
      data: {
        status: "ok",
        modelCircuit: getCircuitState(),
        // 供应商链规模（第 4 轮 R2）：1=仅主供应商，2=已配置备用（自动故障转移）
        modelProviders: isFailoverConfigured() ? 2 : 1,
        redis,
        // 业务可用性（与 /api/ready 同源）：现有监控不改端点也能读到
        ready: readiness.ready,
        reasons: readiness.reasons,
        // 维护模式或成本熔断时额外暴露（S4.1），前端首页据此展示维护公告
        ...(readiness.analyzeEnabled ? {} : { analyzeEnabled: false }),
        ...(readiness.costLimited ? { cost_limited: true } : {}),
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
