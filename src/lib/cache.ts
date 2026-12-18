import logger from "@/lib/logger";
/**
 * 全局统一缓存服务
 * 支持双轨运行：
 * 1. 存在 REDIS_URL 环境变量时，自动使用分布式的 Redis 服务
 * 2. 否则，平滑回退至单机内存 LRUCache
 */
import { LRUCache } from "lru-cache";
import Redis from "ioredis";
import { createHash, randomUUID } from "node:crypto";

/**
 * 对缓存键进行不可逆短摘要格式化，禁止在错误/告警日志中输出原始业务 key（如 JWT/邮箱等）
 */
export function formatCacheKeyForLog(namespace: string, key: string): string {
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return `${namespace}#${digest}`;
}

// 缓存接口定义，确保两种实现对外暴露相同的 API
export interface ICache<T extends object> {
  get(key: string): Promise<T | null>;
  set(key: string, value: T, ttlSeconds?: number): Promise<void>;
  setIfAbsent(key: string, value: T, ttlSeconds?: number): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  clear(): Promise<void>;
  size(): Promise<number>;
  getOrSet(key: string, fn: () => Promise<T>, ttlSeconds?: number): Promise<T>;
  getOrSetWithFallback(
    key: string,
    fn: () => Promise<T>,
    ttlSeconds?: number,
  ): Promise<T | null>;
}

export interface CacheOptions {
  /** 受保护缓存（安全/限流/幂等/验证码等），不会被 clearAll() 误清空 */
  protected?: boolean;
}

// 同步缓存接口 (仅适用于 MemoryCache)
export interface ISyncCache<T extends object> {
  getSync(key: string): T | null;
  setSync(key: string, value: T, ttlSeconds?: number): void;
  deleteSync(key: string): boolean;
}

// ============== 内存实现 (LRUCache) ==============
class MemoryCache<T extends object> implements ICache<T>, ISyncCache<T> {
  private cache: LRUCache<string, T>;
  private readonly defaultTTLMs: number;

  constructor(maxSize: number = 1000, defaultTTLSeconds: number = 300) {
    this.defaultTTLMs = defaultTTLSeconds * 1000;
    this.cache = new LRUCache<string, T>({
      max: maxSize,
      ttl: this.defaultTTLMs,
      allowStale: true,
    });
  }

  // ========== 同步 API (用于性能关键路径) ==========
  getSync(key: string): T | null {
    const value = this.cache.get(key);
    return value === undefined ? null : value;
  }

  setSync(key: string, value: T, ttlSeconds?: number): void {
    const options =
      ttlSeconds !== undefined ? { ttl: ttlSeconds * 1000 } : undefined;
    this.cache.set(key, value, options);
  }

  deleteSync(key: string): boolean {
    return this.cache.delete(key);
  }

  // ========== 异步 API (兼容现有接口) ==========
  async get(key: string): Promise<T | null> {
    return this.getSync(key);
  }

  async set(key: string, value: T, ttlSeconds?: number): Promise<void> {
    this.setSync(key, value, ttlSeconds);
  }

  async setIfAbsent(
    key: string,
    value: T,
    ttlSeconds?: number,
  ): Promise<boolean> {
    if (this.cache.get(key) !== undefined) {
      return false;
    }
    this.setSync(key, value, ttlSeconds);
    return true;
  }

  async delete(key: string): Promise<boolean> {
    return this.deleteSync(key);
  }

  async clear(): Promise<void> {
    this.cache.clear();
  }

  async size(): Promise<number> {
    return this.cache.size;
  }

  async getOrSet(
    key: string,
    fn: () => Promise<T>,
    ttlSeconds?: number,
  ): Promise<T> {
    const cached = this.getSync(key);
    if (cached !== null) return cached;

    const value = await fn();
    this.setSync(key, value, ttlSeconds);
    return value;
  }

