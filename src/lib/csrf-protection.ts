import { NextRequest, NextResponse } from "next/server";
import { shouldUseSecureCookies } from "./auth/cookies";

const FALLBACK_EPHEMERAL_SECRET = (() => {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
})();

/**
 * CSRF 保护助手 (HMAC 会话绑定 Double Submit Cookie + 严格 Origin/Referer 协议校验)
 * - 生产/预发环境使用 __Host-csrf_token（强制 Secure; Path=/; 无 Domain，抵御子域 Cookie Tossing）
 * - Token 采用 `<randomHex>.<hmacSha256(randomHex, sessionScope)>` 绑定当前会话主体，防登录前固定与跨用户伪造
 * - Origin 与 Referer 严格比对完整源（scheme + host），Origin 存在且不匹配时立即拒绝，禁止回退 Referer
 */
export class CsrfProtection {
  private static readonly HOST_COOKIE_NAME = "__Host-csrf_token";
  private static readonly DEV_COOKIE_NAME = "__csrf_token";
  private static readonly HEADER_NAME = "x-csrf-token";
  private static readonly TOKEN_LENGTH = 32;

  private static hmacKeyCache: { secret: string; key: Promise<CryptoKey> } | null =
    null;

  /**
   * 获取当前环境应使用的 CSRF Cookie 名称
   */
  static getCookieName(): string {
    return shouldUseSecureCookies()
      ? this.HOST_COOKIE_NAME
      : this.DEV_COOKIE_NAME;
  }

  private static getSigningSecret(): string {
    return (
      process.env.CSRF_SECRET?.trim() ||
      process.env.ENCRYPTION_SECRET?.trim() ||
      process.env.JWT_PUBLIC_KEY?.trim() ||
      FALLBACK_EPHEMERAL_SECRET
    );
  }

  private static getHmacKey(): Promise<CryptoKey> {
    const secret = this.getSigningSecret();
    if (!this.hmacKeyCache || this.hmacKeyCache.secret !== secret) {
      const encoded = new TextEncoder().encode(`videocms-csrf-v1:${secret}`);
      this.hmacKeyCache = {
        secret,
        key: globalThis.crypto.subtle.importKey(
          "raw",
          encoded,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        ),
      };
    }
    return this.hmacKeyCache.key;
  }

  /**
   * 生成安全随机 Nonce (Hex 格式)
   * 使用 Web Crypto，兼容 Node.js 与 Edge Runtime
   */
  private static generateRandomToken(): string {
    const bytes = new Uint8Array(this.TOKEN_LENGTH);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  }

