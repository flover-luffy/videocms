import { prisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import logger from "@/lib/logger";

const MAX_CLIENT_CLOCK_SKEW_MS = 5 * 60 * 1000; // ±5 分钟允许时钟偏差

/**
 * 将客户端时间戳钳制在服务端当前时间 ±5 分钟范围内，
 * 防止未来时间戳永久锁定播放进度或非法值触发数据库异常。
 */
export function resolveSafeProgressTimestamp(
  clientTimestamp: number | undefined,
  nowMs: number = Date.now(),
): Date {
  if (typeof clientTimestamp !== "number" || !Number.isFinite(clientTimestamp)) {
    return new Date(nowMs);
  }
  const minAllowed = nowMs - MAX_CLIENT_CLOCK_SKEW_MS;
  const maxAllowed = nowMs + MAX_CLIENT_CLOCK_SKEW_MS;
  const clamped = Math.min(Math.max(clientTimestamp, minAllowed), maxAllowed);
  return new Date(clamped);
}

/**
 * ProgressService: 处理播放进度相关的业务逻辑
 */
export class ProgressService {
  /**
   * 获取播放进度
   */
  static async getProgress(userId: number, episodeId: number) {
    try {
      const progress = await prisma.watchProgress.findUnique({
        where: {
          userId_episodeId: { userId, episodeId },
        },
        select: { position: true, duration: true, updatedAt: true },
      });

      return {
        position: progress?.position || 0,
        duration: progress?.duration || 0,
        updatedAt: progress?.updatedAt?.getTime() || 0,
      };
    } catch (error) {
      logger.error("[ProgressService] Failed to get progress:", error);
      throw new AppError(
        `获取播放进度失败: ${error instanceof Error ? error.message : String(error)}`,
        500,
      );
    }
  }

  /**
   * 同步/更新播放进度（带时间戳冲突解决）
   */
  static async syncProgress(
    userId: number,
    episodeId: number,
    position: number,
    duration?: number,
    clientTimestamp?: number,
  ) {
    try {
      const nowMs = Date.now();
      const clientTime = resolveSafeProgressTimestamp(clientTimestamp, nowMs);
      const serverTime = new Date(nowMs);

      return prisma.$transaction(async (tx) => {
        const existing = await tx.watchProgress.findUnique({
          where: {
            userId_episodeId: { userId, episodeId },
          },
          select: { position: true, updatedAt: true },
        });

        // 仅在服务端已有更新时间更新且不超过允许时钟窗口时跳过旧乱序包
        if (existing && existing.updatedAt > clientTime) {
          return existing;
        }

        // 写入数据库时始终以服务端时间作为上限，杜绝未来时间污染排序/锁定进度
        const persistedTime = clientTime > serverTime ? serverTime : clientTime;

        return tx.watchProgress.upsert({
          where: {
            userId_episodeId: { userId, episodeId },
          },
          create: {
            userId,
            episodeId,
            position: Math.floor(position),
            duration: duration ? Math.floor(duration) : null,
            updatedAt: persistedTime,
          },
          update: {
            position: Math.floor(position),
            duration: duration ? Math.floor(duration) : undefined,
            updatedAt: persistedTime,
          },
        });
      });
    } catch (error) {
      logger.error("[ProgressService] Failed to sync progress:", error);
      throw new AppError(
        `同步播放进度失败: ${error instanceof Error ? error.message : String(error)}`,
        500,
      );
    }
  }
}
