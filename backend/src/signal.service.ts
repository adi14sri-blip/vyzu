import { createHash } from "node:crypto";
import { ConversationKind, MessageKind, Prisma } from "@prisma/client";
import WebSocket from "ws";
import { config } from "./config";
import { prisma } from "./db";
import { HttpError } from "./errors";
import {
  conversationRoom,
  ensureInboxUser,
  fetchInboxConversationDto,
  inboxMessageInclude,
  resolveInboxOwner,
  signalShadowUsername,
  toInboxMessageDto,
  userRoom,
  type InboxMessageDto
} from "./inbox.service";
import { emitToRoom } from "./realtime-bus";

/**
 * Signal connector for signal-cli-rest-api.
 *
 * Inbound: HTTP long-poll GET /v1/receive/{number}?timeout=… (normal/native mode)
 * or the WebSocket at /v1/receive/{number} (json-rpc / json-rpc-native mode).
 * Outbound: POST /v2/send { message, number, recipients }.
 * Group names: GET /v1/groups/{number}.
 *
 * Works with both payload shapes: { account, envelope } and JSON-RPC notifications
 * whose params are { account, envelope }.
 */

const SIGNAL_TIMEOUT_MS = 15_000;
const SIGNAL_SEND_TIMEOUT_MS = 30_000;
const SIGNAL_POLL_TIMEOUT_SECONDS = 5;
const SIGNAL_GROUPS_REFRESH_MS = 5 * 60_000;

let ingestStarted = false;
let ingestRunning = false;
let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let groupsTimer: ReturnType<typeof setInterval> | null = null;
let connectionState: "idle" | "connecting" | "connected" | "error" = "idle";
let lastSyncAt = 0;
let lastError: string | null = null;
let syncedMessageCount = 0;
let signalMode: string | null = null;

class SignalModeError extends Error {}

interface ParsedSignalMessage {
  conversation: { conversationId: string; kind: ConversationKind; title: string | null };
  messageId: string;
  isMe: boolean;
  sender: { username: string; displayName: string } | null;
  body: string;
  createdAt: Date;
  expiresAt: Date | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    const text = readText(value);
    if (text) return text;
  }
  return "";
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function signalBase(): string {
  return (config.SIGNAL_API_URL ?? "").replace(/\/+$/, "");
}

function maskNumber(value: string): string {
  if (value.length <= 5) return value;
  return `${value.slice(0, 3)}${"•".repeat(Math.max(3, value.length - 6))}${value.slice(-3)}`;
}

export function signalConfigured(): boolean {
  return Boolean(signalBase() && config.SIGNAL_NUMBER);
}

export function signalStatus() {
  const base = signalBase();
  const number = config.SIGNAL_NUMBER ?? "";
  const enabled = Boolean(base && number);
  const status = !base && !number
    ? "disabled"
    : !enabled
      ? "misconfigured"
      : connectionState === "idle"
        ? "connecting"
        : connectionState;
  return {
    id: "signal" as const,
    label: "Signal",
    enabled,
    configured: enabled,
    status,
    url: base || null,
    number: number ? maskNumber(number) : null,
    mode: signalMode,
    lastSyncAt: lastSyncAt ? new Date(lastSyncAt).toISOString() : null,
    lastError,
    messages: syncedMessageCount,
    syncIntervalMs: config.SIGNAL_SYNC_INTERVAL_MS,
    listening: ingestRunning
  };
}

function base64UrlEncode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
}

export function signalDirectConversationId(identifier: string): string {
  return `sig_d_${base64UrlEncode(identifier)}`;
}

export function signalGroupConversationId(groupId: string): string {
  return `sig_g_${base64UrlEncode(groupId)}`;
}

function parseSignalConversationId(conversationId: string): { kind: "DIRECT" | "GROUP"; recipient: string } | null {
  if (conversationId.startsWith("sig_d_")) {
    const recipient = base64UrlDecode(conversationId.slice(6));
    return recipient ? { kind: "DIRECT", recipient } : null;
  }
  if (conversationId.startsWith("sig_g_")) {
    const recipient = base64UrlDecode(conversationId.slice(6));
    return recipient ? { kind: "GROUP", recipient } : null;
  }
  return null;
}

