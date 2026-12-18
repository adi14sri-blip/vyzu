import { ConversationKind, MessageKind, Prisma } from "@prisma/client";
import { config } from "./config";
import { prisma } from "./db";
import { updateEnvFile } from "./env-file";
import { HttpError } from "./errors";
import {
  conversationRoom,
  ensureInboxUser,
  fetchInboxConversationDto,
  inboxMessageInclude,
  resolveInboxOwner,
  rocketChatOrigin,
  rocketChatShadowUsername,
  toInboxMessageDto,
  userRoom,
  type InboxMessageDto
} from "./inbox.service";
import { emitToRoom } from "./realtime-bus";

/**
 * Rocket.Chat connector.
 *
 * Auth: personal access token (X-Auth-Token + X-User-Id) or username/password
 * via POST /api/v1/login. The background sync reads the user's rooms
 * (GET /api/v1/rooms.get) and the newest messages of each room, stores them as
 * deterministic Vyzu conversations/messages and broadcasts them over Socket.IO.
 * Sending uses POST /api/v1/chat.postMessage.
 */

const RC_FETCH_TIMEOUT_MS = 15_000;
const MAX_ROOMS_PER_SYNC = 30;
const MESSAGES_PER_ROOM = 40;

type CredentialMode = "token" | "password";

interface RocketChatSession {
  authToken: string;
  userId: string;
  username: string | null;
  via: CredentialMode;
}

interface RcRoom {
  _id?: unknown;
  t?: unknown;
  name?: unknown;
  fname?: unknown;
  uids?: unknown;
  usernames?: unknown;
  lm?: unknown;
  ts?: unknown;
}

interface RcMessage {
  _id?: unknown;
  rid?: unknown;
  msg?: unknown;
  ts?: unknown;
  t?: unknown;
  u?: { _id?: unknown; username?: unknown; name?: unknown };
  attachments?: Array<{ title?: unknown; title_link?: unknown; image_url?: unknown; audio_url?: unknown; video_url?: unknown }>;
}

interface RocketChatSyncResult {
  ok: boolean;
  rooms: number;
  newMessages: number;
  newConversations: number;
  error?: string;
}

class RocketChatHttpError extends Error {
  readonly httpStatus: number | undefined;
  constructor(message: string, httpStatus: number | undefined) {
    super(message);
    this.name = "RocketChatHttpError";
    this.httpStatus = httpStatus;
  }
}

let session: RocketChatSession | null = null;
let connectionState: "idle" | "connecting" | "connected" | "error" = "idle";
let lastSyncAt = 0;
let lastError: string | null = null;
let syncedRoomCount = 0;
let syncedMessageCount = 0;
let syncInFlight: Promise<RocketChatSyncResult> | null = null;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

function timestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : Date.now();
}

function timestampDate(value: unknown): Date {
  return new Date(timestampMs(value));
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function credentialMode(): CredentialMode | null {
  if (config.ROCKETCHAT_AUTH_TOKEN && config.ROCKETCHAT_USER_ID) return "token";
  if (config.ROCKETCHAT_USER && config.ROCKETCHAT_PASSWORD) return "password";
  return null;
}

export function rocketChatConfigured(): boolean {
  return Boolean(rocketChatOrigin() && credentialMode());
}

export function rocketChatStatus() {
  const origin = rocketChatOrigin();
  const mode = credentialMode();
  const enabled = Boolean(origin && mode);
  const status = !origin
    ? "disabled"
    : !mode
      ? "misconfigured"
      : syncInFlight
        ? "syncing"
        : connectionState === "idle"
          ? "connecting"
          : connectionState;
  return {
    id: "rocketchat" as const,
    label: "Rocket.Chat",
    enabled,
    configured: enabled,
    status,
    url: origin,
    authMethod: mode === "token" ? "personal-access-token" : mode === "password" ? "password" : null,
    lastSyncAt: lastSyncAt ? new Date(lastSyncAt).toISOString() : null,
    lastError,
    rooms: syncedRoomCount,
    messages: syncedMessageCount,
    syncIntervalMs: config.ROCKETCHAT_SYNC_INTERVAL_MS
  };
}

function extractError(payload: unknown, fallback: string): string {
  const body = asRecord(payload);
  const direct = readText(body.error) || readText(body.message);
  if (direct) return direct;
  const errors = Array.isArray(body.errors) ? body.errors : [];
  const first = asRecord(errors[0]);
  return readText(first.message) || readText(first.error) || fallback;
}

async function rawRocketChatFetch(
  auth: { authToken: string; userId: string } | null,
  path: string,
  options: { method?: string; body?: unknown; query?: Record<string, string | undefined> } = {}
): Promise<unknown> {
  const origin = rocketChatOrigin();
  if (!origin) throw new HttpError(503, "Rocket.Chat is not configured. Set ROCKETCHAT_URL in the API environment.");
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== "") search.set(key, value);
  }
  const url = `${origin}/api/v1${path}${search.size ? `?${search.toString()}` : ""}`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (auth) {
    headers["X-Auth-Token"] = auth.authToken;
    headers["X-User-Id"] = auth.userId;
  }
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? "GET",
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(RC_FETCH_TIMEOUT_MS)
    });
  } catch (error) {
    throw new HttpError(502, `Rocket.Chat is unreachable: ${errorMessage(error)}`);
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new RocketChatHttpError(extractError(payload, `Rocket.Chat responded with ${response.status}`), response.status);
  }
  const body = asRecord(payload);
  if (body.success === false) {
    throw new RocketChatHttpError(extractError(payload, "Rocket.Chat rejected the request"), response.status);
  }
  return payload;
}

