import http from "node:http";
import path from "node:path";
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  addToBlacklist,
  consumeRefreshTokenAtomically,
  hashBlacklistToken,
  isBlacklisted,
} from "./auth/token-blacklist";
import { formatCacheKeyForLog } from "./cache";
import {
  clearEncryptionCache,
  decrypt,
  decryptAsync,
  encrypt,
  encryptWithAad,
  isEncrypted,
} from "./encryption";
import { AuditLogger } from "./audit-logger";
import {
  MAX_WS_PAYLOAD_BYTES,
  checkWsMessageRateLimit,
  initWatchRoomWS,
  parseWsIncomingMessage,
  validateWsOrigin,
} from "./ws-server";
import { redactSensitiveString, sanitizeLogValue } from "./logger";
import { sanitizeSpanAttributes, validateOtlpEndpoint } from "@/instrumentation";

describe("Security Audit Group C Fixes", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.env.API_ALLOWED_ORIGINS = originalEnv.API_ALLOWED_ORIGINS;
    process.env.ALLOWED_ORIGINS = originalEnv.ALLOWED_ORIGINS;
    process.env.NEXT_PUBLIC_APP_URL = originalEnv.NEXT_PUBLIC_APP_URL;
    process.env.WS_ALLOW_MISSING_ORIGIN = originalEnv.WS_ALLOW_MISSING_ORIGIN;
    process.env.LEGACY_ENCRYPTION_SALTS = originalEnv.LEGACY_ENCRYPTION_SALTS;
    process.env.AUDIT_LOG_DIR = originalEnv.AUDIT_LOG_DIR;
    process.env.OTEL_ALLOW_INSECURE_HTTP = originalEnv.OTEL_ALLOW_INSECURE_HTTP;
    clearEncryptionCache();
  });

  describe("C-02: Hashed token blacklist keys & safe cache log formatting", () => {
    it("hashes JWTs before blacklisting and never leaks raw token in cache log format", async () => {
      const rawJwt =
        "eyJhbGciOiJSUzI1NiJ9.eyJ1c2VySWQiOjEsInJvbGUiOiJhZG1pbiJ9.signature-value-secret";
      const hashed = hashBlacklistToken(rawJwt);

      expect(hashed).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(hashed).not.toContain(rawJwt);
      expect(hashBlacklistToken(hashed)).toBe(hashed);

      await addToBlacklist(rawJwt, new Date(Date.now() + 60_000), "logout");
      expect(await isBlacklisted(rawJwt)).toBe(true);

      const refreshJwt = `eyJhbGciOiJSUzI1NiJ9.${crypto.randomUUID()}.sig`;
      expect(
        await consumeRefreshTokenAtomically(
          refreshJwt,
          new Date(Date.now() + 60_000),
        ),
      ).toBe(true);
      expect(
        await consumeRefreshTokenAtomically(
          refreshJwt,
          new Date(Date.now() + 60_000),
        ),
      ).toBe(false);

      const logKey = formatCacheKeyForLog("videocms:cache:token-blacklist:", rawJwt);
      expect(logKey).toMatch(/^videocms:cache:token-blacklist:#[0-9a-f]{12}$/);
      expect(logKey).not.toContain(rawJwt);
    });
  });

  describe("C-03: Encryption iteration bounds, AAD, async decryption & no salt logging", () => {
    it("rejects out-of-bounds or malformed v2 iteration counts", () => {
      const valid = encrypt("hello-world");
      const parts = valid.split(":");

      const tooLow = [parts[0], "10", ...parts.slice(2)].join(":");
      const tooHigh = [parts[0], "99999999", ...parts.slice(2)].join(":");
      const trailingChars = [parts[0], "600000abc", ...parts.slice(2)].join(":");

      expect(() => decrypt(tooLow)).toThrow(/迭代次数/);
      expect(() => decrypt(tooHigh)).toThrow(/迭代次数/);
      expect(() => decrypt(trailingChars)).toThrow(/迭代次数/);
    });

    it("supports async decryption and v3 AAD integrity protection", async () => {
      const plaintext = "openlist-secret-token";
      const v2 = encrypt(plaintext);
      expect(await decryptAsync(v2)).toBe(plaintext);

      const v3 = encryptWithAad(plaintext);
      expect(v3.startsWith("v3:")).toBe(true);
      expect(isEncrypted(v3)).toBe(true);
      expect(decrypt(v3)).toBe(plaintext);
      expect(await decryptAsync(v3)).toBe(plaintext);

      // Tampering with AAD-bound salt must fail authentication
      const tamperedParts = v3.split(":");
      tamperedParts[2] = "00".repeat(16);
      expect(() => decrypt(tamperedParts.join(":"))).toThrow();
    });

    it("does not leak ENCRYPTION_SALT or LEGACY_ENCRYPTION_SALTS on legacy decryption failure", () => {
      const sentinelSalt = "super-sensitive-legacy-salt-do-not-log";
      process.env.LEGACY_ENCRYPTION_SALTS = ` ${sentinelSalt} , , `;
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const badLegacy = `${"aa".repeat(16)}:${"bb".repeat(16)}:${"cc".repeat(16)}`;
      expect(() => decrypt(badLegacy)).toThrow();

      const loggedText = JSON.stringify(errorSpy.mock.calls);
      expect(loggedText).not.toContain(sentinelSalt);
      expect(loggedText).not.toContain(process.env.ENCRYPTION_SALT ?? "");
      expect(loggedText).toContain("attemptedSaltCount");
    });
  });

  describe("C-04: AuditLogger fallback directory configuration", () => {
    it("uses a persistent project subdirectory by default instead of /tmp/audit-logs", () => {
      delete process.env.AUDIT_LOG_DIR;
      const defaultDir = AuditLogger.getAuditLogDir();
      expect(defaultDir).not.toBe("/tmp/audit-logs");
      expect(defaultDir).toBe(path.resolve(process.cwd(), "logs", "audit"));

      process.env.AUDIT_LOG_DIR = "/var/log/videocms-audit";
      expect(AuditLogger.getAuditLogDir()).toBe(
        path.resolve("/var/log/videocms-audit"),
      );
    });
  });

  describe("C-06 / C-08 / C-09: WebSocket payload, Zod validation, rate limits & upgrade gates", () => {
    it("restricts maxPayload to 8KB and validates incoming messages via Zod without reflecting unknown types", () => {
      expect(MAX_WS_PAYLOAD_BYTES).toBe(8 * 1024);

      expect(parseWsIncomingMessage("not-json").ok).toBe(false);
      expect(parseWsIncomingMessage("null").ok).toBe(false);
      expect(parseWsIncomingMessage("[]").ok).toBe(false);

      const unknown = parseWsIncomingMessage(
        JSON.stringify({ type: "A".repeat(500), payload: {} }),
      );
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) {
        expect(unknown.error).toBe("未知消息类型");
        expect(unknown.error).not.toContain("AAAA");
      }

      // Invalid sync action / oversized chat / traversal roomId must be rejected
      expect(
        parseWsIncomingMessage(
          JSON.stringify({
            type: "sync",
            payload: { action: "x".repeat(1000), currentTime: 10 },
          }),
        ).ok,
      ).toBe(false);
      expect(
        parseWsIncomingMessage(
          JSON.stringify({ type: "chat", payload: { text: "a".repeat(201) } }),
        ).ok,
      ).toBe(false);
      expect(
        parseWsIncomingMessage(
          JSON.stringify({ type: "join", payload: { roomId: "../admin" } }),
        ).ok,
      ).toBe(false);

      // Valid messages pass
      const validSync = parseWsIncomingMessage(
        JSON.stringify({
          type: "sync",
          payload: { action: "play", currentTime: 42.5, episodeId: "12" },
        }),
      );
      expect(validSync.ok).toBe(true);
    });

    it("enforces per-connection sliding-window rate limits", () => {
      const buckets = new Map();
      const t0 = 1_700_000_000_000;

      expect(checkWsMessageRateLimit(buckets, "chat", 2, 10_000, t0)).toBe(true);
      expect(checkWsMessageRateLimit(buckets, "chat", 2, 10_000, t0 + 100)).toBe(true);
      expect(checkWsMessageRateLimit(buckets, "chat", 2, 10_000, t0 + 200)).toBe(false);
      expect(checkWsMessageRateLimit(buckets, "chat", 2, 10_000, t0 + 10_001)).toBe(true);
    });

    it("enforces Origin whitelist fail-closed in production including missing Origin", () => {
      vi.stubEnv("NODE_ENV", "production");
      process.env.API_ALLOWED_ORIGINS =
        " https://cinema.example.com , https://app.example.com ";
      delete process.env.WS_ALLOW_MISSING_ORIGIN;

      const makeReq = (origin?: string, host = "ws.internal:3010") =>
        ({
          headers: origin !== undefined ? { origin, host } : { host },
        }) as unknown as http.IncomingMessage;

      expect(validateWsOrigin(makeReq(undefined))).toBe(false);
      expect(validateWsOrigin(makeReq("null"))).toBe(false);
      expect(validateWsOrigin(makeReq("https://evil.example.com"))).toBe(false);
      expect(validateWsOrigin(makeReq("https://cinema.example.com"))).toBe(true);
      expect(validateWsOrigin(makeReq("https://app.example.com"))).toBe(true);

      vi.stubEnv("NODE_ENV", "development");
      expect(validateWsOrigin(makeReq(undefined))).toBe(true);
    });

    it("rejects unauthorized or disallowed-Origin handshakes before HTTP 101 upgrade", async () => {
      vi.stubEnv("NODE_ENV", "production");
      process.env.API_ALLOWED_ORIGINS = "https://cinema.example.com";

      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      const wss = initWatchRoomWS(server);
      expect(wss).not.toBeNull();

      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve()),
      );
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      const attemptUpgrade = (headers: Record<string, string>) =>
        new Promise<number>((resolve, reject) => {
          const req = http.request({
            host: "127.0.0.1",
            port,
            path: "/ws/watch-room",
            headers: {
              Connection: "Upgrade",
              Upgrade: "websocket",
              "Sec-WebSocket-Key": Buffer.from("1234567890123456").toString("base64"),
              "Sec-WebSocket-Version": "13",
              ...headers,
            },
          });
          req.on("response", (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          req.on("upgrade", (_res, socket) => {
            socket.destroy();
            resolve(101);
          });
          req.on("error", reject);
          req.end();
        });

      try {
        // Missing Origin in production -> 403 before upgrade
        expect(await attemptUpgrade({})).toBe(403);
        // Evil Origin -> 403 before upgrade
        expect(
          await attemptUpgrade({ Origin: "https://evil.example.com" }),
        ).toBe(403);
        // Allowed Origin but missing JWT cookie -> 401 before upgrade
        expect(
          await attemptUpgrade({ Origin: "https://cinema.example.com" }),
        ).toBe(401);
      } finally {
        wss?.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe("C-18: Logger redaction & OTLP endpoint/span sanitization", () => {
    it("redacts JWTs, Bearer tokens, connection passwords, query secrets, and sensitive object keys", () => {
      const fakeJwt =
        "eyJhbGciOiJSUzI1NiJ9.eyJ1c2VySWQiOjF9.abcdefghijklmnop";
      expect(redactSensitiveString(`Bearer ${fakeJwt}`)).not.toContain(fakeJwt);
      expect(
        redactSensitiveString(
          "https://api.themoviedb.org/3/search/movie?api_key=real_tmdb_secret&query=test",
        ),
      ).toBe(
        "https://api.themoviedb.org/3/search/movie?api_key=[REDACTED]&query=test",
      );
      expect(
        redactSensitiveString("redis://:my_redis_pass@redis:6379/0"),
      ).toBe("redis://:[REDACTED]@redis:6379/0");
      expect(
        redactSensitiveString("postgresql://videocms:supersecret@db:5432/videocms"),
      ).toBe("postgresql://videocms:[REDACTED]@db:5432/videocms");

      const sanitized = sanitizeLogValue({
        password: "secret",
        resetUrl: "https://site/reset?token=abc",
        attemptedSalts: ["s1"],
        nested: { authorization: "Bearer abcdefgh12345678", safe: "ok" },
      }) as Record<string, unknown>;

      expect(sanitized.password).toBe("[REDACTED]");
      expect(sanitized.resetUrl).toBe("[REDACTED]");
      expect(sanitized.attemptedSalts).toBe("[REDACTED]");
      expect((sanitized.nested as Record<string, unknown>).authorization).toBe(
        "[REDACTED]",
      );
      expect((sanitized.nested as Record<string, unknown>).safe).toBe("ok");
    });

    it("enforces https:// for non-loopback OTLP endpoints in production and redacts span attributes", () => {
      vi.stubEnv("NODE_ENV", "production");
      delete process.env.OTEL_ALLOW_INSECURE_HTTP;

      expect(validateOtlpEndpoint("http://otel.example.com/v1/traces")).toBeNull();
      expect(
        validateOtlpEndpoint("https://otel.example.com/v1/traces"),
      ).toBe("https://otel.example.com/v1/traces");
      expect(
        validateOtlpEndpoint("http://127.0.0.1:4318/v1/traces"),
      ).toBe("http://127.0.0.1:4318/v1/traces");

      const attrs: Record<string, unknown> = {
        "http.request.header.cookie": "access_token=secret",
        "http.request.header.authorization": "Bearer secret123456",
        "url.full": "https://api.themoviedb.org/3/movie/1?api_key=tmdb123&lang=zh",
        "http.route": "/api/series",
      };
      sanitizeSpanAttributes(attrs);
      expect(attrs["http.request.header.cookie"]).toBe("[REDACTED]");
      expect(attrs["http.request.header.authorization"]).toBe("[REDACTED]");
      expect(attrs["url.full"]).toBe(
        "https://api.themoviedb.org/3/movie/1?api_key=[REDACTED]&lang=zh",
      );
      expect(attrs["http.route"]).toBe("/api/series");
    });
  });
});
