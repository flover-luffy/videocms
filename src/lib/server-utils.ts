import { NextRequest } from "next/server";

const IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_PATTERN = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`);
const IPV6_PATTERN = /^[0-9a-f:]+$/i;

function getTrustedProxyCount(): number {
  const parsed = Number.parseInt(process.env.TRUSTED_PROXY_COUNT || "1", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 1;
}

function normalizeIp(value: string): string {
  let normalized = value.trim();
  if (!normalized) return "";

  if (normalized.toLowerCase().startsWith("for=")) {
    normalized = normalized.slice(4).trim();
  }

  normalized = normalized.replace(/^"|"$/g, "");

  if (normalized.startsWith("[")) {
    const bracketEnd = normalized.indexOf("]");
    if (bracketEnd > 0) {
      normalized = normalized.slice(1, bracketEnd);
    }
  } else if (normalized.includes(".") && normalized.includes(":")) {
    const lastColon = normalized.lastIndexOf(":");
    const port = normalized.slice(lastColon + 1);
    if (/^\d+$/.test(port)) {
      normalized = normalized.slice(0, lastColon);
    }
  }

  const zoneIndex = normalized.indexOf("%");
  if (zoneIndex > -1) {
    normalized = normalized.slice(0, zoneIndex);
  }

  const mappedMatch = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(normalized);
  if (mappedMatch) {
    return mappedMatch[1];
  }

  return normalized;
}

function isValidIp(value: string): boolean {
  if (IPV4_PATTERN.test(value)) return true;
  return value.includes(":") && value.length <= 45 && IPV6_PATTERN.test(value);
}

function parseForwardedFor(value: string): string[] {
  return value
    .split(",")
    .map(normalizeIp)
    .filter((ip) => ip.length > 0 && isValidIp(ip))
    .slice(-16);
}

/**
 * 获取客户端真实 IP 地址
 * 仅在服务端环境使用
 *
 * 反代索引说明：
 * 假设前方有 N 层可信反向代理（TRUSTED_PROXY_COUNT = N），每层代理会将对端连接 IP 追加到
 * X-Forwarded-For 最右侧。最外层可信代理看到的真实客户端 IP 位于倒数第 N 位，即
 * ips[ips.length - trustedProxyCount]（要求 ips.length >= trustedProxyCount）。
 * 直连部署（无反代）时应设置 TRUSTED_PROXY_COUNT=0，完全忽略可伪造的代理头。
 */
export function getClientIp(request: NextRequest): string {
  const trustedProxyCount = getTrustedProxyCount();

  if (trustedProxyCount > 0) {
    const forwarded = request.headers.get("x-forwarded-for");
    if (forwarded) {
      const ips = parseForwardedFor(forwarded);
      if (ips.length >= trustedProxyCount) {
        const clientIpIndex = ips.length - trustedProxyCount;
        return ips[clientIpIndex] ?? "unknown";
      }
      // 代理头长度不足可信代理层数，不回退到可能未覆写的 x-real-ip
    } else if (process.env.TRUST_X_REAL_IP === "true") {
      const realIp = request.headers.get("x-real-ip");
      if (realIp) {
        const normalizedRealIp = normalizeIp(realIp);
        if (isValidIp(normalizedRealIp)) {
          return normalizedRealIp;
        }
      }
    }
  }

  // 直连或未命中代理头时，尝试读取运行时提供的直连客户端 IP
  const directIp = (request as NextRequest & { ip?: string }).ip;
  if (directIp) {
    const normalizedDirect = normalizeIp(directIp);
    if (isValidIp(normalizedDirect)) {
      return normalizedDirect;
    }
  }

  return "unknown";
}