function shortHash(value: string): string {
  return createHash("sha1").update(value).digest("hex").slice(0, 10);
}

function outgoingMessageId(account: string, timestamp: number, recipient: string): string {
  const cleaned = account.replace(/[^0-9a-zA-Z]/g, "") || "me";
  return `sigm_me_${cleaned}_${timestamp}_${shortHash(recipient)}`;
}

function comparableNumber(value: string): string {
  return value.replace(/[^0-9]/g, "");
}

function attachmentSummary(attachments: unknown): string {
  const list = Array.isArray(attachments) ? attachments : [];
  return list.map((item) => {
    const attachment = asRecord(item);
    const name = firstText(attachment.filename, attachment.fileName, "Attachment");
    const contentType = readText(attachment.contentType);
    return `📎 ${name}${contentType ? ` (${contentType})` : ""}`;
  }).filter(Boolean).join("\n");
}

function extractSignalError(payload: unknown, fallback: string): string {
  const body = asRecord(payload);
  return firstText(body.error, body.message, fallback);
}

async function signalFetch(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ status: number; ok: boolean; payload: unknown }> {
  const base = signalBase();
  if (!base) throw new HttpError(503, "Signal is not configured. Set SIGNAL_API_URL and SIGNAL_NUMBER in the API environment.");
  const { timeoutMs, headers, ...rest } = init;
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      ...rest,
      headers: { Accept: "application/json", ...(rest.body ? { "Content-Type": "application/json" } : {}), ...(headers ?? {}) },
      signal: AbortSignal.timeout(timeoutMs ?? SIGNAL_TIMEOUT_MS)
    });
  } catch (error) {
    throw new HttpError(502, `signal-cli-rest-api is unreachable: ${errorMessage(error)}`);
  }
  const payload: unknown = await response.json().catch(() => null);
  return { status: response.status, ok: response.ok, payload };
}

function parseSentMessage(sent: Record<string, unknown>, envelope: Record<string, unknown>, account: string): ParsedSignalMessage | null {
  if (Object.keys(asRecord(sent.reaction)).length > 0) return null;
  const bodyText = readText(sent.message);
  const attachmentText = attachmentSummary(sent.attachments);
  const body = (bodyText || attachmentText).slice(0, 10_000);
  if (!body) return null;
  const timestamp = numberOrNull(sent.timestamp) ?? numberOrNull(envelope.timestamp) ?? Date.now();
  const groupInfo = asRecord(sent.groupInfo);
  const groupId = readText(groupInfo.groupId);
  if (groupId) {
    return {
      conversation: {
        conversationId: signalGroupConversationId(groupId),
        kind: ConversationKind.GROUP,
        title: readText(groupInfo.groupName) || "Signal group"
      },
      messageId: outgoingMessageId(account, timestamp, groupId),
      isMe: true,
      sender: null,
      body,
      createdAt: new Date(timestamp),
      expiresAt: null
    };
  }
  const destination = readText(sent.destination);
  if (!destination) return null;
  return {
    conversation: { conversationId: signalDirectConversationId(destination), kind: ConversationKind.DIRECT, title: null },
    messageId: outgoingMessageId(account, timestamp, destination),
    isMe: true,
    sender: null,
    body,
    createdAt: new Date(timestamp),
    expiresAt: null
  };
}

