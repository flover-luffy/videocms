import { describe, it, expect, afterEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { CsrfProtection } from "./csrf-protection";

describe("CSRF Protection", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = originalEnv.NEXT_PUBLIC_APP_URL;
    process.env.API_ALLOWED_ORIGINS = originalEnv.API_ALLOWED_ORIGINS;
    process.env.ALLOWED_ORIGINS = originalEnv.ALLOWED_ORIGINS;
    process.env.COOKIE_SECURE = originalEnv.COOKIE_SECURE;
  });

  it("should allow GET requests without token", async () => {
    const req = new NextRequest("http://localhost/api/test", { method: "GET" });
    const result = await CsrfProtection.middleware(req);
    expect(result).toBeNull();
  });

  it("should block POST requests without token", async () => {
    const req = new NextRequest("http://localhost/api/test", {
      method: "POST",
      headers: { host: "localhost" },
    });
    const result = await CsrfProtection.middleware(req);
    expect(result).toBeDefined();
    expect(result?.status).toBe(403);
  });

  it("should allow POST with matching signed tokens bound to the same session", async () => {
    const res = NextResponse.json({ ok: true });
    const token = await CsrfProtection.setCsrfCookie(res, "u:42");
    const cookieName = CsrfProtection.getCookieName();

    const req = new NextRequest("http://localhost/api/test", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "x-csrf-token": token,
        cookie: `${cookieName}=${token}`,
      },
    });
    const result = await CsrfProtection.middleware(req, "u:42");
    expect(result).toBeNull();
  });

  it("should reject unsigned or cross-session forged tokens", async () => {
    const res = NextResponse.json({ ok: true });
    const tokenForUser1 = await CsrfProtection.setCsrfCookie(res, "u:1");
    const cookieName = CsrfProtection.getCookieName();

    const crossSessionReq = new NextRequest("http://localhost/api/test", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "x-csrf-token": tokenForUser1,
        cookie: `${cookieName}=${tokenForUser1}`,
      },
    });
    const crossRes = await CsrfProtection.middleware(crossSessionReq, "u:2");
    expect(crossRes?.status).toBe(403);

    const unsignedReq = new NextRequest("http://localhost/api/test", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "x-csrf-token": "unsigned-cookie-tossing-token",
        cookie: `${cookieName}=unsigned-cookie-tossing-token`,
      },
    });
    const unsignedRes = await CsrfProtection.middleware(unsignedReq, "anon");
    expect(unsignedRes?.status).toBe(403);
  });

  it("should reject mismatched Origin even if Referer matches (no Referer fallback)", async () => {
    const res = NextResponse.json({ ok: true });
    const token = await CsrfProtection.setCsrfCookie(res, "anon");
    const cookieName = CsrfProtection.getCookieName();

    const req = new NextRequest("https://cinema.example.com/api/test", {
      method: "POST",
      headers: {
        host: "cinema.example.com",
        origin: "https://evil.example.com",
        referer: "https://cinema.example.com/admin",
        "x-csrf-token": token,
        cookie: `${cookieName}=${token}`,
      },
    });
    const result = await CsrfProtection.middleware(req, "anon");
    expect(result?.status).toBe(403);
    expect(result?.headers.get("X-CSRF-Error")).toBe("origin_mismatch");
  });

  it("should reject scheme downgrade (http Origin when site is https)", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://cinema.example.com";
    const res = NextResponse.json({ ok: true });
    const token = await CsrfProtection.setCsrfCookie(res, "anon");
    const cookieName = CsrfProtection.getCookieName();

    const req = new NextRequest("https://cinema.example.com/api/test", {
      method: "POST",
      headers: {
        host: "cinema.example.com",
        origin: "http://cinema.example.com",
        "x-csrf-token": token,
        cookie: `${cookieName}=${token}`,
      },
    });
    const result = await CsrfProtection.middleware(req, "anon");
    expect(result?.status).toBe(403);
  });
});
