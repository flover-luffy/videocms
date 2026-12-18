import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { importSPKI, jwtVerify } from "jose";
import { addSecurityHeaders, buildCspHeader } from "@/lib/security-headers";
import { CsrfProtection } from "@/lib/csrf-protection";
import { getClientIp } from "@/lib/server-utils";
import {
  applyCorsHeaders,
  isCrossOriginRequest,
  resolveCorsOrigin,
} from "@/lib/cors";

const JWT_ALG = "RS256";
const JWT_ISSUER = process.env.JWT_ISSUER || "videocms";
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || "videocms-web";
const MAX_RATE_LIMIT_KEYS = 20_000;

const jwtPublicKey = normalizePublicKey(process.env.JWT_PUBLIC_KEY);
let publicKeyPromise: ReturnType<typeof importSPKI> | null = null;

type RateRecord = { count: number; resetTime: number };

const rateLimitStore = new Map<string, RateRecord>();
const AUTH_RATE_LIMIT = { maxRequests: 5, windowMs: 15 * 60 * 1000 };
const API_RATE_LIMIT = { maxRequests: 60, windowMs: 60 * 1000 };

let lastCleanup = Date.now();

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

function cleanupExpiredEntries() {
  const now = Date.now();
  if (now - lastCleanup < 5 * 60 * 1000) return;

  lastCleanup = now;
  for (const [key, record] of rateLimitStore) {
    if (now > record.resetTime) {
      rateLimitStore.delete(key);
    }
  }
}

function evictRateLimitEntries() {
  if (rateLimitStore.size < MAX_RATE_LIMIT_KEYS) {
    return;
  }

  cleanupExpiredEntries();
  if (rateLimitStore.size < MAX_RATE_LIMIT_KEYS) {
    return;
  }

  const overflow = rateLimitStore.size - MAX_RATE_LIMIT_KEYS + 1;
  let removed = 0;
  for (const key of rateLimitStore.keys()) {
    rateLimitStore.delete(key);
    removed += 1;
    if (removed >= overflow) {
      break;
    }
  }
}

function checkRateLimit(
  ip: string,
  prefix: string,
  config: { maxRequests: number; windowMs: number },
): NextResponse | null {
  cleanupExpiredEntries();

  const key = `${prefix}:${ip}`;
  const now = Date.now();
  const record = rateLimitStore.get(key);

  if (!record || now > record.resetTime) {
    evictRateLimitEntries();
    rateLimitStore.set(key, { count: 1, resetTime: now + config.windowMs });
    return null;
  }

  record.count += 1;
  rateLimitStore.set(key, record);

  if (record.count > config.maxRequests) {
    return NextResponse.json(
      { error: "Too many requests, please try again later" },
      {
        status: 429,
        headers: {
          "Retry-After": String(Math.ceil((record.resetTime - now) / 1000)),
        },
      },
    );
  }

  return null;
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

  const csrfError = await CsrfProtection.middleware(
    request,
    session.sessionScope,
  );
  if (csrfError) {
    return finalizeEarlyResponse(csrfError, pathname, allowedOrigin);
  }

  if (isApiPath) {
    const clientIp = getClientIp(request);

    if (pathname === "/api/auth/login" && request.method === "POST") {
      const authRateLimitResponse = checkRateLimit(
        clientIp,
        "auth",
        AUTH_RATE_LIMIT,
      );
      if (authRateLimitResponse) {
        return finalizeEarlyResponse(
          authRateLimitResponse,
          pathname,
          allowedOrigin,
        );
      }
    }

    const apiRateLimitResponse = checkRateLimit(clientIp, "api", API_RATE_LIMIT);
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