/** Converts a signal-cli receive event into a Vyzu message, or null when it is not a user-visible message. */
export function parseSignalEnvelope(event: unknown): ParsedSignalMessage | null {
  const eventRecord = asRecord(event);
  const envelope = asRecord(eventRecord.envelope);
  if (Object.keys(envelope).length === 0) return null;
  const account = readText(eventRecord.account);

  const syncMessage = asRecord(envelope.syncMessage);
  const sent = asRecord(syncMessage.sentMessage);
  if (Object.keys(sent).length > 0) {
    return parseSentMessage(sent, envelope, account);
  }

  const data = asRecord(envelope.dataMessage);
  if (Object.keys(data).length === 0) return null;
  if (Object.keys(asRecord(data.reaction)).length > 0) return null; // reactions are not mirrored yet
  const bodyText = readText(data.message);
  const attachmentText = attachmentSummary(data.attachments);
  const body = (bodyText || attachmentText).slice(0, 10_000);
  if (!body) return null;

  const sourceRaw = readText(envelope.source);
  const sourceNumber = readText(envelope.sourceNumber) || (sourceRaw.startsWith("+") ? sourceRaw : "");
  const sourceUuid = readText(envelope.sourceUuid) || (sourceRaw && !sourceRaw.startsWith("+") ? sourceRaw : "");
  const identifier = sourceNumber || sourceUuid;
  if (!identifier) return null;

  const timestamp = numberOrNull(data.timestamp) ?? numberOrNull(envelope.timestamp) ?? Date.now();
  const expiresInSeconds = numberOrNull(data.expiresInSeconds);
  const expiresAt = expiresInSeconds !== null && expiresInSeconds > 0 ? new Date(timestamp + expiresInSeconds * 1000) : null;
  const isMe = Boolean(account && sourceNumber && comparableNumber(account) === comparableNumber(sourceNumber));
  const senderUsername = signalShadowUsername(identifier);
  const sourceName = readText(envelope.sourceName);
  const senderDisplayName = sourceName || (sourceNumber || identifier);
  const groupInfo = asRecord(data.groupInfo);
  const groupId = readText(groupInfo.groupId);
  const sender = isMe ? null : { username: senderUsername, displayName: senderDisplayName };

  if (groupId) {
    return {
      conversation: {
        conversationId: signalGroupConversationId(groupId),
        kind: ConversationKind.GROUP,
        title: readText(groupInfo.groupName) || "Signal group"
      },
      messageId: isMe ? outgoingMessageId(account, timestamp, groupId) : `sigm_${senderUsername.slice(4)}_${timestamp}`,
      isMe,
      sender,
      body,
      createdAt: new Date(timestamp),
      expiresAt
    };
  }
  return {
    conversation: { conversationId: signalDirectConversationId(identifier), kind: ConversationKind.DIRECT, title: null },
    messageId: isMe
      ? outgoingMessageId(account, timestamp, identifier)
      : `sigm_${senderUsername.slice(4)}_${timestamp}`,
    isMe,
    sender,
    body,
    createdAt: new Date(timestamp),
    expiresAt
  };
}

async function persistSignalMessage(parsed: ParsedSignalMessage, owner: { id: string; username: string }): Promise<InboxMessageDto | null> {
  const { conversation } = parsed;
  const conversationId = conversation.conversationId;
  const existingConversation = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, title: true } });
  let created = false;
  if (!existingConversation) {
    try {
      await prisma.conversation.create({
        data: {
          id: conversationId,
          kind: conversation.kind,
          title: conversation.title,
          createdById: owner.id,
          members: { create: [{ userId: owner.id }] }
        }
      });
      created = true;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  } else if (conversation.kind === ConversationKind.GROUP && conversation.title && existingConversation.title !== conversation.title) {
    await prisma.conversation.update({ where: { id: conversationId }, data: { title: conversation.title } }).catch(() => undefined);
  }

  await prisma.conversationMember.upsert({
    where: { conversationId_userId: { conversationId, userId: owner.id } },
    update: {},
    create: { conversationId, userId: owner.id }
  });

  let senderId = owner.id;
  if (!parsed.isMe && parsed.sender) {
    const shadow = await ensureInboxUser({ username: parsed.sender.username, displayName: parsed.sender.displayName });
    senderId = shadow.id;
    await prisma.conversationMember.upsert({
      where: { conversationId_userId: { conversationId, userId: shadow.id } },
      update: {},
      create: { conversationId, userId: shadow.id }
    }).catch(() => undefined);
  }

  if (created) {
    const dto = await fetchInboxConversationDto(conversationId, owner.id);
    if (dto) emitToRoom(userRoom(owner.id), "conversation:new", dto);
  }

  const existingMessage = await prisma.message.findUnique({ where: { id: parsed.messageId }, select: { id: true } });
  if (existingMessage) return null;

  try {
    await prisma.message.create({
      data: {
        id: parsed.messageId,
        conversationId,
        senderId,
        kind: MessageKind.TEXT,
        body: parsed.body,
        createdAt: parsed.createdAt,
        expiresAt: parsed.expiresAt
      }
    });
  } catch (error) {
    if (isUniqueViolation(error)) return null;
    throw error;
  }

  const row = await prisma.message.findUniqueOrThrow({ where: { id: parsed.messageId }, include: inboxMessageInclude });
  await prisma.conversation.update({ where: { id: conversationId }, data: { updatedAt: row.createdAt } }).catch(() => undefined);
  const dto = toInboxMessageDto(row);
  emitToRoom(conversationRoom(conversationId), "message:new", dto);
  return dto;
}

