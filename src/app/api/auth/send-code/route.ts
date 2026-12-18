import { NextResponse, NextRequest } from "next/server";
import { createHash, randomInt } from "node:crypto";
import { prisma } from "@/lib/db";
import { isDisposableEmail } from "@/lib/email-blocklist";
import { resetFixedWindow, sendCodeCache } from "@/lib/cache";
import { validateCaptcha } from "@/lib/captcha";
import { getClientIp } from "@/lib/server-utils";
import { sendEmail } from "@/lib/email";
import { withApiHandler } from "@/lib/api-handler";
import { NormalizedEmailSchema } from "@/lib/validation";

const GENERIC_SUCCESS = {
  success: true,
  message: "如果该邮箱可用，我们将发送验证码",
};

const IP_COOLDOWN_SECONDS = 60;
const EMAIL_COOLDOWN_SECONDS = 5 * 60;
const MIN_RESPONSE_TIME_MS = 700;

function generateOTP(): string {
  return String(randomInt(100000, 1000000));
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureMinimumResponseDuration(startedAt: number): Promise<void> {
  const elapsed = Date.now() - startedAt;
  if (elapsed < MIN_RESPONSE_TIME_MS) {
    await sleep(MIN_RESPONSE_TIME_MS - elapsed);
  }
}

export const POST = withApiHandler(
  async (request: NextRequest) => {
    let emailCacheKey = "";
    let claimedEmailSlot = false;

    try {
      const ip = getClientIp(request);
      const body = await request.json().catch(() => null);
      const rawEmail = typeof body?.email === "string" ? body.email : "";
      const captcha = typeof body?.captcha === "string" ? body.captcha.slice(0, 32) : "";

      const ipCacheKey = `send-code:ip:${ip}`;
      const ipCached = await sendCodeCache.get(ipCacheKey);
      if (ipCached && Date.now() - ipCached.ts < IP_COOLDOWN_SECONDS * 1000) {
        const waitSeconds = Math.max(
          1,
          Math.ceil((IP_COOLDOWN_SECONDS * 1000 - (Date.now() - ipCached.ts)) / 1000),
        );
        return NextResponse.json(
          { error: `请求过于频繁，请等待 ${waitSeconds} 秒后再试` },
          { status: 429 },
        );
      }

      const captchaId = request.cookies.get("captcha_id")?.value;
      if (!captchaId || !captcha || !(await validateCaptcha(captchaId, captcha))) {
        return NextResponse.json(
          { error: "图形验证码错误或已过期，请刷新重试" },
          { status: 400 },
        );
      }

      const parsedEmail = NormalizedEmailSchema.safeParse(rawEmail);
      if (!parsedEmail.success) {
        return NextResponse.json({ error: "无效的邮箱格式" }, { status: 400 });
      }
      const email = parsedEmail.data;

    if (isDisposableEmail(email)) {
      return NextResponse.json(
        { error: "系统拒收临时邮箱注册，请使用真实邮箱" },
        { status: 403 },
      );
    }

    const now = Date.now();
    // 原子抢占 IP 冷却位，消除并发绕过发码限频
    const ipClaimed = await sendCodeCache.setIfAbsent(
      ipCacheKey,
      { ts: now },
      IP_COOLDOWN_SECONDS,
    );
    if (!ipClaimed) {
      const existingIp = await sendCodeCache.get(ipCacheKey);
      const waitSeconds = existingIp
        ? Math.max(
            1,
            Math.ceil(
              (IP_COOLDOWN_SECONDS * 1000 - (Date.now() - existingIp.ts)) / 1000,
            ),
          )
        : IP_COOLDOWN_SECONDS;
      return NextResponse.json(
        { error: `请求过于频繁，请等待 ${waitSeconds} 秒后再试` },
        { status: 429 },
      );
    }

    // 原子抢占邮箱冷却位，防止并发对同一邮箱轰炸发信
    emailCacheKey = `send-code:email:${email}`;
    claimedEmailSlot = await sendCodeCache.setIfAbsent(
      emailCacheKey,
      { ts: now },
      EMAIL_COOLDOWN_SECONDS,
    );
    if (!claimedEmailSlot) {
      const existingEmail = await sendCodeCache.get(emailCacheKey);
      const waitSeconds = existingEmail
        ? Math.max(
            1,
            Math.ceil(
              (EMAIL_COOLDOWN_SECONDS * 1000 - (Date.now() - existingEmail.ts)) /
                1000,
            ),
          )
        : EMAIL_COOLDOWN_SECONDS;
      const waitMinutes = Math.max(1, Math.ceil(waitSeconds / 60));
      return NextResponse.json(
        { error: `该邮箱请求过于频繁，请 ${waitMinutes} 分钟后再试` },
        { status: 429 },
      );
    }

    const startedAt = Date.now();

    const existingUser = await prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true },
    });

    if (existingUser) {
      await ensureMinimumResponseDuration(startedAt);
      return NextResponse.json(GENERIC_SUCCESS);
    }

    const otpCode = generateOTP();
    const tokenHash = hashToken(otpCode);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await prisma.$transaction([
      prisma.verificationToken.deleteMany({ where: { email } }),
      prisma.verificationToken.create({
        data: {
          email,
          token: tokenHash,
          expiresAt,
        },
      }),
    ]);

    // 签发新 OTP 后重置该邮箱的验证码失败计数
    await resetFixedWindow("register-otp-attempts", email);

    if (!process.env.SMTP_HOST && process.env.NODE_ENV === "development") {
      console.info(`[DEV MODE] Registration code for ${email}: ${otpCode}`);
    }

    await sendEmail({
      to: email,
      subject: "【Rom's Cinema】账号注册验证码",
      html: `
        <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
          <h2 style="color: #3b82f6;">Rom's Cinema 账号验证</h2>
          <p>您好：</p>
          <p>感谢您注册。您的邮箱验证码是：</p>
          <h1 style="background: #f3f4f6; padding: 10px 20px; display: inline-block; border-radius: 8px; letter-spacing: 5px;">${otpCode}</h1>
          <p style="color: #666; font-size: 14px;">此验证码将在 10 分钟后失效，请勿泄露给他人。</p>
        </div>
      `,
      text: `Rom's Cinema 注册验证码：${otpCode}`,
    });

    await ensureMinimumResponseDuration(startedAt);
    return NextResponse.json(GENERIC_SUCCESS);
  } catch (error: unknown) {
    if (claimedEmailSlot && emailCacheKey) {
      await sendCodeCache.delete(emailCacheKey).catch(() => {});
    }
    console.error("[SendCode] Failed:", error);
    return NextResponse.json(
      { error: "验证码发送失败，请稍后重试" },
      { status: 500 },
    );
  }
  },
  { maxBodySize: 4 * 1024 },
);
