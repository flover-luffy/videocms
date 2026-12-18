import { describe, it, expect, afterEach, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import {
  DanmakuCreateSchema,
  LoginSchema,
  NormalizedEmailSchema,
  RegisterSchema,
  SeriesTypeQuerySchema,
  WatchRoomActionSchema,
  WatchRoomCreateSchema,
  isValidWatchRoomId,
  parsePaginationParam,
} from "./validation";
import { isBlockedIp, resolveAllowedOutboundUrl } from "./url-security";
import { OpenListClient } from "./openlist/client";
import { PathValidator, isSafeRemoteFileName } from "./sanitize";
import { resolveSafeProgressTimestamp } from "@/services/progress.service";
import { performanceMonitor } from "./performance-monitor";
import { addSecurityHeaders, buildCspHeader } from "./security-headers";
import {
  applyCorsHeaders,
  getConfiguredCorsOrigins,
  resolveCorsOrigin,
} from "./cors";
import { shouldUseSecureCookies } from "./auth/cookies";
import {
  isSafeWatchRoomId,
  sanitizeCallbackUrl,
  sanitizeCssImageUrl,
  toCssUrl,
} from "./utils";
import {
  buildSafeExternalPlayerUrl,
  sanitizeExternalMediaUrl,
} from "@/components/player/ExternalPlayerLinks";

describe("Security Audit Group B & C-15 Fixes", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    vi.unstubAllEnvs();
    process.env.API_ALLOWED_ORIGINS = originalEnv.API_ALLOWED_ORIGINS;
    process.env.ALLOWED_ORIGINS = originalEnv.ALLOWED_ORIGINS;
    process.env.COOKIE_SECURE = originalEnv.COOKIE_SECURE;
    process.env.CSP_CONNECT_SRC = originalEnv.CSP_CONNECT_SRC;
    process.env.NEXT_PUBLIC_WS_URL = originalEnv.NEXT_PUBLIC_WS_URL;
    process.env.OPENLIST_ALLOW_INSECURE_HTTP =
      originalEnv.OPENLIST_ALLOW_INSECURE_HTTP;
    performanceMonitor.clear();
  });

  describe("B-01: Email validation ReDoS protection", () => {
    it("rejects long backtracking email payloads immediately", () => {
      const evilPayload = `${"@".repeat(4000)}example`;
      const start = performance.now();
      const parsed = NormalizedEmailSchema.safeParse(evilPayload);
      const elapsedMs = performance.now() - start;

      expect(parsed.success).toBe(false);
      expect(elapsedMs).toBeLessThan(100);
    });
  });

  describe("B-02: SSRF IPv4/IPv6 & outbound URL hardening", () => {
    it("blocks private, link-local, multicast, NAT64, 6to4, and bracketed IPv6 addresses", () => {
      expect(isBlockedIp("127.0.0.1")).toBe(true);
      expect(isBlockedIp("169.254.169.254")).toBe(true);
      expect(isBlockedIp("10.0.0.5")).toBe(true);
      expect(isBlockedIp("172.16.0.1")).toBe(true);
      expect(isBlockedIp("192.168.1.1")).toBe(true);
      expect(isBlockedIp("::1")).toBe(true);
      expect(isBlockedIp("[::1]")).toBe(true);
      expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
      expect(isBlockedIp("::ffff:169.254.169.254")).toBe(true);
      expect(isBlockedIp("fe80::1")).toBe(true);
      expect(isBlockedIp("fe81::1")).toBe(true);
      expect(isBlockedIp("febf::dead:beef")).toBe(true);
      expect(isBlockedIp("ff02::1")).toBe(true);
      expect(isBlockedIp("64:ff9b::127.0.0.1")).toBe(true);
      expect(isBlockedIp("2002:7f00:0001::1")).toBe(true);
      expect(isBlockedIp("fc00::1")).toBe(true);
      expect(isBlockedIp("fd12::1")).toBe(true);

      // Public IPs should remain allowed
      expect(isBlockedIp("1.1.1.1")).toBe(false);
      expect(isBlockedIp("93.184.216.34")).toBe(false);
      expect(isBlockedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
    });

    it("rejects bracketed IPv6 loopback and non-HTTPS URLs", async () => {
      await expect(
        resolveAllowedOutboundUrl("https://[::1]:5244"),
      ).rejects.toThrow();
      await expect(
        resolveAllowedOutboundUrl("https://[fe81::1]:5244"),
      ).rejects.toThrow();
      delete process.env.OPENLIST_ALLOW_INSECURE_HTTP;
      await expect(
        resolveAllowedOutboundUrl("http://93.184.216.34:5244"),
      ).rejects.toThrow();
    });
  });

  describe("B-03: OpenList path isolation, multi-encoding & remote filename validation", () => {
    it("prevents rootPath prefix collision (/movies-private vs /movies)", () => {
      const client = new OpenListClient(
        "https://storage.example.com/movies",
        "token",
      );
      expect(client.resolvePath("/movies/action")).toBe("/movies/action");
      expect(client.resolvePath("/movies")).toBe("/movies");
      // 同前缀兄弟路径不应跳过根路径拼接
      expect(client.resolvePath("/movies-private/secret")).toBe(
        "/movies/movies-private/secret",
      );
    });

    it("rejects traversal, deep multi-layer encoding, and unsafe remote filenames", () => {
      expect(() => PathValidator.sanitizePath("/movies/../secret")).toThrow();
      expect(() =>
        PathValidator.sanitizePath("/movies/%25252525252e%25252525252e/x"),
      ).toThrow();
      expect(() =>
        PathValidator.sanitizePath("/movies-private/a", "/movies"),
      ).toThrow();
      expect(PathValidator.sanitizePath("/movies/sub", "/movies")).toBe(
        "/movies/sub",
      );

      expect(isSafeRemoteFileName("episode01.mp4")).toBe(true);
      expect(isSafeRemoteFileName("../secret.srt")).toBe(false);
      expect(isSafeRemoteFileName("sub/file.srt")).toBe(false);
      expect(isSafeRemoteFileName("sub\\file.srt")).toBe(false);
      expect(isSafeRemoteFileName("bad\x00name.mp4")).toBe(false);
    });
  });

  describe("B-04: Input bounds, Zod schemas, pagination & progress timestamp clamping", () => {
    it("validates danmaku fontSize and time boundaries", () => {
      expect(
        DanmakuCreateSchema.safeParse({
          episodeId: 1,
          text: "hello",
          time: 12.5,
          fontSize: 25,
        }).success,
      ).toBe(true);
      expect(
        DanmakuCreateSchema.safeParse({
          episodeId: 1,
          text: "hello",
          time: 10,
          fontSize: 99999,
        }).success,
      ).toBe(false);
      expect(
        DanmakuCreateSchema.safeParse({
          episodeId: 1,
          text: "hello",
          time: Number.NaN,
        }).success,
      ).toBe(false);
    });

    it("parses pagination params strictly without NaN or negative values", () => {
      expect(parsePaginationParam("2", 1, 50)).toBe(2);
      expect(parsePaginationParam("-5", 20, 50)).toBe(20);
      expect(parsePaginationParam("0", 20, 50)).toBe(20);
      expect(parsePaginationParam("abc", 1, 50)).toBe(1);
      expect(parsePaginationParam("999", 20, 50)).toBe(50);
    });

    it("clamps far-future clientTimestamp within ±5 minutes", () => {
      const now = 1_700_000_000_000;
      const farFuture = now + 365 * 24 * 60 * 60 * 1000;
      const clamped = resolveSafeProgressTimestamp(farFuture, now);
      expect(clamped.getTime()).toBe(now + 5 * 60 * 1000);

      const invalid = resolveSafeProgressTimestamp(Number.NaN, now);
      expect(invalid.getTime()).toBe(now);
    });

    it("enforces password max length and enum/room schemas", () => {
      expect(
        LoginSchema.safeParse({
          email: "a@example.com",
          password: "A".repeat(129),
        }).success,
      ).toBe(false);
      expect(
        RegisterSchema.safeParse({
          email: "a@example.com",
          code: "123456",
          password: `A1!${"a".repeat(126)}`,
        }).success,
      ).toBe(false);
      expect(SeriesTypeQuerySchema.safeParse("movie").success).toBe(true);
      expect(SeriesTypeQuerySchema.safeParse("invalid_enum").success).toBe(false);
      expect(
        WatchRoomCreateSchema.safeParse({ seriesId: 1, episodeId: 2 }).success,
      ).toBe(true);
      expect(WatchRoomActionSchema.safeParse({ action: "join" }).success).toBe(
        true,
      );
      expect(WatchRoomActionSchema.safeParse({ action: "drop" }).success).toBe(
        false,
      );
      expect(isValidWatchRoomId("clx1234567890abcd")).toBe(true);
      expect(isValidWatchRoomId("../admin/scheduler")).toBe(false);
    });
  });

  describe("B-05: PerformanceMonitor regex escaping & interval bounds", () => {
    it("escapes regex metacharacters and guards against interval=0", () => {
      performanceMonitor.recordMetric({
        endpoint: "/api/series/[id]",
        method: "GET",
        duration: 12,
        statusCode: 200,
        timestamp: Date.now() - 1000,
        success: true,
      });

      // 未闭合方括号或 ReDoS 负载不再抛错或回溯
      expect(() =>
        performanceMonitor.getEndpointMetrics("/api/series/[unclosed"),
      ).not.toThrow();
      expect(() =>
        performanceMonitor.getEndpointMetrics("(a+)+$"),
      ).not.toThrow();
      expect(
        performanceMonitor.getEndpointMetrics("/api/series/*")?.totalRequests,
      ).toBe(1);

      const trends = performanceMonitor.getTrendMetrics(0);
      expect(Object.keys(trends)).not.toContain("Infinity");
      expect(Object.keys(trends)).not.toContain("NaN");
    });
  });

  describe("B-07, B-08, B-17 & C-15: Fail-closed CSP, HSTS, Secure cookies & API no-store", () => {
    it("enforces strict CSP, HSTS, and Secure cookies even when NODE_ENV is staging or unset", () => {
      vi.stubEnv("NODE_ENV", "staging");
      const csp = buildCspHeader("test-nonce-123");
      expect(csp).toContain("'nonce-test-nonce-123' 'strict-dynamic'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).not.toContain("unsafe-eval");
      expect(csp).not.toContain("glitchtip.com");
      expect(csp).not.toContain("worker-src 'self' blob: data:");

      const res = NextResponse.json({ ok: true });
      addSecurityHeaders(res, "test-nonce-123", "/api/auth/me", csp);
      expect(res.headers.get("Content-Security-Policy")).toBe(csp);
      expect(res.headers.get("Strict-Transport-Security")).toContain("max-age=");
      expect(res.headers.get("X-XSS-Protection")).toBe("0");
      expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0");
      expect(res.headers.get("Pragma")).toBe("no-cache");
      expect(shouldUseSecureCookies()).toBe(true);
    });
  });

  describe("B-09, B-10, B-11: Frontend CSPT, open redirect, CSS & Intent injection", () => {
    it("blocks CSPT watch room IDs", () => {
      expect(isSafeWatchRoomId("cm0abc1234567890")).toBe(true);
      expect(isSafeWatchRoomId("../admin/scheduler")).toBe(false);
      expect(isSafeWatchRoomId("room/../../logout")).toBe(false);
    });

    it("blocks backslash and protocol-relative callbackUrl open redirects", () => {
      expect(sanitizeCallbackUrl("/admin?tab=media#top", "https://cinema.test")).toBe(
        "/admin?tab=media#top",
      );
      expect(sanitizeCallbackUrl("/\\evil.com", "https://cinema.test")).toBe("/");
      expect(sanitizeCallbackUrl("//evil.com", "https://cinema.test")).toBe("/");
      expect(sanitizeCallbackUrl("/\t/evil.com", "https://cinema.test")).toBe("/");
      expect(
        sanitizeCallbackUrl("https://evil.com/phish", "https://cinema.test"),
      ).toBe("/");
    });

    it("sanitizes CSS image URLs and external player Intent URLs", () => {
      expect(
        sanitizeCssImageUrl("https://image.tmdb.org/t/p/w500/abc.jpg"),
      ).toBe("https://image.tmdb.org/t/p/w500/abc.jpg");
      expect(
        toCssUrl("https://a.com/x.jpg);background:url(https://evil.com"),
      ).toBeNull();
      expect(sanitizeCssImageUrl("javascript:alert(1)")).toBeNull();

      expect(sanitizeExternalMediaUrl("javascript:alert(1)")).toBeNull();
      const safeUrl = sanitizeExternalMediaUrl(
        "https://alist.example.com/d/movie.mp4?sign=abc#Intent;package=com.evil;end",
      );
      expect(safeUrl).not.toBeNull();
      const intentUrl = buildSafeExternalPlayerUrl(
        "mxplayer",
        safeUrl!,
        "Title;injected",
      );
      expect(intentUrl).toContain("%23Intent%3Bpackage=com.evil%3Bend#Intent;");
      expect(intentUrl).toContain("package=com.mxtech.videoplayer.ad;");
    });
  });

  describe("B-14 & C-15: Fail-closed CORS without wildcard or null reflection", () => {
    it("ignores * and null origins and does not fall back to localhost in non-dev", () => {
      vi.stubEnv("NODE_ENV", "production");
      process.env.API_ALLOWED_ORIGINS = "*, null, https://cinema.example.com";
      expect(getConfiguredCorsOrigins()).toEqual(["https://cinema.example.com"]);

      const evilReq = new NextRequest("https://cinema.example.com/api/auth/me", {
        headers: { origin: "https://evil.example.com" },
      });
      expect(resolveCorsOrigin(evilReq)).toBeNull();

      const nullReq = new NextRequest("https://cinema.example.com/api/auth/me", {
        headers: { origin: "null" },
      });
      expect(resolveCorsOrigin(nullReq)).toBeNull();

      const allowedReq = new NextRequest(
        "https://cinema.example.com/api/auth/me",
        { headers: { origin: "https://cinema.example.com" } },
      );
      expect(resolveCorsOrigin(allowedReq)).toBe("https://cinema.example.com");

      const deniedRes = NextResponse.json({ ok: true });
      applyCorsHeaders(deniedRes, null);
      expect(deniedRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(
        deniedRes.headers.get("Access-Control-Allow-Credentials"),
      ).toBeNull();
    });

    it("returns empty allowed origins in production/staging when env is unset", () => {
      vi.stubEnv("NODE_ENV", "production");
      delete process.env.API_ALLOWED_ORIGINS;
      delete process.env.ALLOWED_ORIGINS;
      expect(getConfiguredCorsOrigins()).toEqual([]);

      const localhostReq = new NextRequest(
        "https://cinema.example.com/api/auth/me",
        { headers: { origin: "http://localhost:3000" } },
      );
      expect(resolveCorsOrigin(localhostReq)).toBeNull();
    });
  });
});
