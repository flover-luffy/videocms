import { NextRequest, NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { requireUser } from "@/lib/auth/require-auth";
import { WatchRoomService } from "@/services/watch-room.service";
import { AppError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { WatchRoomCreateSchema } from "@/lib/validation";

/**
 * POST /api/watch-room
 * 创建一起看房间
 * Body: { seriesId, episodeId, name? }
 */
export const POST = withApiHandler(
  async (req: NextRequest) => {
    const user = await requireUser(req);
    const body = await req.json().catch(() => null);
    const parsed = WatchRoomCreateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "参数格式无效" },
        { status: 400 },
      );
    }

    const { seriesId, episodeId, name } = parsed.data;

    try {
      const room = await WatchRoomService.createRoom({
        hostId: user.userId,
        seriesId,
        episodeId,
        name,
      });

      return NextResponse.json({ success: true, data: room }, { status: 201 });
    } catch (error) {
      if (error instanceof AppError) throw error;
      logger.error("创建观看房间失败", error);
      return NextResponse.json({ error: "创建观看房间失败" }, { status: 500 });
    }
  },
  { maxBodySize: 8 * 1024 },
);

/**
 * GET /api/watch-room
 * 获取当前用户参与的活跃房间列表
 */
export const GET = withApiHandler(async (req: NextRequest) => {
  const user = await requireUser(req);

  try {
    const { prisma } = await import("@/lib/db");

    const memberships = await prisma.watchRoomMember.findMany({
      where: { userId: user.userId },
      include: {
        room: {
          select: {
            id: true,
            name: true,
            status: true,
            hostId: true,
            seriesId: true,
            episodeId: true,
            createdAt: true,
            _count: { select: { members: true } },
          },
        },
      },
      orderBy: { joinedAt: "desc" },
    });

    const activeRooms = memberships
      .filter((m) => m.room.status !== "closed")
      .map((m) => ({
        id: m.room.id,
        name: m.room.name,
        status: m.room.status,
        hostId: m.room.hostId,
        isHost: m.room.hostId === user.userId,
        seriesId: m.room.seriesId,
        episodeId: m.room.episodeId,
        memberCount: m.room._count.members,
        createdAt: m.room.createdAt.toISOString(),
      }));

    return NextResponse.json({ success: true, data: activeRooms });
  } catch (error) {
    logger.error("获取观看房间列表失败", error);
    return NextResponse.json({ error: "获取观看房间列表失败" }, { status: 500 });
  }
});
