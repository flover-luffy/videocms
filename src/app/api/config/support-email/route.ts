import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  // 仅返回独立的公开客服联系邮箱，严禁暴露管理员登录邮箱 ADMIN_EMAIL
  return NextResponse.json({
    email: process.env.SUPPORT_EMAIL || "",
  });
}