  async getOrSetWithFallback(
    key: string,
    fn: () => Promise<T>,
    ttlSeconds?: number,
  ): Promise<T | null> {
    const cached = this.getSync(key);
    if (cached !== null) return cached;

    try {
      const value = await fn();
      this.setSync(key, value, ttlSeconds);
      return value;
    } catch (error) {
      const staleValue = this.cache.get(key, { allowStale: true });
      if (staleValue !== undefined) {
        console.warn(
          `[Cache:Memory] 上游请求失败，使用陈旧缓存兜底: ${formatCacheKeyForLog("memory", key)}`,
        );
        return staleValue;
      }
      console.error(
        `[Cache:Memory] 上游请求失败且无缓存可兜底: ${formatCacheKeyForLog("memory", key)}`,
        error,
      );
      return null;
    }
  }
}

// ============== Redis 实现 ==============

const isBuildTime =
  process.env.npm_lifecycle_event === "build" ||
  process.env.NEXT_PHASE === "phase-production-build";

const shouldUseRedis =
  !isBuildTime &&
  process.env.NODE_ENV !== "test" &&
  Boolean(process.env.REDIS_URL);

type FixedWindowRecord = { count: number; resetTime: number };

const globalForRedis = globalThis as unknown as {
  redisClient: Redis | undefined;
  memoryLocks: Map<string, { owner: string; expiresAt: number }> | undefined;
  memoryCounters:
    | Map<string, LRUCache<string, FixedWindowRecord>>
    | undefined;
};

let redisClient: Redis | null = globalForRedis.redisClient || null;

if (!redisClient && shouldUseRedis && process.env.REDIS_URL) {
  redisClient = new Redis(process.env.REDIS_URL, {
    maxRetriesPerRequest: 3,
    showFriendlyErrorStack: process.env.NODE_ENV === "development",
    // Docker 容器启动时 DNS 可能尚未就绪，配置渐进式延迟重连策略
    retryStrategy(times: number) {
      if (times > 20) {
        console.error("🔴 Redis 重连次数超限，放弃连接");
        return null; // 停止重试
      }
      // 渐进延迟：100ms, 200ms, 400ms... 最高 3 秒
      const delay = Math.min(times * 100, 3000);
      console.warn(`⏳ Redis 第 ${times} 次重连，${delay}ms 后重试...`);
      return delay;
    },
    // DNS 解析失败时也触发重连
    reconnectOnError(err: Error) {
      const targetErrors = ["ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND"];
      return targetErrors.some((e) => err.message.includes(e));
    },
  });

  redisClient.on("error", (err) => {
    // 仅在非重试场景下输出，避免日志风暴
    if (!err.message.includes("EAI_AGAIN")) {
      console.error("🔴 Redis 发生异常: ", err);
    }
  });

  redisClient.on("connect", () => {
    logger.info("✅ Redis 连接成功");
  });

  if (process.env.NODE_ENV !== "production") {
    globalForRedis.redisClient = redisClient;
  }
}

class RedisCache<T extends object> implements ICache<T> {
  private readonly defaultTTLSeconds: number;
  private readonly prefix: string;
  private readonly storeStale: boolean;
  private client: Redis;

  constructor(
    client: Redis,
    namespace: string,
    defaultTTLSeconds: number = 300,
    storeStale: boolean = true,
  ) {
    this.client = client;
    this.prefix = `videocms:cache:${namespace}:`;
    this.defaultTTLSeconds = defaultTTLSeconds;
    this.storeStale = storeStale;
  }

  private getKey(key: string) {
    return `${this.prefix}${key}`;
  }

  private async scanNamespace(
    onBatch?: (keys: string[]) => Promise<void>,
  ): Promise<number> {
    let cursor = "0";
    let totalKeys = 0;

    do {
      const [nextCursor, keys] = await this.client.scan(
        cursor,
        "MATCH",
        `${this.prefix}*`,
        "COUNT",
        100,
      );

      cursor = nextCursor;
      totalKeys += keys.length;

      if (onBatch && keys.length > 0) {
        await onBatch(keys);
      }
    } while (cursor !== "0");

    return totalKeys;
  }

