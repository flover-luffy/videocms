/**
 * 缓存管理 API
 * GET /api/admin/cache - 获取缓存统计
 * DELETE /api/admin/cache - 清空所有缓存
 */
import { NextRequest, NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { cacheManager } from "@/lib/cache";
import { requireAdmin } from "@/lib/auth/require-auth";
import { AuditAction, AuditLogger } from "@/lib/audit-logger";
import { getClientIp } from "@/lib/server-utils";

export const dynamic = "force-dynamic";

/**
 * 获取缓存统计信息
 */
export const GET = withApiHandler(async (request: NextRequest) => {
  await requireAdmin(request);
  const stats = await cacheManager.getStats();

  return NextResponse.json({
    caches: stats,
    totalItems: Object.values(stats).reduce((sum, count) => sum + count, 0),
  });
});

/**
 * 清空业务缓存（保留限流、登录锁定、黑名单、幂等与验证码等安全状态缓存）
 */
export const DELETE = withApiHandler(async (request: NextRequest) => {
  const admin = await requireAdmin(request);
  await cacheManager.clearAll(false);

  await AuditLogger.logAdminAction(
    AuditAction.ADMIN_CLEAR_CACHE,
    admin.userId,
    getClientIp(request),
    "cache",
  );

  return NextResponse.json({
    message: "所有业务缓存已清空（安全与限流状态缓存已保留）",
  });
});
