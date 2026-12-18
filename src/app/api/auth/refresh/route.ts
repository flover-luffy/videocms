import { NextRequest, NextResponse } from "next/server";
import { verifyToken, signAccessToken, signRefreshToken } from "@/lib/auth/jwt";
import { withApiHandler } from "@/lib/api-handler";
import { setAuthCookies, shouldUseSecureCookies } from "@/lib/auth/cookies";
import { CsrfProtection } from "@/lib/csrf-protection";
import { prisma } from "@/lib/db";
import {
  consumeRefreshTokenAtomically,
  invalidateAllUserTokens,
} from "@/lib/auth/token-blacklist";
import { AuditAction, AuditLogger } from "@/lib/audit-logger";
import { getClientIp } from "@/lib/server-utils";

async function clearAuthCookies(res: NextResponse): Promise<void> {
  const baseOptions = {
    httpOnly: true,
    secure: shouldUseSecureCookies(),
    sameSite: "lax" as const,
    maxAge: 0,
  };
  res.cookies.set("refresh_token", "", { ...baseOptions, path: "/api/auth" });
  res.cookies.set("refresh_token", "", { ...baseOptions, path: "/" });
  res.cookies.set("access_token", "", { ...baseOptions, path: "/" });
  await CsrfProtection.setCsrfCookie(res, "anon");
}

/**
 * 令牌刷新端点
 * POST /api/auth/refresh
 * 使用刷新令牌获取新的访问令牌和新的刷新令牌 (Token Rotation)
 */
export const POST = withApiHandler(async (request: NextRequest) => {
  const refreshToken = request.cookies.get("refresh_token")?.value;

  if (!refreshToken) {
    return NextResponse.json({ error: "未提供刷新令牌" }, { status: 401 });
  }

  // 1. 严格校验签名、过期时间、iss/aud 及 tokenType === "refresh"
  const payload = await verifyToken(refreshToken, {
    checkRevocation: false,
    expectedType: "refresh",
  });
  if (
    !payload ||
    !payload.jti ||
    !payload.exp ||
    typeof payload.iat !== "number"
  ) {
    const res = NextResponse.json(
      { error: "刷新令牌已过期或无效" },
      { status: 401 },
    );
    await clearAuthCookies(res);
    return res;
  }

  // 2. 查询用户最新状态（防止已删除/已降权/已全局失效用户继续换发新令牌）
  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: {
      id: true,
      email: true,
      role: true,
      tokenInvalidatedAt: true,
    },
  });

  if (!user) {
    const res = NextResponse.json(
      { error: "账号不存在或已失效，请重新登录" },
      { status: 401 },
    );
    await clearAuthCookies(res);
    return res;
  }

  // 3. 校验用户级全局失效时间 tokenInvalidatedAt（密码重置、盗用强制登出等）
  if (user.tokenInvalidatedAt) {
    const invalidatedTimestamp = Math.floor(
      user.tokenInvalidatedAt.getTime() / 1000,
    );
    if (payload.iat < invalidatedTimestamp) {
      const res = NextResponse.json(
        { error: "会话已失效，请重新登录" },
        { status: 401 },
      );
      await clearAuthCookies(res);
      return res;
    }
  }

  // 4. 原子消费旧刷新令牌（消除并发 TOCTOU 竞态并检测重复使用）
  const claimed = await consumeRefreshTokenAtomically(
    refreshToken,
    new Date(payload.exp * 1000),
  );

  if (!claimed) {
    // 检测到可疑的盗用或并发复用行为：立即全局撤销该用户全部会话并写入安全审计日志
    await invalidateAllUserTokens(user.id);
    await AuditLogger.log({
      action: AuditAction.TOKEN_REUSE_DETECTED,
      userId: user.id,
      userEmail: user.email,
      ipAddress: getClientIp(request),
      resourceType: "refresh_token",
      details: { jti: payload.jti },
      status: "failure",
      errorMessage: "refresh_token_reuse_detected",
    });
    const res = NextResponse.json(
      { error: "刷新令牌异常：检测到多次使用" },
      { status: 403 },
    );
    await clearAuthCookies(res);
    return res;
  }

  // 5. 使用数据库中的最新邮箱和角色签发全新双令牌
  const tokenPayload = {
    userId: user.id,
    email: user.email,
    role: user.role,
  };

  const [newAccessToken, newRefreshToken] = await Promise.all([
    signAccessToken(tokenPayload),
    signRefreshToken(tokenPayload),
  ]);

  const res = NextResponse.json({
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
    },
  });

  // 更新双令牌 Cookie 并轮换会话绑定 CSRF Token
  setAuthCookies(res, {
    accessToken: newAccessToken,
    refreshToken: newRefreshToken,
  });
  await CsrfProtection.setCsrfCookie(res, `u:${user.id}`);

  return res;
});
