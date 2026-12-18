import logger from "@/lib/logger";
/**
 * 一起看 WebSocket 服务端
 * 技术方案：
 * - 基于 `ws` 库（noServer 模式）在 HTTP `upgrade` 阶段前置 Origin、配额与 JWT 鉴权
 * - 使用 URL path `/ws/watch-room` 与 HTTP 共用端口
 * - 消息协议：Zod 严格校验的 JSON { type, payload }，限制 maxPayload 为 8KB
 * - 支持全连接心跳巡检（原生 ping/pong + 应用层 heartbeat，超时 terminate()）与单连接速率限制
 */

import type { IncomingMessage } from "http";
import type { Duplex } from "stream";
import type { WebSocket as WsWebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { verifyToken } from "@/lib/auth/jwt";
import { prisma } from "@/lib/db";
import {
  WATCH_ROOM_EVENTS_CHANNEL,
  WatchRoomService,
  type WatchRoomControlEvent,
} from "@/services/watch-room.service";
import { createRedisSubscriber } from "@/lib/cache";
import { getConfiguredCorsOrigins } from "@/lib/cors";
import { maskEmail } from "@/lib/utils";
import { parsePositiveIntId } from "@/lib/validation";
import { AppError } from "@/lib/errors";
import { WS_MSG } from "./ws-protocol";

interface WsOutgoingMessage {
  type: string;
  payload: Record<string, unknown>;
}

interface RateBucket {
  timestamps: number[];
}

interface RoomClient {
  ws: WsWebSocket;
  userId: number;
  email: string;
  clientIp: string;
  token: string;
  tokenExp: number;
  lastAuthCheck: number;
  roomId: string;
  isHost: boolean;
  lastHeartbeat: number;
  rateBuckets: Map<string, RateBucket>;
  rateViolations: number;
  cleanedUp: boolean;
}

// ── 配置常量 ──────────────────────────────────────
const WS_PATH = "/ws/watch-room";

/** 最大单帧负载（8KB，足以覆盖所有合法控制与聊天消息） */
export const MAX_WS_PAYLOAD_BYTES = 8 * 1024;

/** 心跳超时阈值（毫秒） */
const HEARTBEAT_TIMEOUT_MS = 30000;

/** 心跳检测间隔（毫秒） */
const HEARTBEAT_CHECK_INTERVAL_MS = 15000;

/** 长连接令牌撤销复核间隔（毫秒） */
const AUTH_RECHECK_INTERVAL_MS = 60000;

/** 连接配额上限 */
const MAX_TOTAL_CONNECTIONS = parsePositiveIntEnv("WS_MAX_CONNECTIONS", 2000);
const MAX_CONNECTIONS_PER_IP = parsePositiveIntEnv("WS_MAX_CONNECTIONS_PER_IP", 10);
const MAX_CONNECTIONS_PER_USER = parsePositiveIntEnv("WS_MAX_CONNECTIONS_PER_USER", 5);
const MAX_PENDING_UPGRADES = parsePositiveIntEnv("WS_MAX_PENDING_UPGRADES", 500);

/** 单连接消息速率限制（10 秒滑动窗口） */
const RATE_LIMIT_WINDOW_MS = 10_000;
const MESSAGE_RATE_LIMITS: Record<string, number> = {
  __total__: 40,
  [WS_MSG.JOIN]: 5,
  [WS_MSG.SYNC]: 15,
  [WS_MSG.CHAT]: 10,
  [WS_MSG.HEARTBEAT]: 10,
  [WS_MSG.LEAVE]: 10,
};
const MAX_RATE_VIOLATIONS_BEFORE_CLOSE = 5;

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// ── Zod 入站消息协议 Schema ───────────────────────
const WsJoinMessageSchema = z.object({
  type: z.literal(WS_MSG.JOIN),
  payload: z.object({
    roomId: z
      .string()
      .trim()
      .min(1, "缺少 roomId")
      .max(64, "roomId 过长")
      .regex(/^[a-zA-Z0-9_-]+$/, "roomId 格式无效"),
  }),
});

const WsLeaveMessageSchema = z.object({
  type: z.literal(WS_MSG.LEAVE),
  payload: z.record(z.string(), z.unknown()).optional(),
});

const WsSyncMessageSchema = z.object({
  type: z.literal(WS_MSG.SYNC),
  payload: z.object({
    action: z.enum(["play", "pause", "seek", "episode_change"]),
    currentTime: z
      .preprocess(
        (val) => (val === undefined || val === null || val === "" ? 0 : val),
        z.coerce.number().finite().min(0).max(86400 * 7),
      )
      .optional()
      .default(0),
    episodeId: z
      .union([
        z.number().int().positive(),
        z.string().regex(/^\d+$/),
        z.literal(""),
        z.null(),
      ])
      .optional(),
  }),
});

const WsChatMessageSchema = z.object({
  type: z.literal(WS_MSG.CHAT),
  payload: z.object({
    text: z.string().trim().min(1, "消息不能为空").max(200, "消息最长 200 字"),
  }),
});

const WsHeartbeatMessageSchema = z.object({
  type: z.literal(WS_MSG.HEARTBEAT),
  payload: z.record(z.string(), z.unknown()).optional(),
});

export const WsIncomingMessageSchema = z.discriminatedUnion("type", [
  WsJoinMessageSchema,
  WsLeaveMessageSchema,
  WsSyncMessageSchema,
  WsChatMessageSchema,
  WsHeartbeatMessageSchema,
]);

export type WsIncomingMessage = z.infer<typeof WsIncomingMessageSchema>;

const KNOWN_INCOMING_TYPES = new Set<string>([
  WS_MSG.JOIN,
  WS_MSG.LEAVE,
  WS_MSG.SYNC,
  WS_MSG.CHAT,
  WS_MSG.HEARTBEAT,
]);

/** 解析并校验客户端入站 WS 消息 */
export function parseWsIncomingMessage(
  raw: string,
): { ok: true; data: WsIncomingMessage } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "无效的 JSON 消息" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "无效的消息格式" };
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.type !== "string" || !KNOWN_INCOMING_TYPES.has(record.type)) {
    // 绝不反射未校验的 msg.type，防止广播放大或错误信息污染
    return { ok: false, error: "未知消息类型" };
  }

  const result = WsIncomingMessageSchema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      error: result.error.issues[0]?.message || "无效的消息参数",
    };
  }

  return { ok: true, data: result.data };
}

