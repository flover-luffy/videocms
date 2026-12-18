import { NextRequest, NextResponse } from "next/server";
import { RATE_LIMIT_CONFIG } from "@/config";
import { getClientIp } from "@/lib/server-utils";
import { atomicFixedWindowIncrement } from "@/lib/cache";

/**
 * 速率限制配置
 */
interface RateLimitConfig {
  maxRequests: number; // 最大请求数
  windowMs: number; // 时间窗口（毫秒）
  maxCacheSize?: number; // 最大缓存条目数
  name?: string; // 分布式缓存命名空间
}

/**
 * 创建速率限制中间件
 * Redis 可用时通过 Lua 脚本原子 INCR+PEXPIRE；否则回退到当前进程同步原子计数。
 * 计数存储与业务缓存隔离，不会被管理员清空业务缓存误删。
 */
export function createRateLimiter(config: RateLimitConfig) {
  const { maxRequests, windowMs, maxCacheSize = 10000 } = config;
  const namespace = `rate-limit-${config.name ?? `${maxRequests}-${windowMs}`}`;

  return async (request: NextRequest) => {
    const ip = getClientIp(request);
    const now = Date.now();
    const { count, resetTime } = await atomicFixedWindowIncrement(
      namespace,
      ip,
      windowMs,
      maxCacheSize,
    );

    if (count > maxRequests) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((resetTime - now) / 1000),
      );
      return NextResponse.json(
        { error: "请求过于频繁，请稍后再试" },
        {
          status: 429,
          headers: {
            "Retry-After": retryAfterSeconds.toString(),
            "X-RateLimit-Limit": maxRequests.toString(),
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": resetTime.toString(),
          },
        },
      );
    }

    return null;
  };
}

/**
 * 预定义的速率限制配置
 */
export const RATE_LIMITS = {
  // 搜索端点
  search: {
    name: "search",
    maxRequests: RATE_LIMIT_CONFIG.SEARCH.maxRequests,
    windowMs: RATE_LIMIT_CONFIG.SEARCH.windowMs,
  },

  // 导入端点
  import: {
    name: "import",
    maxRequests: RATE_LIMIT_CONFIG.IMPORT.maxRequests,
    windowMs: RATE_LIMIT_CONFIG.IMPORT.windowMs,
  },

  // 播放进度
  progress: {
    name: "progress",
    maxRequests: RATE_LIMIT_CONFIG.PROGRESS.maxRequests,
    windowMs: RATE_LIMIT_CONFIG.PROGRESS.windowMs,
  },

  // 通用 API
  api: {
    name: "api",
    maxRequests: RATE_LIMIT_CONFIG.API.maxRequests,
    windowMs: RATE_LIMIT_CONFIG.API.windowMs,
  },
  // 认证相关（登录、找回密码等）
  auth: {
    name: "auth",
    maxRequests: RATE_LIMIT_CONFIG.AUTH.maxRequests,
    windowMs: RATE_LIMIT_CONFIG.AUTH.windowMs,
  },
};
