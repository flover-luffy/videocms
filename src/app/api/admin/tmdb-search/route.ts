import { NextRequest, NextResponse } from "next/server";
import { searchTmdbCandidates } from "@/lib/tmdb/client";
import { withApiHandler } from "@/lib/api-handler";
import { requireAdmin } from "@/lib/auth/require-auth";
import { logger } from "@/lib/logger";

/**
 * GET /api/admin/tmdb-search?q=关键词
 * 搜索 TMDB 候选列表，供管理员手动校正时选择
 */
export const GET = withApiHandler(async (request: NextRequest) => {
  await requireAdmin(request);

  const rawQuery = request.nextUrl.searchParams.get("q");
  const query = rawQuery?.trim() ?? "";
  if (query.length === 0) {
    return NextResponse.json(
      { error: "缺少搜索关键词参数 q" },
      { status: 400 },
    );
  }
  if (query.length > 100) {
    return NextResponse.json(
      { error: "搜索关键词长度不能超过 100 字符" },
      { status: 400 },
    );
  }

  try {
    const candidates = await searchTmdbCandidates(query);
    return NextResponse.json({ candidates });
  } catch (error) {
    logger.error("TMDB 搜索失败", error);
    return NextResponse.json({ error: "TMDB 搜索失败" }, { status: 500 });
  }
});
