/**
 * 资源导入 API
 * POST /api/admin/import
 *
 * 接收 OpenList 目录 URL，递归扫描并将媒体文件分流导入
 * 支持可选的幂等性防护（通过 Idempotency-Key 请求头）
 */
import { NextRequest, NextResponse } from "next/server";
import { runImportTask } from "@/lib/import-task";
import { withApiHandler } from "@/lib/api-handler";
import { isImporting, setImporting } from "@/lib/scheduler";
import { ImportSchema } from "@/lib/validation";
import { API_TIMEOUT_CONFIG } from "@/config";
import { requireAdmin } from "@/lib/auth/require-auth";
import { enforceIdempotency } from "@/lib/idempotency";
import { withDistributedLock } from "@/lib/cache";
import { AuditAction, AuditLogger } from "@/lib/audit-logger";
import { getClientIp } from "@/lib/server-utils";

export const POST = withApiHandler(
  async (request: NextRequest) => {
    const admin = await requireAdmin(request);

    // 幂等性防护：按管理员主体与路由隔离
    return enforceIdempotency(
      request,
      async () => {
        const json = await request.json().catch(() => null);
        const result = ImportSchema.safeParse(json);
        if (!result.success) {
          return NextResponse.json(
            { error: result.error.issues[0]?.message ?? "请求参数无效" },
            { status: 400 },
          );
        }
        const { configId, path, title } = result.data;

        if (isImporting()) {
          return NextResponse.json(
            { error: "由于后台正在执行定时扫描或其它任务，请稍后再试" },
            { status: 429 },
          );
        }

        // 将 HTTP 超时与客户端断连信号联动至后台导入任务，避免超时后僵尸任务持续占用锁
        const abortController = new AbortController();
        const timeoutHandle = setTimeout(() => {
          abortController.abort(new Error("Import request timed out"));
        }, API_TIMEOUT_CONFIG.IMPORT);
        const onRequestAbort = () => {
          abortController.abort(new Error("Client disconnected"));
        };
        request.signal.addEventListener("abort", onRequestAbort, { once: true });

        try {
          const importResult = await withDistributedLock(
            "import",
            120,
            async (lockSignal) => {
              setImporting(true);
              try {
                return await runImportTask(configId, path, title, {
                  signal: lockSignal,
                });
              } finally {
                setImporting(false);
              }
            },
            { signal: abortController.signal },
          );

          if (!importResult) {
            return NextResponse.json(
              { error: "已有导入任务正在执行，请稍后再试" },
              { status: 429 },
            );
          }

          await AuditLogger.logAdminAction(
            AuditAction.ADMIN_IMPORT_MEDIA,
            admin.userId,
            getClientIp(request),
            "openlist_config",
            configId,
            { path, title: title ?? null },
          );

          return NextResponse.json(importResult);
        } finally {
          clearTimeout(timeoutHandle);
          request.signal.removeEventListener("abort", onRequestAbort);
        }
      },
      { scope: admin.userId },
    );
  },
  { timeout: API_TIMEOUT_CONFIG.IMPORT },
);
