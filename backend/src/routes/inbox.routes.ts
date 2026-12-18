import { ConversationKind, FollowStatus, MessageKind, Prisma, RequestState } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { redisRateLimit } from "../rate-limit";
import {
  ensureInboxIntegrationsRunning,
  getInboxIntegrationOverview,
  syncAllInboxIntegrations,
  verifyAllInboxIntegrations
} from "../inbox-integrations";
import {
  conversationRoom,
  inboxConversationInclude,
  inboxMessageInclude,
  toInboxConversationDto,
  toInboxMessageDto,
  userRoom
} from "../inbox.service";
import { emitToRoom } from "../realtime-bus";
import { applyRocketChatCredentials, generateRocketChatPersonalToken, sendRocketChatMessage } from "../rocketchat.service";
import { sendSignalMessage } from "../signal.service";

export const inboxRouter = Router();

const conversationCreateLimiter = redisRateLimit({ windowMs: 60_000, limit: 20, namespace: "conversation-create" });
const messageSendLimiter = redisRateLimit({ windowMs: 60_000, limit: 60, namespace: "messages" });
const topicSchema = z.string().trim().min(1).max(40).regex(/^[a-zA-Z0-9_-]+$/);

inboxRouter.post("/conversations", conversationCreateLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({
    participantIds: z.array(z.string().min(1)).min(1).max(49),
    title: z.string().trim().min(1).max(120).optional(),
    vanishMode: z.boolean().default(false)
  }).parse(request.body);
  const participantIds = [...new Set([user.id, ...input.participantIds])];
  if (participantIds.length < 2) throw new HttpError(400, "A conversation needs at least two people");
  const participants = await prisma.user.findMany({
    where: { id: { in: participantIds }, deletedAt: null },
    select: { id: true }
  });
  if (participants.length !== participantIds.length) throw new HttpError(400, "One or more participants are unavailable");
  const blocks = await prisma.userBlock.findMany({
    where: {
      OR: [
        { blockerId: user.id, blockedId: { in: participantIds } },
        { blockerId: { in: participantIds }, blockedId: user.id }
      ]
    }
  });
  if (blocks.length) throw new HttpError(403, "Conversation cannot be created with a blocked account");
  if (participantIds.length === 2) {
    const directParticipantId = participantIds.find((id) => id !== user.id);
    if (!directParticipantId) throw new HttpError(400, "A direct conversation needs another participant");
    const existing = await prisma.conversation.findFirst({
      where: {
        kind: ConversationKind.DIRECT,
        members: { some: { userId: user.id } },
        AND: [{ members: { some: { userId: directParticipantId } } }]
      },
      include: inboxConversationInclude()
    });
    if (existing) {
      if (existing.requestState === RequestState.BLOCKED) throw new HttpError(403, "This conversation is unavailable");
      if (existing.requestState === RequestState.PENDING && existing.createdById === directParticipantId) {
        // Replying to a pending request by starting the chat accepts it.
        const accepted = await prisma.conversation.update({
          where: { id: existing.id },
          data: { requestState: RequestState.ACCEPTED },
          include: inboxConversationInclude()
        });
        const dto = toInboxConversationDto(accepted, 0);
        for (const memberId of participantIds) emitToRoom(userRoom(memberId), "conversation:accepted", dto);
        response.json({ conversation: dto });
        return;
      }
      response.json({ conversation: toInboxConversationDto(existing, 0) });
      return;
    }
    // Anti-spam firewall: a direct chat with someone who is neither following
    // nor followed lands in their Requests tab instead of their main inbox.
    const connected = await prisma.follow.findFirst({
      where: {
        status: FollowStatus.ACCEPTED,
        OR: [
          { followerId: user.id, followingId: directParticipantId },
          { followerId: directParticipantId, followingId: user.id }
        ]
      },
      select: { id: true }
    });
    const created = await prisma.conversation.create({
      data: {
        kind: ConversationKind.DIRECT,
        createdById: user.id,
        title: null,
        vanishMode: input.vanishMode,
        requestState: connected ? RequestState.ACCEPTED : RequestState.PENDING,
        members: { create: participantIds.map((userId) => ({ userId })) }
      },
      include: inboxConversationInclude()
    });
    const dto = toInboxConversationDto(created, 0);
    for (const memberId of participantIds) emitToRoom(userRoom(memberId), "conversation:new", dto);
    response.status(201).json({ conversation: dto });
    return;
  }

  // Group chats still require an existing connection with every participant.
  const acceptedContacts = await prisma.follow.findMany({
    where: {
      status: FollowStatus.ACCEPTED,
      OR: [
        { followerId: user.id, followingId: { in: participantIds.filter((id) => id !== user.id) } },
        { followerId: { in: participantIds.filter((id) => id !== user.id) }, followingId: user.id }
      ]
    }
  });
  const connectedUserIds = new Set(acceptedContacts.flatMap((follow) => [follow.followerId, follow.followingId]));
  if (participantIds.some((id) => id !== user.id && !connectedUserIds.has(id))) {
    throw new HttpError(403, "Follow or be followed by each participant before starting a group conversation");
  }
  const created = await prisma.conversation.create({
    data: {
      kind: ConversationKind.GROUP,
      createdById: user.id,
      title: input.title ?? null,
      vanishMode: input.vanishMode,
      requestState: RequestState.ACCEPTED,
      members: { create: participantIds.map((userId) => ({ userId })) }
    },
    include: inboxConversationInclude()
  });
  const dto = toInboxConversationDto(created, 0);
  for (const memberId of participantIds) emitToRoom(userRoom(memberId), "conversation:new", dto);
  response.status(201).json({ conversation: dto });
});

