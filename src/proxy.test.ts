import { describe, it, expect, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { importPKCS8, SignJWT } from "jose";

vi.mock("@/lib/db", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
    },
  },
}));

import { proxy } from "./proxy";
import { POST as refreshPost } from "@/app/api/auth/refresh/route";
import { prisma } from "@/lib/db";
import { CsrfProtection } from "@/lib/csrf-protection";
import { signAccessToken, signRefreshToken } from "@/lib/auth/jwt";

async function signExpiredAccessToken(userId: number): Promise<string> {
  const privateKey = await importPKCS8(process.env.JWT_PRIVATE_KEY!, "RS256");
  const expiredAt = Math.floor(Date.now() / 1000) - 3600;
  return new SignJWT({
    userId,
    email: `user${userId}@example.com`,
    role: "user",
    tokenType: "access",
  })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(process.env.JWT_ISSUER || "videocms")
    .setAudience(process.env.JWT_AUDIENCE || "videocms-web")
    .setIssuedAt(expiredAt - 7200)
    .setExpirationTime(expiredAt)
    .sign(privateKey);
}

describe("proxy integration: N-02 CSRF scope & N-01 rate limiting", () => {
  it("N-02: access_token 过期 + refresh_token 存活时，GET 页面(anon 重签) -> POST /api/auth/refresh 与 /api/auth/login 成功，已认证写接口仍拒绝 anon", async () => {
    const userId = 42;
    const cookieName = CsrfProtection.getCookieName();
    const expiredAccess = await signExpiredAccessToken(userId);
    const validRefresh = await signRefreshToken({
      userId,
      email: "user42@example.com",
      role: "user",
    });

    // 1. 模拟浏览器访问 GET /login（因 refresh_token 绑定 Path=/api/auth，页面请求仅带过期 access_token）
    const pageReq = new NextRequest("http://localhost/login", {
      method: "GET",
      headers: {
        host: "localhost",
        "x-forwarded-for": "198.51.100.10",
        cookie: `access_token=${expiredAccess}`,
      },
    });
    const pageRes = await proxy(pageReq);
    expect(pageRes.status).toBe(200);

    const anonCsrfToken = pageRes.cookies.get(cookieName)?.value;
    expect(anonCsrfToken).toBeTruthy();
    expect(
      await CsrfProtection.verifySignedToken(anonCsrfToken!, "anon"),
    ).toBe(true);
    expect(
      await CsrfProtection.verifySignedToken(anonCsrfToken!, `u:${userId}`),
    ).toBe(false);

    // 2. 随后发起 POST /api/auth/refresh，浏览器自动带上 Path=/api/auth 的 refresh_token + 页面重签的 anon CSRF Cookie
    const refreshReq = new NextRequest("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "x-forwarded-for": "198.51.100.10",
        "x-csrf-token": anonCsrfToken!,
        cookie: `access_token=${expiredAccess}; refresh_token=${validRefresh}; ${cookieName}=${anonCsrfToken}`,
      },
    });
    const refreshRes = await proxy(refreshReq);
    expect(refreshRes.status).not.toBe(403);
    expect(refreshRes.headers.get("X-CSRF-Error")).toBeNull();

    // 3. 发起 POST /api/auth/login（同样携带存活的 refresh_token + anon CSRF Cookie），不应 403 死锁
    const loginReq = new NextRequest("http://localhost/api/auth/login", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "x-forwarded-for": "198.51.100.10",
        "x-csrf-token": anonCsrfToken!,
        cookie: `refresh_token=${validRefresh}; ${cookieName}=${anonCsrfToken}`,
      },
    });
    const loginRes = await proxy(loginReq);
    expect(loginRes.status).not.toBe(403);
    expect(loginRes.headers.get("X-CSRF-Error")).toBeNull();

    // 4. 其余公开认证写接口与 logout 在携带 refresh_token + anon CSRF 时同样放行
    for (const authPath of [
      "/api/auth/register",
      "/api/auth/forgot-password",
      "/api/auth/reset-password",
      "/api/auth/send-code",
      "/api/auth/logout",
    ]) {
      const authReq = new NextRequest(`http://localhost${authPath}`, {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          "x-forwarded-for": "198.51.100.11",
          "x-csrf-token": anonCsrfToken!,
          cookie: `refresh_token=${validRefresh}; ${cookieName}=${anonCsrfToken}`,
        },
      });
      const authRes = await proxy(authReq);
      expect(authRes.status).not.toBe(403);
    }

    // 5. 已认证业务写接口（/api/user/*、/api/admin/* 等）必须继续拒绝 anon 签名，保留会话绑定安全收益
    const validAccess = await signAccessToken({
      userId,
      email: "user42@example.com",
      role: "admin",
    });

    for (const protectedPath of [
      "/api/user/profile",
      "/api/admin/configs",
      "/api/danmaku",
    ]) {
      const rejectedReq = new NextRequest(`http://localhost${protectedPath}`, {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          "x-forwarded-for": "198.51.100.12",
          "x-csrf-token": anonCsrfToken!,
          cookie: `access_token=${validAccess}; ${cookieName}=${anonCsrfToken}`,
        },
      });
      const rejectedRes = await proxy(rejectedReq);
      expect(rejectedRes.status).toBe(403);
      expect(rejectedRes.headers.get("X-CSRF-Error")).toBe("token_invalid");
    }

    // 6. 跨用户伪造签名（u:999）即使访问 /api/auth/refresh 也必须被拒绝
    const otherUserPage = await proxy(
      new NextRequest("http://localhost/profile", {
        method: "GET",
        headers: {
          host: "localhost",
          "x-forwarded-for": "198.51.100.13",
          cookie: `access_token=${await signAccessToken({
            userId: 999,
            email: "other@example.com",
            role: "user",
          })}`,
        },
      }),
    );
    const otherUserCsrf = otherUserPage.cookies.get(cookieName)?.value;
    expect(otherUserCsrf).toBeTruthy();

    const crossUserRefresh = await proxy(
      new NextRequest("http://localhost/api/auth/refresh", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          "x-forwarded-for": "198.51.100.13",
          "x-csrf-token": otherUserCsrf!,
          cookie: `refresh_token=${validRefresh}; ${cookieName}=${otherUserCsrf}`,
        },
      }),
    );
    expect(crossUserRefresh.status).toBe(403);
    expect(crossUserRefresh.headers.get("X-CSRF-Error")).toBe("token_invalid");
  });

  it("N-01: proxy 层不再对 POST /api/auth/login 施加 5 次/15 分钟纯 IP 硬限流", async () => {
    const cookieName = CsrfProtection.getCookieName();
    const initRes = await proxy(
      new NextRequest("http://localhost/login", {
        method: "GET",
        headers: {
          host: "localhost",
          "x-forwarded-for": "198.51.100.55",
        },
      }),
    );
    const csrfToken = initRes.cookies.get(cookieName)?.value;
    expect(csrfToken).toBeTruthy();

    for (let i = 0; i < 8; i++) {
      const res = await proxy(
        new NextRequest("http://localhost/api/auth/login", {
          method: "POST",
          headers: {
            host: "localhost",
            origin: "http://localhost",
            "x-forwarded-for": "198.51.100.55",
            "x-csrf-token": csrfToken!,
            cookie: `${cookieName}=${csrfToken}`,
          },
        }),
      );
      expect(res.status).not.toBe(429);
    }
  });

  it("R2-01: 撤销的 refresh_token + anon cookie -> refresh 401 后 CSRF cookie 恢复 anon -> 随后 POST /api/auth/login 通过", async () => {
    const userId = 42;
    const cookieName = CsrfProtection.getCookieName();

    // 1. 匿名页面请求签发 anon CSRF Cookie
    const pageRes = await proxy(
      new NextRequest("http://localhost/login", {
        method: "GET",
        headers: {
          host: "localhost",
          "x-forwarded-for": "198.51.100.77",
        },
      }),
    );
    const anonCsrfToken = pageRes.cookies.get(cookieName)?.value;
    expect(anonCsrfToken).toBeTruthy();
    expect(
      await CsrfProtection.verifySignedToken(anonCsrfToken!, "anon"),
    ).toBe(true);

    // 2. 携带签名有效但已在服务端撤销（tokenInvalidatedAt 晚于 iat）的 refresh_token + anon CSRF 调用 POST /api/auth/refresh
    const revokedRefresh = await signRefreshToken({
      userId,
      email: "user42@example.com",
      role: "user",
    });
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: userId,
      email: "user42@example.com",
      role: "user",
      tokenInvalidatedAt: new Date(Date.now() + 60_000),
    } as never);

    const refreshReq = new NextRequest("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "x-forwarded-for": "198.51.100.77",
        "x-csrf-token": anonCsrfToken!,
        cookie: `refresh_token=${revokedRefresh}; ${cookieName}=${anonCsrfToken}`,
      },
    });
    const proxyRefreshRes = await proxy(refreshReq);
    expect(proxyRefreshRes.status).not.toBe(403);
    expect(proxyRefreshRes.headers.get("X-CSRF-Error")).toBeNull();

    // 路由处理器返回 401，清除认证 Cookie 并将 CSRF Cookie 重置回 anon（Next.js 追加在 proxy Set-Cookie 之后）
    const routeRefreshRes = await refreshPost(refreshReq, {
      params: Promise.resolve({}),
    });
    expect(routeRefreshRes.status).toBe(401);
    expect(routeRefreshRes).toBeInstanceOf(NextResponse);
    const nextRefreshRes = routeRefreshRes as NextResponse;
    expect(nextRefreshRes.cookies.get("refresh_token")?.value).toBe("");

    const recoveredCsrfToken = nextRefreshRes.cookies.get(cookieName)?.value;
    expect(recoveredCsrfToken).toBeTruthy();
    expect(
      await CsrfProtection.verifySignedToken(recoveredCsrfToken!, "anon"),
    ).toBe(true);
    expect(
      await CsrfProtection.verifySignedToken(
        recoveredCsrfToken!,
        `u:${userId}`,
      ),
    ).toBe(false);

    // 3. 前端 SPA 不触发任何 GET 请求，直接以恢复后的 anon CSRF Cookie（已无 refresh_token）提交 POST /api/auth/login
    const loginRes = await proxy(
      new NextRequest("http://localhost/api/auth/login", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          "x-forwarded-for": "198.51.100.77",
          "x-csrf-token": recoveredCsrfToken!,
          cookie: `${cookieName}=${recoveredCsrfToken}`,
        },
      }),
    );
    expect(loginRes.status).not.toBe(403);
    expect(loginRes.headers.get("X-CSRF-Error")).toBeNull();
  });
});
