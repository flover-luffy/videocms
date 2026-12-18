import { NextRequest, NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import {
  getCacheDiagnostics,
  checkRedisConnection,
  searchCache,
} from "@/lib/cache";
import { requireAdmin } from "@/lib/auth/require-auth";
import { logger } from "@/lib/logger";
import { AppError } from "@/lib/errors";

type CacheTestResult = {
  testStartTime: string;
  write?: string;
  read?: string;
  dataMatch?: boolean;
  cleanup?: string;
  error?: string;
  status?: string;
  cacheSize?: number | string;
};

type CacheDiagnosticsSummary = {
  redisConfigured?: boolean;
  redisConnected?: string;
};

/**
 * 缓存只读诊断接口（严格幂等，不产生写入副作用）
 * GET /api/admin/cache-diagnostics
 */
export const GET = withApiHandler(async (request: NextRequest) => {
  await requireAdmin(request);
  try {
    const diagnostics = await getCacheDiagnostics();
    const redisConnected = await checkRedisConnection();
    const diagnosticsWithConnection = {
      ...diagnostics,
      redisConnected: redisConnected ? "✅ 已连接" : "❌ 未连接",
    };

    const cacheTest: CacheTestResult = {
      testStartTime: new Date().toISOString(),
      status: "read-only (use POST to run write/read probe)",
    };

    try {
      cacheTest.cacheSize = await searchCache.size();
    } catch (err) {
      logger.warn("[CacheDiagnostics] 获取缓存大小失败", err);
      cacheTest.cacheSize = "获取失败";
    }

    return NextResponse.json({
      success: true,
      systemDiagnostics: diagnosticsWithConnection,
      cacheTest,
      recommendation: getRecommendation(diagnosticsWithConnection, cacheTest),
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.error("[CacheDiagnostics] 只读诊断失败", err);
    return NextResponse.json(
      {
        success: false,
        error: "缓存诊断检查失败",
      },
      { status: 500 },
    );
  }
});

/**
 * 缓存主动读写探测接口（状态变更操作使用 POST，受 CSRF 保护）
 * POST /api/admin/cache-diagnostics
 */
export const POST = withApiHandler(async (request: NextRequest) => {
  await requireAdmin(request);
  try {
    const diagnostics = await getCacheDiagnostics();
    const redisConnected = await checkRedisConnection();
    const diagnosticsWithConnection = {
      ...diagnostics,
      redisConnected: redisConnected ? "✅ 已连接" : "❌ 未连接",
    };

    const testKey = "cache-diagnostic-test";
    const testValue = {
      test: true,
      timestamp: Date.now(),
    };

    const cacheTest: CacheTestResult = {
      testStartTime: new Date().toISOString(),
    };

    try {
      await searchCache.set(testKey, testValue, 60);
      cacheTest.write = "✅ 成功";

      await new Promise((resolve) => setTimeout(resolve, 100));

      const retrieved = await searchCache.get(testKey);
      if (
        retrieved &&
        typeof retrieved === "object" &&
        "test" in retrieved &&
        retrieved.test === true
      ) {
        cacheTest.read = "✅ 成功";
        cacheTest.dataMatch = true;
      } else {
        cacheTest.read = "❌ 失败";
        cacheTest.dataMatch = false;
      }

      await searchCache.delete(testKey);
      cacheTest.cleanup = "✅ 完成";
    } catch (err) {
      logger.warn("[CacheDiagnostics] 缓存读写测试异常", err);
      cacheTest.error = "缓存读写探测异常";
      cacheTest.status = "❌ 异常";
    }

    try {
      cacheTest.cacheSize = await searchCache.size();
    } catch (err) {
      logger.warn("[CacheDiagnostics] 获取缓存大小失败", err);
      cacheTest.cacheSize = "获取失败";
    }

    return NextResponse.json({
      success: true,
      systemDiagnostics: diagnosticsWithConnection,
      cacheTest,
      recommendation: getRecommendation(diagnosticsWithConnection, cacheTest),
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.error("[CacheDiagnostics] 主动探测失败", err);
    return NextResponse.json(
      {
        success: false,
        error: "缓存主动探测失败",
      },
      { status: 500 },
    );
  }
});

function getRecommendation(
  diagnostics: CacheDiagnosticsSummary,
  cacheTest: CacheTestResult,
): string {
  const issues: string[] = [];

  if (diagnostics.redisConfigured === false) {
    issues.push("Redis 未配置，系统使用内存缓存");
  }

  if (diagnostics.redisConnected?.includes("未连接")) {
    issues.push("⚠️ Redis 已配置但未连接，检查网络/Redis 服务");
  }

  if (cacheTest.read === "❌ 失败") {
    issues.push("⚠️ 缓存读写测试失败，可能的原因：Redis 故障、权限问题");
  }

  if (issues.length === 0) {
    return "✅ 缓存系统运行正常，Redis 已正确配置并可用。";
  }

  return issues.join(" | ");
}
