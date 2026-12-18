import { z } from "zod";

const STRICT_POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const MAX_PG_INT4 = 2_147_483_647;
export const WATCH_ROOM_ID_PATTERN = /^[a-zA-Z0-9_-]{8,40}$/;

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
 * 严格解析分页参数（拒绝 NaN、负数、0、溢出及带后缀字符串，自动限幅至 [1, max]）
 */
export function parsePaginationParam(
  raw: string | null | undefined,
  defaultValue: number,
  maxValue: number,
): number {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return defaultValue;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return defaultValue;
  }
  return Math.min(parsed, maxValue);
}

/**
 * 校验一起看房间 ID（cuid / 字母数字下划线连字符，防止路径遍历与非法查询）
 */
export function isValidWatchRoomId(roomId: string): boolean {
  return typeof roomId === "string" && WATCH_ROOM_ID_PATTERN.test(roomId);
}

/**
 * 归一化邮箱：去除首尾空白、限制 RFC 5321 最大长度 254 并统一转为小写
 */
export const NormalizedEmailSchema = z
  .string()
  .trim()
  .max(254, "邮箱地址过长")
  .email("无效的邮箱格式")
  .transform((email) => email.toLowerCase());

/**
 * 身份验证相关校验
 */
export const LoginSchema = z.object({
  email: NormalizedEmailSchema,
  password: z.string().min(1, "密码不能为空").max(128, "密码长度超出限制"),
});

export const RegisterSchema = z.object({
  email: NormalizedEmailSchema,
  code: z.string().regex(/^\d{6}$/, "验证码必须是 6 位数字"),
  password: z
    .string()
    .min(12, "密码至少需要 12 位")
    .max(128, "密码最多 128 位")
    .regex(/[A-Z]/, "必须包含大写字母")
    .regex(/[0-9]/, "必须包含数字")
    .regex(/[!@#$%^&*]/, "必须包含特殊字符"),
});

export const SendCodeSchema = z.object({
  email: NormalizedEmailSchema,
  captcha: z
    .string()
    .trim()
    .min(1, "图形验证码不能为空")
    .max(16, "图形验证码格式无效"),
});

export const ForgotPasswordSchema = z.object({
  email: z
    .string()
    .trim()
    .max(254, "Email address is too long")
    .email("Invalid email format")
    .transform((email) => email.toLowerCase()),
});

/**
 * 媒体导入相关校验
 */
export const ImportSchema = z.object({
  configId: z.number().int().positive().max(MAX_PG_INT4),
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
  episodeId: z.number().int().positive().max(MAX_PG_INT4),
  position: z.number().finite().nonnegative().max(999999, "播放位置无效"),
  duration: z.number().finite().nonnegative().max(999999, "时长无效").optional(),
  clientTimestamp: z.number().finite().positive().optional(),
});

/**
 * 弹幕提交校验
 */
export const DanmakuCreateSchema = z.object({
  episodeId: z.number().int().positive().max(MAX_PG_INT4),
  text: z.string().min(1, "弹幕内容不能为空").max(500, "弹幕内容过长"),
  time: z
    .number()
    .finite("弹幕时间必须是有效数字")
    .min(0, "弹幕时间不能为负数")
    .max(86400, "弹幕时间超出允许范围"),
  color: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/, "弹幕颜色格式错误，请使用 #RRGGBB 格式")
    .optional(),
  type: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  fontSize: z
    .number()
    .int("弹幕字号必须为整数")
    .min(12, "弹幕字号不能小于 12")
    .max(48, "弹幕字号不能大于 48")
    .optional(),
});

/**
 * 一起看房间创建与操作校验
 */
export const WatchRoomCreateSchema = z.object({
  seriesId: z.number().int().positive().max(MAX_PG_INT4),
  episodeId: z.number().int().positive().max(MAX_PG_INT4),
  name: z.string().trim().min(1).max(100, "房间名称最多 100 字符").optional(),
});

export const WatchRoomActionSchema = z.object({
  action: z.enum(["join", "leave", "close"]),
});

/**
 * 媒体列表查询枚举白名单（与 Prisma MediaType 保持一致）
 */
export const SeriesTypeQuerySchema = z.enum([
  "all",
  "movie",
  "tv",
  "documentary",
  "variety",
]);

/**
 * 元数据补全校验
 */
export const AdminEnrichSchema = z.object({
  seriesId: z.union([
    z.number().int().positive().max(MAX_PG_INT4),
    z
      .string()
      .regex(STRICT_POSITIVE_INT_PATTERN)
      .transform((v) => Number(v))
      .refine((v) => v <= MAX_PG_INT4, "无效的 seriesId"),
  ]),
  tmdbId: z
    .union([
      z.number().int().positive().max(MAX_PG_INT4),
      z
        .string()
        .regex(STRICT_POSITIVE_INT_PATTERN)
        .transform((v) => Number(v))
        .refine((v) => v <= MAX_PG_INT4, "无效的 tmdbId"),
    ])
    .optional(),
  type: z.enum(["movie", "tv"]).optional(),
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
  name: z.string().trim().min(1, "配置名称不能为空").max(100, "配置名称过长"),
  host: z.string().trim().max(500, "Host 地址过长").url("无效的 Host 地址"),
  token: z.string().min(1, "Token 不能为空").max(1024, "Token 长度超出限制"),
});
