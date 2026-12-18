/**
 * 通用工具库 (客户端/服务端兼容)
 */

const WATCH_ROOM_ID_REGEX = /^[a-zA-Z0-9_-]{8,40}$/;

/**
 * 校验一起看房间 ID 格式（防止客户端路径遍历 CSPT）
 */
export function isSafeWatchRoomId(roomId: string): boolean {
  return WATCH_ROOM_ID_REGEX.test(roomId);
}

/**
 * 校验并归一化登录回跳路径，防止 //evil.com、/\evil.com 与控制字符开放重定向
 */
export function sanitizeCallbackUrl(
  rawUrl: string | null | undefined,
  currentOrigin: string = "https://local.invalid",
): string {
  if (!rawUrl || typeof rawUrl !== "string") return "/";
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\x00-\x1F\x7F]/.test(trimmed)
  ) {
    return "/";
  }

  try {
    const base = new URL(currentOrigin);
    const parsed = new URL(trimmed, base);
    if (parsed.origin !== base.origin) {
      return "/";
    }
    const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (!normalized.startsWith("/") || normalized.startsWith("//")) {
      return "/";
    }
    return normalized;
  } catch {
    return "/";
  }
}

/**
 * 校验并规范化用于 CSS url(...) 的图片地址：
 * - 仅允许 http: / https: 协议或同源相对路径（/开头且非 //）
 * - 拒绝引号、括号、分号、反斜杠及控制/空白字符，防止内联 CSS 属性注入
 */
export function sanitizeCssImageUrl(
  rawUrl: string | null | undefined,
): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x1F\x7F"'();\\\s]/.test(trimmed)) {
    return null;
  }

  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    const href = parsed.href;
    if (/[\x00-\x1F\x7F"'();\\\s]/.test(href)) {
      return null;
    }
    return href;
  } catch {
    return null;
  }
}

/**
 * 安全构造 CSS url("...") 表达式
 */
export function toCssUrl(rawUrl: string | null | undefined): string | null {
  const safeUrl = sanitizeCssImageUrl(rawUrl);
  return safeUrl ? `url("${safeUrl}")` : null;
}

/**
 * 脱敏展示用户邮箱，防止在房间成员列表/聊天消息中泄露完整登录邮箱
 * 例：alice@example.com -> al***@e***.com
 */
export function maskEmail(email: string): string {
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) {
    if (trimmed.length <= 2) return "***";
    return `${trimmed.slice(0, 2)}***`;
  }

  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);

  const maskedLocal =
    local.length <= 1
      ? "*"
      : local.length === 2
        ? `${local[0]}*`
        : `${local.slice(0, 2)}***`;

  const lastDot = domain.lastIndexOf(".");
  if (lastDot <= 0) {
    return `${maskedLocal}@***`;
  }

  const domainHost = domain.slice(0, lastDot);
  const tld = domain.slice(lastDot + 1);
  const maskedHost = domainHost.length > 0 ? `${domainHost[0]}***` : "***";

  return `${maskedLocal}@${maskedHost}.${tld}`;
}

/**
 * 类型守卫：检查数组元素是否全为字符串
 */
function isStringArray(value: unknown[]): value is string[] {
  return value.every((item) => typeof item === "string");
}

/**
 * 规范化 Json 数组输出
 * 适配 Postgres 驱动可能返回 JSON 字符串或数组的情况
 */
export function normalizeJsonArray(input: unknown): string[] {
  if (!input) return [];

  if (Array.isArray(input)) {
    return isStringArray(input) ? input : input.map(String);
  }

  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      return Array.isArray(parsed) ? parsed : [input];
    } catch {
      // 如果解析失败，可能是普通逗号分隔字符串
      return input
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  return [];
}

/**
 * 类型守卫：检查值是否为非null对象
 */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 安全解析 JSON (支持对象、字符串、Null)
 */
export function safeJsonParse<T>(input: unknown, defaultValue: T): T {
  if (input === null || input === undefined) return defaultValue;
  if (isObject(input)) return input as T;
  if (typeof input === "string" && input.trim() !== "") {
    try {
      return JSON.parse(input);
    } catch {
      return defaultValue;
    }
  }
  return defaultValue;
}

/**
 * 获取客户端 Cookie (仅在浏览器环境有效)
 */
export function getCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const value = `; ${document.cookie}`;
  const parts = value.split(`; ${name}=`);
  if (parts.length === 2) return parts.pop()?.split(";").shift() || null;
  return null;
}

export interface TmdbParsedMetadata {
  originalTitle?: string;
  status?: string; // enum mapping e.g "Ended"
  statusLabel?: string; // Localized "已完结", "连载中"
  releaseDate?: string; // first_air_date or release_date
  tagline?: string;
  networks?: string[];
  productionCompanies?: string[];
  directors?: string[];
  runtime?: number; // episode_run_time[0] or runtime
}

/**
 * 提取未固定结构的 tmdbData 字段，归一化输出给页面做强化渲染
 */
export function parseTmdbMetadata(tmdbData: unknown): TmdbParsedMetadata {
  const data = safeJsonParse<Record<string, unknown>>(tmdbData, {});

  type TmdbItem = Record<string, unknown>;
  const networks = Array.isArray(data.networks)
    ? data.networks
        .map((n: TmdbItem) =>
          typeof (typeof n.name === "string" ? n.name : "") === "string"
            ? typeof n.name === "string"
              ? n.name
              : ""
            : "",
        )
        .filter(Boolean)
    : [];
  const productionCompanies = Array.isArray(data.production_companies)
    ? data.production_companies
        .map((c: TmdbItem) =>
          typeof (typeof c.name === "string" ? c.name : "") === "string"
            ? typeof c.name === "string"
              ? c.name
              : ""
            : "",
        )
        .filter(Boolean)
    : [];

  // TV Series 存在 created_by 属性作为导演/制作人
  const directors = Array.isArray(data.created_by)
    ? data.created_by
        .map((c: TmdbItem) =>
          typeof (typeof c.name === "string" ? c.name : "") === "string"
            ? typeof c.name === "string"
              ? c.name
              : ""
            : "",
        )
        .filter(Boolean)
    : [];

  const rawStatus = typeof data.status === "string" ? data.status : "";
  let statusLabel = "";
  switch (rawStatus.toLowerCase()) {
    case "ended":
      statusLabel = "已完结";
      break;
    case "returning series":
      statusLabel = "连载中";
      break;
    case "canceled":
      statusLabel = "已取消";
      break;
    case "released":
      statusLabel = "已上映";
      break;
    case "in production":
      statusLabel = "制作中";
      break;
    case "post production":
      statusLabel = "后期制作";
      break;
    case "planned":
      statusLabel = "计划中";
      break;
    default:
      statusLabel = rawStatus;
      break;
  }

  const getString = (val: unknown) => typeof val === "string" ? val : "";
  const releaseDate = getString(data.first_air_date) || getString(data.release_date);
  const runtime =
    Array.isArray(data.episode_run_time) && data.episode_run_time.length > 0
      ? data.episode_run_time[0]
      : data.runtime || 0;

  return {
    originalTitle: getString(data.original_name) || getString(data.original_title),
    status: rawStatus,
    statusLabel,
    releaseDate,
    tagline: getString(data.tagline),
    networks,
    productionCompanies,
    directors,
    runtime: typeof runtime === "number" ? runtime : 0,
  };
}
