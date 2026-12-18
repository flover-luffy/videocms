import crypto from "crypto";
import { promisify } from "util";
import { LRUCache } from "lru-cache";
import { ENCRYPTION_CONFIG } from "@/config";

const pbkdf2Async = promisify(crypto.pbkdf2);

const ALGORITHM = "aes-256-gcm";
const LEGACY_IV_LENGTH = 16;
const IV_LENGTH = 12;
const SALT_LENGTH = 16;
const KEY_LENGTH = 32;
const AUTH_TAG_LENGTH = 16;
const CURRENT_PBKDF2_ITERATIONS = 600_000;
const MIN_PBKDF2_ITERATIONS = 100_000;
const MAX_PBKDF2_ITERATIONS = 1_000_000;
const LEGACY_PBKDF2_ITERATIONS = [100_000];
const VERSION = "v2";
const VERSION_AAD = "v3";
const HEX_REGEX = /^[0-9a-f]+$/i;
const DIGITS_REGEX = /^\d+$/;
const AUTH_ERROR_HINTS = [
  "Unsupported state",
  "unable to authenticate data",
  "authTag",
];

// 短 TTL 派生密钥与解密缓存：避免每次播放请求重复执行 600k PBKDF2 阻塞主线程
const derivedKeyCache = new LRUCache<string, Buffer>({
  max: 128,
  ttl: 5 * 60 * 1000,
});

const decryptedValueCache = new LRUCache<string, string>({
  max: 256,
  ttl: 2 * 60 * 1000,
});

function buildDerivedKeyCacheId(salt: Buffer, iterations: number): string {
  return crypto
    .createHash("sha256")
    .update(ENCRYPTION_CONFIG.SECRET)
    .update(":")
    .update(String(iterations))
    .update(":")
    .update(salt)
    .digest("hex");
}

function buildCiphertextCacheId(ciphertext: string): string {
  return crypto
    .createHash("sha256")
    .update(ENCRYPTION_CONFIG.SECRET)
    .update(":")
    .update(ciphertext)
    .digest("hex");
}

/** 主动清空内存中的派生密钥与解密结果缓存（配置更新/删除时调用） */
export function clearEncryptionCache(): void {
  derivedKeyCache.clear();
  decryptedValueCache.clear();
}

function deriveKey(salt: Buffer, iterations: number): Buffer {
  const cacheId = buildDerivedKeyCacheId(salt, iterations);
  const cached = derivedKeyCache.get(cacheId);
  if (cached) {
    return cached;
  }

  const key = crypto.pbkdf2Sync(
    ENCRYPTION_CONFIG.SECRET,
    salt,
    iterations,
    KEY_LENGTH,
    "sha256",
  );
  derivedKeyCache.set(cacheId, key);
  return key;
}

async function deriveKeyAsync(salt: Buffer, iterations: number): Promise<Buffer> {
  const cacheId = buildDerivedKeyCacheId(salt, iterations);
  const cached = derivedKeyCache.get(cacheId);
  if (cached) {
    return cached;
  }

  const key = await pbkdf2Async(
    ENCRYPTION_CONFIG.SECRET,
    salt,
    iterations,
    KEY_LENGTH,
    "sha256",
  );
  derivedKeyCache.set(cacheId, key);
  return key;
}

