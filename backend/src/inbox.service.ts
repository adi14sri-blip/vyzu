import { Prisma } from "@prisma/client";
import { config } from "./config";
import { prisma } from "./db";

/**
 * Shared helpers for the unified Inbox (Vyzu chats + Rocket.Chat + Signal).
 *
 * External conversations and messages use deterministic prefixed ids so that
 * synced data is idempotent without a schema migration:
 *   conversation: rc_<rocketChatRoomId> | sig_d_<base64url(recipient)> | sig_g_<base64url(groupId)>
 *   message:      rcm_<rocketChatMessageId> | sigm_<sourceKey>_<timestamp> | sigm_me_<timestamp>_<receiptHash>
 * External users are shadow Vyzu users: rc_<username> (Rocket.Chat) and sig_<identifier> (Signal).
 */

export type InboxSource = "vyzu" | "rocketchat" | "signal";

export function conversationSource(conversationId: string): InboxSource {
  if (conversationId.startsWith("rc_")) return "rocketchat";
  if (conversationId.startsWith("sig_")) return "signal";
  return "vyzu";
}

export function messageSource(messageId: string): InboxSource {
  if (messageId.startsWith("rcm_")) return "rocketchat";
  if (messageId.startsWith("sigm_")) return "signal";
  return "vyzu";
}

export function conversationRoom(conversationId: string) {
  return `conversation:${conversationId}`;
}

export function userRoom(userId: string) {
  return `user:${userId}`;
}

export function rocketChatShadowUsername(rocketChatUsername: string) {
  const cleaned = rocketChatUsername.trim().toLowerCase().replace(/[^a-z0-9._]/g, "") || "user";
  return `rc_${cleaned}`.slice(0, 30);
}

export function signalShadowUsername(identifier: string) {
  const cleaned = identifier.trim().toLowerCase().replace(/[^a-z0-9]/g, "") || "user";
  return `sig_${cleaned.slice(-26)}`;
}

export function rocketChatOrigin() {
  return config.ROCKETCHAT_URL?.replace(/\/+$/, "") ?? null;
}

/** Public avatar URL for a member. Rocket.Chat exposes /avatar/<username>; Signal has none. */
export function avatarUrlForUsername(username: string): string | null {
  const origin = rocketChatOrigin();
  if (origin && username.startsWith("rc_") && username.length > 3) {
    return `${origin}/avatar/${encodeURIComponent(username.slice(3))}`;
  }
  return null;
}

export const inboxMessageInclude = {
  sender: { select: { id: true, username: true, displayName: true } },
  reactions: { select: { userId: true, emoji: true } }
} satisfies Prisma.MessageInclude;

export function inboxConversationInclude(now = new Date()) {
  return {
    members: {
      include: { user: { select: { id: true, username: true, displayName: true, e2eePublicKey: true } } },
      orderBy: { joinedAt: "asc" }
    },
    messages: {
      where: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }], deletedAt: null },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 1,
      include: inboxMessageInclude
    }
  } satisfies Prisma.ConversationInclude;
}

export type InboxMessageRecord = Prisma.MessageGetPayload<{ include: typeof inboxMessageInclude }>;
export type InboxConversationRecord = Prisma.ConversationGetPayload<{ include: ReturnType<typeof inboxConversationInclude> }>;

export interface InboxMessageDto {
  id: string;
  conversationId: string;
  senderId: string;
  kind: string;
  body: string | null;
  createdAt: string;
  expiresAt: string | null;
  source: InboxSource;
  topic: string | null;
  sender: { id: string; username: string; displayName: string; avatarUrl: string | null };
  reactions: Array<{ userId: string; emoji: string }>;
}

export function toInboxMessageDto(message: InboxMessageRecord): InboxMessageDto {
  return {
    id: message.id,
    conversationId: message.conversationId,
    senderId: message.senderId,
    kind: message.kind,
    body: message.body,
    createdAt: message.createdAt.toISOString(),
    expiresAt: message.expiresAt?.toISOString() ?? null,
    source: messageSource(message.id),
    topic: message.topic ?? null,
    sender: {
      id: message.sender.id,
      username: message.sender.username,
      displayName: message.sender.displayName,
      avatarUrl: avatarUrlForUsername(message.sender.username)
    },
    reactions: message.reactions.map((reaction) => ({ userId: reaction.userId, emoji: reaction.emoji }))
  };
}

