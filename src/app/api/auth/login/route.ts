import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db";
import { signAccessToken, signRefreshToken } from "@/lib/auth/jwt";
import { withApiHandler } from "@/lib/api-handler";
import { LoginSchema } from "@/lib/validation";
import { setAuthCookies } from "@/lib/auth/cookies";
import { CsrfProtection } from "@/lib/csrf-protection";
import { AuditLogger } from "@/lib/audit-logger";
import {
  atomicFixedWindowIncrement,
  getFixedWindowCount,
  resetFixedWindow,
} from "@/lib/cache";
import { getClientIp } from "@/lib/server-utils";

const LOGIN_LOCK_NAMESPACE = "login-attempts";
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
/** 同一 IP + 同一邮箱 15 分钟内最大失败次数 */
const MAX_IP_EMAIL_ATTEMPTS = 5;
/** 同一 IP 跨账号撞库 15 分钟内最大失败次数 */
const MAX_IP_ATTEMPTS = 20;
/** 单邮箱跨 IP 渐进退避阈值（不全局硬锁合法用户，仅触发延迟退避） */
const SOFT_EMAIL_BACKOFF_THRESHOLD = 10;

const DUMMY_PASSWORD_HASH =
  "$2b$12$GlX.P4kdpxa.cSC0GGCbcegtDmpWPiYWYlFCTBKun/lN/T1WMSWCm";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getIpEmailKey(email: string, ip: string): string {
  return `ip-email:${ip}:${email.toLowerCase()}`;
}

function getIpKey(ip: string): string {
  return `ip:${ip}`;
}

function getSoftEmailKey(email: string): string {
  return `email-soft:${email.toLowerCase()}`;
}

async function isLoginRateLimited(email: string, ip: string): Promise<boolean> {
  const [ipEmailRecord, ipRecord] = await Promise.all([
    getFixedWindowCount(LOGIN_LOCK_NAMESPACE, getIpEmailKey(email, ip)),
    getFixedWindowCount(LOGIN_LOCK_NAMESPACE, getIpKey(ip)),
  ]);

  return (
    (ipEmailRecord !== null && ipEmailRecord.count >= MAX_IP_EMAIL_ATTEMPTS) ||
    (ipRecord !== null && ipRecord.count >= MAX_IP_ATTEMPTS)
  );
}

async function applySoftEmailBackoffIfNeeded(email: string): Promise<void> {
  const softRecord = await getFixedWindowCount(
    LOGIN_LOCK_NAMESPACE,
    getSoftEmailKey(email),
  );
  if (softRecord && softRecord.count >= SOFT_EMAIL_BACKOFF_THRESHOLD) {
    const delayMs = Math.min(
      2000,
      (softRecord.count - SOFT_EMAIL_BACKOFF_THRESHOLD + 1) * 250,
    );
    await sleep(delayMs);
  }
}

async function recordFailedLogin(email: string, ip: string): Promise<void> {
  await Promise.all([
    atomicFixedWindowIncrement(
      LOGIN_LOCK_NAMESPACE,
      getIpEmailKey(email, ip),
      LOGIN_WINDOW_MS,
      10000,
    ),
    atomicFixedWindowIncrement(
      LOGIN_LOCK_NAMESPACE,
      getIpKey(ip),
      LOGIN_WINDOW_MS,
      10000,
    ),
    atomicFixedWindowIncrement(
      LOGIN_LOCK_NAMESPACE,
      getSoftEmailKey(email),
      LOGIN_WINDOW_MS,
      10000,
    ),
  ]);
}

async function clearLoginFailures(email: string, ip: string): Promise<void> {
  await Promise.all([
    resetFixedWindow(LOGIN_LOCK_NAMESPACE, getIpEmailKey(email, ip)),
    resetFixedWindow(LOGIN_LOCK_NAMESPACE, getSoftEmailKey(email)),
  ]);
}

export const POST = withApiHandler(async (request: NextRequest) => {
  const ip = getClientIp(request);
  const json = await request.json().catch(() => null);
  const result = LoginSchema.safeParse(json);

  if (!result.success) {
    return NextResponse.json(
      { error: result.error.issues[0].message },
      { status: 400 },
    );
  }

  const { email, password } = result.data;

  let isRateLimited = false;
  try {
    isRateLimited = await isLoginRateLimited(email, ip);
  } catch (err) {
    console.error("[Login] Unable to check rate limit, failing closed", err);
    return NextResponse.json(
      { error: "认证服务暂时不可用，请稍后重试" },
      { status: 503 },
    );
  }

  if (isRateLimited) {
    await AuditLogger.logLoginAttempt(email, ip, false, "login_rate_limited");
    return NextResponse.json(
      { error: "尝试次数过多，请 15 分钟后再试" },
      { status: 429 },
    );
  }

  try {
    await applySoftEmailBackoffIfNeeded(email).catch(() => {});

    // 大小写不敏感查找，兼容历史账号同时配合规范化小写邮箱
    const user = await prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
    });
    const valid = await bcrypt.compare(
      password,
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user) {
      try {
        await recordFailedLogin(email, ip);
      } catch (err) {
        console.warn("[Login] Unable to record failed login attempt", err);
      }
      await AuditLogger.logLoginAttempt(email, ip, false, "user_not_found");
      return NextResponse.json({ error: "邮箱或密码错误" }, { status: 401 });
    }

    if (!valid) {
      try {
        await recordFailedLogin(email, ip);
      } catch (err) {
        console.warn("[Login] Unable to record failed login attempt", err);
      }
      await AuditLogger.logLoginAttempt(email, ip, false, "invalid_password");
      return NextResponse.json({ error: "邮箱或密码错误" }, { status: 401 });
    }

    try {
      await clearLoginFailures(email, ip);
    } catch (err) {
      console.warn("[Login] Unable to clear login counters", err);
    }
    await AuditLogger.logLoginAttempt(email, ip, true);

    const tokenPayload = { userId: user.id, email: user.email, role: user.role };
    const [accessToken, refreshToken] = await Promise.all([
      signAccessToken(tokenPayload),
      signRefreshToken(tokenPayload),
    ]);

    const res = NextResponse.json({
      user: { id: user.id, email: user.email, role: user.role },
    });

    setAuthCookies(res, { accessToken, refreshToken });
    await CsrfProtection.setCsrfCookie(res, `u:${user.id}`);
    return res;
  } catch (error) {
    const { logger } = await import("@/lib/logger");
    logger.error("登录失败", error);
    return NextResponse.json({ error: "登录失败" }, { status: 500 });
  }
});
