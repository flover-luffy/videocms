/**
 * JWT 认证工具模块
 * 基于 jose 库实现 RS256 非对称签名的 JWT Token 管理
 */
import { SignJWT, importPKCS8, importSPKI, jwtVerify } from "jose";
import type { JwtPayload, JwtTokenType } from "@/types";
import { isBlacklisted, isTokenInvalidatedForUser } from "./token-blacklist";

import { JWT_CONFIG } from "@/config";

const privateKeyPromise = importPKCS8(JWT_CONFIG.PRIVATE_KEY, JWT_CONFIG.ALG);
const publicKeyPromise = importSPKI(JWT_CONFIG.PUBLIC_KEY, JWT_CONFIG.ALG);

interface VerifyTokenOptions {
  checkRevocation?: boolean;
  expectedType?: JwtTokenType;
}

/** 签发访问 Token */
export async function signAccessToken(
  payload: Omit<JwtPayload, "iat" | "exp" | "tokenType">,
): Promise<string> {
  const privateKey = await privateKeyPromise;
  return new SignJWT({ ...payload, tokenType: "access" as const })
    .setProtectedHeader({ alg: JWT_CONFIG.ALG })
    .setIssuer(JWT_CONFIG.ISSUER)
    .setAudience(JWT_CONFIG.AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(JWT_CONFIG.ACCESS_TOKEN_TTL)
    .sign(privateKey);
}

/** 签发刷新 Token */
export async function signRefreshToken(
  payload: Omit<JwtPayload, "iat" | "exp" | "jti" | "tokenType">,
): Promise<string> {
  const jti = crypto.randomUUID();
  const privateKey = await privateKeyPromise;
  return new SignJWT({ ...payload, jti, tokenType: "refresh" as const })
    .setProtectedHeader({ alg: JWT_CONFIG.ALG })
    .setIssuer(JWT_CONFIG.ISSUER)
    .setAudience(JWT_CONFIG.AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(JWT_CONFIG.REFRESH_TOKEN_TTL)
    .sign(privateKey);
}

/**
 * 验证并解析 Token，失败返回 null
 * 包含令牌类型区分、iss/aud 校验、黑名单检查和用户级别的 token 失效检查
 */
export async function verifyToken(
  token: string,
  options: VerifyTokenOptions = {},
): Promise<JwtPayload | null> {
  try {
    const expectedType: JwtTokenType = options.expectedType ?? "access";

    // 1. 验证 token 签名、算法、签发者、受众和过期时间
    const publicKey = await publicKeyPromise;
    const { payload } = await jwtVerify(token, publicKey, {
      algorithms: [JWT_CONFIG.ALG],
      issuer: JWT_CONFIG.ISSUER,
      audience: JWT_CONFIG.AUDIENCE,
    });
    const jwtPayload = payload as unknown as JwtPayload;

    // 2. 严格区分 Access Token 与 Refresh Token，防止 Token 混淆
    if (jwtPayload.tokenType !== expectedType) {
      return null;
    }

    // 3. 必须包含有效的 userId 与签发时间 iat，防止绕过全局失效校验
    if (
      typeof jwtPayload.userId !== "number" ||
      typeof jwtPayload.iat !== "number"
    ) {
      return null;
    }

    if (options.checkRevocation !== false) {
      // 4. 检查 token 是否在黑名单中
      if (await isBlacklisted(token)) {
        return null;
      }

      // 5. 检查用户级别的 token 失效（密码重置、强制登出）
      const isInvalidated = await isTokenInvalidatedForUser(
        jwtPayload.userId,
        jwtPayload.iat,
      );
      if (isInvalidated) {
        return null;
      }
    }

    return jwtPayload;
  } catch {
    return null;
  }
}