export function toInboxConversationDto(conversation: InboxConversationRecord, unreadCount?: number) {
  return {
    id: conversation.id,
    kind: conversation.kind,
    title: conversation.title,
    source: conversationSource(conversation.id),
    vanishMode: conversation.vanishMode,
    requestState: conversation.requestState,
    createdById: conversation.createdById,
    unreadCount: unreadCount ?? 0,
    createdAt: conversation.createdAt.toISOString(),
    updatedAt: conversation.updatedAt.toISOString(),
    members: conversation.members.map((member) => ({
      userId: member.userId,
      joinedAt: member.joinedAt.toISOString(),
      lastReadAt: member.lastReadAt?.toISOString() ?? null,
      user: {
        id: member.user.id,
        username: member.user.username,
        displayName: member.user.displayName,
        avatarUrl: avatarUrlForUsername(member.user.username),
        e2eePublicKey: member.user.e2eePublicKey ?? null
      }
    })),
    messages: conversation.messages.map(toInboxMessageDto)
  };
}

export type InboxConversationDto = ReturnType<typeof toInboxConversationDto>;

export async function fetchInboxConversationDto(conversationId: string, viewerId: string) {
  const [conversation, member] = await Promise.all([
    prisma.conversation.findUnique({ where: { id: conversationId }, include: inboxConversationInclude() }),
    prisma.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId: viewerId } },
      select: { lastReadAt: true, joinedAt: true }
    })
  ]);
  if (!conversation) return null;
  let unreadCount = 0;
  if (member) {
    unreadCount = await prisma.message.count({
      where: {
        conversationId,
        deletedAt: null,
        senderId: { not: viewerId },
        createdAt: { gt: member.lastReadAt ?? member.joinedAt },
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
      }
    });
  }
  return toInboxConversationDto(conversation, unreadCount);
}

export interface ShadowUserInput {
  username: string;
  displayName: string;
  bio?: string | null;
}

/** Find or create a shadow Vyzu user that mirrors an external Rocket.Chat / Signal contact. */
export async function ensureInboxUser(input: ShadowUserInput) {
  const username = input.username.slice(0, 30);
  const displayName = (input.displayName.trim() || username).slice(0, 80);
  const existing = await prisma.user.findUnique({
    where: { username },
    select: { id: true, username: true, displayName: true }
  });
  if (existing) {
    if (existing.displayName !== displayName) {
      await prisma.user.update({ where: { id: existing.id }, data: { displayName } }).catch(() => undefined);
      return { ...existing, displayName };
    }
    return existing;
  }
  try {
    return await prisma.user.create({
      data: { username, displayName, isCreator: true, bio: input.bio?.slice(0, 500) ?? null },
      select: { id: true, username: true, displayName: true }
    });
  } catch {
    const raced = await prisma.user.findUnique({
      where: { username },
      select: { id: true, username: true, displayName: true }
    });
    if (!raced) throw new Error(`Unable to create inbox contact ${username}`);
    return raced;
  }
}

let ownerCache: { key: string; at: number; user: { id: string; username: string } | null } | null = null;

/**
 * The Vyzu user that owns the instance-wide Rocket.Chat / Signal connections.
 * INBOX_OWNER_EMAIL picks the user explicitly; otherwise the oldest account is used.
 */
export async function resolveInboxOwner(): Promise<{ id: string; username: string } | null> {
  const email = config.INBOX_OWNER_EMAIL ?? "";
  if (ownerCache && ownerCache.key === email && Date.now() - ownerCache.at < 30_000) return ownerCache.user;
  const select = { id: true, username: true } as const;
  let user: { id: string; username: string } | null = null;
  if (email) {
    user = await prisma.user.findFirst({ where: { email, deletedAt: null }, select });
  }
  if (!user) {
    user = await prisma.user.findFirst({ where: { deletedAt: null }, orderBy: { createdAt: "asc" }, select });
  }
  ownerCache = { key: email, at: Date.now(), user };
  return user;
}

export function clearInboxOwnerCache() {
  ownerCache = null;
}
