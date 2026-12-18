import logger from "@/lib/logger";
/**
 * 一起看 WebSocket 服务端
 * 技术方案：
 * - 基于 `ws` 库在 Next.js 自定义服务端中挂载
 * - 使用 URL path `/ws/watch-room` 与 HTTP 共用端口
 * - 消息协议：JSON { type, payload }
 * - 支持心跳检测，自动清理断连客户端
 */

import type { IncomingMessage } from "http";
import type { WebSocket as WsWebSocket, WebSocketServer } from "ws";
import { verifyToken } from "@/lib/auth/jwt";
import { prisma } from "@/lib/db";
import {
  WATCH_ROOM_EVENTS_CHANNEL,
  WatchRoomService,
  type WatchRoomControlEvent,
} from "@/services/watch-room.service";
import { createRedisSubscriber } from "@/lib/cache";
import { maskEmail } from "@/lib/utils";
import { parsePositiveIntId } from "@/lib/validation";
import { AppError } from "@/lib/errors";
import { WS_MSG } from "./ws-protocol";

interface WsMessage {
  type: string;
  payload: Record<string, unknown>;
}

interface RoomClient {
  ws: WsWebSocket;
  userId: number;
  email: string;
  token: string;
  tokenExp: number;
  lastAuthCheck: number;
  roomId: string;
  isHost: boolean;
  lastHeartbeat: number;
}

// ── 房间管理 ──────────────────────────────────────
const rooms = new Map<string, Map<number, RoomClient>>();
const allClients = new Set<RoomClient>();

/** 心跳超时阈值（毫秒） */
const HEARTBEAT_TIMEOUT_MS = 30000;

/** 心跳检测间隔（毫秒） */
const HEARTBEAT_CHECK_INTERVAL_MS = 15000;

/** 长连接令牌撤销复核间隔（毫秒） */
const AUTH_RECHECK_INTERVAL_MS = 60000;

const ALLOWED_SYNC_ACTIONS = new Set([
  "play",
  "pause",
  "seek",
  "episode_change",
]);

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
  message: WsMessage,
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
function sendToClient(client: RoomClient, message: WsMessage) {
  if (client.ws.readyState === 1) {
    client.ws.send(JSON.stringify(message));
  }
}

/** 移除客户端、重置状态并通知房间 */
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

  removeClient(client);
  sendToClient(client, {
    type: WS_MSG.ERROR,
    payload: { message: reason },
  });
  if (client.ws.readyState === 1) {
    client.ws.close(4004, reason);
  }
}

