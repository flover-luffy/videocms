/**
 * Next.js Instrumentation 钩子 (v8+ 推荐)
 */
import logger, { redactSensitiveString } from "@/lib/logger";

const SENSITIVE_SPAN_ATTR_KEY_PATTERN =
  /(cookie|authorization|password|passwd|secret|token|api[_-]?key|credential|session)/i;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * 校验 OTLP 上报端点：非开发环境默认强制使用 https://（允许显式配置本机回环或 OTEL_ALLOW_INSECURE_HTTP=true）
 */
export function validateOtlpEndpoint(rawEndpoint: string): string | null {
  const trimmed = rawEndpoint.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol === "https:") {
    return parsed.toString();
  }

  if (parsed.protocol === "http:") {
    const isDev = process.env.NODE_ENV === "development";
    const allowInsecure = process.env.OTEL_ALLOW_INSECURE_HTTP === "true";
    const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (isDev || allowInsecure || isLoopback) {
      return parsed.toString();
    }
    return null;
  }

  return null;
}

/**
 * 脱敏 OpenTelemetry Span 属性中的凭据、Cookie、查询参数密钥与 JWT
 */
export function sanitizeSpanAttributes(
  attributes: Record<string, unknown>,
): void {
  for (const key of Object.keys(attributes)) {
    const value = attributes[key];
    if (SENSITIVE_SPAN_ATTR_KEY_PATTERN.test(key)) {
      attributes[key] = "[REDACTED]";
      continue;
    }
    if (typeof value === "string") {
      attributes[key] = redactSensitiveString(value);
    } else if (Array.isArray(value)) {
      attributes[key] = value.map((item) =>
        typeof item === "string" ? redactSensitiveString(item) : item,
      );
    }
  }
}

let processHandlersRegistered = false;
let activeOtelSdk: { shutdown: () => Promise<void> } | null = null;
let isShuttingDown = false;

function handleFatalUncaughtException(error: Error): void {
  logger.error("[UncaughtException] 发生未捕获异常，即将安全退出进程:", error);
  if (isShuttingDown) return;
  isShuttingDown = true;

  // 在非测试环境下执行优雅刷新并退出（由进程管理器 / Docker restart 策略拉起）
  if (process.env.NODE_ENV === "test") {
    return;
  }

  const forceExitTimer = setTimeout(() => {
    process.exit(1);
  }, 3000);
  forceExitTimer.unref?.();

  const shutdownPromise = activeOtelSdk
    ? activeOtelSdk.shutdown().catch(() => {})
    : Promise.resolve();

  void shutdownPromise.finally(() => {
    clearTimeout(forceExitTimer);
    process.exit(1);
  });
}

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // 全局未捕获 Promise rejection 和异常处理器（避免重复注册）
    if (!processHandlersRegistered) {
      processHandlersRegistered = true;

      process.on("unhandledRejection", (reason) => {
        logger.error("[UnhandledRejection] Promise rejection 未被捕获:", {
          reason,
        });
      });

      process.on("uncaughtException", handleFatalUncaughtException);
    }

    // 1. 初始化 Token 黑名单
    const { initializeTokenBlacklist } =
      await import("@/lib/auth/token-blacklist");
    await initializeTokenBlacklist();

    // 2. 初始化 OpenTelemetry（带端点 TLS 校验与敏感属性脱敏）
    const rawOtlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

    if (!rawOtlpEndpoint) {
      logger.info("OpenTelemetry 未配置，跳过追踪初始化。");
    } else {
      const validatedEndpoint = validateOtlpEndpoint(rawOtlpEndpoint);
      if (!validatedEndpoint) {
        logger.warn(
          "[OTEL] 已拒绝不安全或无效的 OTEL_EXPORTER_OTLP_ENDPOINT（生产环境要求 https://，跳过追踪初始化）",
        );
      } else {
        try {
          const { NodeSDK } = await import("@opentelemetry/sdk-node");
          const { BatchSpanProcessor } =
            await import("@opentelemetry/sdk-trace");
          const { OTLPTraceExporter } =
            await import("@opentelemetry/exporter-trace-otlp-http");
          const { getNodeAutoInstrumentations } =
            await import("@opentelemetry/auto-instrumentations-node");

          const exporter = new OTLPTraceExporter({
            url: validatedEndpoint,
          });
          const batchProcessor = new BatchSpanProcessor({ exporter });
          const redactingProcessor: import("@opentelemetry/sdk-trace").SpanProcessor =
            {
              onStart(span, parentContext) {
                batchProcessor.onStart(span, parentContext);
              },
              onEnd(span) {
                sanitizeSpanAttributes(
                  span.attributes as unknown as Record<string, unknown>,
                );
                batchProcessor.onEnd(span);
              },
              forceFlush() {
                return batchProcessor.forceFlush();
              },
              shutdown() {
                return batchProcessor.shutdown();
              },
            };

          const sdk = new NodeSDK({
            spanProcessors: [redactingProcessor],
            instrumentations: [
              getNodeAutoInstrumentations({
                "@opentelemetry/instrumentation-http": {
                  ignoreIncomingRequestHook: (req) =>
                    req.url === "/api/health" ||
                    Boolean(req.url?.startsWith("/api/health?")),
                },
                "@opentelemetry/instrumentation-ioredis": {
                  // 仅上报命令名，禁止上报 Redis 原始键名与参数值
                  dbStatementSerializer: (cmdName) => cmdName,
                },
                "@opentelemetry/instrumentation-pg": {
                  enhancedDatabaseReporting: false,
                },
                "@opentelemetry/instrumentation-fs": {
                  enabled: false,
                },
              }),
            ],
            serviceName: "videocms",
          });

          sdk.start();
          activeOtelSdk = sdk;
          logger.info("✅ OpenTelemetry 监控已启动（已启用凭据脱敏）。");
        } catch (err: unknown) {
          logger.error("⚠️ OpenTelemetry 初始化失败", err);
        }
      }
    }

    // 3. 启动后台定时任务
    try {
      const { startScheduler } = await import("@/lib/scheduler");
      startScheduler();
      logger.info("✅ 后台定时扫描任务已成功启动");
    } catch (schedulerErr) {
      logger.error("❌ 后台定时任务启动失败:", schedulerErr);
    }
  }
}
