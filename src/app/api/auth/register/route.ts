import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { signAccessToken, signRefreshToken } from "@/lib/auth/jwt";
import bcrypt from "bcryptjs";
import { withApiHandler } from "@/lib/api-handler";
import { RegisterSchema } from "@/lib/validation";
import { setAuthCookies } from "@/lib/auth/cookies";
import { CsrfProtection } from "@/lib/csrf-protection";
import { createRateLimiter, RATE_LIMITS } from "@/lib/rate-limit";
import { atomicFixedWindowIncrement, resetFixedWindow } from "@/lib/cache";
import { AuditAction, AuditLogger } from "@/lib/audit-logger";
import { getClientIp } from "@/lib/server-utils";
import { logger } from "@/lib/logger";

const rateLimiter = createRateLimiter(RATE_LIMITS.auth);

/** 统一注册失败文案，防止通过错误文案差异枚举已注册邮箱 */
const REGISTER_FAILED_MESSAGE = "注册失败，请检查邮箱或验证码";
/** 单条邮箱验证码最大失败尝试次数（达到上限立即作废） */
const MAX_OTP_ATTEMPTS = 5;
const OTP_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * 用户注册 API
 * POST /api/auth/register
 */
export const POST = withApiHandler(async (request: NextRequest) => {
  const rateLimitResponse = await rateLimiter(request);
  if (rateLimitResponse) return rateLimitResponse;

  const json = await request.json().catch(() => null);
  const result = RegisterSchema.safeParse(json);

  if (!result.success) {
    return NextResponse.json(
      { error: result.error.issues[0].message },
      { status: 400 },
    );
  }
  const { email, password } = result.data;

  try {
    // 1. 先按邮箱限制 6 位 OTP 校验失败次数，达到上限立即作废当前验证码
    const { count: otpAttempts } = await atomicFixedWindowIncrement(
      "register-otp-attempts",
      email,
      OTP_ATTEMPT_WINDOW_MS,
      10000,
    );

    if (otpAttempts > MAX_OTP_ATTEMPTS) {
      await prisma.verificationToken.deleteMany({ where: { email } });
      return NextResponse.json(
        { error: REGISTER_FAILED_MESSAGE },
        { status: 400 },
      );
    }

    // 2. 先校验并原子一次性消费验证码（避免未验证前直接暴露邮箱是否已注册）
    const codeHash = hashToken(result.data.code);
    const consumed = await prisma.verificationToken.deleteMany({
      where: {
        email,
        token: codeHash,
        expiresAt: { gt: new Date() },
      },
    });

    if (consumed.count === 0) {
      if (otpAttempts >= MAX_OTP_ATTEMPTS) {
        // 连续失败达到 5 次，强制作废该邮箱全部有效验证码，要求重新获取
        await prisma.verificationToken.deleteMany({ where: { email } });
      }
      return NextResponse.json(
        { error: REGISTER_FAILED_MESSAGE },
        { status: 400 },
      );
    }

    // 验证成功，重置该邮箱的失败尝试计数
    await resetFixedWindow("register-otp-attempts", email);

    // 3. 检查邮箱是否已存在（大小写不敏感，兼容历史数据；返回与验证码错误完全一致的文案）
    const existingUser = await prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true },
    });
    if (existingUser) {
      return NextResponse.json(
        { error: REGISTER_FAILED_MESSAGE },
        { status: 400 },
      );
    }

    // 4. 创建用户（安全固定：注册只能创建普通用户，管理员需通过后台提权）
    const salt = await bcrypt.genSalt(12);
    const hash = await bcrypt.hash(password, salt);

    const newUser = await prisma.user.create({
      data: {
        email,
        passwordHash: hash,
      },
    });

    // 5. 签发 Token
    const tokenPayload = {
      userId: newUser.id,
      email: newUser.email,
      role: newUser.role,
    };
    const [accessToken, refreshToken] = await Promise.all([
      signAccessToken(tokenPayload),
      signRefreshToken(tokenPayload),
    ]);

    const res = NextResponse.json({
      user: { id: newUser.id, email: newUser.email, role: newUser.role },
    });

    // 6. 统一写入双 Token HttpOnly Cookie（与 login 行为一致）并轮换会话绑定 CSRF Cookie
    setAuthCookies(res, { accessToken, refreshToken });
    await CsrfProtection.setCsrfCookie(res, `u:${newUser.id}`);

    await AuditLogger.log({
      action: AuditAction.USER_REGISTER,
      userId: newUser.id,
      userEmail: newUser.email,
      ipAddress: getClientIp(request),
      resourceType: "user",
      resourceId: newUser.id,
      status: "success",
    });

    return res;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: string }).code
        : undefined;
    if (code === "P2002") {
      return NextResponse.json(
        { error: REGISTER_FAILED_MESSAGE },
        { status: 400 },
      );
    }
    logger.error("用户注册失败", error);
    return NextResponse.json({ error: "用户注册失败" }, { status: 500 });
  }
});