inboxRouter.post("/conversations/:conversationId/accept", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { conversationId } = z.object({ conversationId: z.string() }).parse(request.params);
  const [member, conversation] = await Promise.all([
    prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId: user.id } }, select: { userId: true } }),
    prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, requestState: true, createdById: true } })
  ]);
  if (!member || !conversation || conversation.requestState === RequestState.BLOCKED) throw new HttpError(404, "Conversation not found");
  if (conversation.createdById === user.id) throw new HttpError(400, "Only the recipient can accept a message request");
  if (conversation.requestState !== RequestState.PENDING) throw new HttpError(409, "This message request is no longer pending");
  const updated = await prisma.conversation.update({
    where: { id: conversationId },
    data: { requestState: RequestState.ACCEPTED },
    include: inboxConversationInclude()
  });
  const dto = toInboxConversationDto(updated, 0);
  emitToRoom(userRoom(conversation.createdById), "conversation:accepted", dto);
  response.json({ conversation: dto });
});

inboxRouter.post("/conversations/:conversationId/block", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { conversationId } = z.object({ conversationId: z.string() }).parse(request.params);
  const [member, conversation] = await Promise.all([
    prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId: user.id } }, select: { userId: true } }),
    prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, kind: true, requestState: true, createdById: true } })
  ]);
  if (!member || !conversation || conversation.requestState === RequestState.BLOCKED) throw new HttpError(404, "Conversation not found");
  if (conversation.createdById === user.id) throw new HttpError(400, "You cannot block yourself from this conversation");
  if (conversation.kind !== ConversationKind.DIRECT) throw new HttpError(400, "Leave group conversations instead of blocking them");
  await prisma.$transaction([
    prisma.conversation.update({ where: { id: conversationId }, data: { requestState: RequestState.BLOCKED } }),
    prisma.userBlock.upsert({
      where: { blockerId_blockedId: { blockerId: user.id, blockedId: conversation.createdById } },
      create: { blockerId: user.id, blockedId: conversation.createdById },
      update: {}
    })
  ]);
  response.json({ blocked: true });
});

