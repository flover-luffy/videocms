import { NextRequest, NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { requireUser } from "@/lib/auth/require-auth";
import { UserService } from "@/services/user.service";
import { logger } from "@/lib/logger";
import { parsePaginationParam, parsePositiveIntId } from "@/lib/validation";

function getPagination(request: NextRequest): { limit: number; offset: number } {
  const safeLimit = parsePaginationParam(
    request.nextUrl.searchParams.get("limit"),
    50,
    100,
  );
  const safePage = parsePaginationParam(
    request.nextUrl.searchParams.get("page"),
    1,
    10_000,
  );

  return {
    limit: safeLimit,
    offset: (safePage - 1) * safeLimit,
  };
}

export const GET = withApiHandler(async (request: NextRequest) => {
  const user = await requireUser(request);
  const { limit, offset } = getPagination(request);

  try {
    const favorites = await UserService.getFavorites(user.userId, limit, offset);
    return NextResponse.json({ items: favorites });
  } catch (error) {
    logger.error("获取收藏列表失败", error);
    return NextResponse.json({ error: "获取收藏列表失败" }, { status: 500 });
  }
});

export const POST = withApiHandler(async (request: NextRequest) => {
  const user = await requireUser(request);
  const body = await request.json().catch(() => null);

  if (body?.seriesId === undefined || body?.seriesId === null) {
    return NextResponse.json({ error: "Missing seriesId" }, { status: 400 });
  }

  const seriesId = parsePositiveIntId(
    typeof body.seriesId === "number" || typeof body.seriesId === "string"
      ? body.seriesId
      : null,
  );
  if (seriesId === null) {
    return NextResponse.json({ error: "Invalid seriesId" }, { status: 400 });
  }

  try {
    const result = await UserService.toggleFavorite(user.userId, seriesId);
    return NextResponse.json(result);
  } catch (error) {
    logger.error("切换收藏状态失败", error);
    return NextResponse.json({ error: "切换收藏状态失败" }, { status: 500 });
  }
});
