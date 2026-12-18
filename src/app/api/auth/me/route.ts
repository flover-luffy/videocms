import { NextRequest, NextResponse } from "next/server";
import { verifyToken } from "@/lib/auth/jwt";
import { withApiHandler } from "@/lib/api-handler";
import { getRequestAuthToken } from "@/lib/auth/request-token";
import { prisma } from "@/lib/db";

/**
 * 获取当前用户信息（使用 access_token）
 * GET /api/auth/me
 */
export const GET = withApiHandler(async (request: NextRequest) => {
  const accessToken = getRequestAuthToken(request);

  if (!accessToken) {
    return NextResponse.json({ error: "未登录" }, { status: 401 });
  }

  const payload = await verifyToken(accessToken);

  if (!payload) {
    return NextResponse.json(
      { error: "Token 失效，请重新登录" },
      { status: 401 },
    );
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, email: true, role: true },
  });

  if (!user) {
    return NextResponse.json(
      { error: "账号不存在或已失效，请重新登录" },
      { status: 401 },
    );
  }

  return NextResponse.json({
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
    },
  });
});
