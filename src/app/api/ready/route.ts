import { NextResponse } from "next/server";
import { getReadiness } from "@/lib/stats";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * readiness 端点（R2/P1-1）：业务可服务时 200，不可服务时 503。
 * Docker HEALTHCHECK 与 LB 健康检查必须指向本端点而非 /api/health——
 * 后者是 liveness（永远 200，只证明进程活着），无法反映熔断/成本熔断/维护模式造成的停摆。
 * reasons 枚举：maintenance（ANALYZE_ENABLED=false）/ cost_limited / circuit_open / circuit_half_stuck /
 * draining（第 4 轮）/ cost_flag_unreadable（第 4 轮）/ cost_flag_unpersisted（第 6 轮）——
 * 权威定义见 stats.ts getReadiness 注释与 PRD 8.2，此处同步维护。
 * no-store 防中间层缓存；不加业务限流（避免健康实例被 LB 误摘除）。
 */
export async function GET() {
  const { ready, reasons } = await getReadiness();
  if (!ready) {
    return NextResponse.json(
      { code: 50301, data: { ready: false, reasons } },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  return NextResponse.json(
    { code: 0, data: { ready: true } },
    { headers: { "Cache-Control": "no-store" } },
  );
}
