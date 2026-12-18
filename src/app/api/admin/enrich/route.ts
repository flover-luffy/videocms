import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { searchTmdbMetadata, fetchTmdbById } from "@/lib/tmdb/client";
import { withApiHandler } from "@/lib/api-handler";
import { requireAdmin } from "@/lib/auth/require-auth";
import { AuditAction, AuditLogger } from "@/lib/audit-logger";
import { getClientIp } from "@/lib/server-utils";
import { logger } from "@/lib/logger";
import { AdminEnrichSchema } from "@/lib/validation";

/**
 * 手动强制刷新/补全某部影视的 TMDB 元数据
 * POST /api/admin/enrich
 * Body: { seriesId: number, tmdbId?: number, type?: "movie" | "tv" }
 *
 * - 当提供 tmdbId + type 时：跳过搜索，直接按 ID 获取详情并绑定（手动校正模式）
 * - 仅提供 seriesId 时：按标题自动搜索（原有行为）
 */
export const POST = withApiHandler(async (request: NextRequest) => {
  const admin = await requireAdmin(request);
  const body = await request.json().catch(() => null);
  const parsed = AdminEnrichSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "请求参数无效" },
      { status: 400 },
    );
  }

  const { seriesId, tmdbId: manualTmdbId, type: manualType } = parsed.data;
  if (
    (manualTmdbId !== undefined && manualType === undefined) ||
    (manualTmdbId === undefined && manualType !== undefined)
  ) {
    return NextResponse.json(
      { error: "手动匹配模式需要同时提供有效的 tmdbId 与 type" },
      { status: 400 },
    );
  }

  try {
    const series = await prisma.series.findUnique({
      where: { id: seriesId },
    });

    if (!series) {
      return NextResponse.json({ error: "找不到指定的系列" }, { status: 404 });
    }

    // 判断是手动校正模式还是自动搜索模式
    const isManualMatch = manualTmdbId !== undefined && manualType !== undefined;

    let details;
    try {
      if (isManualMatch) {
        console.info(
          `[Admin Enrich] 手动校正模式: seriesId=${seriesId}, tmdbId=${manualTmdbId}, type=${manualType}`,
        );
        details = await fetchTmdbById(manualTmdbId, manualType);
      } else {
        console.info(`[Admin Enrich] 自动搜索模式: ${series.title}`);
        details = await searchTmdbMetadata(series.title);
      }
    } catch (error) {
      logger.error("TMDB 元数据获取失败", error);
      return NextResponse.json(
        { error: "TMDB 元数据获取失败" },
        { status: 502 },
      );
    }

    if (!details) {
      return NextResponse.json(
        { error: "在 TMDB 中未搜到匹配结果" },
        { status: 404 },
      );
    }

    // 更新数据库
    const updated = await prisma.series.update({
      where: { id: series.id },
      data: {
        tmdbId: details.tmdbId,
        title: isManualMatch ? (details.title as string) : series.title,
        type: details.type,
        overview: details.overview,
        posterUrl: details.posterUrl || series.posterUrl,
        backdropUrl: details.backdropUrl || series.backdropUrl,
        year: details.year,
        voteAverage: details.voteAverage,
        genres: details.genres,
        director: details.director,
        cast: details.cast,
        tmdbData: details.tmdbData,
        manualMatched: isManualMatch,
      } as Record<string, unknown>,
      select: {
        id: true,
        title: true,
        type: true,
        posterUrl: true,
        voteAverage: true,
        year: true,
      },
    });

    await AuditLogger.logAdminAction(
      AuditAction.ADMIN_ENRICH_MEDIA,
      admin.userId,
      getClientIp(request),
      "series",
      updated.id,
      { manualMatched: isManualMatch, tmdbId: details.tmdbId },
    );

    return NextResponse.json({
      success: true,
      updated,
      manualMatched: isManualMatch,
    });
  } catch (error) {
    logger.error("元数据刷新失败", error);
    return NextResponse.json({ error: "元数据刷新失败" }, { status: 500 });
  }
});
