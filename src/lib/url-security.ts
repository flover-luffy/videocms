import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { AppError } from "./errors";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
]);

const MAX_OUTBOUND_RESPONSE_BYTES = 10 * 1024 * 1024; // 10MB

function isBlockedIPv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return true;
  }

  const [a, b, c] = parts;
  return (
    a === 0 || // 0.0.0.0/8 (this network)
    a === 10 || // 10.0.0.0/8 (RFC 1918)
    a === 127 || // 127.0.0.0/8 (loopback)
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (RFC 1918)
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 (IETF protocol)
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 (TEST-NET-1)
    (a === 192 && b === 88 && c === 99) || // 192.88.99.0/24 (6to4 relay)
    (a === 192 && b === 168) || // 192.168.0.0/16 (RFC 1918)
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (benchmarking)
    a >= 224 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  );
}

/**
 * 将 IPv6 字符串解析为 8 个 16-bit 整数数组，完整支持压缩写法与内嵌 IPv4 尾段
 */
function parseIPv6Groups(rawIp: string): number[] | null {
  const ip = rawIp.toLowerCase();
  if (ip.includes("%")) {
    return null; // 拒绝带 zone index 的链路本地地址
  }

  // 处理内嵌 IPv4 尾段（如 ::ffff:127.0.0.1 或 64:ff9b::10.0.0.1）
  let working = ip;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Part = working.slice(lastColon + 1);
    if (isIP(v4Part) !== 4) return null;
    const octets = v4Part.split(".").map((n) => Number.parseInt(n, 10));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) return null;

  const left = doubleColonParts[0] ? doubleColonParts[0].split(":") : [];
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1]
      ? doubleColonParts[1].split(":")
      : [];

  let full: string[];
  if (doubleColonParts.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    full = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    if (left.length !== 8) return null;
    full = left;
  }

  const groups: number[] = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function groupsToIPv4(g6: number, g7: number): string {
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
}

