import { NextRequest } from "next/server";
import { AppError } from "@/lib/errors";
import { verifyToken } from "@/lib/auth/jwt";
import { getRequestAuthToken } from "@/lib/auth/request-token";
import { prisma } from "@/lib/db";
import type { JwtPayload } from "@/types";

export async function requireUser(request: NextRequest): Promise<JwtPayload> {
  const token = getRequestAuthToken(request);

  if (!token) {
    throw AppError.unauthorized("Unauthorized");
  }

  const payload = await verifyToken(token);
  if (!payload) {
    throw AppError.unauthorized("Invalid or expired token");
  }

  return payload;
}

export async function requireAdmin(request: NextRequest): Promise<JwtPayload> {
  const payload = await requireUser(request);
  if (payload.role !== "admin") {
    throw AppError.forbidden("Insufficient permissions");
  }

  // 实时核验数据库中的用户存在性与当前角色，确保降权/删除即时生效
  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, email: true, role: true },
  });

  if (!user) {
    throw AppError.unauthorized("User no longer exists");
  }

  if (user.role !== "admin") {
    throw AppError.forbidden("Insufficient permissions");
  }

  return {
    ...payload,
    email: user.email,
    role: user.role,
  };
}