/** 校验 WebSocket 握手 Origin（统一复用 HTTP CORS 配置，生产环境强制要求合法 Origin） */
export function validateWsOrigin(req: IncomingMessage): boolean {
  const rawOrigin = req.headers.origin?.trim();
  const isDev = process.env.NODE_ENV === "development";
  const allowMissingOrigin =
    isDev || process.env.WS_ALLOW_MISSING_ORIGIN === "true";

  if (!rawOrigin) {
    return allowMissingOrigin;
  }

  if (rawOrigin.toLowerCase() === "null") {
    return false;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return false;
  }

  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    return false;
  }

  const allowedOrigins = new Set<string>(getConfiguredCorsOrigins());
  if (process.env.NEXT_PUBLIC_APP_URL) {
    try {
      const appUrl = new URL(process.env.NEXT_PUBLIC_APP_URL.trim());
      if (appUrl.protocol === "http:" || appUrl.protocol === "https:") {
        allowedOrigins.add(appUrl.origin);
      }
    } catch {
      // 忽略无效配置
    }
  }

  if (allowedOrigins.has(parsedOrigin.origin)) {
    return true;
  }

  // 允许同主机直连（例如同源反代转发 Host）
  const reqHost = req.headers.host?.trim().toLowerCase();
  if (reqHost && parsedOrigin.host.toLowerCase() === reqHost) {
    return true;
  }

  return false;
}

/** 提取 WS 握手对端 IP（受 TRUSTED_PROXY_COUNT 约束，防止伪造 XFF 绕过单 IP 连接限额） */
function getWsClientIp(req: IncomingMessage): string {
  const parsedProxyCount = Number.parseInt(
    process.env.TRUSTED_PROXY_COUNT || "0",
    10,
  );
  const trustedProxyCount =
    Number.isFinite(parsedProxyCount) && parsedProxyCount >= 0
      ? parsedProxyCount
      : 0;

  if (trustedProxyCount > 0) {
    const xff = req.headers["x-forwarded-for"];
    const headerVal = Array.isArray(xff) ? xff.join(",") : xff;
    if (headerVal) {
      const ips = headerVal
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (ips.length >= trustedProxyCount) {
        return ips[ips.length - trustedProxyCount];
      }
    }
  }

  return req.socket.remoteAddress || "unknown";
}