  private static async signToken(
    nonce: string,
    sessionScope: string,
  ): Promise<string> {
    const key = await this.getHmacKey();
    const message = new TextEncoder().encode(`${sessionScope}:${nonce}`);
    const signature = await globalThis.crypto.subtle.sign("HMAC", key, message);
    const sigHex = Array.from(new Uint8Array(signature), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    return `${nonce}.${sigHex}`;
  }

  /**
   * 校验单个 CSRF Token 的格式与会话绑定 HMAC 签名
   */
  static async verifySignedToken(
    token: string,
    sessionScope: string = "anon",
  ): Promise<boolean> {
    const dotIndex = token.indexOf(".");
    if (dotIndex <= 0 || dotIndex !== token.lastIndexOf(".")) {
      return false;
    }
    const nonce = token.slice(0, dotIndex);
    if (!/^[a-f0-9]{32,128}$/i.test(nonce)) {
      return false;
    }
    const expected = await this.signToken(nonce, sessionScope);
    return this.validateTokenSafe(token, expected);
  }

  /**
   * 生成并设置与会话绑定的 CSRF Cookie（登录/注册/刷新/登出时调用以轮换令牌）
   */
  static async setCsrfCookie(
    response: NextResponse,
    sessionScope: string = "anon",
  ): Promise<string> {
    const nonce = this.generateRandomToken();
    const signedToken = await this.signToken(nonce, sessionScope);
    const secure = shouldUseSecureCookies();
    const cookieName = this.getCookieName();

    response.cookies.set(cookieName, signedToken, {
      path: "/",
      httpOnly: false, // 允许前端 JS 读取并放入 x-csrf-token 头
      sameSite: "lax",
      secure,
    });

    // 若启用 __Host- 前缀，顺带清理历史无前缀旧 Cookie 避免前端读到陈旧值
    if (cookieName === this.HOST_COOKIE_NAME) {
      response.cookies.set(this.DEV_COOKIE_NAME, "", {
        path: "/",
        httpOnly: false,
        sameSite: "lax",
        secure,
        maxAge: 0,
      });
    }

    return signedToken;
  }

  /**
   * 检查请求是否已携带对当前会话有效的 CSRF Cookie
   */
  static async hasValidCsrfCookie(
    request: NextRequest,
    sessionScope: string = "anon",
  ): Promise<boolean> {
    const cookieToken = request.cookies.get(this.getCookieName())?.value;
    if (!cookieToken) return false;
    return this.verifySignedToken(cookieToken, sessionScope);
  }

  /**
   * 计算请求允许的同源 Origin 集合（含 scheme + host，防止明文 HTTP 降级与空 Host 绕过）
   */
  private static getAllowedRequestOrigins(
    request: NextRequest,
    host: string,
  ): Set<string> {
    const allowed = new Set<string>();

    // 1. 显式配置的站点主 URL
    let configuredAppOrigin: URL | null = null;
    if (process.env.NEXT_PUBLIC_APP_URL) {
      try {
        const parsed = new URL(process.env.NEXT_PUBLIC_APP_URL.trim());
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          configuredAppOrigin = parsed;
          allowed.add(parsed.origin);
        }
      } catch {
        // 忽略无效配置
      }
    }

    // 2. 基于请求协议与 Host 推导的当前同源（遵循可信反代 X-Forwarded-Proto）
    const trustedProxyCount = Number.parseInt(
      process.env.TRUSTED_PROXY_COUNT || "1",
      10,
    );
    let expectedProto = request.nextUrl.protocol;
    if (Number.isFinite(trustedProxyCount) && trustedProxyCount > 0) {
      const forwardedProto = request.headers
        .get("x-forwarded-proto")
        ?.split(",")[0]
        ?.trim()
        .toLowerCase();
      if (forwardedProto === "https" || forwardedProto === "http") {
        expectedProto = `${forwardedProto}:`;
      }
    }

    // 若已配置 HTTPS 的 NEXT_PUBLIC_APP_URL 且同 host，拒绝明文 http 降级
    const isDowngradedSameHost =
      configuredAppOrigin !== null &&
      configuredAppOrigin.protocol === "https:" &&
      configuredAppOrigin.host.toLowerCase() === host.toLowerCase() &&
      expectedProto === "http:";

    if (
      !isDowngradedSameHost &&
      (expectedProto === "http:" || expectedProto === "https:")
    ) {
      try {
        const derived = new URL(`${expectedProto}//${host}`);
        allowed.add(derived.origin);
      } catch {
        // 非法 Host
      }
    }

    // 3. 显式配置的合法 CORS 允许源（排除通配符与 null）
    const rawCors =
      process.env.API_ALLOWED_ORIGINS || process.env.ALLOWED_ORIGINS || "";
    for (const item of rawCors.split(",")) {
      const trimmed = item.trim();
      if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "null") {
        continue;
      }
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          allowed.add(parsed.origin);
        }
      } catch {
        // 忽略无效项
      }
    }

    return allowed;
  }

  /**
   * 改进的 CSRF 验证中间件
   * 1) 严格校验完整 Origin（存在时不回退 Referer），缺 Origin 时校验 Referer
   * 2) 校验双提交 Cookie 与 Header 常量时间匹配，并校验 HMAC 会话绑定签名
   *    支持传入多个允许的 sessionScope（例如公开认证/刷新接口允许当前会话或 anon 签名）
   */
  static async middleware(
    request: NextRequest,
    sessionScope: string | readonly string[] = "anon",
  ): Promise<NextResponse | null> {
    // 1. 仅对状态改变的请求进行检查
    if (!["POST", "PUT", "DELETE", "PATCH"].includes(request.method)) {
      return null;
    }

    const host = (request.headers.get("host") || request.nextUrl.host || "").trim();
    if (!host) {
      return NextResponse.json(
        { error: "CSRF: Missing host header" },
        { status: 403, headers: { "X-CSRF-Error": "missing_host" } },
      );
    }

    const origin = request.headers.get("origin")?.trim() || null;
    const referer = request.headers.get("referer")?.trim() || null;
    const allowedOrigins = this.getAllowedRequestOrigins(request, host);

    // 2. Step 1: 严格校验 Origin / Referer（含协议，禁止 Origin 失败后回退 Referer）
    if (origin !== null) {
      let originUrl: URL;
      try {
        originUrl = new URL(origin);
      } catch {
        return NextResponse.json(
          { error: "CSRF: Invalid origin format" },
          { status: 403, headers: { "X-CSRF-Error": "invalid_origin" } },
        );
      }

      if (
        (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") ||
        !allowedOrigins.has(originUrl.origin)
      ) {
        return NextResponse.json(
          { error: "CSRF: Origin mismatch" },
          { status: 403, headers: { "X-CSRF-Error": "origin_mismatch" } },
        );
      }
    } else if (referer !== null) {
      let refererUrl: URL;
      try {
        refererUrl = new URL(referer);
      } catch {
        return NextResponse.json(
          { error: "CSRF: Invalid referer format" },
          { status: 403, headers: { "X-CSRF-Error": "invalid_referer" } },
        );
      }

      if (
        (refererUrl.protocol !== "http:" && refererUrl.protocol !== "https:") ||
        !allowedOrigins.has(refererUrl.origin)
      ) {
        return NextResponse.json(
          { error: "CSRF: Referer mismatch" },
          { status: 403, headers: { "X-CSRF-Error": "referer_mismatch" } },
        );
      }
    }

    // 3. Step 2: Double Submit Token + 会话绑定 HMAC 校验
    const cookieToken = request.cookies.get(this.getCookieName())?.value;
    const headerToken = request.headers.get(this.HEADER_NAME);

    if (!cookieToken || !headerToken) {
      return NextResponse.json(
        { error: "CSRF: Token missing" },
        { status: 403, headers: { "X-CSRF-Error": "token_missing" } },
      );
    }

    try {
      if (!this.validateTokenSafe(cookieToken, headerToken)) {
        return NextResponse.json(
          { error: "CSRF: Token mismatch" },
          { status: 403, headers: { "X-CSRF-Error": "token_mismatch" } },
        );
      }

      const acceptedScopes = Array.isArray(sessionScope)
        ? sessionScope
        : [sessionScope];
      let validSignature = false;
      for (const scope of acceptedScopes) {
        if (await this.verifySignedToken(cookieToken, scope)) {
          validSignature = true;
          break;
        }
      }
      if (!validSignature) {
        return NextResponse.json(
          { error: "CSRF: Invalid token signature" },
          { status: 403, headers: { "X-CSRF-Error": "token_invalid" } },
        );
      }
    } catch (err) {
      console.error("[CSRF] Token 验证异常:", err);
      return NextResponse.json(
        { error: "CSRF: Validation error" },
        { status: 403, headers: { "X-CSRF-Error": "validation_error" } },
      );
    }

    return null; // 验证通过
  }

  /**
   * 验证 Token（常量时间安全字符串比较，适配 Edge Runtime）
   */
  private static validateTokenSafe(
    cookieToken: string,
    headerToken: string,
  ): boolean {
    const maxLength = Math.max(cookieToken.length, headerToken.length);
    let result = 0;
    for (let i = 0; i < maxLength; i++) {
      const cookieCode = i < cookieToken.length ? cookieToken.charCodeAt(i) : 0;
      const headerCode = i < headerToken.length ? headerToken.charCodeAt(i) : 0;
      result |= cookieCode ^ headerCode;
    }
    return cookieToken.length === headerToken.length && result === 0;
  }

  /**
   * 验证 Token
   * 保留该接口以兼容现有调用方
   */
  static validateTokenCrypto(
    cookieToken: string,
    headerToken: string,
  ): boolean {
    return this.validateTokenSafe(cookieToken, headerToken);
  }
}
