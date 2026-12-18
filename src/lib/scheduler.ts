import { prisma } from "./db";
import { runImportTask } from "./import-task";
import { cleanupExpiredTokens } from "./auth/token-blacklist";
import { SCHEDULER_CONFIG } from "@/config";
import { withDistributedLock } from "@/lib/cache";
import { WatchRoomService } from "@/services/watch-room.service";

declare global {
  var schedulerStarted: boolean | undefined;
  var importing: boolean | undefined;
  var importingTimeout: ReturnType<typeof setTimeout> | undefined;
  var watchRoomCleanupHandle: NodeJS.Timeout | undefined;
}

/** 导入本地状态兜底超时：2 小时（分布式锁本身每 40 秒心跳续租） */
const IMPORT_LOCK_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** 分布式导入锁单次租约秒数（withDistributedLock 自动心跳续租） */
const IMPORT_LOCK_LEASE_SECONDS = 120;
/** 过期一起看房间清理周期：30 分钟 */
const WATCH_ROOM_CLEANUP_INTERVAL_MS = 30 * 60 * 1000;

// ── Scheduler 可观测性状态 ──
interface SchedulerState {
  isRunning: boolean;
  startedAt: string | null;
  lastScanTime: string | null;
  lastScanResult: {
    success: boolean;
    successCount: number;
    failCount: number;
    totalTasks: number;
    durationMs: number;
  } | null;
  nextScheduledScan: string | null;
  scanIntervalHours: number;
  isCurrentlyImporting: boolean;
}

const schedulerState: SchedulerState = {
  isRunning: false,
  startedAt: null,
  lastScanTime: null,
  lastScanResult: null,
  nextScheduledScan: null,
  scanIntervalHours: SCHEDULER_CONFIG.SCAN_INTERVAL_HOURS,
  isCurrentlyImporting: false,
};

/** 获取 scheduler 当前运行状态（用于 API 可观测性） */
export function getSchedulerStatus(): Readonly<SchedulerState> {
  return {
    ...schedulerState,
    isCurrentlyImporting: isImporting(),
  };
}

export function isImporting() {
  return !!globalThis.importing;
}

export function setImporting(value: boolean) {
  if (globalThis.importingTimeout) {
    clearTimeout(globalThis.importingTimeout);
    globalThis.importingTimeout = undefined;
  }
  globalThis.importing = value;
  schedulerState.isCurrentlyImporting = value;
  if (value) {
    globalThis.importingTimeout = setTimeout(() => {
      console.warn("[Scheduler] 导入本地状态超时（2 小时），强制释放防止死锁");
      globalThis.importing = false;
      globalThis.importingTimeout = undefined;
      schedulerState.isCurrentlyImporting = false;
    }, IMPORT_LOCK_TIMEOUT_MS);
    globalThis.importingTimeout.unref?.();
  }
}

/** 计算下次扫描时间并更新状态 */
function updateNextScanTime() {
  const intervalMs = SCHEDULER_CONFIG.SCAN_INTERVAL_HOURS * 60 * 60 * 1000;
  schedulerState.nextScheduledScan = new Date(
    Date.now() + intervalMs,
  ).toISOString();
}

/**
 * 启动定时调度器
 * 仅在 Node.js 运行时执行
 */
export function startScheduler() {
  if (globalThis.schedulerStarted) return;
  globalThis.schedulerStarted = true;

  schedulerState.isRunning = true;
  schedulerState.startedAt = new Date().toISOString();
  schedulerState.scanIntervalHours = SCHEDULER_CONFIG.SCAN_INTERVAL_HOURS;

  console.info(
    `[Scheduler] ✅ 定时扫描任务已启动，间隔: ${SCHEDULER_CONFIG.SCAN_INTERVAL_HOURS} 小时`,
  );

  // 立即执行一次初始化扫描
  setTimeout(() => performAutoScan(), 5000);

  // 设置循环
  const intervalMs = SCHEDULER_CONFIG.SCAN_INTERVAL_HOURS * 60 * 60 * 1000;
  setInterval(() => performAutoScan(), intervalMs);
  updateNextScanTime();

  // 启动 Token / 验证码清理定时任务（每天凌晨 2:00）
  startTokenCleanupJob();

  // 启动过期一起看房间清理定时任务（每 30 分钟）
  startWatchRoomCleanupJob();
}

/**
 * 手动触发一次全量扫描（供 API 调用）
 * 返回扫描是否成功启动
 */
export async function triggerManualScan(): Promise<{
  triggered: boolean;
  message: string;
}> {
  if (isImporting()) {
    return {
      triggered: false,
      message: "当前已有导入任务正在执行，请稍后再试",
    };
  }

  // 异步启动扫描，不阻塞响应
  performAutoScan().catch((err) => {
    console.error("[Scheduler] 手动触发的扫描异常:", err);
  });

  return {
    triggered: true,
    message: "手动扫描已触发，正在后台执行",
  };
}

/**
 * 执行自动全量扫描
 */
async function performAutoScan() {
  if (isImporting()) {
    console.info("[Scheduler] 正在进行其它导入任务，跳过本次自动扫描");
    return;
  }

  const locked = await withDistributedLock(
    "import",
    IMPORT_LOCK_LEASE_SECONDS,
    async (signal) => {
      await performAutoScanLocked(signal);
      return true;
    },
  );

  if (!locked) {
    console.info("[Scheduler] 其它实例正在导入，跳过本次自动扫描");
  }
}