  async get(key: string): Promise<T | null> {
    try {
      const data = await this.client.get(this.getKey(key));
      return data ? JSON.parse(data) : null;
    } catch (err) {
      console.error(
        `[Cache:Redis] get 失败: ${formatCacheKeyForLog(this.prefix, key)}`,
        err,
      );
      return null;
    }
  }

  async set(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const ttl = Math.max(
      1,
      Math.ceil(ttlSeconds !== undefined ? ttlSeconds : this.defaultTTLSeconds),
    );
    try {
      const serialized = JSON.stringify(value);
      await this.client.set(this.getKey(key), serialized, "EX", ttl);
      if (this.storeStale) {
        // Stale副本设置为主键TTL的3倍，防止内存无限增长
        const staleTTL = ttl * 3;
        await this.client.set(`${this.getKey(key)}:stale`, serialized, "EX", staleTTL);
      }
    } catch (err) {
      console.error(
        `[Cache:Redis] set 失败: ${formatCacheKeyForLog(this.prefix, key)}`,
        err,
      );
    }
  }

  async setIfAbsent(
    key: string,
    value: T,
    ttlSeconds?: number,
  ): Promise<boolean> {
    const ttl = Math.max(
      1,
      Math.ceil(ttlSeconds !== undefined ? ttlSeconds : this.defaultTTLSeconds),
    );
    try {
      const result = await this.client.set(
        this.getKey(key),
        JSON.stringify(value),
        "EX",
        ttl,
        "NX",
      );
      return result === "OK";
    } catch (err) {
      console.error(
        `[Cache:Redis] setIfAbsent 失败: ${formatCacheKeyForLog(this.prefix, key)}`,
        err,
      );
      throw err;
    }
  }

  async delete(key: string): Promise<boolean> {
    try {
      const count = await this.client.del(this.getKey(key));
      await this.client.del(`${this.getKey(key)}:stale`);
      return count > 0;
    } catch (err) {
      console.error(
        `[Cache:Redis] delete 失败: ${formatCacheKeyForLog(this.prefix, key)}`,
        err,
      );
      return false;
    }
  }

  async clear(): Promise<void> {
    try {
      await this.scanNamespace(async (keys) => {
        await this.client.del(...keys);
      });
    } catch (err) {
      console.error(`[Cache:Redis] clear 失败`, err);
    }
  }

  async size(): Promise<number> {
    // 近似计算，实际需要更复杂逻辑或放弃该功能
    try {
      let entries = 0;

      await this.scanNamespace(async (keys) => {
        entries += keys.filter((key) => !key.endsWith(":stale")).length;
      });

      return entries;
    } catch (err) {
      console.error(`[Cache:Redis] size failed`, err);
      return 0;
    }
  }

  async getOrSet(
    key: string,
    fn: () => Promise<T>,
    ttlSeconds?: number,
  ): Promise<T> {
    const cached = await this.get(key);
    if (cached !== null) return cached;

    const value = await fn();
    await this.set(key, value, ttlSeconds);
    return value;
  }

  async getOrSetWithFallback(
    key: string,
    fn: () => Promise<T>,
    ttlSeconds?: number,
  ): Promise<T | null> {
    const cached = await this.get(key);
    if (cached !== null) return cached;

    try {
      const value = await fn();
      await this.set(key, value, ttlSeconds);
      return value;
    } catch (error) {
      try {
        const staleData = await this.client.get(`${this.getKey(key)}:stale`);
        if (staleData) {
          console.warn(
            `[Cache:Redis] 上游请求失败，使用陈旧缓存兜底: ${formatCacheKeyForLog(this.prefix, key)}`,
          );
          return JSON.parse(staleData);
        }
      } catch (err) {
        console.error("[Cache:Redis] 兜底获取失败", err);
      }

      console.error(
        `[Cache:Redis] 上游请求失败且无缓存可兜底: ${formatCacheKeyForLog(this.prefix, key)}`,
        error,
      );
      return null;
    }
  }
}

