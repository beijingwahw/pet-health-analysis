import { NextRequest, NextResponse } from "next/server";
import { guardAdmin } from "@/lib/admin";
import { getConcurrencySnapshot, resolveGlobalLimit } from "@/lib/concurrency";
import { getDrainState, isDraining } from "@/lib/lifecycle";
import { getClientIp, logEvent, maskIp } from "@/lib/logger";
import { getProviderCooldownSnapshot } from "@/lib/model";
import { getCircuitStateDetail } from "@/lib/model/circuit";
import { getCostFlagHealth, getRecentStats, resetCostLimitForOps } from "@/lib/stats";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 管理统计端点（PRD 8.3）：近 7 日调用量、成功率、平均耗时 + 实时快照（第 5 轮 R4：
 * 熔断/排水/并发/供应商冷却当前值——单次往返，无需逐个探针拼装）。
 * `?reset_cost_limit=1` → 运维复位成本熔断（R2.3），恢复后 ANALYZE_ENABLED=true 即可正常服务。
 */
export async function GET(req: NextRequest) {
  const denied = await guardAdmin(req);
  if (denied) return denied;

  if (req.nextUrl.searchParams.get("reset_cost_limit") === "1") {
    const result = await resetCostLimitForOps();
    logEvent("warn", "/api/admin/stats", {
      ip: maskIp(getClientIp(req.headers)),
      msg: "cost limit flag reset by operator",
      redisCleared: result.redisCleared,
    });
    // Redis 清除失败时必须如实相告：内存标志已复位，但 Redis 标志仍在，
    // 多实例部署下其他实例仍停摆（R3.2：消除误导排障方向的假成功）
    return NextResponse.json(
      {
        code: 0,
        data: result.redisCleared
          ? { reset: true, redisCleared: true }
          : {
              reset: true,
              redisCleared: false,
              warning:
                "内存标志已复位，但 Redis 中的熔断标志未能清除；若为多实例部署，其他实例仍处于停摆状态",
            },
      },
      // 管理端响应不得被中间层缓存（R5）
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const daily = await getRecentStats(7);
  const calls = daily.reduce((sum, d) => sum + d.calls, 0);
  const success = daily.reduce((sum, d) => sum + d.success, 0);
  const totalMs = daily.reduce((sum, d) => sum + d.totalMs, 0);
  const tokens = daily.reduce((sum, d) => sum + d.tokens, 0);
  // 缓存命中率（第 5 轮 R1）：命中 /（命中 + 真实调用）——衡量缓存省下的模型费用占比
  const cacheHits = daily.reduce((sum, d) => sum + d.cacheHits, 0);
  const cacheDenom = cacheHits + calls;

  // 实时快照（第 5 轮 R4）：当前熔断/排水/并发/供应商冷却状态，一次往返
  const concurrency = await getConcurrencySnapshot();

  return NextResponse.json(
    {
      code: 0,
      data: {
        daily,
        summary: {
          calls,
          successRate: calls > 0 ? Math.round((success / calls) * 1000) / 10 : 0,
          avgMs: calls > 0 ? Math.round(totalMs / calls) : 0,
          tokens,
          cacheHits,
          cacheHitRate: cacheDenom > 0 ? Math.round((cacheHits / cacheDenom) * 1000) / 10 : 0,
        },
        now: {
          circuit: getCircuitStateDetail(),
          draining: isDraining(),
          inFlight: getDrainState().inFlight,
          concurrencyInFlight: concurrency.globalInFlight,
          // 当前生效的全局并发上限（第 6 轮 R8b：AIMD 自适应收敛值，关闭时即静态配置）
          concurrencyLimit: resolveGlobalLimit(),
          // 护栏标志持久化健康（第 6 轮 R0/F1）：false = 本实例已触发护栏但 Redis 写失败
          costFlagPersisted: getCostFlagHealth().persisted,
          providers: getProviderCooldownSnapshot(),
        },
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
