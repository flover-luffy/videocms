import { NextResponse } from "next/server";

/**
 * 安全头配置（基础部分，COEP 按路径动态设置）
 */
const STATIC_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "X-XSS-Protection": "0",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy":
    "geolocation=(), microphone=(), camera=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function parseOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl?.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "ws:" ||
      parsed.protocol === "wss:"
    ) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 构建动态 Content-Security-Policy 头字符串。
 * 需同时写入 Next.js 请求头（供 App Router 自动向脚本注入 nonce）与响应头。
 * 默认 Fail-Closed：仅在显式 NODE_ENV === "development" 时放宽至开发策略。
 */
export function buildCspHeader(nonce?: string): string {
  const isDevelopment = process.env.NODE_ENV === "development";

  // 生产/预发/未设置 NODE_ENV 均走严格 nonce + strict-dynamic 策略
  const scriptSrc = isDevelopment
    ? "script-src 'self' 'unsafe-inline' 'unsafe-eval';"
    : `script-src 'self' ${nonce ? `'nonce-${nonce}' 'strict-dynamic'` : "'unsafe-inline'"};`;

  // ⚠️ style-src 必须保留 'unsafe-inline'。
  // Artplayer (setStyleText → createElement("style"))、Framer Motion 等第三方库
  // 在运行时通过 JS 动态创建 <style> 标签，无法携带 nonce，
  // 若移除 'unsafe-inline' 会导致字幕渲染、动画等全部失效。
  const styleSrc =
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;";

  // connect-src：支持通过 CSP_CONNECT_SRC 精确锁定；默认保持播放 HLS/字幕与同源 WS 兼容
  const customConnectSources = (process.env.CSP_CONNECT_SRC || "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const wsOrigin = parseOrigin(process.env.NEXT_PUBLIC_WS_URL);

  let connectSrc: string;
  if (isDevelopment) {
    connectSrc = "connect-src 'self' http: https: ws: wss:;";
  } else if (customConnectSources.length > 0) {
    const sources = new Set<string>(["'self'", ...customConnectSources]);
    if (wsOrigin) sources.add(wsOrigin);
    connectSrc = `connect-src ${Array.from(sources).join(" ")};`;
  } else {
    const wsToken = wsOrigin ?? "wss:";
    connectSrc = `connect-src 'self' https: ${wsToken};`;
  }

  return `
        default-src 'self';
        ${scriptSrc}
        ${styleSrc}
        img-src 'self' https: data:;
        font-src 'self' data: https://fonts.gstatic.com;
        ${connectSrc}
        worker-src 'self' blob:;
        media-src 'self' https: blob:;
        object-src 'none';
        frame-ancestors 'none';
        base-uri 'self';
        form-action 'self';
    `
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * 添加安全头到响应 (动态构建 CSP 以支持 Nonce)
 * @param response - NextResponse 实例
 * @param nonce - CSP nonce 值
 * @param pathname - 请求路径，用于判断是否需要启用 Cross-Origin-Isolated 与 API 禁缓存
 * @param prebuiltCsp - 可选的预构建 CSP 字符串（确保与请求头中的 CSP 完全一致）
 */
export function addSecurityHeaders(
  response: NextResponse,
  nonce?: string,
  pathname?: string,
  prebuiltCsp?: string,
): NextResponse {
  const isDevelopment = process.env.NODE_ENV === "development";

  // 静态头部
  for (const [key, value] of Object.entries(STATIC_HEADERS)) {
    response.headers.set(key, value);
  }

  // 播放页需要 Cross-Origin-Isolated 以启用 SharedArrayBuffer。
  // COEP credentialless（Chrome 96+）比 require-corp 更宽松，
  // 不要求第三方资源（如 AList 视频流）携带 CORP 头。
  const isPlayPage = pathname?.startsWith("/play/") || pathname === "/play";
  response.headers.set(
    "Cross-Origin-Embedder-Policy",
    isPlayPage ? "credentialless" : "unsafe-none",
  );

  const csp = prebuiltCsp ?? buildCspHeader(nonce);
  response.headers.set("Content-Security-Policy", csp);

  // 所有 API 响应默认禁止浏览器与中间代理缓存，防止敏感个人数据与时效签名直链泄露
  if (pathname?.startsWith("/api/")) {
    if (!response.headers.has("Cache-Control")) {
      response.headers.set("Cache-Control", "no-store, max-age=0");
    }
    if (!response.headers.has("Pragma")) {
      response.headers.set("Pragma", "no-cache");
    }
  }

  // 添加 HSTS（Fail-Closed：除显式 development 外默认下发）
  if (!isDevelopment) {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains; preload",
    );
  }

  return response;
}