async function handleSignalEvents(events: unknown[]): Promise<number> {
  if (events.length === 0) return 0;
  const owner = await resolveInboxOwner();
  if (!owner) return 0;
  let created = 0;
  for (const event of events) {
    try {
      const parsed = parseSignalEnvelope(event);
      if (!parsed) continue;
      const dto = await persistSignalMessage(parsed, owner);
      if (dto) created += 1;
    } catch (error) {
      console.error("Signal message processing failed:", errorMessage(error));
    }
  }
  if (created > 0) {
    syncedMessageCount = await prisma.message.count({ where: { id: { startsWith: "sigm_" }, deletedAt: null } });
  }
  return created;
}

export async function refreshSignalGroups(): Promise<void> {
  if (!signalConfigured()) return;
  try {
    const result = await signalFetch(`/v1/groups/${encodeURIComponent(config.SIGNAL_NUMBER ?? "")}`, { timeoutMs: SIGNAL_TIMEOUT_MS });
    if (!result.ok || !Array.isArray(result.payload)) return;
    const owner = await resolveInboxOwner();
    if (!owner) return;
    for (const item of result.payload) {
      const group = asRecord(item);
      const groupId = firstText(group.id, group.internal_id);
      const name = readText(group.name);
      if (!groupId || !name) continue;
      const conversationId = signalGroupConversationId(groupId);
      const existing = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, title: true } });
      if (!existing || existing.title === name) continue;
      await prisma.conversation.update({ where: { id: conversationId }, data: { title: name } }).catch(() => undefined);
      const dto = await fetchInboxConversationDto(conversationId, owner.id);
      if (dto) emitToRoom(userRoom(owner.id), "conversation:new", dto);
    }
  } catch (error) {
    console.error("Signal group refresh failed:", errorMessage(error));
  }
}

function reconnectDelayMs(): number {
  return Math.max(2_000, Math.min(config.SIGNAL_SYNC_INTERVAL_MS, 30_000));
}

function scheduleSocketReconnect() {
  if (!ingestRunning) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (ingestRunning) startSocketIngest();
  }, reconnectDelayMs());
  reconnectTimer.unref?.();
}

