import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { cacheManager } from "@/lib/cache";
import { getRequestAuthToken } from "@/lib/auth/request-token";

interface IdempotencyResponse {
  headers: Record<string, string>;
  body: string;
  status: number;
  requestHash: string;
}

interface IdempotencyLockRecord {
  requestHash: string;
  startedAt: number;
}

interface IdempotencyOptions {
  /** 调用主体标识（例如 userId），用于隔离不同用户的幂等键 */
  scope?: string | number;
}

const IDEMPOTENCY_CACHE_TTL = 24 * 60 * 60;
const IDEMPOTENCY_LOCK_TTL = 5 * 60;

const idempotencyCache = cacheManager.getCache<IdempotencyResponse>(
  "idempotency",
  1000,
  IDEMPOTENCY_CACHE_TTL,
  { protected: true },
);

const idempotencyLockCache = cacheManager.getCache<IdempotencyLockRecord>(
  "idempotency-lock",
  1000,
  IDEMPOTENCY_LOCK_TTL,
  { protected: true },
);

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function resolveSubjectScope(
  request: NextRequest,
  options?: IdempotencyOptions,
): string {
  if (options?.scope !== undefined) {
    return `sub:${String(options.scope)}`;
  }

  const token = getRequestAuthToken(request);
  if (token) {
    return `tok:${sha256Hex(token).slice(0, 16)}`;
  }

  return "anon";
}

export async function enforceIdempotency(
  request: NextRequest,
  handler: () => Promise<NextResponse>,
  options?: IdempotencyOptions,
): Promise<NextResponse> {
  const idempotencyKey = request.headers.get("idempotency-key")?.trim();

  if (!idempotencyKey) {
    return NextResponse.json(
      {
        error: "Missing idempotency key",
        errorCode: "MISSING_IDEMPOTENCY_KEY",
        message: "POST/PUT/PATCH requests must include Idempotency-Key",
      },
      { status: 400 },
    );
  }

  if (!/^[a-z0-9\-_]{8,128}$/i.test(idempotencyKey)) {
    return NextResponse.json(
      {
        error: "Invalid idempotency key",
        errorCode: "INVALID_IDEMPOTENCY_KEY",
        message: "Idempotency-Key must be a valid UUID or identifier",
      },
      { status: 400 },
    );
  }

  // 计算请求体摘要，防止同一幂等键被复用于不同参数载荷
  const rawBody = await request
    .clone()
    .text()
    .catch(() => "");
  const requestHash = sha256Hex(rawBody);

  // 按主体 + 方法 + 路径 + 幂等键四维隔离，避免跨路由/跨用户冲突与泄露
  const subject = resolveSubjectScope(request, options);
  const method = request.method.toUpperCase();
  const pathname = request.nextUrl.pathname;
  const cacheKey = `${subject}:${method}:${pathname}:${idempotencyKey}`;

  const cachedResult = await idempotencyCache.get(cacheKey);
  if (cachedResult) {
    if (cachedResult.requestHash !== requestHash) {
      return NextResponse.json(
        {
          error: "Idempotency-Key was already used with a different request payload",
          errorCode: "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
        },
        { status: 409 },
      );
    }

    const response = new NextResponse(cachedResult.body, {
      status: cachedResult.status,
      headers: cachedResult.headers,
    });
    response.headers.set("x-idempotency-cache", "hit");
    return response;
  }

  // 原子抢占执行中锁，防止相同幂等键并发穿透重复执行
  let acquired = false;
  try {
    acquired = await idempotencyLockCache.setIfAbsent(
      cacheKey,
      { requestHash, startedAt: Date.now() },
      IDEMPOTENCY_LOCK_TTL,
    );
  } catch {
    return NextResponse.json(
      {
        error: "Unable to acquire idempotency lock, please retry",
        errorCode: "IDEMPOTENCY_LOCK_UNAVAILABLE",
      },
      { status: 503 },
    );
  }

  if (!acquired) {
    return NextResponse.json(
      {
        error: "A request with this Idempotency-Key is already in progress",
        errorCode: "IDEMPOTENCY_CONFLICT",
      },
      { status: 409 },
    );
  }

  try {
    // 二次检查：防止前一个请求刚写完缓存并释放锁
    const justCompleted = await idempotencyCache.get(cacheKey);
    if (justCompleted) {
      if (justCompleted.requestHash !== requestHash) {
        return NextResponse.json(
          {
            error: "Idempotency-Key was already used with a different request payload",
            errorCode: "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
          },
          { status: 409 },
        );
      }
      const response = new NextResponse(justCompleted.body, {
        status: justCompleted.status,
        headers: justCompleted.headers,
      });
      response.headers.set("x-idempotency-cache", "hit");
      return response;
    }

    const response = await handler();

    // 仅缓存 2xx 明确成功的最终业务响应，不缓存 400/422/429/5xx 等错误响应
    if (response.status >= 200 && response.status < 300) {
      const body = await response.text();
      const cachedResponse: IdempotencyResponse = {
        headers: Object.fromEntries(response.headers.entries()),
        body,
        status: response.status,
        requestHash,
      };

      await idempotencyCache.set(
        cacheKey,
        cachedResponse,
        IDEMPOTENCY_CACHE_TTL,
      );

      const newResponse = new NextResponse(body, {
        status: response.status,
        headers: response.headers,
      });
      newResponse.headers.set("x-idempotency-cache", "miss");
      return newResponse;
    }

    return response;
  } finally {
    await idempotencyLockCache.delete(cacheKey).catch(() => {});
  }
}