/** 检查单连接滑动窗口速率限制，返回 true 表示放行 */
export function checkWsMessageRateLimit(
  buckets: Map<string, RateBucket>,
  bucketKey: string,
  maxCount: number,
  windowMs: number = RATE_LIMIT_WINDOW_MS,
  now: number = Date.now(),
): boolean {
  const cutoff = now - windowMs;
  let bucket = buckets.get(bucketKey);
  if (!bucket) {
    bucket = { timestamps: [] };
    buckets.set(bucketKey, bucket);
  }
  while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
    bucket.timestamps.shift();
  }
  if (bucket.timestamps.length >= maxCount) {
    return false;
  }
  bucket.timestamps.push(now);
  return true;
}

// ── 房间与连接配额管理 ────────────────────────────
const rooms = new Map<string, Map<number, RoomClient>>();
const allClients = new Set<RoomClient>();
const connectionsByIp = new Map<string, number>();
const connectionsByUser = new Map<number, number>();

function incrementCount<K>(map: Map<K, number>, key: K): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function decrementCount<K>(map: Map<K, number>, key: K): void {
  const current = map.get(key) ?? 0;
  if (current <= 1) {
    map.delete(key);
  } else {
    map.set(key, current - 1);
  }
}

/** 幂等清理客户端的全部连接计数与房间状态 */
function cleanupClient(client: RoomClient, broadcastLeave: boolean = true) {
  if (client.cleanedUp) return;
  client.cleanedUp = true;

  allClients.delete(client);
  decrementCount(connectionsByIp, client.clientIp);
  decrementCount(connectionsByUser, client.userId);
  removeClient(client, broadcastLeave);
}

/** 获取或创建房间的客户端集合 */
function getOrCreateRoom(roomId: string): Map<number, RoomClient> {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, new Map());
  }
  return rooms.get(roomId)!;
}

/** 向房间内所有成员广播消息（可排除指定用户） */
function broadcastToRoom(
  roomId: string,
  message: WsOutgoingMessage,
  excludeUserId?: number,
) {
  const room = rooms.get(roomId);
  if (!room) return;

  const payload = JSON.stringify(message);
  for (const [userId, client] of room) {
    if (userId === excludeUserId) continue;
    if (client.ws.readyState === 1) {
      // WebSocket.OPEN
      client.ws.send(payload);
    }
  }
}

/** 向单个客户端发送消息 */
function sendToClient(client: RoomClient, message: WsOutgoingMessage) {
  if (client.ws.readyState === 1) {
    client.ws.send(JSON.stringify(message));
  }
}

/** 移除客户端的房间成员身份、重置状态并通知房间 */
function removeClient(client: RoomClient, broadcastLeave: boolean = true) {
  const prevRoomId = client.roomId;
  client.roomId = "";
  client.isHost = false;

  if (!prevRoomId) return;

  const room = rooms.get(prevRoomId);
  if (room && room.get(client.userId) === client) {
    room.delete(client.userId);
    if (room.size === 0) {
      rooms.delete(prevRoomId);
    } else if (broadcastLeave) {
      broadcastToRoom(prevRoomId, {
        type: WS_MSG.MEMBER_LEAVE,
        payload: { userId: client.userId, email: client.email },
      });
    }
  }
}

/** 关闭并驱逐指定房间的全部 WS 客户端 */
function evictRoom(roomId: string, reason: string) {
  const room = rooms.get(roomId);
  if (!room) return;

  const clients = Array.from(room.values());
  rooms.delete(roomId);

  for (const client of clients) {
    client.roomId = "";
    client.isHost = false;
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: reason },
    });
    cleanupClient(client, false);
    if (client.ws.readyState === 1) {
      client.ws.close(4003, reason);
    }
  }
}

/** 驱逐指定房间中的单个成员 */
function evictMember(roomId: string, userId: number, reason: string) {
  const room = rooms.get(roomId);
  const client = room?.get(userId);
  if (!client) return;

  sendToClient(client, {
    type: WS_MSG.ERROR,
    payload: { message: reason },
  });
  cleanupClient(client, true);
  if (client.ws.readyState === 1) {
    client.ws.close(4004, reason);
  }
}