inboxRouter.get("/conversations", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const conversations = await prisma.conversation.findMany({
    where: { members: { some: { userId: user.id } }, requestState: { not: RequestState.BLOCKED } },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: 50,
    include: inboxConversationInclude(new Date())
  });
  const unreadRows = await prisma.$queryRaw<Array<{ conversationId: string; unreadCount: number }>>(Prisma.sql`
    SELECT cm."conversationId", COUNT(m."id")::int AS "unreadCount"
    FROM "ConversationMember" cm
    JOIN "Message" m ON m."conversationId" = cm."conversationId"
    WHERE cm."userId" = ${user.id}
      AND m."senderId" <> ${user.id}
      AND m."deletedAt" IS NULL
      AND (m."expiresAt" IS NULL OR m."expiresAt" > NOW())
      AND m."createdAt" > COALESCE(cm."lastReadAt", cm."joinedAt")
    GROUP BY cm."conversationId"
  `);
  const unreadCounts = new Map(unreadRows.map((row) => [row.conversationId, Number(row.unreadCount)]));
  response.json({
    items: conversations.map((conversation) => toInboxConversationDto(conversation, unreadCounts.get(conversation.id) ?? 0))
  });
});

inboxRouter.get("/conversations/:conversationId/messages", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { conversationId } = z.object({ conversationId: z.string() }).parse(request.params);
  const query = z.object({ before: z.coerce.date().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).parse(request.query);
  const member = await prisma.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId: user.id } },
    select: { conversationId: true }
  });
  const conversation = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { requestState: true } });
  if (!member || !conversation || conversation.requestState === RequestState.BLOCKED) throw new HttpError(404, "Conversation not found");
  const messages = await prisma.message.findMany({
    where: {
      conversationId,
      deletedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      ...(query.before ? { createdAt: { lt: query.before } } : {})
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: query.limit,
    include: {
      ...inboxMessageInclude,
      media: { include: { mediaAsset: { select: { id: true, kind: true, status: true } } } }
    }
  });
  response.json({
    items: messages.reverse().map((message) => ({
      ...toInboxMessageDto(message),
      media: message.media.map((item) => ({
        mediaAsset: { id: item.mediaAsset.id, kind: item.mediaAsset.kind, status: item.mediaAsset.status }
      }))
    }))
  });
});

inboxRouter.post("/conversations/:conversationId/messages", messageSendLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { conversationId } = z.object({ conversationId: z.string() }).parse(request.params);
  const input = z.object({
    body: z.string().trim().min(1).max(10_000),
    topic: topicSchema.optional(),
    silent: z.boolean().optional()
  }).parse(request.body);
  const [member, conversation] = await Promise.all([
    prisma.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId: user.id } }
    }),
    prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { id: true, vanishMode: true, requestState: true, createdById: true, kind: true }
    })
  ]);
  if (!member || !conversation || conversation.requestState === RequestState.BLOCKED) throw new HttpError(404, "Conversation not found");

  // Conversations mirrored from Rocket.Chat / Signal are sent through their connector,
  // which also stores the message and broadcasts `message:new` to the conversation room.
  if (conversationId.startsWith("rc_")) {
    const message = await sendRocketChatMessage(conversationId, input.body, user);
    response.status(201).json({ message });
    return;
  }
  if (conversationId.startsWith("sig_")) {
    const message = await sendSignalMessage(conversationId, input.body, user);
    response.status(201).json({ message });
    return;
  }
  if (conversation.requestState === RequestState.PENDING && conversation.createdById !== user.id) {
    throw new HttpError(403, "Accept this message request before replying");
  }

  const created = await prisma.$transaction(async (transaction) => {
    const message = await transaction.message.create({
      data: {
        conversationId,
        senderId: user.id,
        body: input.body,
        kind: MessageKind.TEXT,
        topic: conversation.kind === ConversationKind.GROUP ? input.topic ?? null : null,
        expiresAt: conversation.vanishMode ? new Date(Date.now() + 24 * 60 * 60_000) : null
      }
    });
    await transaction.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
    return message;
  });
  const row = await prisma.message.findUniqueOrThrow({ where: { id: created.id }, include: inboxMessageInclude });
  const message = toInboxMessageDto(row);
  emitToRoom(conversationRoom(conversationId), "message:new", message);
  response.status(201).json({ message });
});