function decryptWithKey(
  iv: Buffer,
  encrypted: string,
  tag: Buffer,
  key: Buffer,
  aad?: Buffer,
): string {
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  if (aad) {
    decipher.setAAD(aad);
  }
  decipher.setAuthTag(tag);

  let decrypted = decipher.update(encrypted, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

function isAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return AUTH_ERROR_HINTS.some((hint) => message.includes(hint));
}

function parseHexPart(value: string, expectedLength?: number): Buffer {
  if (!value || !HEX_REGEX.test(value) || value.length % 2 !== 0) {
    throw new Error("加密数据格式错误：非法的十六进制字符串");
  }

  const buffer = Buffer.from(value, "hex");
  if (expectedLength !== undefined && buffer.byteLength !== expectedLength) {
    throw new Error(
      `加密数据格式错误：预期长度 ${expectedLength} 字节，实际 ${buffer.byteLength} 字节`,
    );
  }
  return buffer;
}

function parseVersionedCiphertext(ciphertext: string, expectedVersion: string): {
  iterations: number;
  salt: Buffer;
  iv: Buffer;
  encrypted: string;
  tag: Buffer;
  aad?: Buffer;
} {
  const parts = ciphertext.split(":");
  if (parts.length !== 6 || parts[0] !== expectedVersion) {
    throw new Error(
      `加密数据格式错误：预期 ${expectedVersion} 格式（6 部分），实际 ${parts.length} 部分`,
    );
  }

  const rawIterations = parts[1];
  if (!DIGITS_REGEX.test(rawIterations)) {
    throw new Error("加密数据格式错误：迭代次数格式无效");
  }

  const iterations = Number.parseInt(rawIterations, 10);
  if (
    !Number.isSafeInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new Error(
      `加密数据格式错误：迭代次数超出允许范围 (${MIN_PBKDF2_ITERATIONS}-${MAX_PBKDF2_ITERATIONS})`,
    );
  }

  const salt = parseHexPart(parts[2], SALT_LENGTH);
  const iv = parseHexPart(parts[3], IV_LENGTH);
  const encrypted = parts[4];
  if (encrypted !== "" && (!HEX_REGEX.test(encrypted) || encrypted.length % 2 !== 0)) {
    throw new Error("加密数据格式错误：密文不是合法的十六进制字符串");
  }
  const tag = parseHexPart(parts[5], AUTH_TAG_LENGTH);

  const aad =
    expectedVersion === VERSION_AAD
      ? Buffer.from(`${parts[0]}:${parts[1]}:${parts[2]}:${parts[3]}`, "utf8")
      : undefined;

  return { iterations, salt, iv, encrypted, tag, aad };
}

function getLegacySalts(): string[] {
  const legacySalts = process.env.LEGACY_ENCRYPTION_SALTS
    ? process.env.LEGACY_ENCRYPTION_SALTS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return Array.from(new Set([ENCRYPTION_CONFIG.SALT, ...legacySalts]));
}

function decryptV2(ciphertext: string): string {
  const { iterations, salt, iv, encrypted, tag } = parseVersionedCiphertext(
    ciphertext,
    VERSION,
  );
  return decryptWithKey(iv, encrypted, tag, deriveKey(salt, iterations));
}

async function decryptV2Async(ciphertext: string): Promise<string> {
  const { iterations, salt, iv, encrypted, tag } = parseVersionedCiphertext(
    ciphertext,
    VERSION,
  );
  const key = await deriveKeyAsync(salt, iterations);
  return decryptWithKey(iv, encrypted, tag, key);
}

function decryptV3(ciphertext: string): string {
  const { iterations, salt, iv, encrypted, tag, aad } = parseVersionedCiphertext(
    ciphertext,
    VERSION_AAD,
  );
  return decryptWithKey(iv, encrypted, tag, deriveKey(salt, iterations), aad);
}

async function decryptV3Async(ciphertext: string): Promise<string> {
  const { iterations, salt, iv, encrypted, tag, aad } = parseVersionedCiphertext(
    ciphertext,
    VERSION_AAD,
  );
  const key = await deriveKeyAsync(salt, iterations);
  return decryptWithKey(iv, encrypted, tag, key, aad);
}

function decryptLegacy(ciphertext: string): string {
  const parts = ciphertext.split(":");
  if (parts.length !== 3) {
    throw new Error(
      `加密数据格式错误：预期旧版格式（3 部分），实际 ${parts.length} 部分`,
    );
  }

  const [ivHex, encrypted, tagHex] = parts;
  const iv = parseHexPart(ivHex, LEGACY_IV_LENGTH);
  const tag = parseHexPart(tagHex, AUTH_TAG_LENGTH);
  const attemptedIterations = [
    CURRENT_PBKDF2_ITERATIONS,
    ...LEGACY_PBKDF2_ITERATIONS,
  ];
  const attemptedSalts = getLegacySalts();

  let lastError: unknown;

  for (const saltStr of attemptedSalts) {
    for (const iterations of attemptedIterations) {
      try {
        const key = deriveKey(Buffer.from(saltStr), iterations);
        return decryptWithKey(iv, encrypted, tag, key);
      } catch (error) {
        lastError = error;
        if (!isAuthError(error)) {
          throw error instanceof Error ? error : new Error(String(error));
        }
      }
    }
  }

  const message =
    lastError instanceof Error ? lastError.message : String(lastError);
  // 严禁在日志中输出明文 salt 值，仅记录尝试次数与脱敏摘要信息
  console.error(
    "[Encryption] Legacy decryption failed. Possible causes: key mismatch, tampered data, or changed environment variables.",
    {
      error: message,
      ciphertextLength: ciphertext.length,
      attemptedIterationsCount: attemptedIterations.length,
      attemptedSaltCount: attemptedSalts.length,
    },
  );

  throw new Error("数据解密认证失败：加密密钥不正确或数据已损坏。");
}

async function decryptLegacyAsync(ciphertext: string): Promise<string> {
  const parts = ciphertext.split(":");
  if (parts.length !== 3) {
    throw new Error(
      `加密数据格式错误：预期旧版格式（3 部分），实际 ${parts.length} 部分`,
    );
  }

  const [ivHex, encrypted, tagHex] = parts;
  const iv = parseHexPart(ivHex, LEGACY_IV_LENGTH);
  const tag = parseHexPart(tagHex, AUTH_TAG_LENGTH);
  const attemptedIterations = [
    CURRENT_PBKDF2_ITERATIONS,
    ...LEGACY_PBKDF2_ITERATIONS,
  ];
  const attemptedSalts = getLegacySalts();

  let lastError: unknown;

  for (const saltStr of attemptedSalts) {
    for (const iterations of attemptedIterations) {
      try {
        const key = await deriveKeyAsync(Buffer.from(saltStr), iterations);
        return decryptWithKey(iv, encrypted, tag, key);
      } catch (error) {
        lastError = error;
        if (!isAuthError(error)) {
          throw error instanceof Error ? error : new Error(String(error));
        }
      }
    }
  }

  const message =
    lastError instanceof Error ? lastError.message : String(lastError);
  console.error(
    "[Encryption] Legacy decryption failed. Possible causes: key mismatch, tampered data, or changed environment variables.",
    {
      error: message,
      ciphertextLength: ciphertext.length,
      attemptedIterationsCount: attemptedIterations.length,
      attemptedSaltCount: attemptedSalts.length,
    },
  );

  throw new Error("数据解密认证失败：加密密钥不正确或数据已损坏。");
}

export function encrypt(plaintext: string): string {
  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const key = deriveKey(salt, CURRENT_PBKDF2_ITERATIONS);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  let encrypted = cipher.update(plaintext, "utf8", "hex");
  encrypted += cipher.final("hex");

  const tag = cipher.getAuthTag();
  return [
    VERSION,
    String(CURRENT_PBKDF2_ITERATIONS),
    salt.toString("hex"),
    iv.toString("hex"),
    encrypted,
    tag.toString("hex"),
  ].join(":");
}

/** v3 加密：在 AES-256-GCM 认证标签中额外绑定版本/迭代次数/盐值/IV 头作为 AAD */
export function encryptWithAad(plaintext: string): string {
  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const key = deriveKey(salt, CURRENT_PBKDF2_ITERATIONS);
  const header = `${VERSION_AAD}:${CURRENT_PBKDF2_ITERATIONS}:${salt.toString("hex")}:${iv.toString("hex")}`;
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(header, "utf8"));

  let encrypted = cipher.update(plaintext, "utf8", "hex");
  encrypted += cipher.final("hex");

  const tag = cipher.getAuthTag();
  return `${header}:${encrypted}:${tag.toString("hex")}`;
}