async function passwordLogin(): Promise<RocketChatSession> {
  if (!config.ROCKETCHAT_USER || !config.ROCKETCHAT_PASSWORD) {
    throw new HttpError(503, "Rocket.Chat password login is not configured.");
  }
  let payload: unknown;
  try {
    payload = await rawRocketChatFetch(null, "/login", {
      method: "POST",
      body: { user: config.ROCKETCHAT_USER, password: config.ROCKETCHAT_PASSWORD }
    });
  } catch (error) {
    if (error instanceof RocketChatHttpError) {
      throw new HttpError(502, `Rocket.Chat login failed: ${error.message}`);
    }
    throw error;
  }
  const data = asRecord(asRecord(payload).data);
  const me = asRecord(data.me);
  const authToken = readText(data.authToken);
  const userId = readText(data.userId) || readText(me._id);
  if (!authToken || !userId) {
    throw new HttpError(502, "Rocket.Chat login failed: the response did not include authToken/userId.");
  }
  return { authToken, userId, username: readText(me.username) || config.ROCKETCHAT_USER || null, via: "password" };
}

async function getSession(): Promise<RocketChatSession> {
  if (session) return session;
  const mode = credentialMode();
  if (!rocketChatOrigin() || !mode) {
    throw new HttpError(503, "Rocket.Chat is not configured. Set ROCKETCHAT_URL plus ROCKETCHAT_AUTH_TOKEN/ROCKETCHAT_USER_ID or ROCKETCHAT_USER/ROCKETCHAT_PASSWORD.");
  }
  if (mode === "password") {
    session = await passwordLogin();
    return session;
  }
  const tokenSession: RocketChatSession = {
    authToken: config.ROCKETCHAT_AUTH_TOKEN ?? "",
    userId: config.ROCKETCHAT_USER_ID ?? "",
    username: null,
    via: "token"
  };
  try {
    const mePayload = asRecord(await rawRocketChatFetch(tokenSession, "/me"));
    const me = asRecord(mePayload.data !== undefined ? mePayload.data : mePayload);
    tokenSession.username = readText(me.username) || null;
  } catch (error) {
    if (error instanceof RocketChatHttpError && (error.httpStatus === 401 || error.httpStatus === 403)) {
      throw new HttpError(502, "Rocket.Chat rejected the configured personal access token. Check ROCKETCHAT_AUTH_TOKEN and ROCKETCHAT_USER_ID.");
    }
    // Transient errors (/me is only used to resolve our username) are ignored here;
    // the actual sync request below reports connectivity problems.
  }
  session = tokenSession;
  return session;
}

async function rocketChatRequest<T = unknown>(
  path: string,
  options: { method?: string; body?: unknown; query?: Record<string, string | undefined> } = {}
): Promise<T> {
  let current = await getSession();
  try {
    return await rawRocketChatFetch(current, path, options) as T;
  } catch (error) {
    if (error instanceof RocketChatHttpError && error.httpStatus === 401) {
      if (current.via === "password") {
        session = null;
        current = await getSession();
        return await rawRocketChatFetch(current, path, options) as T;
      }
      session = null;
      throw new HttpError(502, "Rocket.Chat rejected the configured personal access token. Check ROCKETCHAT_AUTH_TOKEN and ROCKETCHAT_USER_ID.");
    }
    throw error;
  }
}