async function performAutoScanLocked(signal: AbortSignal) {
  const scanStartTime = Date.now();
  console.info("[Scheduler] 开始执行定时全量扫描记录更新...");
  setImporting(true);

  try {
    // 1. 获取所有剧集目录
    const series = await prisma.series.findMany({
      select: { openlistConfigId: true, sourcePath: true, title: true },
    });

    // 2. 获取所有音乐专辑目录
    const albums = await prisma.album.findMany({
      select: { openlistConfigId: true, sourcePath: true, title: true },
    });

    const allTasks = [
      ...series.map((s) => ({
        configId: s.openlistConfigId,
        path: s.sourcePath,
        title: s.title,
      })),
      ...albums.map((a) => ({
        configId: a.openlistConfigId,
        path: a.sourcePath,
        title: a.title,
      })),
    ];

    let successCount = 0;
    let failCount = 0;

    for (const task of allTasks) {
      if (signal.aborted) {
        console.warn("[Scheduler] 分布式导入锁已丢失或任务被取消，提前终止剩余扫描");
        break;
      }
      try {
        await runImportTask(task.configId, task.path, task.title, { signal });
        successCount++;
      } catch (err) {
        console.error(`[Scheduler] 扫描路径失败: ${task.path}`, err);
        failCount++;
      }
    }

    const durationMs = Date.now() - scanStartTime;

    // 更新可观测状态
    schedulerState.lastScanTime = new Date().toISOString();
    schedulerState.lastScanResult = {
      success: failCount === 0,
      successCount,
      failCount,
      totalTasks: allTasks.length,
      durationMs,
    };
    updateNextScanTime();

    console.info(
      `[Scheduler] 定时扫描完成。成功: ${successCount}, 失败: ${failCount}, 耗时: ${durationMs}ms`,
    );
  } catch (err) {
    const durationMs = Date.now() - scanStartTime;
    schedulerState.lastScanTime = new Date().toISOString();
    schedulerState.lastScanResult = {
      success: false,
      successCount: 0,
      failCount: 0,
      totalTasks: 0,
      durationMs,
    };
    console.error("[Scheduler] 定时扫描任务崩溃:", err);
  } finally {
    setImporting(false);
  }
}

/**
 * Token 清理定时任务
 * 每天凌晨 2:00 清理过期的 Token 黑名单记录
 */
declare global {
  var cleanupJobHandle: NodeJS.Timeout | undefined;
}

function startTokenCleanupJob() {
  if (globalThis.cleanupJobHandle) {
    console.warn("[Scheduler] Token 清理任务已运行");
    return;
  }

  const scheduleNextRun = () => {
    const now = new Date();
    const next = new Date();
    next.setHours(2, 0, 0, 0); // 凌晨 2:00

    // 如果今天 2:00 已过，则安排明天的 2:00
    if (next <= now) {
      next.setDate(next.getDate() + 1);
    }

    const delay = next.getTime() - now.getTime();

    globalThis.cleanupJobHandle = setTimeout(async () => {
      try {
        await withDistributedLock("cleanup-auth-tokens", 120, async () => {
          console.info("[Scheduler] 开始清理过期 Token、验证码与密码重置记录");
          const nowDate = new Date();
          const [blacklistedCount, verificationResult, resetResult] =
            await Promise.all([
              cleanupExpiredTokens(),
              prisma.verificationToken.deleteMany({
                where: { expiresAt: { lt: nowDate } },
              }),
              prisma.passwordResetToken.deleteMany({
                where: {
                  OR: [
                    { expiresAt: { lt: nowDate } },
                    { used: true },
                  ],
                },
              }),
            ]);
          console.info(
            `[Scheduler] 认证令牌清理完成：黑名单 ${blacklistedCount} 条，邮箱验证码 ${verificationResult.count} 条，密码重置令牌 ${resetResult.count} 条`,
          );
          return true;
        });
      } catch (err) {
        console.error("[Scheduler] Token 清理失败:", err);
      }

      // 安排下一次运行
      scheduleNextRun();
    }, delay);
    globalThis.cleanupJobHandle.unref?.();

    console.info(
      `[Scheduler] Token 清理任务已安排，下次运行时间: ${next.toISOString()}`,
    );
  };

  scheduleNextRun();
}

function startWatchRoomCleanupJob() {
  if (globalThis.watchRoomCleanupHandle) {
    return;
  }

  const runCleanup = async () => {
    try {
      await withDistributedLock("cleanup-watch-rooms", 60, async () => {
        await WatchRoomService.cleanupExpiredRooms();
        return true;
      });
    } catch (err) {
      console.error("[Scheduler] 过期一起看房间清理失败:", err);
    }
  };

  // 启动后延迟 30 秒先清理一次历史遗留过期房间，之后每 30 分钟运行一次
  const initialTimer = setTimeout(() => void runCleanup(), 30_000);
  initialTimer.unref?.();

  globalThis.watchRoomCleanupHandle = setInterval(
    () => void runCleanup(),
    WATCH_ROOM_CLEANUP_INTERVAL_MS,
  );
  globalThis.watchRoomCleanupHandle.unref?.();
}

export function stopTokenCleanupJob() {
  if (globalThis.cleanupJobHandle) {
    clearTimeout(globalThis.cleanupJobHandle);
    globalThis.cleanupJobHandle = undefined;
    console.info("[Scheduler] Token 清理任务已停止");
  }
  if (globalThis.watchRoomCleanupHandle) {
    clearInterval(globalThis.watchRoomCleanupHandle);
    globalThis.watchRoomCleanupHandle = undefined;
  }
}
