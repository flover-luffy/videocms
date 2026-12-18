import { z } from "zod";

const STRICT_POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const MAX_PG_INT4 = 2_147_483_647;

/**
 * 严格解析正整数路由/查询 ID，拒绝 "1.png"、"1abc" 等带后缀字符串及 32 位整型溢出
 */
export function parsePositiveIntId(
  raw: string | number | null | undefined,
): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 && raw <= MAX_PG_INT4
      ? raw
      : null;
  }
  if (typeof raw !== "string") return null;
  if (!STRICT_POSITIVE_INT_PATTERN.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_PG_INT4
    ? parsed
    : null;
}

/**
 * 归一化邮箱：去除首尾空白并统一转为小写，防止大小写差异绕过唯一性或查找失败
 */
export const NormalizedEmailSchema = z
  .string()
  .trim()
  .email("无效的邮箱格式")
  .transform((email) => email.toLowerCase());

/**
 * 身份验证相关校验
 */
export const LoginSchema = z.object({
  email: NormalizedEmailSchema,
  password: z.string().min(1, "密码不能为空"),
});

export const RegisterSchema = z.object({
  email: NormalizedEmailSchema,
  code: z.string().regex(/^\d{6}$/, "验证码必须是 6 位数字"),
  password: z
    .string()
    .min(12, "密码至少需要 12 位")
    .regex(/[A-Z]/, "必须包含大写字母")
    .regex(/[0-9]/, "必须包含数字")
    .regex(/[!@#$%^&*]/, "必须包含特殊字符"),
});

export const ForgotPasswordSchema = z.object({
  email: z
    .string()
    .trim()
    .email("Invalid email format")
    .transform((email) => email.toLowerCase()),
});

/**
 * 媒体导入相关校验
 */
export const ImportSchema = z.object({
  configId: z.number().int().positive(),
  path: z
    .string()
    .min(1, "路径不能为空")
    .max(500, "路径过长")
    .refine((p) => !p.includes(".."), "路径不能包含 .."),
  title: z.string().max(255, "标题过长").optional(),
});

/**
 * 播放进度相关校验
 */
export const ProgressSchema = z.object({
  episodeId: z.number().int().positive(),
  position: z.number().nonnegative().max(999999, "播放位置无效"),
  duration: z.number().nonnegative().max(999999, "时长无效").optional(),
});

/**
 * 搜索相关校验
 */
export const SearchSchema = z.object({
  q: z.string().min(1, "搜索词不能为空").max(100, "搜索词过长").trim(),
  type: z.enum(["all", "series", "album"]).optional(),
});

/**
 * OpenList 配置校验
 */
export const ConfigSchema = z.object({
  name: z.string().min(1),
  host: z.string().url("无效的 Host 地址"),
  token: z.string().min(1),
});