inboxRouter.get("/integrations/status", async (request, response) => {
  const user = getAuthenticatedUser(request);
  response.json(await getInboxIntegrationOverview(user.id));
});

inboxRouter.post("/integrations/sync", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const overview = await getInboxIntegrationOverview(user.id);
  if (!overview.viewerIsOwner) throw new HttpError(403, "Only the inbox owner can sync connected accounts.");
  response.json(await syncAllInboxIntegrations(user.id));
});

inboxRouter.post("/integrations/verify", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const overview = await getInboxIntegrationOverview(user.id);
  if (!overview.viewerIsOwner) throw new HttpError(403, "Only the inbox owner can verify connected accounts.");
  response.json(await verifyAllInboxIntegrations(user.id));
});

inboxRouter.post("/integrations/rocketchat/personal-token", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const overview = await getInboxIntegrationOverview(user.id);
  if (!overview.viewerIsOwner) throw new HttpError(403, "Only the inbox owner can generate Rocket.Chat tokens.");
  const input = z.object({
    tokenName: z.string().trim().min(1).max(120),
    twoFactorCode: z.string().trim().min(1).max(16).optional(),
    persist: z.boolean().default(true)
  }).parse(request.body);
  const token = await generateRocketChatPersonalToken({
    tokenName: input.tokenName,
    persist: input.persist,
    ...(input.twoFactorCode ? { twoFactorCode: input.twoFactorCode } : {})
  });
  if (token.persisted) ensureInboxIntegrationsRunning();
  response.status(201).json(token);
});

inboxRouter.post("/integrations/rocketchat/apply-token", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const overview = await getInboxIntegrationOverview(user.id);
  if (!overview.viewerIsOwner) throw new HttpError(403, "Only the inbox owner can configure Rocket.Chat tokens.");
  const input = z.object({
    authToken: z.string().trim().min(1).max(500),
    userId: z.string().trim().min(1).max(120),
    persist: z.boolean().default(true)
  }).parse(request.body);
  const applied = await applyRocketChatCredentials({
    authToken: input.authToken,
    userId: input.userId,
    persist: input.persist
  });
  ensureInboxIntegrationsRunning();
  response.json(applied);
});

inboxRouter.post("/notes", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({ body: z.string().trim().min(1).max(60), musicId: z.string().max(255).optional() }).parse(request.body);
  const existing = await prisma.note.findFirst({ where: { userId: user.id, expiresAt: { gt: new Date() } } });
  const note = existing
    ? await prisma.note.update({
      where: { id: existing.id },
      data: { body: input.body, musicId: input.musicId ?? null, createdAt: new Date(), expiresAt: new Date(Date.now() + 24 * 60 * 60_000) }
    })
    : await prisma.note.create({
      data: { userId: user.id, body: input.body, musicId: input.musicId ?? null, expiresAt: new Date(Date.now() + 24 * 60 * 60_000) }
    });
  response.status(201).json({ note });
});

inboxRouter.get("/notes", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const notes = await prisma.note.findMany({
    where: {
      expiresAt: { gt: new Date() },
      user: {
        deletedAt: null,
        isPrivate: false,
        outgoingFollows: { some: { followingId: viewer.id, status: "ACCEPTED" } },
        incomingFollows: { some: { followerId: viewer.id, status: "ACCEPTED" } }
      }
    },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: { user: { select: { id: true, username: true, displayName: true, avatar: true } } }
  });
  response.json({ items: notes });
});
