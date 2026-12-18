/**
 * 统一日志工具
 * - 生产/非开发环境自动禁用 debug 和 info 级别日志
 * - 对敏感字段（password/token/authorization/cookie/resetUrl/salt/secret 等）与凭据模式统一脱敏
 */

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|passphrase|secret|token|authorization|cookie|reseturl|salt|private[_-]?key|api[_-]?key|credential|jwt|session)/i;

const JWT_PATTERN =
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const QUERY_SECRET_PATTERN =
  /([?&](?:api_key|apikey|token|access_token|refresh_token|password|secret|sign|key)=)[^&\s"'<>]+/gi;
const CONNECTION_CREDENTIAL_PATTERN =
  /\b(postgres(?:ql)?|rediss?):\/\/([^:@/\s]*):([^@/\s]+)@/gi;

const MAX_REDACT_DEPTH = 6;

export function redactSensitiveString(input: string): string {
  return input
    .replace(JWT_PATTERN, "[REDACTED_JWT]")
    .replace(BEARER_PATTERN, "$1[REDACTED]")
    .replace(QUERY_SECRET_PATTERN, "$1[REDACTED]")
    .replace(CONNECTION_CREDENTIAL_PATTERN, "$1://$2:[REDACTED]@");
}

export function sanitizeLogValue(
  value: unknown,
  depth: number = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    return redactSensitiveString(value);
  }

  if (typeof value !== "object") {
    return value;
  }

  if (depth >= MAX_REDACT_DEPTH) {
    return "[Truncated]";
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (value instanceof Error) {
    const sanitizedError: Record<string, unknown> = {
      name: value.name,
      message: redactSensitiveString(value.message),
    };
    if (process.env.NODE_ENV === "development" && value.stack) {
      sanitizedError.stack = redactSensitiveString(value.stack);
    }
    return sanitizedError;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, depth + 1, seen));
  }

  const output: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = "[REDACTED]";
    } else {
      output[key] = sanitizeLogValue(val, depth + 1, seen);
    }
  }
  return output;
}

function sanitizeArgs(args: unknown[]): unknown[] {
  return args.map((arg) => sanitizeLogValue(arg));
}

export const logger = {
  /**
   * 错误日志 - 始终输出（自动脱敏）
   */
  error: (message: string, ...args: unknown[]) => {
    console.error(`[ERROR] ${redactSensitiveString(message)}`, ...sanitizeArgs(args));
  },

  /**
   * 警告日志 - 始终输出（自动脱敏）
   */
  warn: (message: string, ...args: unknown[]) => {
    console.warn(`[WARN] ${redactSensitiveString(message)}`, ...sanitizeArgs(args));
  },

  /**
   * 信息日志 - 仅非生产环境输出（自动脱敏）
   */
  info: (message: string, ...args: unknown[]) => {
    if (process.env.NODE_ENV !== "production") {
      console.info(
        `[INFO] ${redactSensitiveString(message)}`,
        ...sanitizeArgs(args),
      );
    }
  },

  /**
   * 调试日志 - 仅开发环境输出（自动脱敏）
   */
  debug: (message: string, ...args: unknown[]) => {
    if (process.env.NODE_ENV === "development") {
      // eslint-disable-next-line no-console
      console.debug(
        `[DEBUG] ${redactSensitiveString(message)}`,
        ...sanitizeArgs(args),
      );
    }
  },

  /**
   * 性能日志 - 仅开发环境输出
   */
  perf: (label: string, fn: () => void) => {
    if (process.env.NODE_ENV === "development") {
      // eslint-disable-next-line no-console
      console.time(label);
      fn();
      // eslint-disable-next-line no-console
      console.timeEnd(label);
    } else {
      fn();
    }
  },
};

export default logger;
