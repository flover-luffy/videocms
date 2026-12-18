import { NextRequest, NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { verifyToken } from "@/lib/auth/jwt";
import { extractBearerToken } from "@/lib/auth/request-token";
import { addToBlacklist } from "@/lib/auth/token-blacklist";
import { shouldUseSecureCookies } from "@/lib/auth/cookies";
import { CsrfProtection } from "@/lib/csrf-protection";
import { AuditAction, AuditLogger } from "@/lib/audit-logger";
import { getClientIp } from "@/lib/server-utils";

/**
 * 用户退出登录 API
 * POST /api/auth/logout
 */
export const POST = withApiHandler(async (request: NextRequest) => {
  const cookieAccessToken = request.cookies.get("access_token")?.value;
  const bearerAccessToken = extractBearerToken(request);
  const refreshToken = request.cookies.get("refresh_token")?.value;

  const accessTokens = new Set<string>(
    [cookieAccessToken, bearerAccessToken].filter(
      (token): token is string => Boolean(token),
    ),
  );

  let logoutUserId: number | undefined;
  let logoutUserEmail: string | undefined;

  // 仅将验签通过且未过期的真实令牌加入黑名单，防止未认证请求写入垃圾数据
  for (const accessToken of accessTokens) {
    const payload = await verifyToken(accessToken, {
      checkRevocation: false,
      expectedType: "access",
    });
    if (payload?.userId) {
      logoutUserId = payload.userId;
      logoutUserEmail = payload.email;
    }
    if (payload?.exp && payload.exp * 1000 > Date.now()) {
      await addToBlacklist(
        accessToken,
        new Date(payload.exp * 1000),
        "logout",
      ).catch(() => {
        // 忽略错误，继续处理
      });
    }
  }

  if (refreshToken) {
    const payload = await verifyToken(refreshToken, {
      checkRevocation: false,
      expectedType: "refresh",
    });
    if (payload?.userId && !logoutUserId) {
      logoutUserId = payload.userId;
      logoutUserEmail = payload.email;
    }
    if (payload?.exp && payload.exp * 1000 > Date.now()) {
      await addToBlacklist(
        refreshToken,
        new Date(payload.exp * 1000),
        "logout",
      ).catch(() => {
        // 忽略错误，继续处理
      });
    }
  }

  if (logoutUserId) {
    await AuditLogger.log({
      action: AuditAction.USER_LOGOUT,
      userId: logoutUserId,
      userEmail: logoutUserEmail,
      ipAddress: getClientIp(request),
      status: "success",
    });
  }

  const res = NextResponse.json({ success: true, message: "登出成功" });
  const isSecure = shouldUseSecureCookies();

  // 清除 HttpOnly Cookie 并重置匿名态 CSRF Token
  res.cookies.set("refresh_token", "", {
    httpOnly: true,
    secure: isSecure,
    sameSite: "lax",
    maxAge: 0,
    path: "/api/auth",
  });
  res.cookies.set("refresh_token", "", {
    httpOnly: true,
    secure: isSecure,
    sameSite: "lax",
    maxAge: 0,
    path: "/",
  });
  res.cookies.set("access_token", "", {
    httpOnly: true,
    secure: isSecure,
    sameSite: "lax",
    maxAge: 0,
    path: "/",
  });
  await CsrfProtection.setCsrfCookie(res, "anon");

  return res;
});