async function resolveDmPeer(room: RcRoom, current: RocketChatSession): Promise<{ username: string; displayName: string } | null> {
  const usernames = Array.isArray(room.usernames) ? room.usernames.map(readText).filter(Boolean) : [];
  if (current.username) {
    const peer = usernames.find((username) => username.toLowerCase() !== current.username?.toLowerCase());
    if (peer) return { username: peer, displayName: peer };
  }
  const uids = Array.isArray(room.uids) ? room.uids.map(readText).filter(Boolean) : [];
  const otherUid = uids.find((uid) => uid !== current.userId);
  if (!otherUid) return null;
  try {
    const info = await rocketChatRequest<{ user?: { username?: unknown; name?: unknown } }>("/users.info", { query: { userId: otherUid } });
    const user = asRecord(info?.user);
    const username = readText(user.username);
    if (username) return { username, displayName: readText(user.name) || username };
  } catch (error) {
    console.error("Rocket.Chat users.info failed while resolving a DM peer:", errorMessage(error));
  }
  return { username: `user_${otherUid}`, displayName: "Rocket.Chat user" };
}

function formatRocketChatBody(message: RcMessage): string {
  const raw = readText(message.msg).replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)");
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  const lines = attachments.map((attachment) => {
    const title = readText(attachment.title);
    const link = readText(attachment.title_link) || readText(attachment.image_url) || readText(attachment.video_url) || readText(attachment.audio_url);
    if (!title && !link) return "";
    return `📎 ${title || "Attachment"}${link ? ` ${link}` : ""}`;
  }).filter(Boolean);
  return [raw, ...(raw ? [] : lines)].filter(Boolean).join("\n").slice(0, 10_000);
}

