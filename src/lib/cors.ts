import type { NextRequest, NextResponse } from "next/server";

const DEV_DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:3000",
  "http://localhost:3001",
];

/**
 * 解析并过滤配置的 CORS 允许源列表：
 * - 严格拒绝通配符 `*` 与 `null`（严禁与 Access-Control-Allow-Credentials: true 共存）
 * - 仅接受合法的 http:// 或 https:// 完整 Origin
 * - 仅在显式 NODE_ENV === "development" 且未配置环境变量时回退至本地开发源；
 *   生产/预发/未设置 NODE_ENV 时默认 Fail-Closed（空集合，仅允许同源访问）
 */
export function getConfiguredCorsOrigins(): string[] {
  const raw =
    process.env.API_ALLOWED_ORIGINS || process.env.ALLOWED_ORIGINS || "";

  if (!raw.trim()) {
    return process.env.NODE_ENV === "development"
      ? [...DEV_DEFAULT_ALLOWED_ORIGINS]
      : [];
  }

  const origins = new Set<string>();
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed === "*" || trimmed.toLowerCase() === "null") {
      console.warn(
        `[CORS] 已忽略不安全的 Origin 配置 "${trimmed}"（禁止与 Credentials: true 共存）`,
      );
      continue;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.add(parsed.origin);
      }
    } catch {
      console.warn(`[CORS] 已忽略无法解析的 Origin 配置: "${trimmed}"`);
    }
  }

  return Array.from(origins);
}

/**
 * 判断请求的 Origin 是否允许跨域访问。
 * - 无 Origin 头（同源/服务端直连）：返回 null（不输出 ACAO/ACAC 头）
 * - Origin 为 "null" 或格式非法：返回 null
 * - 仅当精确命中白名单（或与请求自身同源且显式携带 Origin）时返回规范化后的 origin
 */
export function resolveCorsOrigin(request: NextRequest): string | null {
  const rawOrigin = request.headers.get("origin")?.trim();
  if (!rawOrigin || rawOrigin.toLowerCase() === "null") {
    return null;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return null;
  }

  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    return null;
  }

  const allowedOrigins = getConfiguredCorsOrigins();
  if (allowedOrigins.includes(parsedOrigin.origin)) {
    return parsedOrigin.origin;
  }

  return null;
}

/**
 * 判断是否为跨域预检/请求（携带 Origin 且与当前请求主机不同源）
 */
export function isCrossOriginRequest(request: NextRequest): boolean {
  const rawOrigin = request.headers.get("origin")?.trim();
  if (!rawOrigin) return false;
  if (rawOrigin.toLowerCase() === "null") return true;

  try {
    const originUrl = new URL(rawOrigin);
    const host = (request.headers.get("host") || request.nextUrl.host || "").trim();
    if (!host) return true;
    return originUrl.host.toLowerCase() !== host.toLowerCase();
  } catch {
    return true;
  }
}

/**
 * 仅在命中白名单且属于 /api/* 时设置 CORS 响应头；未命中时绝不下发 ACAO / ACAC
 */
export function applyCorsHeaders(
  response: NextResponse,
  allowedOrigin: string | null,
  includeMaxAge = false,
): NextResponse {
  if (!allowedOrigin) {
    return response;
  }

  response.headers.set("Access-Control-Allow-Origin", allowedOrigin);
  response.headers.set(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, DELETE, PATCH, OPTIONS",
  );
  response.headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Idempotency-Key, X-CSRF-Token",
  );
  response.headers.set("Access-Control-Allow-Credentials", "true");
  response.headers.append("Vary", "Origin");

  if (includeMaxAge) {
    response.headers.set("Access-Control-Max-Age", "86400");
  }

  return response;
}