// ============== 路由管理器 ==============
class CacheManager {
  private caches: Map<string, ICache<object>>;
  private protectedCaches: Set<string>;

  constructor() {
    this.caches = new Map();
    this.protectedCaches = new Set();
  }

  /** 获取或创建命名缓存实例，自动决定使用 redis 还是 memory */
  getCache<T extends object>(
    name: string,
    maxSize: number = 1000,
    defaultTTLSeconds: number = 300,
    options?: CacheOptions,
  ): ICache<T> {
    if (options?.protected) {
      this.protectedCaches.add(name);
    }

    if (!this.caches.has(name)) {
      let cacheInstance: ICache<object>;
      if (redisClient) {
        cacheInstance = new RedisCache<object>(
          redisClient,
          name,
          defaultTTLSeconds,
          !options?.protected,
        );
      } else {
        cacheInstance = new MemoryCache<object>(maxSize, defaultTTLSeconds);
      }
      this.caches.set(name, cacheInstance);
    }
    // Type assertion is necessary here due to Map type constraints
    // The cache is created with the correct generic type T
    return this.caches.get(name) as ICache<T>;
  }

  /**
   * 清空缓存（默认仅清空业务缓存，跳过安全/限流/幂等/黑名单等受保护命名空间）
   */
  async clearAll(includeProtected: boolean = false): Promise<void> {
    for (const [name, cache] of this.caches.entries()) {
      if (!includeProtected && this.protectedCaches.has(name)) {
        continue;
      }
      await cache.clear();
    }
  }

  async getStats(): Promise<Record<string, number>> {
    const stats: Record<string, number> = {};
    for (const [name, cache] of this.caches.entries()) {
      stats[name] = await cache.size();
    }
    return stats;
  }
}

// 全局缓存管理器实例
export const cacheManager = new CacheManager();

export function getRedisClient(): Redis | null {
  return redisClient;
}

export function createRedisSubscriber(): Redis | null {
  if (!redisClient) return null;
  return redisClient.duplicate();
}

const memoryLocks = globalForRedis.memoryLocks || new Map<string, { owner: string; expiresAt: number }>();
const memoryCounters =
  globalForRedis.memoryCounters ||
  new Map<string, LRUCache<string, FixedWindowRecord>>();
if (process.env.NODE_ENV !== "production") {
  globalForRedis.memoryLocks = memoryLocks;
  globalForRedis.memoryCounters = memoryCounters;
}