async function syncRocketChatRoom(
  room: RcRoom,
  owner: { id: string; username: string },
  current: RocketChatSession
): Promise<{ newMessages: number; newConversations: number }> {
  const roomId = readText(room._id);
  const type = readText(room.t);
  if (!roomId || !["d", "c", "p"].includes(type)) return { newMessages: 0, newConversations: 0 };

  const conversationId = `rc_${roomId}`;
  const kind = type === "d" ? ConversationKind.DIRECT : ConversationKind.GROUP;
  let title: string | null = null;
  const extraMembers: Array<{ id: string }> = [];

  if (type === "d") {
    const peer = await resolveDmPeer(room, current);
    if (peer) {
      const shadow = await ensureInboxUser({
        username: rocketChatShadowUsername(peer.username),
        displayName: peer.displayName
      });
      extraMembers.push({ id: shadow.id });
    }
  } else {
    title = readText(room.fname) || readText(room.name) || null;
  }

  const existing = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, title: true } });
  let created = false;
  if (!existing) {
    try {
      await prisma.conversation.create({
        data: {
          id: conversationId,
          kind,
          title,
          createdById: owner.id,
          members: { create: [{ userId: owner.id }, ...extraMembers.map((member) => ({ userId: member.id }))] }
        }
      });
      created = true;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  } else if (existing.title !== title) {
    await prisma.conversation.update({ where: { id: conversationId }, data: { title } });
  }

  for (const userId of [owner.id, ...extraMembers.map((member) => member.id)]) {
    await prisma.conversationMember.upsert({
      where: { conversationId_userId: { conversationId, userId } },
      update: {},
      create: { conversationId, userId }
    });
  }

  if (created) {
    const dto = await fetchInboxConversationDto(conversationId, owner.id);
    if (dto) emitToRoom(userRoom(owner.id), "conversation:new", dto);
  }

  const endpoint = type === "d" ? "im.messages" : type === "c" ? "channels.messages" : "groups.messages";
  let rawMessages: RcMessage[] = [];
  try {
    const payload = await rocketChatRequest<{ messages?: RcMessage[] }>(`/${endpoint}`, {
      query: { roomId, count: String(MESSAGES_PER_ROOM), sort: JSON.stringify({ ts: -1 }) }
    });
    rawMessages = Array.isArray(payload?.messages) ? payload.messages : [];
  } catch (error) {
    if (error instanceof RocketChatHttpError && (error.httpStatus === 403 || error.httpStatus === 404)) {
      return { newMessages: 0, newConversations: created ? 1 : 0 };
    }
    throw error;
  }

  rawMessages = rawMessages.slice().sort((left, right) => timestampMs(left.ts) - timestampMs(right.ts));
  const records: Prisma.MessageCreateManyInput[] = [];
  const senderUserIds = new Set<string>();

  for (const message of rawMessages) {
    const rcMessageId = readText(message._id);
    if (!rcMessageId) continue;
    if (readText(message.t)) continue; // system message (user joined, room renamed, …)
    const body = formatRocketChatBody(message);
    if (!body) continue;

    let senderId = owner.id;
    const sender = message.u;
    const senderRcId = readText(sender?._id);
    if (sender && senderRcId && senderRcId !== current.userId) {
      const rcUsername = readText(sender.username) || `user_${senderRcId}`;
      const shadow = await ensureInboxUser({
        username: rocketChatShadowUsername(rcUsername),
        displayName: readText(sender.name) || rcUsername
      });
      senderId = shadow.id;
      senderUserIds.add(shadow.id);
    }
    records.push({
      id: `rcm_${rcMessageId}`,
      conversationId,
      senderId,
      kind: MessageKind.TEXT,
      body,
      createdAt: timestampDate(message.ts)
    });
  }

  let newMessages = 0;
  if (records.length) {
    const ids = records.map((record) => String(record.id));
    const existingRows = await prisma.message.findMany({ where: { id: { in: ids } }, select: { id: true } });
    const existingIds = new Set(existingRows.map((row) => row.id));
    if (records.some((record) => !existingIds.has(String(record.id)))) {
      await prisma.message.createMany({ data: records, skipDuplicates: true });
      for (const userId of senderUserIds) {
        if (userId === owner.id) continue;
        await prisma.conversationMember.upsert({
          where: { conversationId_userId: { conversationId, userId } },
          update: {},
          create: { conversationId, userId }
        }).catch(() => undefined);
      }
      const newIds = ids.filter((id) => !existingIds.has(id));
      const newRows = await prisma.message.findMany({
        where: { id: { in: newIds } },
        include: inboxMessageInclude,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }]
      });
      newMessages = newRows.length;
      const latest = newRows[newRows.length - 1];
      if (latest) {
        await prisma.conversation.update({ where: { id: conversationId }, data: { updatedAt: latest.createdAt } }).catch(() => undefined);
      }
      for (const row of newRows) {
        emitToRoom(conversationRoom(conversationId), "message:new", toInboxMessageDto(row));
      }
    }
  }

  return { newMessages, newConversations: created ? 1 : 0 };
}

async function runRocketChatSync(): Promise<RocketChatSyncResult> {
  const owner = await resolveInboxOwner();
  if (!owner) {
    lastError = "No Vyzu user exists yet to own the Rocket.Chat connection.";
    return { ok: false, rooms: 0, newMessages: 0, newConversations: 0, error: lastError };
  }
  if (connectionState !== "connected") connectionState = "connecting";
  try {
    const current = await getSession();
    const roomsPayload = await rocketChatRequest<{ update?: RcRoom[] }>("/rooms.get");
    const rooms = (Array.isArray(roomsPayload?.update) ? roomsPayload.update : [])
      .filter((room) => room && typeof room._id === "string" && ["d", "c", "p"].includes(readText(room.t)))
      .sort((left, right) => Math.max(timestampMs(right.lm), timestampMs(right.ts)) - Math.max(timestampMs(left.lm), timestampMs(left.ts)))
      .slice(0, MAX_ROOMS_PER_SYNC);

    let newMessages = 0;
    let newConversations = 0;
    let syncedRooms = 0;
    for (const room of rooms) {
      try {
        const result = await syncRocketChatRoom(room, owner, current);
        syncedRooms += 1;
        newMessages += result.newMessages;
        newConversations += result.newConversations;
      } catch (error) {
        console.error(`Rocket.Chat room ${readText(room._id)} sync failed:`, errorMessage(error));
      }
    }
    syncedRoomCount = syncedRooms;
    syncedMessageCount = await prisma.message.count({ where: { id: { startsWith: "rcm_" }, deletedAt: null } });
    lastSyncAt = Date.now();
    lastError = null;
    connectionState = "connected";
    return { ok: true, rooms: syncedRooms, newMessages, newConversations };
  } catch (error) {
    lastError = errorMessage(error);
    connectionState = "error";
    console.error("Rocket.Chat sync failed:", lastError);
    return { ok: false, rooms: 0, newMessages: 0, newConversations: 0, error: lastError };
  }
}

