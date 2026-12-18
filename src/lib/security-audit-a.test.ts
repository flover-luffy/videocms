import { describe, it, expect, afterEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { getClientIp } from "./server-utils";
import { generateCaptcha, setCaptcha, validateCaptcha } from "./captcha";
import { maskEmail } from "./utils";
import { enforceIdempotency } from "./idempotency";
import { createRateLimiter } from "./rate-limit";
import {
  atomicFixedWindowIncrement,
  cacheManager,
  getFixedWindowCount,
  withDistributedLock,
} from "./cache";
import { consumeRefreshTokenAtomically } from "./auth/token-blacklist";

describe("Security Audit Group A Fixes", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env.TRUSTED_PROXY_COUNT = originalEnv.TRUSTED_PROXY_COUNT;
    process.env.TRUST_X_REAL_IP = originalEnv.TRUST_X_REAL_IP;
  });

  describe("A-12: getClientIp reverse proxy indexing", () => {
    it("extracts real client IP with 1 trusted proxy and ignores spoofed XFF prefix", () => {
      process.env.TRUSTED_PROXY_COUNT = "1";
      const reqHonest = new NextRequest("http://localhost:3000/api/test", {
        headers: { "x-forwarded-for": "203.0.113.5" },
      });
      expect(getClientIp(reqHonest)).toBe("203.0.113.5");

      const reqSpoofed = new NextRequest("http://localhost:3000/api/test", {
        headers: { "x-forwarded-for": "198.51.100.77, 203.0.113.5" },
      });
      expect(getClientIp(reqSpoofed)).toBe("203.0.113.5");
    });

    it("extracts real client IP with 2 trusted proxies", () => {
      process.env.TRUSTED_PROXY_COUNT = "2";
      const req = new NextRequest("http://localhost:3000/api/test", {
        headers: {
          "x-forwarded-for": "198.51.100.77, 203.0.113.5, 172.68.1.1",
        },
      });
      expect(getClientIp(req)).toBe("203.0.113.5");
    });

    it("ignores XFF and X-Real-IP when TRUSTED_PROXY_COUNT=0", () => {
      process.env.TRUSTED_PROXY_COUNT = "0";
      process.env.TRUST_X_REAL_IP = "true";
      const req = new NextRequest("http://localhost:3000/api/test", {
        headers: {
          "x-forwarded-for": "198.51.100.77",
          "x-real-ip": "198.51.100.88",
        },
      });
      expect(getClientIp(req)).toBe("unknown");
    });

    it("does not trust X-Real-IP unless TRUST_X_REAL_IP=true", () => {
      process.env.TRUSTED_PROXY_COUNT = "1";
      delete process.env.TRUST_X_REAL_IP;
      const req = new NextRequest("http://localhost:3000/api/test", {
        headers: { "x-real-ip": "198.51.100.88" },
      });
      expect(getClientIp(req)).toBe("unknown");

      process.env.TRUST_X_REAL_IP = "true";
      expect(getClientIp(req)).toBe("198.51.100.88");
    });
  });

  describe("A-05: Captcha SVG paths and atomic one-time validation", () => {
    it("renders vector paths without plaintext <text> elements", () => {
      const { text, data } = generateCaptcha();
      expect(text).toMatch(/^\d{6}$/);
      expect(data).toContain("<svg");
      expect(data).toContain("<path");
      expect(data).not.toContain("<text");
      expect(data).not.toContain(text);
    });

    it("validates captcha atomically only once even under concurrency", async () => {
      const captchaId = `cap-${crypto.randomUUID()}`;
      await setCaptcha(captchaId, "246810");

      const [r1, r2] = await Promise.all([
        validateCaptcha(captchaId, "246810"),
        validateCaptcha(captchaId, "246810"),
      ]);
      expect([r1, r2].filter(Boolean)).toHaveLength(1);
      expect(await validateCaptcha(captchaId, "246810")).toBe(false);
    });
  });

  describe("A-03: Atomic refresh token consumption", () => {
    it("allows only one concurrent consumer for the same refresh token", async () => {
      const token = `refresh-token-${crypto.randomUUID()}`;
      const expiresAt = new Date(Date.now() + 60_000);

      const [first, second] = await Promise.all([
        consumeRefreshTokenAtomically(token, expiresAt),
        consumeRefreshTokenAtomically(token, expiresAt),
      ]);
      expect([first, second].filter(Boolean)).toHaveLength(1);
      expect(await consumeRefreshTokenAtomically(token, expiresAt)).toBe(false);
    });
  });

  describe("A-11: maskEmail", () => {
    it("masks email local part and domain host", () => {
      expect(maskEmail("alice@example.com")).toBe("al***@e***.com");
      expect(maskEmail("a@b.io")).toBe("*@b***.io");
      expect(maskEmail("ab@sub.domain.org")).toBe("a*@s***.org");
    });
  });

  describe("A-15: enforceIdempotency scoping, locking, and status filtering", () => {
    it("blocks concurrent execution with 409 and isolates by scope and payload", async () => {
      const key = `idem-${crypto.randomUUID()}`;
      let executions = 0;

      const makeReq = (path: string, body: string) =>
        new NextRequest(`http://localhost:3000${path}`, {
          method: "POST",
          headers: {
            "idempotency-key": key,
            "content-type": "application/json",
          },
          body,
        });

      let releaseHandler!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });

      const firstPromise = enforceIdempotency(
        makeReq("/api/admin/configs", JSON.stringify({ name: "A" })),
        async () => {
          executions += 1;
          await barrier;
          return NextResponse.json({ created: true }, { status: 201 });
        },
        { scope: 1 },
      );

      // Give first request a tick to acquire lock
      await Promise.resolve();

      const concurrentRes = await enforceIdempotency(
        makeReq("/api/admin/configs", JSON.stringify({ name: "A" })),
        async () => {
          executions += 1;
          return NextResponse.json({ created: true }, { status: 201 });
        },
        { scope: 1 },
      );
      expect(concurrentRes.status).toBe(409);

      releaseHandler();
      const firstRes = await firstPromise;
      expect(firstRes.status).toBe(201);
      expect(firstRes.headers.get("x-idempotency-cache")).toBe("miss");
      expect(executions).toBe(1);

      // Replay with same payload hits cache
      const hitRes = await enforceIdempotency(
        makeReq("/api/admin/configs", JSON.stringify({ name: "A" })),
        async () => {
          executions += 1;
          return NextResponse.json({ created: false }, { status: 200 });
        },
        { scope: 1 },
      );
      expect(hitRes.status).toBe(201);
      expect(hitRes.headers.get("x-idempotency-cache")).toBe("hit");
      expect(executions).toBe(1);

      // Replay with different payload returns 409
      const mismatchRes = await enforceIdempotency(
        makeReq("/api/admin/configs", JSON.stringify({ name: "B" })),
        async () => NextResponse.json({ created: true }),
        { scope: 1 },
      );
      expect(mismatchRes.status).toBe(409);

      // Different route or scope does not collide
      const otherScopeRes = await enforceIdempotency(
        makeReq("/api/admin/configs", JSON.stringify({ name: "B" })),
        async () => {
          executions += 1;
          return NextResponse.json({ scope: 2 }, { status: 200 });
        },
        { scope: 2 },
      );
      expect(otherScopeRes.status).toBe(200);
      expect(executions).toBe(2);
    });

    it("does not cache transient 429 or 400 error responses", async () => {
      const key = `idem-err-${crypto.randomUUID()}`;
      let calls = 0;
      const makeReq = () =>
        new NextRequest("http://localhost:3000/api/admin/import", {
          method: "POST",
          headers: { "idempotency-key": key },
          body: JSON.stringify({ path: "/movies" }),
        });

      const first = await enforceIdempotency(
        makeReq(),
        async () => {
          calls += 1;
          return NextResponse.json({ error: "busy" }, { status: 429 });
        },
        { scope: 7 },
      );
      expect(first.status).toBe(429);

      const second = await enforceIdempotency(
        makeReq(),
        async () => {
          calls += 1;
          return NextResponse.json({ ok: true }, { status: 200 });
        },
        { scope: 7 },
      );
      expect(second.status).toBe(200);
      expect(calls).toBe(2);
    });
  });

  describe("A-16 & A-17: Atomic rate limiting, protected caches, and lock cancellation", () => {
    it("enforces rate limit atomically under concurrent bursts", async () => {
      process.env.TRUSTED_PROXY_COUNT = "1";
      const limiter = createRateLimiter({
        name: `burst-${crypto.randomUUID()}`,
        maxRequests: 3,
        windowMs: 60_000,
      });

      const reqs = Array.from(
        { length: 6 },
        () =>
          new NextRequest("http://localhost:3000/api/test", {
            headers: { "x-forwarded-for": "203.0.113.99" },
          }),
      );

      const results = await Promise.all(reqs.map((r) => limiter(r)));
      const allowed = results.filter((r) => r === null).length;
      const blocked = results.filter((r) => r?.status === 429).length;
      expect(allowed).toBe(3);
      expect(blocked).toBe(3);
    });

    it("preserves protected security caches and counters during cacheManager.clearAll()", async () => {
      const businessCache = cacheManager.getCache<{ v: number }>(
        `biz-${crypto.randomUUID()}`,
        100,
        60,
      );
      const secCache = cacheManager.getCache<{ v: number }>(
        `sec-${crypto.randomUUID()}`,
        100,
        60,
        { protected: true },
      );
      const counterNs = `cnt-${crypto.randomUUID()}`;

      await businessCache.set("k1", { v: 1 });
      await secCache.set("k1", { v: 2 });
      await atomicFixedWindowIncrement(counterNs, "ip1", 60_000);

      await cacheManager.clearAll();

      expect(await businessCache.get("k1")).toBeNull();
      expect(await secCache.get("k1")).toEqual({ v: 2 });
      expect((await getFixedWindowCount(counterNs, "ip1"))?.count).toBe(1);
    });

    it("propagates external AbortSignal cancellation into withDistributedLock", async () => {
      const controller = new AbortController();
      let signalAbortedInside = false;

      await withDistributedLock(
        `lock-cancel-${crypto.randomUUID()}`,
        10,
        async (signal) => {
          controller.abort();
          signalAbortedInside = signal.aborted;
          return true;
        },
        { signal: controller.signal },
      );

      expect(signalAbortedInside).toBe(true);
    });
  });
});
