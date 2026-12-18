import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { withApiHandler } from "@/lib/api-handler";
import { requireAdmin } from "@/lib/auth/require-auth";
import { AuditAction, AuditLogger } from "@/lib/audit-logger";
import { getClientIp } from "@/lib/server-utils";
import { logger } from "@/lib/logger";

/**
 * DELETE /api/admin/media
 * 清空所有 Series, Episode, Subtitle 等关联数据。
 */
export const DELETE = withApiHandler(async (request: NextRequest) => {
  const admin = await requireAdmin(request);
  // 强制确认机制：防止 CSRF 或 脚本误删
  const body = await request.json().catch(() => ({}));
  if (body.confirm !== "delete-all-resources") {
    return NextResponse.json(
      {
        error:
          "安全保护：请在请求体中附带 { 'confirm': 'delete-all-resources' } 以执行清空操作",
      },
      { status: 400 },
    );
  }

  try {
    // SQLite 下最简单的全表清空方式
    const deleted = await prisma.series.deleteMany({});
    await AuditLogger.logAdminAction(
      AuditAction.ADMIN_DELETE_ALL_MEDIA,
      admin.userId,
      getClientIp(request),
      "series",
      undefined,
      { deletedCount: deleted.count },
    );
    // 由于 Cascade，Episode 等会自动删除
    return NextResponse.json({ success: true, message: "所有影视资源已清空" });
  } catch (error) {
    logger.error("清空媒体资源失败", error);
    return NextResponse.json({ error: "清空媒体资源失败" }, { status: 500 });
  }
});