function startSocketIngest() {
  if (!ingestRunning) return;
  const wsBase = signalBase().replace(/^http/i, "ws");
  const url = `${wsBase}/v1/receive/${encodeURIComponent(config.SIGNAL_NUMBER ?? "")}`;
  connectionState = "connecting";
  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch (error) {
    lastError = errorMessage(error);
    connectionState = "error";
    scheduleSocketReconnect();
    return;
  }
  socket = ws;
  ws.on("open", () => {
    if (socket !== ws) return;
    connectionState = "connected";
    lastError = null;
    lastSyncAt = Date.now();
  });
  ws.on("message", (raw: unknown) => {
    if (socket !== ws) return;
    lastSyncAt = Date.now();
    const rawText = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : Array.isArray(raw) ? Buffer.concat(raw as Buffer[]).toString("utf8") : String(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    const record = asRecord(parsed);
    const source = "envelope" in record ? record : asRecord(record.params);
    if (!("envelope" in source)) return;
    void handleSignalEvents([source]).catch((error: unknown) => console.error("Signal socket event failed:", errorMessage(error)));
  });
  ws.on("error", (error: Error) => {
    if (socket !== ws) return;
    lastError = errorMessage(error);
  });
  ws.on("close", () => {
    if (socket !== ws) return;
    socket = null;
    if (!ingestRunning) return;
    if (!lastError) connectionState = "connecting";
    scheduleSocketReconnect();
  });
}

async function pollSignalOnce(): Promise<void> {
  const base = signalBase();
  const number = config.SIGNAL_NUMBER ?? "";
  const response = await fetch(`${base}/v1/receive/${encodeURIComponent(number)}?timeout=${SIGNAL_POLL_TIMEOUT_SECONDS}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout((SIGNAL_POLL_TIMEOUT_SECONDS + 15) * 1000)
  });
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    if (response.status === 400 && /websocket|upgrade/i.test(JSON.stringify(payload ?? ""))) {
      throw new SignalModeError("signal-cli-rest-api requires a WebSocket connection (json-rpc mode)");
    }
    throw new Error(extractSignalError(payload, `signal-cli-rest-api responded with ${response.status}`));
  }
  const payload: unknown = await response.json().catch(() => []);
  const events = Array.isArray(payload) ? payload : payload ? [payload] : [];
  lastSyncAt = Date.now();
  lastError = null;
  connectionState = "connected";
  await handleSignalEvents(events);
}

function startHttpPollLoop() {
  const loop = async () => {
    while (ingestRunning && !signalMode?.includes("json-rpc")) {
      try {
        await pollSignalOnce();
      } catch (error) {
        if (error instanceof SignalModeError) {
          signalMode = "json-rpc";
          startSocketIngest();
          return;
        }
        lastError = errorMessage(error);
        connectionState = "error";
        await new Promise((resolve) => setTimeout(resolve, reconnectDelayMs()));
      }
    }
  };
  void loop();
}

async function bootstrapSignalIngest() {
  try {
    const about = await signalFetch("/v1/about", { timeoutMs: 8_000 });
    const mode = readText(asRecord(about.payload).mode);
    if (mode) signalMode = mode;
  } catch (error) {
    lastError = errorMessage(error);
  }
  if (!ingestRunning) return;
  if (signalMode?.includes("json-rpc")) startSocketIngest();
  else startHttpPollLoop();
  void refreshSignalGroups();
  groupsTimer = setInterval(() => { void refreshSignalGroups(); }, SIGNAL_GROUPS_REFRESH_MS);
  groupsTimer.unref?.();
}

/** Starts the background Signal receiver (idempotent). */
export function startSignalIngest() {
  if (!signalConfigured() || ingestStarted) return;
  ingestStarted = true;
  ingestRunning = true;
  connectionState = "connecting";
  void bootstrapSignalIngest();
}

export function stopSignalIngest() {
  ingestRunning = false;
  ingestStarted = false;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (groupsTimer) clearInterval(groupsTimer);
  groupsTimer = null;
  if (socket) {
    const current = socket;
    socket = null;
    try { current.close(); } catch { /* ignore */ }
  }
  connectionState = "idle";
}

export function resetSignalRuntime() {
  stopSignalIngest();
  lastSyncAt = 0;
  lastError = null;
  syncedMessageCount = 0;
  signalMode = null;
}

export async function sendSignalMessage(
  conversationId: string,
  body: string,
  owner: { id: string; username: string }
): Promise<InboxMessageDto> {
  if (!signalConfigured()) {
    throw new HttpError(503, "Signal is not connected. Add SIGNAL_API_URL and SIGNAL_NUMBER to the API environment and restart the API.");
  }
  const target = parseSignalConversationId(conversationId);
  if (!target) throw new HttpError(400, "Invalid Signal conversation");
  const conversation = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true } });
  if (!conversation) throw new HttpError(404, "Conversation not found");
  const number = config.SIGNAL_NUMBER ?? "";
  let payload: unknown;
  try {
    const result = await signalFetch("/v2/send", {
      method: "POST",
      body: JSON.stringify({ message: body, number, recipients: [target.recipient] }),
      timeoutMs: SIGNAL_SEND_TIMEOUT_MS
    });
    if (!result.ok) {
      throw new HttpError(502, `Signal could not send the message: ${extractSignalError(result.payload, `signal-cli-rest-api responded with ${result.status}`)}`);
    }
    payload = result.payload;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `Signal could not send the message: ${errorMessage(error)}`);
  }
  const rawTimestamp = readText(asRecord(payload).timestamp) || String(Date.now());
  const timestamp = /^\d+$/.test(rawTimestamp) ? Number(rawTimestamp) : Date.now();
  const messageId = outgoingMessageId(number, timestamp, target.recipient);
  const createdAt = new Date(timestamp);
  try {
    await prisma.message.create({
      data: { id: messageId, conversationId, senderId: owner.id, kind: MessageKind.TEXT, body, createdAt }
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  await prisma.conversation.update({ where: { id: conversationId }, data: { updatedAt: createdAt } }).catch(() => undefined);
  const dto = toInboxMessageDto(await prisma.message.findUniqueOrThrow({ where: { id: messageId }, include: inboxMessageInclude }));
  emitToRoom(conversationRoom(conversationId), "message:new", dto);
  return dto;
}

/** Manual sync: starts the live receiver if needed and refreshes group names. */
export async function syncSignalNow() {
  if (!signalConfigured()) return signalStatus();
  if (!ingestRunning) startSignalIngest();
  await refreshSignalGroups();
  return signalStatus();
}

export interface SignalVerification {
  ok: boolean;
  url: string | null;
  number: string | null;
  mode: string | null;
  accounts: string[];
  accountRegistered: boolean | null;
  groups: number | null;
  listening: boolean;
  error: string | null;
}

/**
 * Actively checks signal-cli-rest-api: /v1/about for the mode, /v1/accounts to
 * confirm the configured number is registered or linked, and /v1/groups for the
 * group list. Never sends messages.
 */
export async function verifySignalConnection(): Promise<SignalVerification> {
  const base = signalBase();
  const number = config.SIGNAL_NUMBER ?? "";
  const result: SignalVerification = {
    ok: false,
    url: base || null,
    number: number || null,
    mode: signalMode,
    accounts: [],
    accountRegistered: null,
    groups: null,
    listening: ingestRunning,
    error: null
  };
  if (!base) {
    result.error = "Set SIGNAL_API_URL (e.g. http://localhost:8080) in the API .env, then restart.";
    return result;
  }
  if (!number) {
    result.error = "Set SIGNAL_NUMBER to the phone number registered or linked in signal-cli-rest-api.";
    return result;
  }
  try {
    const about = await signalFetch("/v1/about", { timeoutMs: 8_000 });
    if (!about.ok) {
      throw new Error(extractSignalError(about.payload, `signal-cli-rest-api responded with ${about.status}`));
    }
    const mode = readText(asRecord(about.payload).mode);
    if (mode) signalMode = mode;
    result.mode = signalMode;

    const accountsResponse = await signalFetch("/v1/accounts", { timeoutMs: 10_000 });
    if (!accountsResponse.ok) {
      throw new Error(extractSignalError(accountsResponse.payload, `Could not list Signal accounts (status ${accountsResponse.status})`));
    }
    const accounts = (Array.isArray(accountsResponse.payload) ? accountsResponse.payload : []).map((item) => {
      if (typeof item === "string") return item.trim();
      const record = asRecord(item);
      return firstText(record.number, record.aci);
    }).filter(Boolean);
    result.accounts = accounts;
    if (accounts.length) {
      result.accountRegistered = accounts.some((account) => comparableNumber(account) === comparableNumber(number));
      if (!result.accountRegistered) {
        result.error = `${maskNumber(number)} is not registered or linked in signal-cli-rest-api. Link it as a device or register it, then verify again.`;
        lastError = result.error;
        connectionState = "error";
        result.listening = ingestRunning;
        return result;
      }
    }

    try {
      const groups = await signalFetch(`/v1/groups/${encodeURIComponent(number)}`, { timeoutMs: SIGNAL_TIMEOUT_MS });
      if (groups.ok && Array.isArray(groups.payload)) result.groups = groups.payload.length;
    } catch {
      // Groups are optional: /v1/accounts already proved the account is usable.
    }

    result.ok = true;
    result.error = null;
    result.listening = ingestRunning;
    lastError = null;
    connectionState = "connected";
    return result;
  } catch (error) {
    const message = errorMessage(error);
    result.error = message;
    result.listening = ingestRunning;
    lastError = message;
    connectionState = "error";
    return result;
  }
}