/** 校验客户端连接所持令牌是否仍有效 */
async function ensureClientTokenValid(client: RoomClient): Promise<boolean> {
  const now = Date.now();
  if (client.tokenExp * 1000 <= now) {
    cleanupClient(client);
    if (client.ws.readyState === 1) {
      client.ws.close(4001, "登录已过期，请重新连接");
    }
    return false;
  }

  const payload = await verifyToken(client.token);
  client.lastAuthCheck = now;
  if (!payload || payload.userId !== client.userId) {
    cleanupClient(client);
    if (client.ws.readyState === 1) {
      client.ws.close(4001, "会话已失效，请重新登录");
    }
    return false;
  }

  return true;
}

// ── 消息处理 ──────────────────────────────────────

async function handleJoin(
  client: RoomClient,
  payload: z.infer<typeof WsJoinMessageSchema>["payload"],
): Promise<void> {
  if (!(await ensureClientTokenValid(client))) {
    return;
  }

  const { roomId } = payload;

  const dbRoom = await prisma.watchRoom.findUnique({
    where: { id: roomId },
    select: {
      hostId: true,
      status: true,
      members: {
        where: { userId: client.userId },
        select: { userId: true },
      },
    },
  });

  if (!dbRoom) {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "Room not found" },
    });
    return;
  }

  if (dbRoom.status === "closed") {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "Room is closed" },
    });
    return;
  }

  if (dbRoom.members.length === 0) {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "请先通过 API 加入房间" },
    });
    return;
  }

  if (client.cleanedUp) {
    return;
  }

  // 切换房间前必须先退出旧房间，防止跨房间持续窃听
  const isSameRoom = client.roomId === roomId;
  if (client.roomId && !isSameRoom) {
    removeClient(client);
  }

  const room = getOrCreateRoom(roomId);
  const existingSocket = room.get(client.userId);
  if (existingSocket && existingSocket !== client) {
    cleanupClient(existingSocket, false);
    if (existingSocket.ws.readyState === 1) {
      existingSocket.ws.close(4004, "在其他连接中加入了房间");
    }
  }

  client.roomId = roomId;
  client.isHost = dbRoom.hostId === client.userId;
  room.set(client.userId, client);

  // 通知房间其他成员
  if (!isSameRoom) {
    broadcastToRoom(
      roomId,
      {
        type: WS_MSG.MEMBER_JOIN,
        payload: { userId: client.userId, email: client.email },
      },
      client.userId,
    );
  }

  // 返回当前房间成员列表（邮箱已脱敏）
  const memberList = Array.from(room.values()).map((c) => ({
    userId: c.userId,
    email: c.email,
    isHost: c.isHost,
  }));

  sendToClient(client, {
    type: WS_MSG.ROOM_STATE,
    payload: {
      roomId,
      members: memberList,
      memberCount: memberList.length,
    },
  });
}

async function handleSync(
  client: RoomClient,
  payload: z.infer<typeof WsSyncMessageSchema>["payload"],
): Promise<void> {
  if (!client.roomId) {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "请先加入房间" },
    });
    return;
  }

  if (!client.isHost) {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "Only the host can sync playback state" },
    });
    return;
  }

  if (
    Date.now() >= client.tokenExp * 1000 ||
    Date.now() - client.lastAuthCheck >= AUTH_RECHECK_INTERVAL_MS
  ) {
    if (!(await ensureClientTokenValid(client))) {
      return;
    }
  }

  const { action } = payload;
  const safeCurrentTime = payload.currentTime;

  let safeEpisodeId: number | undefined;
  if (
    payload.episodeId !== undefined &&
    payload.episodeId !== null &&
    payload.episodeId !== ""
  ) {
    const parsedEp = parsePositiveIntId(payload.episodeId);
    if (parsedEp === null) {
      sendToClient(client, {
        type: WS_MSG.ERROR,
        payload: { message: "无效的 episodeId" },
      });
      return;
    }
    safeEpisodeId = parsedEp;
  }

  const nextStatus = action === "pause" ? "paused" : "playing";
  const targetRoomId = client.roomId;

  // 先持久化并校验房间状态/归属/剧集一致性，校验通过后再广播
  try {
    await WatchRoomService.updatePlayState(
      targetRoomId,
      client.userId,
      nextStatus,
      safeCurrentTime,
      safeEpisodeId,
    );
  } catch (err) {
    const message =
      err instanceof AppError ? err.message : "同步播放状态失败";
    if (message === "Room is closed" || message === "Room not found") {
      evictRoom(targetRoomId, message);
      return;
    }
    if (err instanceof AppError && err.statusCode === 403) {
      client.isHost = false;
    }
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message },
    });
    return;
  }

  // 确认异步等待期间客户端未离开该房间
  if (client.roomId !== targetRoomId) {
    return;
  }

  broadcastToRoom(
    targetRoomId,
    {
      type: WS_MSG.PLAY_SYNC,
      payload: {
        action,
        currentTime: safeCurrentTime,
        episodeId: safeEpisodeId,
        timestamp: Date.now(),
      },
    },
    client.userId, // 不需要发回给房主自己
  );
}

