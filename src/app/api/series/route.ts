/**
 * 媒体列表 API
 * GET /api/series?page=1&limit=20&type=all|movie|tv&featured=true
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { withApiHandler } from "@/lib/api-handler";
import { normalizeJsonArray, safeJsonParse } from "@/lib/utils";
import { logger } from "@/lib/logger";
import {
  parsePaginationParam,
  SeriesTypeQuerySchema,
} from "@/lib/validation";

export const GET = withApiHandler(async (request: NextRequest) => {
  const { searchParams } = request.nextUrl;
  const page = parsePaginationParam(searchParams.get("page"), 1, 10_000);
  const limit = parsePaginationParam(searchParams.get("limit"), 20, 50);
  const rawType = searchParams.get("type");
  const featured = searchParams.get("featured");

  const where: Record<string, unknown> = {};
  if (rawType !== null && rawType !== "") {
    const parsedType = SeriesTypeQuerySchema.safeParse(rawType);
    if (!parsedType.success) {
      return NextResponse.json(
        { error: "无效的媒体类型参数 type" },
        { status: 400 },
      );
    }
    if (parsedType.data !== "all") {
      where.type = parsedType.data;
    }
  }
  if (featured === "true") where.isFeatured = true;

  try {
    const [total, items] = await Promise.all([
      prisma.series.count({ where }),
      prisma.series.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ isFeatured: "desc" }, { createdAt: "desc" }],
        select: {
          id: true,
          title: true,
          type: true,
          posterUrl: true,
          backdropUrl: true,
          voteAverage: true,
          year: true,
          genres: true,
          tmdbData: true,
          isFeatured: true,
          playCount: true,
          createdAt: true,
          _count: { select: { episodes: true } },
        },
      }),
    ]);

    return NextResponse.json({
      items: items.map((s) => {
        const tmdb = safeJsonParse<Record<string, unknown> | null>(
          s.tmdbData as string,
          null,
        );
        return {
          ...s,
          genres: normalizeJsonArray(s.genres),
          status: tmdb?.status || null,
          episodeCount: s._count.episodes,
          _count: undefined,
          tmdbData: undefined,
        };
      }),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    logger.error("查询媒体列表失败", error);
    return NextResponse.json({ error: "查询媒体列表失败" }, { status: 500 });
  }
});
