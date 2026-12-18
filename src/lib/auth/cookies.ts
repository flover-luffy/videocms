/**
 * 认证 Cookie 工具函数
 * 统一 login 和 register 接口设置双 Cookie 的行为
 */
import type { NextResponse } from "next/server";

interface SetAuthCookiesOptions {
  accessToken: string;
  refreshToken: string;
  /** 是否为 HTTPS 环境（默认通过 NODE_ENV 判断） */
  secure?: boolean;
}

import { JWT_CONFIG } from "@/config";

/**
 * 判断是否应为 Cookie 设置 Secure 标志（默认 Fail-Closed）：
 * 仅在显式 development / test 环境或设置 COOKIE_SECURE=false 时允许非 HTTPS，
 * 避免 staging 或遗漏 NODE_ENV 时静默降级。
 */
export function shouldUseSecureCookies(): boolean {
  if (process.env.COOKIE_SECURE === "false") {
    return false;
  }
  return (
    process.env.NODE_ENV !== "development" &&
    process.env.NODE_ENV !== "test"
  );
}

/**
 * 统一将 access_token 和 refresh_token 写入 HttpOnly Cookie
 * @param res   NextResponse 实例
 * @param opts  Token 选项
 */
export function setAuthCookies(
  res: NextResponse,
  opts: SetAuthCookiesOptions,
): void {
  const isSecure = opts.secure ?? shouldUseSecureCookies();

  const baseOptions = {
    httpOnly: true,
    secure: isSecure,
    sameSite: "lax" as const,
  };

  res.cookies.set("access_token", opts.accessToken, {
    ...baseOptions,
    path: "/",
    maxAge: JWT_CONFIG.ACCESS_TOKEN_MAX_AGE,
  });

  res.cookies.set("refresh_token", opts.refreshToken, {
    ...baseOptions,
    path: "/api/auth",
    maxAge: JWT_CONFIG.REFRESH_TOKEN_MAX_AGE,
  });
}