async function handleChat(
  client: RoomClient,
  payload: z.infer<typeof WsChatMessageSchema>["payload"],
): Promise<void> {
  if (!client.roomId) {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "请先加入房间" },
    });
    return;
  }

  if (
    Date.now() >= client.tokenExp * 1000 ||
    Date.now() - client.lastAuthCheck >= AUTH_RECHECK_INTERVAL_MS
  ) {
    if (!(await ensureClientTokenValid(client))) {
      return;
    }
  }

  const { text } = payload;
  const targetRoomId = client.roomId;
  const dbRoom = await prisma.watchRoom.findUnique({
    where: { id: targetRoomId },
    select: {
      status: true,
      members: {
        where: { userId: client.userId },
        select: { userId: true },
      },
    },
  });

  if (!dbRoom || dbRoom.status === "closed") {
    evictRoom(targetRoomId, "Room is closed");
    return;
  }

  if (dbRoom.members.length === 0) {
    removeClient(client);
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "您已不在该房间中" },
    });
    return;
  }

  if (client.roomId !== targetRoomId) {
    return;
  }

  broadcastToRoom(targetRoomId, {
    type: WS_MSG.CHAT_MSG,
    payload: {
      userId: client.userId,
      email: client.email,
      text,
      timestamp: Date.now(),
    },
  });
}

async function handleMessage(client: RoomClient, raw: string): Promise<void> {
  const now = Date.now();

  // 1. 单连接总消息速率限制
  if (
    !checkWsMessageRateLimit(
      client.rateBuckets,
      "__total__",
      MESSAGE_RATE_LIMITS.__total__,
      RATE_LIMIT_WINDOW_MS,
      now,
    )
  ) {
    client.rateViolations += 1;
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "消息发送过于频繁，请稍后再试" },
    });
    if (client.rateViolations >= MAX_RATE_VIOLATIONS_BEFORE_CLOSE) {
      cleanupClient(client);
      client.ws.close(4008, "请求过于频繁");
    }
    return;
  }

  // 2. 严格 Zod Schema 校验
  const parsed = parseWsIncomingMessage(raw);
  if (!parsed.ok) {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: parsed.error },
    });
    return;
  }

  const msg = parsed.data;

  // 3. 按消息类型细粒度速率限制（防 JOIN / SYNC DB 写放大与 CHAT 洪泛）
  const typeLimit = MESSAGE_RATE_LIMITS[msg.type];
  if (
    typeLimit &&
    !checkWsMessageRateLimit(
      client.rateBuckets,
      msg.type,
      typeLimit,
      RATE_LIMIT_WINDOW_MS,
      now,
    )
  ) {
    client.rateViolations += 1;
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "操作过于频繁，请稍后再试" },
    });
    if (client.rateViolations >= MAX_RATE_VIOLATIONS_BEFORE_CLOSE) {
      cleanupClient(client);
      client.ws.close(4008, "请求过于频繁");
    }
    return;
  }

  switch (msg.type) {
    case WS_MSG.JOIN:
      await handleJoin(client, msg.payload);
      break;
    case WS_MSG.LEAVE:
      removeClient(client);
      break;
    case WS_MSG.SYNC:
      await handleSync(client, msg.payload);
      break;
    case WS_MSG.CHAT:
      await handleChat(client, msg.payload);
      break;
    case WS_MSG.HEARTBEAT:
      client.lastHeartbeat = now;
      sendToClient(client, { type: WS_MSG.PONG, payload: {} });
      break;
  }
}

// ── WebSocket 服务端初始化 ────────────────────────

