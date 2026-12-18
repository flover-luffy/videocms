import { NextRequest, NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import {
  performanceMonitor,
  generatePerformanceReport,
} from "@/lib/performance-monitor";
import { requireAdmin } from "@/lib/auth/require-auth";
import { logger } from "@/lib/logger";
import { AppError } from "@/lib/errors";

const MAX_ENDPOINT_QUERY_LENGTH = 200;

/**
 * 性能监控 API
 * GET /api/admin/performance
 */
export const GET = withApiHandler(async (request: NextRequest) => {
  await requireAdmin(request);
  const url = new URL(request.url);
  const endpoint = url.searchParams.get("endpoint");
  const type = url.searchParams.get("type") || "global"; // global, endpoint, slowest, errors, trends

  try {
    let data: unknown;

    switch (type) {
      case "endpoint":
        if (!endpoint || endpoint.trim().length === 0) {
          return NextResponse.json(
            { error: "endpoint 参数必需（当type=endpoint时）" },
            { status: 400 },
          );
        }
        if (endpoint.length > MAX_ENDPOINT_QUERY_LENGTH) {
          return NextResponse.json(
            { error: `endpoint 参数长度不能超过 ${MAX_ENDPOINT_QUERY_LENGTH} 字符` },
            { status: 400 },
          );
        }
        data = performanceMonitor.getEndpointMetrics(endpoint);
        break;

      case "endpoints":
        data = performanceMonitor.getEndpointsList();
        break;

      case "slowest":
        data = performanceMonitor.getSlowestRequests(20);
        break;

      case "errors":
        data = performanceMonitor.getRecentErrors(30);
        break;

      case "trends": {
        const rawInterval = url.searchParams.get("interval") ?? "60";
        if (!/^\d+$/.test(rawInterval)) {
          return NextResponse.json(
            { error: "interval 参数必须为 1 到 86400 之间的正整数" },
            { status: 400 },
          );
        }
        const interval = Number(rawInterval);
        if (!Number.isSafeInteger(interval) || interval < 1 || interval > 86400) {
          return NextResponse.json(
            { error: "interval 参数必须为 1 到 86400 之间的正整数" },
            { status: 400 },
          );
        }
        data = performanceMonitor.getTrendMetrics(interval);
        break;
      }

      case "report":
        data = generatePerformanceReport();
        break;

      case "global":
      default:
        data = performanceMonitor.getGlobalMetrics();
        break;
    }

    return NextResponse.json({
      success: true,
      type,
      timestamp: Date.now(),
      metricsCount: performanceMonitor.getMetricsCount(),
      data,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.error("[AdminPerformance] 查询性能监控失败", err);
    return NextResponse.json(
      {
        success: false,
        error: "获取性能监控数据失败",
      },
      { status: 500 },
    );
  }
});

/**
 * 清空性能监控数据
 * DELETE /api/admin/performance
 */
export const DELETE = withApiHandler(async (request: NextRequest) => {
  await requireAdmin(request);
  try {
    performanceMonitor.clear();
    return NextResponse.json({
      success: true,
      message: "性能监控数据已清空",
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.error("[AdminPerformance] 清空性能监控数据失败", err);
    return NextResponse.json(
      {
        success: false,
        error: "清空性能监控数据失败",
      },
      { status: 500 },
    );
  }
});