export function decrypt(ciphertext: string): string {
  const cacheId = buildCiphertextCacheId(ciphertext);
  const cached = decryptedValueCache.get(cacheId);
  if (cached !== undefined) {
    return cached;
  }

  let plaintext: string;
  if (ciphertext.startsWith(`${VERSION_AAD}:`)) {
    plaintext = decryptV3(ciphertext);
  } else if (ciphertext.startsWith(`${VERSION}:`)) {
    plaintext = decryptV2(ciphertext);
  } else {
    plaintext = decryptLegacy(ciphertext);
  }

  decryptedValueCache.set(cacheId, plaintext);
  return plaintext;
}

/** 异步解密（使用线程池执行 PBKDF2，避免阻塞 Node.js 事件循环，并带短 TTL 缓存） */
export async function decryptAsync(ciphertext: string): Promise<string> {
  const cacheId = buildCiphertextCacheId(ciphertext);
  const cached = decryptedValueCache.get(cacheId);
  if (cached !== undefined) {
    return cached;
  }

  let plaintext: string;
  if (ciphertext.startsWith(`${VERSION_AAD}:`)) {
    plaintext = await decryptV3Async(ciphertext);
  } else if (ciphertext.startsWith(`${VERSION}:`)) {
    plaintext = await decryptV2Async(ciphertext);
  } else {
    plaintext = await decryptLegacyAsync(ciphertext);
  }

  decryptedValueCache.set(cacheId, plaintext);
  return plaintext;
}

export function isEncrypted(value: string): boolean {
  const parts = value.split(":");
  if (
    parts.length === 6 &&
    (parts[0] === VERSION || parts[0] === VERSION_AAD)
  ) {
    const [, iterations, salt, iv, encrypted, tag] = parts;
    return (
      DIGITS_REGEX.test(iterations) &&
      [salt, iv, tag].every((part) => HEX_REGEX.test(part)) &&
      (encrypted === "" || HEX_REGEX.test(encrypted))
    );
  }

  return parts.length === 3 && parts.every((part) => HEX_REGEX.test(part));
}