function parseCookies(cookieHeader?: string): Record<string, string> {
  if (!cookieHeader) return {};

  return cookieHeader.split(";").reduce<Record<string, string>>((acc, part) => {
    const separatorIndex = part.indexOf("=");
    if (separatorIndex === -1) return acc;

    const key = part.slice(0, separatorIndex).trim();
    const value = part.slice(separatorIndex + 1).trim();
    if (key) {
      try {
        acc[key] = decodeURIComponent(value);
      } catch {
        acc[key] = value;
      }
    }
    return acc;
  }, {});
}

interface WsAuthContext {
  userId: number;
  email: string;
  token: string;
  tokenExp: number;
}

/** 从握手 Cookie 中解析并验证真实用户身份 */
async function parseAuthFromRequest(
  req: IncomingMessage,
): Promise<WsAuthContext | null> {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.access_token;
  if (!token) return null;

  const payload = await verifyToken(token);
  if (!payload?.userId || !payload.email || !payload.exp) return null;

  return {
    userId: payload.userId,
    email: maskEmail(payload.email),
    token,
    tokenExp: payload.exp,
  };
}

function rejectUpgrade(
  socket: Duplex,
  statusCode: number,
  statusText: string,
): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  }
  socket.destroy();
}

/**
 * 初始化 WebSocket 服务端（在 Next.js 自定义服务端启动后调用）
 */
