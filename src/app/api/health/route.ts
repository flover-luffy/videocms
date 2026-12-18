import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import logger from "@/lib/logger";

export const dynamic = "force-dynamic";

interface PublicHealthResponse {
  status: "healthy" | "unhealthy";
  timestamp: string;
}

// 短时缓存数据库探活结果（3 秒），防止高频访问 /api/health 放大数据库查询压力
const HEALTH_CACHE_TTL_MS = 3000;
let cachedDbHealthy: { ok: boolean; expiresAt: number } | null = null;

async function isDatabaseHealthy(): Promise<boolean> {
  const now = Date.now();
  if (cachedDbHealthy && now < cachedDbHealthy.expiresAt) {
    return cachedDbHealthy.ok;
  }

  try {
    await prisma.$queryRaw`SELECT 1`;
    cachedDbHealthy = { ok: true, expiresAt: now + HEALTH_CACHE_TTL_MS };
    return true;
  } catch (err) {
    logger.error("[Health] 数据库检查失败:", err);
    cachedDbHealthy = { ok: false, expiresAt: now + HEALTH_CACHE_TTL_MS };
    return false;
  }
}

/**
 * 公开健康检查端点
 * GET /api/health
 * 仅返回最小化存活状态，不向匿名请求泄露内存水位、DB 延迟或内部异常细节。
 */
export async function GET(): Promise<NextResponse<PublicHealthResponse>> {
  const dbHealthy = await isDatabaseHealthy();
  const overallStatus: PublicHealthResponse["status"] = dbHealthy
    ? "healthy"
    : "unhealthy";

  const response: PublicHealthResponse = {
    status: overallStatus,
    timestamp: new Date().toISOString(),
  };

  return NextResponse.json(response, {
    status: overallStatus === "healthy" ? 200 : 503,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