const REDIS_FIXED_WINDOW_INCR_LUA = `
local current = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if current == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

function getMemoryCounterStore(
  namespace: string,
  maxSize: number,
  windowMs: number,
): LRUCache<string, FixedWindowRecord> {
  let store = memoryCounters.get(namespace);
  if (!store) {
    store = new LRUCache<string, FixedWindowRecord>({
      max: maxSize,
      ttl: windowMs,
    });
    memoryCounters.set(namespace, store);
  }
  return store;
}

function getCounterRedisKey(namespace: string, key: string): string {
  return `videocms:sec:counter:${namespace}:${key}`;
}

/**
 * 原子固定窗口计数递增（Redis 使用 Lua INCR+PEXPIRE，内存回退为无 await 同步操作）
 * 与业务缓存隔离，不会被 cacheManager.clearAll() 清空
 */
export async function atomicFixedWindowIncrement(
  namespace: string,
  key: string,
  windowMs: number,
  maxSize: number = 10000,
): Promise<FixedWindowRecord> {
  const safeWindowMs = Math.max(1000, Math.ceil(windowMs));

  if (redisClient) {
    try {
      const redisKey = getCounterRedisKey(namespace, key);
      const res = (await redisClient.eval(
        REDIS_FIXED_WINDOW_INCR_LUA,
        1,
        redisKey,
        String(safeWindowMs),
      )) as [number | string, number | string];
      const count = Number(res[0]);
      const ttlMs = Math.max(1, Number(res[1]));
      return {
        count,
        resetTime: Date.now() + ttlMs,
      };
    } catch (error) {
      console.error(
        `[Cache:Counter] Redis 原子计数失败，回退至内存 (${namespace}):`,
        error,
      );
    }
  }

  const store = getMemoryCounterStore(namespace, maxSize, safeWindowMs);
  const now = Date.now();
  const existing = store.get(key);
  if (existing && now < existing.resetTime) {
    const next: FixedWindowRecord = {
      count: existing.count + 1,
      resetTime: existing.resetTime,
    };
    store.set(key, next, { ttl: Math.max(1, existing.resetTime - now) });
    return next;
  }

  const next: FixedWindowRecord = {
    count: 1,
    resetTime: now + safeWindowMs,
  };
  store.set(key, next, { ttl: safeWindowMs });
  return next;
}

/**
 * 查询当前固定窗口计数（不递增）
 */
export async function getFixedWindowCount(
  namespace: string,
  key: string,
): Promise<FixedWindowRecord | null> {
  if (redisClient) {
    try {
      const redisKey = getCounterRedisKey(namespace, key);
      const [rawCount, rawTtl] = await Promise.all([
        redisClient.get(redisKey),
        redisClient.pttl(redisKey),
      ]);
      if (rawCount === null) return null;
      const count = Number(rawCount);
      if (!Number.isFinite(count) || count <= 0 || rawTtl <= 0) {
        return null;
      }
      return { count, resetTime: Date.now() + rawTtl };
    } catch (error) {
      console.error(
        `[Cache:Counter] Redis 读取计数失败，回退至内存 (${namespace}):`,
        error,
      );
    }
  }

  const store = memoryCounters.get(namespace);
  if (!store) return null;
  const existing = store.get(key);
  if (!existing || Date.now() >= existing.resetTime) {
    return null;
  }
  return existing;
}

/**
 * 重置/删除固定窗口计数
 */
export async function resetFixedWindow(
  namespace: string,
  key: string,
): Promise<void> {
  memoryCounters.get(namespace)?.delete(key);
  if (redisClient) {
    try {
      await redisClient.del(getCounterRedisKey(namespace, key));
    } catch (error) {
      console.error(`[Cache:Counter] Redis 重置计数失败 (${namespace}):`, error);
    }
  }
}

const REDIS_RENEW_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end";
const REDIS_RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export async function withDistributedLock<T>(
  name: string,
  ttlSeconds: number,
  task: (signal: AbortSignal) => Promise<T>,
  options?: { signal?: AbortSignal },
): Promise<T | null> {
  const safeTtlSeconds = Math.max(5, Math.ceil(ttlSeconds));
  const key = `videocms:lock:${name}`;
  const owner = randomUUID();
  const controller = new AbortController();

  const externalSignal = options?.signal;
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new Error("Operation cancelled"));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      return null;
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const renewIntervalMs = Math.max(1000, Math.floor((safeTtlSeconds * 1000) / 3));

  if (redisClient) {
    const client = redisClient;
    const acquired = await client.set(key, owner, "EX", safeTtlSeconds, "NX");
    if (acquired !== "OK") {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      return null;
    }

    const renewTimer = setInterval(() => {
      void client
        .eval(REDIS_RENEW_LOCK_LUA, 1, key, owner, String(safeTtlSeconds))
        .then((res) => {
          if (Number(res) !== 1 && !controller.signal.aborted) {
            logger.warn(`[Lock] 分布式锁续租失败，锁已丢失: ${name}`);
            controller.abort(new Error(`Distributed lock lost: ${name}`));
          }
        })
        .catch((err) => {
          logger.error(`[Lock] 分布式锁续租异常 (${name}):`, err);
        });
    }, renewIntervalMs);
    renewTimer.unref?.();

    try {
      return await task(controller.signal);
    } finally {
      clearInterval(renewTimer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
      await client
        .eval(REDIS_RELEASE_LOCK_LUA, 1, key, owner)
        .catch((err) => {
          logger.error(`[Lock] 分布式锁释放失败 (${name}):`, err);
        });
    }
  }

  const now = Date.now();
  const existing = memoryLocks.get(key);
  if (existing && existing.expiresAt > now) {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    return null;
  }

  memoryLocks.set(key, { owner, expiresAt: now + safeTtlSeconds * 1000 });
  const renewTimer = setInterval(() => {
    const current = memoryLocks.get(key);
    if (current?.owner === owner) {
      current.expiresAt = Date.now() + safeTtlSeconds * 1000;
    } else if (!controller.signal.aborted) {
      logger.warn(`[Lock] 内存锁续租失败，锁已丢失: ${name}`);
      controller.abort(new Error(`Memory lock lost: ${name}`));
    }
  }, renewIntervalMs);
  renewTimer.unref?.();

  try {
    return await task(controller.signal);
  } finally {
    clearInterval(renewTimer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
    const current = memoryLocks.get(key);
    if (current?.owner === owner) {
      memoryLocks.delete(key);
    }
  }
}

// 预定义的缓存实例 (Redis由于没有 maxSize，该参数会被忽略)
export const tmdbMetadataCache = cacheManager.getCache<object>(
  "tmdbMetadata",
  1000,
  3600,
); // 1 小时
export const searchCache = cacheManager.getCache<object>("search", 200, 300); // 5 分钟

// ============== 速率限制缓存（受保护，不会被 clearAll 清空） ==============
// 用于 send-code 路由的时间戳缓存
type TimestampRecord = { ts: number }; // 包装为对象，满足 ICache<T extends object> 的要求
const sendCodeCacheInstance = cacheManager.getCache<TimestampRecord>(
  "send-code-limit",
  10000,
  60,
  { protected: true },
);
export const sendCodeCache = sendCodeCacheInstance;

// ============== 诊断和监控接口 ==============
function redactConnectionString(value: string | undefined): string {
  if (!value) return "未配置";

  try {
    const parsed = new URL(value);
    if (parsed.password) parsed.password = "***";
    if (parsed.username) parsed.username = "***";
    return parsed.toString();
  } catch {
    return "[redacted]";
  }
}

/**
 * 获取缓存系统诊断信息
 */
export async function getCacheDiagnostics() {
  return {
    redisConfigured: shouldUseRedis,
    redisUrl: redactConnectionString(process.env.REDIS_URL),
    redisConnected: redisClient ? "是" : "否",
    cacheType: redisClient ? "RedisCache" : "MemoryCache",
    timestamp: new Date().toISOString(),
  };
}

/**
 * Redis 健康检查
 */
export async function checkRedisHealth(): Promise<{
  healthy: boolean;
  message: string;
}> {
  if (!redisClient) {
    return {
      healthy: false,
      message: "Redis 未配置",
    };
  }

  try {
    const start = Date.now();
    await redisClient.ping();
    const latency = Date.now() - start;

    return {
      healthy: true,
      message: `Redis 连接正常 (延迟: ${latency}ms)`,
    };
  } catch (error) {
    console.error("[Redis Health Check] 失败:", error);
    return {
      healthy: false,
      message: `Redis 连接失败: ${error instanceof Error ? error.message : "未知错误"}`,
    };
  }
}

/**
 * 检查 Redis 连接状态（仅当 Redis 启用时）
 */
export async function checkRedisConnection(): Promise<boolean> {
  if (!redisClient) return false;
  try {
    await redisClient.ping();
    return true;
  } catch {
    return false;
  }
}