export function initWatchRoomWS(
  httpServer: import("http").Server,
): WebSocketServer | null {
  let WebSocketServerClass: typeof WebSocketServer;
  try {
    // Dynamically load ws so the app can still run when ws is not installed.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const wsModule = require("ws") as { WebSocketServer: typeof WebSocketServer };
    WebSocketServerClass = wsModule.WebSocketServer;
  } catch {
    console.warn(
      "[WS] ws 库未安装，一起看 WebSocket 功能不可用。请运行 npm install ws",
    );
    return null;
  }

  // 使用 noServer 模式：所有安全校验（路径、Origin、配额、JWT 鉴权）在协议升级前完成
  const wss = new WebSocketServerClass({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  logger.info(`[WS] 一起看 WebSocket 服务端已启动，路径: ${WS_PATH}`);

  let pendingUpgrades = 0;

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname = "";
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    if (pathname !== WS_PATH) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    // 1. 升级前严格校验 Origin（防 CSWSH）
    if (!validateWsOrigin(req)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    // 2. 升级前校验全局连接配额、在途握手数与单 IP 连接上限
    const clientIp = getWsClientIp(req);
    if (
      allClients.size + pendingUpgrades >= MAX_TOTAL_CONNECTIONS ||
      pendingUpgrades >= MAX_PENDING_UPGRADES ||
      (connectionsByIp.get(clientIp) ?? 0) >= MAX_CONNECTIONS_PER_IP
    ) {
      rejectUpgrade(socket, 429, "Too Many Requests");
      return;
    }

    pendingUpgrades += 1;
    void parseAuthFromRequest(req)
      .then((auth) => {
        pendingUpgrades = Math.max(0, pendingUpgrades - 1);

        if (socket.destroyed) {
          return;
        }

        // 3. 升级前完成 JWT 鉴权
        if (!auth) {
          rejectUpgrade(socket, 401, "Unauthorized");
          return;
        }

        // 4. 升级前校验单用户与全局/IP 最终配额
        if (
          allClients.size >= MAX_TOTAL_CONNECTIONS ||
          (connectionsByIp.get(clientIp) ?? 0) >= MAX_CONNECTIONS_PER_IP ||
          (connectionsByUser.get(auth.userId) ?? 0) >= MAX_CONNECTIONS_PER_USER
        ) {
          rejectUpgrade(socket, 429, "Too Many Requests");
          return;
        }

        wss.handleUpgrade(req, socket, head, (ws: WsWebSocket) => {
          const now = Date.now();
          const client: RoomClient = {
            ws,
            userId: auth.userId,
            email: auth.email,
            clientIp,
            token: auth.token,
            tokenExp: auth.tokenExp,
            lastAuthCheck: now,
            roomId: "",
            isHost: false,
            lastHeartbeat: now,
            rateBuckets: new Map(),
            rateViolations: 0,
            cleanedUp: false,
          };

          allClients.add(client);
          incrementCount(connectionsByIp, clientIp);
          incrementCount(connectionsByUser, auth.userId);

          ws.on("pong", () => {
            client.lastHeartbeat = Date.now();
          });

          ws.on("message", (data: Buffer | string) => {
            const raw =
              typeof data === "string" ? data : data.toString("utf-8");
            void handleMessage(client, raw).catch((err) => {
              logger.error("[WS] 消息处理失败", err);
              sendToClient(client, {
                type: WS_MSG.ERROR,
                payload: { message: "消息处理失败" },
              });
            });
          });

          ws.on("close", () => {
            cleanupClient(client);
          });

          ws.on("error", (err: Error) => {
            logger.error("[WS] 客户端连接异常", err.message);
            cleanupClient(client);
          });
        });
      })
      .catch((err) => {
        pendingUpgrades = Math.max(0, pendingUpgrades - 1);
        logger.error("[WS] 握手认证异常:", err);
        rejectUpgrade(socket, 500, "Internal Server Error");
      });
  };

  httpServer.on("upgrade", onUpgrade);

  // 订阅 Redis Pub/Sub 房间控制事件，同步 HTTP API 的退房/关房操作到 WS 进程
  const subscriber = createRedisSubscriber();
  if (subscriber) {
    subscriber.on("error", (err) => {
      logger.warn("[WS] Redis Pub/Sub 订阅连接异常:", err.message);
    });
    subscriber.on("message", (channel, rawMessage) => {
      if (channel !== WATCH_ROOM_EVENTS_CHANNEL) return;
      try {
        const event = JSON.parse(rawMessage) as WatchRoomControlEvent;
        if (event.type === "room_closed" && typeof event.roomId === "string") {
          evictRoom(event.roomId, "Room is closed");
        } else if (
          event.type === "member_left" &&
          typeof event.roomId === "string" &&
          typeof event.userId === "number"
        ) {
          evictMember(event.roomId, event.userId, "您已离开房间");
        }
      } catch (err) {
        logger.warn("[WS] 解析房间控制事件失败:", err);
      }
    });
    void subscriber.subscribe(WATCH_ROOM_EVENTS_CHANNEL).catch((err) => {
      logger.warn("[WS] 订阅房间控制频道失败:", err);
    });
  }

  // 全连接心跳巡检（覆盖未入房及已 LEAVE 连接）与长连接令牌有效性定期检测
  const heartbeatInterval = setInterval(() => {
    const now = Date.now();
    for (const client of Array.from(allClients)) {
      if (now - client.lastHeartbeat > HEARTBEAT_TIMEOUT_MS) {
        logger.info(
          `[WS] 心跳超时，强制断开用户 ${client.userId} (房间 ${client.roomId || "none"})`,
        );
        cleanupClient(client);
        client.ws.terminate();
        continue;
      }

      if (client.tokenExp * 1000 <= now) {
        logger.info(`[WS] 令牌已过期，断开用户 ${client.userId}`);
        cleanupClient(client);
        if (client.ws.readyState === 1) {
          client.ws.close(4001, "登录已过期");
        } else {
          client.ws.terminate();
        }
        continue;
      }

      // 发送原生 WebSocket ping 帧，促使半开 TCP 连接尽快暴露并在下次巡检被 terminate 回收
      if (client.ws.readyState === 1) {
        try {
          client.ws.ping();
        } catch {
          cleanupClient(client);
          client.ws.terminate();
          continue;
        }
      }

      if (now - client.lastAuthCheck >= AUTH_RECHECK_INTERVAL_MS) {
        client.lastAuthCheck = now;
        void verifyToken(client.token)
          .then((payload) => {
            if (!payload || payload.userId !== client.userId) {
              logger.info(`[WS] 令牌已撤销，断开用户 ${client.userId}`);
              cleanupClient(client);
              if (client.ws.readyState === 1) {
                client.ws.close(4001, "会话已失效");
              } else {
                client.ws.terminate();
              }
            }
          })
          .catch((err) => {
            logger.warn("[WS] 定期令牌复核异常:", err);
          });
      }
    }
  }, HEARTBEAT_CHECK_INTERVAL_MS);
  heartbeatInterval.unref?.();

  // 清理函数 - 在服务器关闭时调用
  wss.on("close", () => {
    httpServer.off("upgrade", onUpgrade);
    clearInterval(heartbeatInterval);
    for (const client of Array.from(allClients)) {
      cleanupClient(client, false);
      client.ws.terminate();
    }
    if (subscriber) {
      void subscriber.quit().catch(() => {});
    }
  });

  return wss;
}

