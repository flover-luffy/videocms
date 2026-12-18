import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { importSPKI, jwtVerify } from "jose";
import { addSecurityHeaders, buildCspHeader } from "@/lib/security-headers";
import { CsrfProtection } from "@/lib/csrf-protection";
import { createRateLimiter } from "@/lib/rate-limit";
import {
  applyCorsHeaders,
  isCrossOriginRequest,
  resolveCorsOrigin,
} from "@/lib/cors";

const JWT_ALG = "RS256";
const JWT_ISSUER = process.env.JWT_ISSUER || "videocms";
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || "videocms-web";

/**
 * 公开认证写接口及令牌刷新/登出接口：
 * 因 refresh_token 绑定 Path=/api/auth，access_token 过期后访问任意页面会以 anon 重签 CSRF Cookie；
 * 随后发起下列请求时浏览器会携带 refresh_token，需同时允许当前会话绑定签名与 anon 签名，
 * 避免刷新与重新登录 403 死锁（仍有严格同源 Origin + Double Submit Cookie 防护）。
 * 已认证业务写接口（/api/user/*、/api/admin/* 等）不在此列，始终要求绑定 u:<id>。
 */
const CSRF_ANON_COMPATIBLE_AUTH_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/forgot-password",
  "/api/auth/reset-password",
  "/api/auth/send-code",
  "/api/auth/refresh",
  "/api/auth/logout",
]);

const jwtPublicKey = normalizePublicKey(process.env.JWT_PUBLIC_KEY);
let publicKeyPromise: ReturnType<typeof importSPKI> | null = null;

// 统一复用分布式原子限流器（Redis Lua 原子计数，无 Redis 时回退内存 LRU），避免多实例双轨不一致；
// 登录专项频控（ip+email 5次/15m、单 IP 20次/15m）统一收口在 /api/auth/login/route.ts。
const apiRateLimiter = createRateLimiter({
  name: "proxy-api",
  maxRequests: 60,
  windowMs: 60 * 1000,
  maxCacheSize: 20_000,
});

export function resolveAcceptedCsrfScopes(
  pathname: string,
  sessionScope: string,
): string[] {
  if (
    sessionScope !== "anon" &&
    CSRF_ANON_COMPATIBLE_AUTH_PATHS.has(pathname)
  ) {
    return [sessionScope, "anon"];
  }
  return [sessionScope];
}

function normalizePublicKey(value: string | undefined): string {
  const raw = value?.trim();
  if (!raw) {
    throw new Error("[FATAL] JWT_PUBLIC_KEY is not configured");
  }
  if (/(fallback|replace[_-]?with|placeholder|changeme|dummy|example)/i.test(raw)) {
    throw new Error("[FATAL] JWT_PUBLIC_KEY uses an insecure placeholder value");
  }

  const pem = raw.includes("-----BEGIN")
    ? raw.replace(/\\n/g, "\n")
    : atob(raw).replace(/\\n/g, "\n");

  if (!pem.includes("-----BEGIN PUBLIC KEY-----")) {
    throw new Error("[FATAL] JWT_PUBLIC_KEY must be a PEM key or base64 encoded PEM");
  }

  return pem;
}

function getJwtPublicKey() {
  publicKeyPromise ??= importSPKI(jwtPublicKey, JWT_ALG);
  return publicKeyPromise;
}

function finalizeEarlyResponse(
  response: NextResponse,
  pathname: string,
  allowedOrigin: string | null,
  includeMaxAge = false,
): NextResponse {
  if (pathname.startsWith("/api/")) {
    applyCorsHeaders(response, allowedOrigin, includeMaxAge);
  }
  return addSecurityHeaders(response, undefined, pathname);
}

function extractBearerToken(request: NextRequest): string | null {
  const authorization = request.headers.get("Authorization");
  if (!authorization) return null;

  const match = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(
    authorization.trim(),
  );
  return match?.[1] ?? null;
}

function handleUnauthorized(
  request: NextRequest,
  allowedOrigin: string | null,
) {
  const { pathname } = request.nextUrl;

  if (pathname.startsWith("/api/")) {
    const response = NextResponse.json(
      { error: "Unauthorized or insufficient permissions" },
      { status: 401 },
    );
    return finalizeEarlyResponse(response, pathname, allowedOrigin);
  }

  const url = request.nextUrl.clone();
  url.pathname = "/login";
  url.searchParams.set("callbackUrl", pathname);
  return finalizeEarlyResponse(NextResponse.redirect(url), pathname, null);
}