function isBlockedIPv6(ip: string): boolean {
  const groups = parseIPv6Groups(ip);
  if (!groups) return true;

  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  // ::/128 (unspecified) & ::1/128 (loopback)
  const firstSixZero =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (firstSixZero && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true;
  }

  // ::/96 (deprecated IPv4-compatible IPv6 addresses, e.g. ::127.0.0.1 / ::7f00:1)
  if (firstSixZero) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6 addresses)
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0xffff
  ) {
    return isBlockedIPv4(groupsToIPv4(g6, g7));
  }

  // ::ffff:0:0:0/96 (IPv4-translated)
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0xffff &&
    g5 === 0
  ) {
    return true;
  }

  // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64 well-known / local-use prefix)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isBlockedIPv4(groupsToIPv4(g6, g7));
    }
    if (g2 === 1) {
      return true;
    }
  }

  // 100::/64 (Discard-Only)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return true;
  }

  // 2001::/32 (Teredo tunneling) & 2001:db8::/32 (Documentation) & 2001:10::/28 (ORCHID)
  if (
    g0 === 0x2001 &&
    (g1 === 0x0000 || g1 === 0x0db8 || (g1 & 0xfff0) === 0x0010 || g1 === 0x0002)
  ) {
    return true;
  }

  // 2002::/16 (6to4 tunneling — embeds IPv4 in g1:g2)
  if (g0 === 0x2002) {
    return true;
  }

  // fc00::/7 (Unique Local Addresses: fc00:: - fdff::)
  if ((g0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 (Link-Local Unicast: fe80:: - febf::)
  if ((g0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // fec0::/10 (Deprecated Site-Local: fec0:: - feff::)
  if ((g0 & 0xffc0) === 0xfec0) {
    return true;
  }

  // ff00::/8 (Multicast)
  if ((g0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export function isBlockedIp(ip: string): boolean {
  const cleaned =
    ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const family = isIP(cleaned);
  if (family === 4) return isBlockedIPv4(cleaned);
  if (family === 6) return isBlockedIPv6(cleaned);
  return true;
}

function stripBracketsAndTrailingDots(hostname: string): string {
  const lowered = hostname.trim().toLowerCase();
  const unbracketed =
    lowered.startsWith("[") && lowered.endsWith("]")
      ? lowered.slice(1, -1)
      : lowered;
  return unbracketed.replace(/\.+$/, "");
}

export interface ResolvedOutboundTarget {
  url: URL;
  addresses: LookupAddress[];
}

export async function resolveAllowedOutboundUrl(
  rawUrl: string,
): Promise<ResolvedOutboundTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw AppError.badRequest("URL 格式无效");
  }

  if (parsed.username || parsed.password) {
    throw AppError.badRequest("URL 不允许包含用户名或密码凭据");
  }

  const allowInsecureHttp = process.env.OPENLIST_ALLOW_INSECURE_HTTP === "true";
  if (
    parsed.protocol !== "https:" &&
    !(allowInsecureHttp && parsed.protocol === "http:")
  ) {
    throw AppError.badRequest("仅允许使用 HTTPS 协议访问 OpenList 主机");
  }

  const hostname = stripBracketsAndTrailingDots(parsed.hostname);
  if (!hostname || hostname.includes("%")) {
    throw AppError.badRequest("主机名格式无效");
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".arpa")
  ) {
    throw AppError.badRequest(`不允许访问私有主机名：${hostname}`);
  }

  const ipFamily = isIP(hostname);
  if (ipFamily) {
    if (isBlockedIp(hostname)) {
      throw AppError.badRequest(`不允许访问私有 IP 地址：${hostname}`);
    }
    return {
      url: parsed,
      addresses: [{ address: hostname, family: ipFamily }],
    };
  }

  let addresses: LookupAddress[];
  try {
    addresses = await lookup(hostname, { all: true, verbatim: false });
  } catch {
    throw AppError.badGateway("无法解析目标主机 DNS");
  }

  if (
    addresses.length === 0 ||
    addresses.some((entry) => isBlockedIp(entry.address))
  ) {
    throw AppError.badRequest(`主机 ${hostname} 解析到私有或不支持的 IP 地址`);
  }

  return { url: parsed, addresses };
}

export async function assertAllowedOutboundUrl(rawUrl: string): Promise<URL> {
  const { url } = await resolveAllowedOutboundUrl(rawUrl);
  return url;
}

export interface SafeOutboundPostOptions {
  headers?: Record<string, string>;
  body: string;
  timeoutMs: number;
}

/**
 * 安全出站 POST JSON 请求：
 * - 每次请求实时校验协议、主机与 DNS 解析结果（防运行时配置篡改与 DNS 重绑定）
 * - 通过自定义 lookup 将 TCP 连接固定到已校验 IP，消除 DNS Rebinding TOCTOU
 * - 严禁自动跟随 HTTP 重定向（3xx 直接拒绝）
 * - 非 2xx 状态仅在服务端日志记录截断后的响应摘要，不向外抛出上游响应正文
 */
export async function safeOutboundPostJson<T>(
  rawUrl: string,
  options: SafeOutboundPostOptions,
): Promise<T> {
  const { url, addresses } = await resolveAllowedOutboundUrl(rawUrl);
  const pinnedAddresses = addresses;
  const primary = pinnedAddresses[0];

  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const hostname = stripBracketsAndTrailingDots(url.hostname);
  const port = url.port ? Number.parseInt(url.port, 10) : isHttps ? 443 : 80;
  const path = `${url.pathname}${url.search}`;
  const payload = Buffer.from(options.body, "utf-8");

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finishError = (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    const finishOk = (value: T) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    const pinnedLookup: http.RequestOptions["lookup"] = (
      _host,
      lookupOpts,
      callback,
    ) => {
      if (typeof lookupOpts === "object" && lookupOpts && "all" in lookupOpts && lookupOpts.all) {
        (
          callback as (
            err: NodeJS.ErrnoException | null,
            addresses: LookupAddress[],
          ) => void
        )(null, pinnedAddresses);
        return;
      }
      (
        callback as (
          err: NodeJS.ErrnoException | null,
          address: string,
          family: number,
        ) => void
      )(null, primary.address, primary.family);
    };

    const req = transport.request(
      {
        hostname,
        port,
        path,
        method: "POST",
        headers: {
          ...options.headers,
          "Content-Length": String(payload.byteLength),
        },
        lookup: pinnedLookup,
        timeout: options.timeoutMs,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;

        // 严格禁止跟随任何 HTTP 重定向
        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          console.warn(
            `[SSRFGuard] 拒绝上游重定向响应: ${url.origin}${url.pathname} (HTTP ${statusCode})`,
          );
          finishError(
            AppError.badGateway("上游存储服务器返回了不允许的重定向响应"),
          );
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_OUTBOUND_RESPONSE_BYTES) {
            req.destroy();
            finishError(AppError.badGateway("上游存储服务器响应体超出大小限制"));
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          if (settled) return;
          const responseText = Buffer.concat(chunks).toString("utf-8");

          if (statusCode < 200 || statusCode >= 300) {
            const snippet = responseText.slice(0, 300).replace(/[\r\n]+/g, " ");
            console.warn(
              `[OpenList] 上游返回非 2xx (HTTP ${statusCode}, host=${url.origin}, endpoint=${url.pathname}): ${snippet}`,
            );
            finishError(new Error(`OpenList API HTTP ${statusCode}`));
            return;
          }

          try {
            const parsedJson = JSON.parse(responseText) as T;
            finishOk(parsedJson);
          } catch {
            finishError(new Error("OpenList API 返回了无效的 JSON 响应"));
          }
        });

        res.on("error", (err) => {
          finishError(err);
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`OpenList 请求超时 (${options.timeoutMs}ms)`));
    });

    req.on("error", (err) => {
      finishError(err);
    });

    req.write(payload);
    req.end();
  });
}

