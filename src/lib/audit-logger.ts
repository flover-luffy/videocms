import { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { withRetry } from "./retry-utils";
import fs from "fs/promises";
import { constants as fsConstants } from "fs";
import path from "path";

/**
 * 审计日志类型
 */
export enum AuditAction {
  // 用户操作
  USER_LOGIN = "USER_LOGIN",
  USER_LOGOUT = "USER_LOGOUT",
  USER_REGISTER = "USER_REGISTER",
  USER_PASSWORD_RESET = "USER_PASSWORD_RESET",

  // 管理员操作
  ADMIN_IMPORT_MEDIA = "ADMIN_IMPORT_MEDIA",
  ADMIN_DELETE_SERIES = "ADMIN_DELETE_SERIES",
  ADMIN_DELETE_ALL_MEDIA = "ADMIN_DELETE_ALL_MEDIA",
  ADMIN_UPDATE_CONFIG = "ADMIN_UPDATE_CONFIG",
  ADMIN_ENRICH_MEDIA = "ADMIN_ENRICH_MEDIA",
  ADMIN_CLEAR_CACHE = "ADMIN_CLEAR_CACHE",
  ADMIN_TRIGGER_SCAN = "ADMIN_TRIGGER_SCAN",
  ADMIN_RESET_CIRCUIT_BREAKER = "ADMIN_RESET_CIRCUIT_BREAKER",

  // 安全事件
  FAILED_LOGIN = "FAILED_LOGIN",
  UNAUTHORIZED_ACCESS = "UNAUTHORIZED_ACCESS",
  TOKEN_REUSE_DETECTED = "TOKEN_REUSE_DETECTED",
  INVALID_INPUT = "INVALID_INPUT",
}

/**
 * 审计日志条目
 */
export interface AuditLogEntry {
  action: AuditAction;
  userId?: number;
  userEmail?: string;
  ipAddress: string;
  resourceType?: string;
  resourceId?: number;
  details?: Record<string, unknown>;
  status: "success" | "failure";
  errorMessage?: string;
}

/**
 * 审计日志记录器
 */
export class AuditLogger {
  private static readonly retryConfig = {
    maxRetries: 3,
    baseDelay: 100,
    maxDelay: 1000,
  };

  /**
   * 解析降级审计日志持久化目录（禁止硬编码写入全局可写 /tmp）
   */
  static getAuditLogDir(): string {
    const configured = process.env.AUDIT_LOG_DIR?.trim();
    if (configured) {
      return path.resolve(configured);
    }
    return path.resolve(process.cwd(), "logs", "audit");
  }

  /**
   * 确保审计日志目录存在并收紧权限为 0o700（拒绝符号链接劫持）
   */
  private static async ensureAuditDir(dir: string): Promise<void> {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("审计日志目录路径非法（检测到符号链接或非目录）");
    }
    await fs.chmod(dir, 0o700).catch(() => {});
  }

  /**
   * 备份到本地持久化文件（降级方案，强制 0o600 权限与防符号链接）
   */
  private static async fallbackToFile(entry: AuditLogEntry): Promise<void> {
    try {
      const auditDir = this.getAuditLogDir();
      await this.ensureAuditDir(auditDir);

      const timestamp = new Date().toISOString();
      const filename = `audit-log-${timestamp.split("T")[0]}.log`;
      const filepath = path.join(auditDir, filename);

      const logLine =
        JSON.stringify({
          timestamp,
          ...entry,
        }) + "\n";

      const openFlags =
        fsConstants.O_WRONLY |
        fsConstants.O_APPEND |
        fsConstants.O_CREAT |
        (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

      const handle = await fs.open(filepath, openFlags, 0o600);
      try {
        await handle.writeFile(logLine, "utf-8");
        await handle.chmod(0o600).catch(() => {});
      } finally {
        await handle.close();
      }
      console.warn("[AUDIT FALLBACK] 已安全写入持久化降级日志文件");
    } catch (err) {
      console.error("[AUDIT FALLBACK] 文件写入失败:", err);
    }
  }

  /**
   * 记录审计日志
   */
  static async log(entry: AuditLogEntry): Promise<void> {
    try {
      // 尝试持久化到数据库，支持重试
      await withRetry(async () => {
        await prisma.auditLog.create({
          data: {
            action: entry.action,
            userId: entry.userId,
            userEmail: entry.userEmail,
            ipAddress: entry.ipAddress,
            resourceType: entry.resourceType,
            resourceId: entry.resourceId,
            details: (entry.details as Prisma.InputJsonValue) ?? undefined,
            status: entry.status,
            errorMessage: entry.errorMessage,
          },
        });
      }, this.retryConfig);

      // 开发环境保留 console 输出
      if (process.env.NODE_ENV === "development") {
        console.info(`[AUDIT] ${entry.action}`, {
          timestamp: new Date().toISOString(),
          userId: entry.userId,
          userEmail: entry.userEmail,
          ipAddress: entry.ipAddress,
          resourceType: entry.resourceType,
          resourceId: entry.resourceId,
          status: entry.status,
          errorMessage: entry.errorMessage,
          details: entry.details,
        });
      }
    } catch (err) {
      // 数据库失败，降级到文件
      console.error("[AUDIT] 数据库写入失败，降级到文件存储:", err);
      await this.fallbackToFile(entry);
    }
  }

  /**
   * 记录登录尝试
   */
  static async logLoginAttempt(
    email: string,
    ipAddress: string,
    success: boolean,
    errorMessage?: string,
  ): Promise<void> {
    await this.log({
      action: success ? AuditAction.USER_LOGIN : AuditAction.FAILED_LOGIN,
      userEmail: email,
      ipAddress,
      status: success ? "success" : "failure",
      errorMessage,
    });
  }

  /**
   * 记录管理员操作
   */
  static async logAdminAction(
    action: AuditAction,
    userId: number,
    ipAddress: string,
    resourceType: string,
    resourceId?: number,
    details?: Record<string, unknown>,
    success: boolean = true,
    errorMessage?: string,
  ): Promise<void> {
    await this.log({
      action,
      userId,
      ipAddress,
      resourceType,
      resourceId,
      details,
      status: success ? "success" : "failure",
      errorMessage,
    });
  }

  /**
   * 记录未授权访问
   */
  static async logUnauthorizedAccess(
    ipAddress: string,
    resourcePath: string,
    userId?: number,
  ): Promise<void> {
    await this.log({
      action: AuditAction.UNAUTHORIZED_ACCESS,
      userId,
      ipAddress,
      resourceType: "endpoint",
      details: { path: resourcePath },
      status: "failure",
    });
  }
}
