import { NextRequest, NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { circuitBreakerRegistry } from "@/lib/circuit-breaker";
import { requireAdmin } from "@/lib/auth/require-auth";
import { AuditAction, AuditLogger } from "@/lib/audit-logger";
import { getClientIp } from "@/lib/server-utils";
import { AppError } from "@/lib/errors";
import { logger } from "@/lib/logger";

/**
 * 断路器监控 API
 * GET /api/admin/circuit-breakers
 */
export const GET = withApiHandler(async (request: NextRequest) => {
  await requireAdmin(request);
  try {
    const stats = circuitBreakerRegistry.getStats();

    // 分析整体状态
    const statusSummary = {
      totalBreakers: Object.keys(stats).length,
      healthyCount: Object.values(stats).filter((s) => s.state === "CLOSED")
        .length,
      openCount: Object.values(stats).filter((s) => s.state === "OPEN").length,
      halfOpenCount: Object.values(stats).filter((s) => s.state === "HALF_OPEN")
        .length,
      avgSuccessRate:
        Object.values(stats).reduce((sum, s) => {
          const rate =
            s.totalRequests > 0
              ? (s.totalSuccess / s.totalRequests) * 100
              : 100;
          return sum + rate;
        }, 0) / (Object.keys(stats).length || 1),
    };

    return NextResponse.json({
      success: true,
      timestamp: Date.now(),
      summary: statusSummary,
      breakers: stats,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.error("[CircuitBreakers] 获取断路器状态失败", err);
    return NextResponse.json(
      {
        success: false,
        error: "获取断路器状态失败",
      },
      { status: 500 },
    );
  }
});

/**
 * 重置断路器
 * POST /api/admin/circuit-breakers/reset?name=:breakerName
 */
export const POST = withApiHandler(async (request: NextRequest) => {
  const admin = await requireAdmin(request);
  try {
    const url = new URL(request.url);
    const name = url.searchParams.get("name");

    if (name) {
      const breaker = circuitBreakerRegistry.get(name);
      if (!breaker) {
        return NextResponse.json({ error: "断路器不存在" }, { status: 404 });
      }
      breaker.reset();
      await AuditLogger.logAdminAction(
        AuditAction.ADMIN_RESET_CIRCUIT_BREAKER,
        admin.userId,
        getClientIp(request),
        "circuit_breaker",
        undefined,
        { scope: "single", name },
      );
      return NextResponse.json({
        success: true,
        message: "指定断路器已重置",
      });
    }

    // 重置所有断路器
    for (const breaker of circuitBreakerRegistry.getAll().values()) {
      breaker.reset();
    }

    await AuditLogger.logAdminAction(
      AuditAction.ADMIN_RESET_CIRCUIT_BREAKER,
      admin.userId,
      getClientIp(request),
      "circuit_breaker",
      undefined,
      { scope: "all" },
    );

    return NextResponse.json({
      success: true,
      message: "所有断路器已重置",
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.error("[CircuitBreakers] 重置断路器失败", err);
    return NextResponse.json(
      {
        success: false,
        error: "重置断路器失败",
      },
      { status: 500 },
    );
  }
});