export async function syncRocketChat(options: { force?: boolean } = {}): Promise<RocketChatSyncResult> {
  if (!rocketChatConfigured()) {
    return { ok: false, rooms: 0, newMessages: 0, newConversations: 0, error: "Rocket.Chat is not configured" };
  }
  if (!options.force && lastSyncAt && Date.now() - lastSyncAt < config.ROCKETCHAT_SYNC_INTERVAL_MS - 500) {
    return { ok: true, rooms: syncedRoomCount, newMessages: 0, newConversations: 0 };
  }
  if (syncInFlight) return syncInFlight;
  syncInFlight = runRocketChatSync().finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

export function resetRocketChatRuntime() {
  session = null;
  connectionState = "idle";
  lastSyncAt = 0;
  lastError = null;
}

export interface RocketChatVerification {
  ok: boolean;
  url: string | null;
  authMethod: "token" | "password" | null;
  username: string | null;
  userId: string | null;
  rooms: number | null;
  error: string | null;
}

/** Actively authenticates against Rocket.Chat and reads the room list. */
export async function verifyRocketChatConnection(): Promise<RocketChatVerification> {
  const origin = rocketChatOrigin();
  const mode = credentialMode();
  const base = { url: origin, authMethod: mode, username: null, userId: null, rooms: null };
  if (!origin) {
    return { ...base, ok: false, error: "Set ROCKETCHAT_URL to your workspace URL (e.g. https://chat.example.com) in the API .env, then restart." };
  }
  if (!mode) {
    return { ...base, ok: false, error: "Add ROCKETCHAT_USER + ROCKETCHAT_PASSWORD, or ROCKETCHAT_AUTH_TOKEN + ROCKETCHAT_USER_ID, to the API .env." };
  }
  session = null; // force a fresh authentication
  try {
    const current = await getSession();
    const roomsPayload = await rocketChatRequest<{ update?: RcRoom[] }>("/rooms.get");
    const rooms = Array.isArray(roomsPayload?.update) ? roomsPayload.update.length : 0;
    connectionState = "connected";
    lastError = null;
    return { ok: true, url: origin, authMethod: mode, username: current.username, userId: current.userId, rooms, error: null };
  } catch (error) {
    const message = errorMessage(error);
    session = null;
    connectionState = "error";
    lastError = message;
    return { ...base, ok: false, error: message };
  }
}

/**
 * Verifies a Rocket.Chat personal access token and, unless persist is false,
 * writes it to the root `.env` and switches the running connector to token auth.
 */
export async function applyRocketChatCredentials(input: { authToken: string; userId: string; persist?: boolean }) {
  const origin = rocketChatOrigin();
  if (!origin) throw new HttpError(400, "Set ROCKETCHAT_URL in the API .env before activating a token.");
  const authToken = input.authToken.trim();
  const userId = input.userId.trim();
  if (!authToken || !userId) throw new HttpError(400, "Both authToken and userId are required.");
  let username: string | null = null;
  try {
    const payload = asRecord(await rawRocketChatFetch({ authToken, userId }, "/me"));
    const me = asRecord(payload.data !== undefined ? payload.data : payload);
    username = readText(me.username) || null;
  } catch (error) {
    const message = error instanceof HttpError ? error.message : errorMessage(error);
    throw new HttpError(400, `Rocket.Chat rejected these credentials: ${message}`);
  }
  const persist = input.persist !== false;
  let envPath: string | null = null;
  if (persist) {
    try {
      envPath = await updateEnvFile({ ROCKETCHAT_AUTH_TOKEN: authToken, ROCKETCHAT_USER_ID: userId });
    } catch (error) {
      throw new HttpError(500, `The token is valid, but the .env file could not be updated: ${errorMessage(error)}`);
    }
  }
  config.ROCKETCHAT_AUTH_TOKEN = authToken;
  config.ROCKETCHAT_USER_ID = userId;
  session = null;
  connectionState = "idle";
  lastError = null;
  return {
    ok: true as const,
    username,
    userId,
    authMethod: "personal-access-token" as const,
    persisted: persist,
    envPath,
    restartRequired: false
  };
}

export async function sendRocketChatMessage(
  conversationId: string,
  body: string,
  owner: { id: string; username: string }
): Promise<InboxMessageDto> {
  if (!rocketChatConfigured()) {
    throw new HttpError(503, "Rocket.Chat is not connected. Add ROCKETCHAT_URL and credentials to the API environment and restart the API.");
  }
  const roomId = conversationId.startsWith("rc_") ? conversationId.slice(3) : "";
  if (!roomId) throw new HttpError(400, "Invalid Rocket.Chat conversation");
  let sent: RcMessage | undefined;
  try {
    const payload = await rocketChatRequest<{ message?: RcMessage }>("/chat.postMessage", {
      method: "POST",
      body: { roomId, text: body }
    });
    sent = payload?.message;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `Rocket.Chat could not send the message: ${errorMessage(error)}`);
  }
  const rcMessageId = readText(sent?._id);
  if (!sent || !rcMessageId) throw new HttpError(502, "Rocket.Chat did not return the sent message.");
  const id = `rcm_${rcMessageId}`;
  const createdAt = timestampDate(sent.ts);
  await prisma.message.upsert({
    where: { id },
    update: {},
    create: { id, conversationId, senderId: owner.id, kind: MessageKind.TEXT, body, createdAt }
  });
  await prisma.conversation.update({ where: { id: conversationId }, data: { updatedAt: createdAt } }).catch(() => undefined);
  const row = await prisma.message.findUniqueOrThrow({ where: { id }, include: inboxMessageInclude });
  const dto = toInboxMessageDto(row);
  emitToRoom(conversationRoom(conversationId), "message:new", dto);
  return dto;
}