async function resolveSessionContext(request: NextRequest): Promise<{
  sessionScope: string;
  verifiedRole: string | null;
  hasValidAccessToken: boolean;
}> {
  const token =
    request.cookies.get("access_token")?.value || extractBearerToken(request);
  if (token) {
    try {
      const { payload } = await jwtVerify(token, await getJwtPublicKey(), {
        algorithms: [JWT_ALG],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });

      if (payload.tokenType === "access" && typeof payload.userId === "number") {
        return {
          sessionScope: `u:${payload.userId}`,
          verifiedRole: typeof payload.role === "string" ? payload.role : null,
          hasValidAccessToken: true,
        };
      }
    } catch {
      // access_token 过期或无效时继续尝试以 refresh_token 推导 CSRF 会话绑定（不授予访问权限）
    }
  }

  const refreshToken = request.cookies.get("refresh_token")?.value;
  if (refreshToken) {
    try {
      const { payload } = await jwtVerify(refreshToken, await getJwtPublicKey(), {
        algorithms: [JWT_ALG],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });

      if (payload.tokenType === "refresh" && typeof payload.userId === "number") {
        return {
          sessionScope: `u:${payload.userId}`,
          verifiedRole: null,
          hasValidAccessToken: false,
        };
      }
    } catch {
      // refresh_token 无效则回退匿名态
    }
  }

  return { sessionScope: "anon", verifiedRole: null, hasValidAccessToken: false };
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const isApiPath = pathname.startsWith("/api/");
  const allowedOrigin = isApiPath ? resolveCorsOrigin(request) : null;

  if (request.method === "OPTIONS") {
    if (!isApiPath || (isCrossOriginRequest(request) && !allowedOrigin)) {
      const denied = NextResponse.json(
        { error: "CORS origin not allowed" },
        { status: 403 },
      );
      return finalizeEarlyResponse(denied, pathname, null);
    }
    const response = new NextResponse(null, { status: 204 });
    return finalizeEarlyResponse(response, pathname, allowedOrigin, true);
  }

  const session = await resolveSessionContext(request);
  const acceptedCsrfScopes = resolveAcceptedCsrfScopes(
    pathname,
    session.sessionScope,
  );

  const csrfError = await CsrfProtection.middleware(
    request,
    acceptedCsrfScopes,
  );
  if (csrfError) {
    return finalizeEarlyResponse(csrfError, pathname, allowedOrigin);
  }

  if (isApiPath) {
    const apiRateLimitResponse = await apiRateLimiter(request);
    if (apiRateLimitResponse) {
      return finalizeEarlyResponse(
        apiRateLimitResponse,
        pathname,
        allowedOrigin,
      );
    }
  }

  const isAdminPath =
    pathname.startsWith("/admin") || pathname.startsWith("/api/admin");
  const isUserPath =
    pathname.startsWith("/profile") ||
    pathname.startsWith("/history") ||
    pathname.startsWith("/favorites") ||
    pathname.startsWith("/api/user");

  if (isAdminPath || isUserPath) {
    if (!session.hasValidAccessToken) {
      return handleUnauthorized(request, allowedOrigin);
    }

    if (isAdminPath && session.verifiedRole !== "admin") {
      return handleUnauthorized(request, allowedOrigin);
    }
  }

  const nonce = btoa(crypto.randomUUID());
  const csp = buildCspHeader(nonce);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  // Next.js App Router 从请求头 Content-Security-Policy 中提取 nonce 并自动注入页面 <script>
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  const hasValidCsrf = await CsrfProtection.hasValidCsrfCookie(
    request,
    session.sessionScope,
  );
  if (!hasValidCsrf) {
    await CsrfProtection.setCsrfCookie(response, session.sessionScope);
  }

  if (isApiPath) {
    applyCorsHeaders(response, allowedOrigin);
  }
  return addSecurityHeaders(response, nonce, pathname, csp);
}

export const config = {
  matcher: [
    "/api/:path*",
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|woff|woff2|css|js|mp4|webm|mkv)$).*)",
  ],
};
