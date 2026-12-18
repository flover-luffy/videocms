import { NextRequest } from "next/server";
import { AppError } from "@/lib/errors";
import { verifyToken } from "@/lib/auth/jwt";
import { getRequestAuthToken } from "@/lib/auth/request-token";
import { prisma } from "@/lib/db";
import { AuditLogger } from "@/lib/audit-logger";
import { getClientIp } from "@/lib/server-utils";
import type { JwtPayload } from "@/types";

function recordUnauthorized(request: NextRequest, userId?: number): void {
  void AuditLogger.logUnauthorizedAccess(
    getClientIp(request),
    request.nextUrl.pathname,
    userId,
  );
}

export async function requireUser(request: NextRequest): Promise<JwtPayload> {
  const token = getRequestAuthToken(request);

  if (!token) {
    recordUnauthorized(request);
    throw AppError.unauthorized("Unauthorized");
  }

  const payload = await verifyToken(token);
  if (!payload) {
    recordUnauthorized(request);
    throw AppError.unauthorized("Invalid or expired token");
  }

  return payload;
}

export async function requireAdmin(request: NextRequest): Promise<JwtPayload> {
  const payload = await requireUser(request);
  if (payload.role !== "admin") {
    recordUnauthorized(request, payload.userId);
    throw AppError.forbidden("Insufficient permissions");
  }

  // 实时核验数据库中的用户存在性与当前角色，确保降权/删除即时生效
  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, email: true, role: true },
  });

  if (!user) {
    recordUnauthorized(request, payload.userId);
    throw AppError.unauthorized("User no longer exists");
  }

  if (user.role !== "admin") {
    recordUnauthorized(request, payload.userId);
    throw AppError.forbidden("Insufficient permissions");
  }

  return {
    ...payload,
    email: user.email,
    role: user.role,
  };
}