/**
 * Generates a Rocket.Chat personal access token with the configured
 * ROCKETCHAT_USER / ROCKETCHAT_PASSWORD credentials so it can be stored as
 * ROCKETCHAT_AUTH_TOKEN (paired with the returned userId as ROCKETCHAT_USER_ID).
 */
export async function generateRocketChatPersonalToken(input: { tokenName: string; twoFactorCode?: string; persist?: boolean }) {
  const origin = rocketChatOrigin();
  if (!origin) throw new HttpError(400, "Set ROCKETCHAT_URL before generating a personal access token.");
  if (!config.ROCKETCHAT_USER || !config.ROCKETCHAT_PASSWORD) {
    throw new HttpError(400, "ROCKETCHAT_USER and ROCKETCHAT_PASSWORD are required to generate a personal access token.");
  }
  const login = await passwordLogin();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Auth-Token": login.authToken,
    "X-User-Id": login.userId
  };
  if (input.twoFactorCode?.trim()) headers["x-2fa-code"] = input.twoFactorCode.trim();
  let response: Response;
  try {
    response = await fetch(`${origin}/api/v1/users.generatePersonalAccessToken`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tokenName: input.tokenName, bypassTwoFactor: false }),
      signal: AbortSignal.timeout(RC_FETCH_TIMEOUT_MS)
    });
  } catch (error) {
    throw new HttpError(502, `Rocket.Chat is unreachable: ${errorMessage(error)}`);
  }
  const payload: unknown = await response.json().catch(() => null);
  const record = asRecord(payload);
  const token = readText(record.token);
  if (!response.ok || record.success === false || !token) {
    const detail = extractError(payload, `Rocket.Chat responded with ${response.status}`);
    throw new HttpError(400, `Could not generate the personal access token: ${detail}. If two-factor authentication is enabled, send the current code as twoFactorCode.`);
  }
  const applied = input.persist === false
    ? null
    : await applyRocketChatCredentials({ authToken: token, userId: login.userId, persist: true });
  return {
    token,
    userId: login.userId,
    username: login.username,
    tokenName: input.tokenName,
    env: { ROCKETCHAT_AUTH_TOKEN: token, ROCKETCHAT_USER_ID: login.userId },
    persisted: Boolean(applied),
    envPath: applied?.envPath ?? null,
    restartRequired: false
  };
}