/** 校验客户端连接所持令牌是否仍有效 */
async function ensureClientTokenValid(client: RoomClient): Promise<boolean> {
  const now = Date.now();
  if (client.tokenExp * 1000 <= now) {
    removeClient(client);
    allClients.delete(client);
    if (client.ws.readyState === 1) {
      client.ws.close(4001, "登录已过期，请重新连接");
    }
    return false;
  }

  const payload = await verifyToken(client.token);
  client.lastAuthCheck = now;
  if (!payload || payload.userId !== client.userId) {
    removeClient(client);
    allClients.delete(client);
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
  payload: Record<string, unknown>,
): Promise<void> {
  if (!(await ensureClientTokenValid(client))) {
    return;
  }

  const roomId = String(payload.roomId || "").trim();

  if (!roomId) {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "缺少 roomId" },
    });
    return;
  }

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

  // 切换房间前必须先退出旧房间，防止跨房间持续窃听
  const isSameRoom = client.roomId === roomId;
  if (client.roomId && !isSameRoom) {
    removeClient(client);
  }

  const room = getOrCreateRoom(roomId);
  const existingSocket = room.get(client.userId);
  if (existingSocket && existingSocket !== client) {
    existingSocket.roomId = "";
    existingSocket.isHost = false;
    allClients.delete(existingSocket);
    if (existingSocket.ws.readyState === 1) {
      existingSocket.ws.close(4000, "在其他连接中加入了房间");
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
  payload: Record<string, unknown>,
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

  const action = String(payload.action || "");
  if (!ALLOWED_SYNC_ACTIONS.has(action)) {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "无效的同步指令" },
    });
    return;
  }

  const currentTime = Number(payload.currentTime);
  const safeCurrentTime =
    Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0;

  let safeEpisodeId: number | undefined;
  if (payload.episodeId !== undefined && payload.episodeId !== null && payload.episodeId !== "") {
    const parsedEp = parsePositiveIntId(
      typeof payload.episodeId === "number" || typeof payload.episodeId === "string"
        ? payload.episodeId
        : null,
    );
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
  payload: Record<string, unknown>,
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

  const text = String(payload.text || "").trim().slice(0, 200);
  if (!text) return;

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
  let msg: WsMessage;
  try {
    msg = JSON.parse(raw);
  } catch {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "无效的 JSON 消息" },
    });
    return;
  }

  if (!msg || typeof msg !== "object") {
    sendToClient(client, {
      type: WS_MSG.ERROR,
      payload: { message: "无效的消息格式" },
    });
    return;
  }

  const payload =
    msg.payload && typeof msg.payload === "object" ? msg.payload : {};

  switch (msg.type) {
    case WS_MSG.JOIN:
      await handleJoin(client, payload);
      break;
    case WS_MSG.LEAVE:
      removeClient(client);
      break;
    case WS_MSG.SYNC:
      await handleSync(client, payload);
      break;
    case WS_MSG.CHAT:
      await handleChat(client, payload);
      break;
    case WS_MSG.HEARTBEAT:
      client.lastHeartbeat = Date.now();
      sendToClient(client, { type: WS_MSG.PONG, payload: {} });
      break;
    default:
      sendToClient(client, {
        type: WS_MSG.ERROR,
        payload: { message: `未知消息类型: ${msg.type}` },
      });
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

/** 从握手 Cookie 中解析并验证真实用户身份 */
async function parseAuthFromRequest(req: IncomingMessage): Promise<{
  userId: number;
  email: string;
  token: string;
  tokenExp: number;
} | null> {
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

  const wss = new WebSocketServerClass({
    server: httpServer,
    path: "/ws/watch-room",
    maxPayload: 1024 * 1024,
  });

  logger.info("[WS] 一起看 WebSocket 服务端已启动，路径: /ws/watch-room");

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

  wss.on("connection", async (ws: WsWebSocket, req: IncomingMessage) => {
    // SECURITY: Validate Origin header to prevent CSWSH attacks (fail-closed, ignore * / null)
    const rawOrigin = req.headers.origin?.trim();
    const { getConfiguredCorsOrigins } = await import("./cors");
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

    if (rawOrigin) {
      let originAllowed = false;
      if (rawOrigin.toLowerCase() !== "null") {
        try {
          const parsedOrigin = new URL(rawOrigin);
          const reqHost = req.headers.host?.trim().toLowerCase();
          const sameHost =
            Boolean(reqHost) && parsedOrigin.host.toLowerCase() === reqHost;
          if (
            (parsedOrigin.protocol === "http:" ||
              parsedOrigin.protocol === "https:") &&
            (allowedOrigins.has(parsedOrigin.origin) || sameHost)
          ) {
            originAllowed = true;
          }
        } catch {
          originAllowed = false;
        }
      }
      if (!originAllowed) {
        ws.close(1008, "Invalid origin");
        return;
      }
    }

    const auth = await parseAuthFromRequest(req);
    if (!auth) {
      ws.close(4001, "认证失败：Token 无效或已过期");
      return;
    }

    const now = Date.now();
    const client: RoomClient = {
      ws,
      userId: auth.userId,
      email: auth.email,
      token: auth.token,
      tokenExp: auth.tokenExp,
      lastAuthCheck: now,
      roomId: "",
      isHost: false,
      lastHeartbeat: now,
    };
    allClients.add(client);

    ws.on("message", (data: Buffer | string) => {
      const raw = typeof data === "string" ? data : data.toString("utf-8");
      void handleMessage(client, raw).catch((err) => {
        console.error("[WS] 消息处理失败", err);
        sendToClient(client, {
          type: WS_MSG.ERROR,
          payload: { message: "消息处理失败" },
        });
      });
    });

    ws.on("close", () => {
      allClients.delete(client);
      if (client.roomId) {
        removeClient(client);
      }
    });

    ws.on("error", (err: Error) => {
      console.error("[WS] 客户端连接异常", err.message);
      allClients.delete(client);
      if (client.roomId) {
        removeClient(client);
      }
    });
  });

  // 心跳与长连接令牌有效性定期检测
  const heartbeatInterval = setInterval(() => {
    const now = Date.now();
    for (const client of Array.from(allClients)) {
      if (now - client.lastHeartbeat > HEARTBEAT_TIMEOUT_MS) {
        logger.info(
          `[WS] 心跳超时，断开用户 ${client.userId} (房间 ${client.roomId || "none"})`,
        );
        allClients.delete(client);
        removeClient(client);
        client.ws.close(4002, "心跳超时");
        continue;
      }

      if (client.tokenExp * 1000 <= now) {
        logger.info(`[WS] 令牌已过期，断开用户 ${client.userId}`);
        allClients.delete(client);
        removeClient(client);
        client.ws.close(4001, "登录已过期");
        continue;
      }

      if (now - client.lastAuthCheck >= AUTH_RECHECK_INTERVAL_MS) {
        client.lastAuthCheck = now;
        void verifyToken(client.token)
          .then((payload) => {
            if (!payload || payload.userId !== client.userId) {
              logger.info(`[WS] 令牌已撤销，断开用户 ${client.userId}`);
              allClients.delete(client);
              removeClient(client);
              if (client.ws.readyState === 1) {
                client.ws.close(4001, "会话已失效");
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
    clearInterval(heartbeatInterval);
    if (subscriber) {
      void subscriber.quit().catch(() => {});
    }
  });

  return wss;
}

