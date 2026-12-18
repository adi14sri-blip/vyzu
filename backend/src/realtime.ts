import { z, ZodError } from "zod";
import type { Server, Socket } from "socket.io";
import jwt from "jsonwebtoken";
import { ConversationKind, LiveRoomStatus, MessageKind, RequestState } from "@prisma/client";
import type { User } from "@prisma/client";
import { config } from "./config";
import { prisma } from "./db";
import { redis } from "./redis";
import { attachNotificationSocket } from "./notifications.service";
import { inboxMessageInclude, toInboxMessageDto } from "./inbox.service";
import { toCommentDto } from "./reels.service";

type ClientSocket = Socket & { data: { user: Pick<User, "id" | "username"> } };
const claimsSchema = z.object({ sub: z.string(), username: z.string() });
const roomName = (type: "conversation" | "live" | "reel", id: string) => `${type}:${id}`;

class ClientEventError extends Error {}

function eventErrorMessage(error: unknown, fallback: string) {
  if (error instanceof ClientEventError || error instanceof ZodError) {
    return error instanceof ZodError ? "Invalid event payload" : error.message;
  }
  console.error("Realtime event failed:", error);
  return fallback;
}

export function registerRealtime(io: Server) {
  attachNotificationSocket(io);
  io.use(async (socket, next) => {
    const token = socket.handshake.auth.token;
    if (typeof token !== "string") {
      next(new Error("Authentication required"));
      return;
    }
    try {
      const payload = jwt.verify(token, config.JWT_ACCESS_SECRET, {
        issuer: "vyzu-api",
        audience: "vyzu-client"
      });
      const claims = claimsSchema.safeParse(payload);
      if (!claims.success) {
        next(new Error("Invalid access token"));
        return;
      }
      const user = await prisma.user.findFirst({
        where: { id: claims.data.sub, deletedAt: null },
        select: { id: true, username: true }
      });
      if (!user) {
        next(new Error("Account unavailable"));
        return;
      }
      (socket as ClientSocket).data.user = user;
      next();
    } catch (error) {
      if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
        next(new Error("Invalid or expired access token"));
      } else {
        next(error instanceof Error ? error : new Error("Authentication failed"));
      }
    }
  });

  io.on("connection", (rawSocket) => {
    const socket = rawSocket as ClientSocket;
    const joinedLiveRooms = new Set<string>();
    const joinedConversations = new Set<string>();
    const joinedReels = new Set<string>();
    void socket.join(`user:${socket.data.user.id}`);

    socket.on("notification:read", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const { notificationId } = z.object({ notificationId: z.string().min(1) }).parse(payload);
        const result = await prisma.notification.updateMany({
          where: { id: notificationId, recipientId: socket.data.user.id, readAt: null },
          data: { readAt: new Date() }
        });
        if (!result.count) throw new ClientEventError("Notification not found");
        ack?.({ ok: true });
      } catch (error) {
        ack?.({ ok: false, error: eventErrorMessage(error, "Unable to mark notification read") });
      }
    });

    socket.on("conversation:join", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const { conversationId } = z.object({ conversationId: z.string().min(1) }).parse(payload);
        const membership = await prisma.conversationMember.findUnique({
          where: { conversationId_userId: { conversationId, userId: socket.data.user.id } },
          select: { conversationId: true }
        });
        if (!membership) throw new ClientEventError("Not a conversation member");
        await socket.join(roomName("conversation", conversationId));
        joinedConversations.add(conversationId);
        ack?.({ ok: true });
      } catch (error) {
        ack?.({ ok: false, error: eventErrorMessage(error, "Unable to join conversation") });
      }
    });

    socket.on("conversation:leave", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const { conversationId } = z.object({ conversationId: z.string().min(1) }).parse(payload);
        if (!joinedConversations.has(conversationId)) {
          ack?.({ ok: true });
          return;
        }
        joinedConversations.delete(conversationId);
        await socket.leave(roomName("conversation", conversationId));
        ack?.({ ok: true });
      } catch (error) {
        ack?.({ ok: false, error: eventErrorMessage(error, "Unable to leave conversation") });
      }
    });

    socket.on("message:send", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const input = z.object({
          conversationId: z.string().min(1),
          body: z.string().trim().min(1).max(10_000),
          kind: z.literal(MessageKind.TEXT).default(MessageKind.TEXT),
          topic: z.string().trim().min(1).max(40).regex(/^[a-zA-Z0-9_-]+$/).optional(),
          silent: z.boolean().optional()
        }).parse(payload);
        if (input.conversationId.startsWith("rc_") || input.conversationId.startsWith("sig_")) {
          throw new ClientEventError("Send connected-account messages through the inbox API");
        }
        const [membership, conversation] = await Promise.all([
          prisma.conversationMember.findUnique({
            where: { conversationId_userId: { conversationId: input.conversationId, userId: socket.data.user.id } }
          }),
          prisma.conversation.findUnique({
            where: { id: input.conversationId },
            select: { id: true, vanishMode: true, requestState: true, createdById: true, kind: true }
          })
        ]);
        if (!membership || !conversation || conversation.requestState === RequestState.BLOCKED) throw new ClientEventError("Not a conversation member");
        if (conversation.requestState === RequestState.PENDING && conversation.createdById !== socket.data.user.id) {
          throw new ClientEventError("Accept this message request before replying");
        }
        const created = await prisma.message.create({
          data: {
            conversationId: conversation.id,
            senderId: socket.data.user.id,
            body: input.body,
            kind: input.kind,
            topic: conversation.kind === ConversationKind.GROUP ? input.topic ?? null : null,
            expiresAt: conversation.vanishMode ? new Date(Date.now() + 24 * 60 * 60_000) : null
          }
        });
        await prisma.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } });
        const message = toInboxMessageDto(await prisma.message.findUniqueOrThrow({ where: { id: created.id }, include: inboxMessageInclude }));
        io.to(roomName("conversation", conversation.id)).emit("message:new", message);
        ack?.({ ok: true, message });
      } catch (error) {
        ack?.({ ok: false, error: eventErrorMessage(error, "Unable to send message") });
      }
    });

    socket.on("conversation:read", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const { conversationId } = z.object({ conversationId: z.string().min(1) }).parse(payload);
        const result = await prisma.conversationMember.updateMany({
          where: { conversationId, userId: socket.data.user.id },
          data: { lastReadAt: new Date() }
        });
        if (result.count !== 1) throw new ClientEventError("Not a conversation member");
        io.to(roomName("conversation", conversationId)).emit("conversation:read", {
          conversationId,
          userId: socket.data.user.id,
          readAt: new Date().toISOString()
        });
        ack?.({ ok: true });
      } catch (error) {
        ack?.({ ok: false, error: eventErrorMessage(error, "Unable to mark conversation read") });
      }
    });

    socket.on("conversation:typing", async (payload: unknown) => {
      try {
        const parsed = z.object({ conversationId: z.string().min(1), isTyping: z.boolean() }).safeParse(payload);
        if (!parsed.success || !joinedConversations.has(parsed.data.conversationId)) return;
        socket.to(roomName("conversation", parsed.data.conversationId)).emit("conversation:typing", {
          conversationId: parsed.data.conversationId,
          userId: socket.data.user.id,
          isTyping: parsed.data.isTyping
        });
      } catch (error) {
        console.error("Failed to process conversation typing event:", error);
        socket.emit("server:error", { error: "Unable to update typing status" });
      }
    });

    socket.on("message:react", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const input = z.object({
          conversationId: z.string().min(1),
          messageId: z.string().min(1),
          emoji: z.string().trim().min(1).max(16)
        }).parse(payload);
        if (!joinedConversations.has(input.conversationId)) throw new ClientEventError("Join the conversation before reacting");
        const message = await prisma.message.findFirst({
          where: { id: input.messageId, conversationId: input.conversationId, deletedAt: null },
          select: { id: true }
        });
        if (!message) throw new ClientEventError("Message not found");
        const existing = await prisma.messageReaction.findUnique({
          where: { messageId_userId_emoji: { messageId: input.messageId, userId: socket.data.user.id, emoji: input.emoji } }
        });
        const action = existing
          ? await prisma.messageReaction.delete({
            where: { messageId_userId_emoji: { messageId: input.messageId, userId: socket.data.user.id, emoji: input.emoji } }
          }).then(() => "removed" as const)
          : await prisma.messageReaction.create({
            data: { messageId: input.messageId, userId: socket.data.user.id, emoji: input.emoji }
          }).then(() => "added" as const);
        const reaction = {
          conversationId: input.conversationId,
          messageId: input.messageId,
          userId: socket.data.user.id,
          emoji: input.emoji,
          action
        };
        io.to(roomName("conversation", input.conversationId)).emit("message:reaction", reaction);
        ack?.({ ok: true, reaction });
      } catch (error) {
        ack?.({ ok: false, error: eventErrorMessage(error, "Unable to react to message") });
      }
    });

    socket.on("live:join", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const { roomId } = z.object({ roomId: z.string().min(1) }).parse(payload);
        const room = await prisma.liveRoom.findUnique({ where: { id: roomId }, select: { id: true, status: true } });
        if (!room || room.status !== LiveRoomStatus.LIVE) throw new ClientEventError("Live room is not available");
        const channel = roomName("live", roomId);
        await socket.join(channel);
        joinedLiveRooms.add(roomId);
        await redis.sadd(`vyzu:live:${roomId}:participants`, socket.id);
        const viewerCount = await redis.scard(`vyzu:live:${roomId}:participants`);
        io.to(channel).emit("live:viewer-count", { roomId, viewerCount });
        ack?.({ ok: true, viewerCount });
      } catch (error) {
        ack?.({ ok: false, error: eventErrorMessage(error, "Unable to join live room") });
      }
    });

    socket.on("live:leave", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const parsed = z.object({ roomId: z.string().min(1) }).safeParse(payload);
        if (!parsed.success || !joinedLiveRooms.has(parsed.data.roomId)) {
          ack?.({ ok: false, error: "Not joined to this live room" });
          return;
        }
        const { roomId } = parsed.data;
        joinedLiveRooms.delete(roomId);
        await socket.leave(roomName("live", roomId));
        await redis.srem(`vyzu:live:${roomId}:participants`, socket.id);
        const viewerCount = await redis.scard(`vyzu:live:${roomId}:participants`);
        io.to(roomName("live", roomId)).emit("live:viewer-count", { roomId, viewerCount });
        ack?.({ ok: true, viewerCount });
      } catch (error) {
        console.error("Failed to leave live room:", error);
        ack?.({ ok: false, error: "Unable to leave live room" });
      }
    });

    socket.on("live:chat", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const input = z.object({ roomId: z.string().min(1), body: z.string().trim().min(1).max(2000) }).parse(payload);
        if (!joinedLiveRooms.has(input.roomId)) throw new ClientEventError("Join the live room before chatting");
        const room = await prisma.liveRoom.findFirst({
          where: { id: input.roomId, status: LiveRoomStatus.LIVE },
          select: { id: true }
        });
        if (!room) throw new ClientEventError("Live room is not available");
        const message = await prisma.liveMessage.create({
          data: { roomId: input.roomId, senderId: socket.data.user.id, body: input.body },
          select: {
            id: true,
            roomId: true,
            senderId: true,
            body: true,
            createdAt: true,
            sender: { select: { id: true, username: true, displayName: true } }
          }
        });
        io.to(roomName("live", input.roomId)).emit("live:chat:new", message);
        ack?.({ ok: true, message });
      } catch (error) {
        ack?.({ ok: false, error: eventErrorMessage(error, "Unable to send live chat message") });
      }
    });

    socket.on("live:reaction", async (payload: unknown) => {
      const parsed = z.object({ roomId: z.string().min(1), emoji: z.string().min(1).max(16) }).safeParse(payload);
      if (!parsed.success || !joinedLiveRooms.has(parsed.data.roomId)) return;
      io.to(roomName("live", parsed.data.roomId)).emit("live:reaction", {
        roomId: parsed.data.roomId,
        userId: socket.data.user.id,
        emoji: parsed.data.emoji,
        createdAt: new Date().toISOString()
      });
    });

    socket.on("live:typing", (payload: unknown) => {
      const parsed = z.object({ roomId: z.string().min(1), isTyping: z.boolean() }).safeParse(payload);
      if (!parsed.success || !joinedLiveRooms.has(parsed.data.roomId)) return;
      socket.to(roomName("live", parsed.data.roomId)).emit("live:typing", {
        roomId: parsed.data.roomId,
        userId: socket.data.user.id,
        isTyping: parsed.data.isTyping
      });
    });

    socket.on("reel:join", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const { postId } = z.object({ postId: z.string().min(1) }).parse(payload);
        const post = await prisma.post.findFirst({
          where: {
            id: postId,
            kind: "VIDEO",
            deletedAt: null,
            publishedAt: { not: null },
            OR: [
              { audience: "PUBLIC", groupId: null, author: { isPrivate: false } },
              { authorId: socket.data.user.id }
            ]
          },
          select: { id: true, commentsEnabled: true }
        });
        if (!post) throw new ClientEventError("Reel not found");
        await socket.join(roomName("reel", postId));
        joinedReels.add(postId);
        await redis.sadd(`vyzu:reel:${postId}:viewers`, socket.id);
        const viewerCount = await redis.scard(`vyzu:reel:${postId}:viewers`);
        io.to(roomName("reel", postId)).emit("reel:viewer-count", { postId, viewerCount });
        ack?.({ ok: true, viewerCount });
      } catch (error) {
        ack?.({ ok: false, error: eventErrorMessage(error, "Unable to join reel live chat") });
      }
    });

    socket.on("reel:leave", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const parsed = z.object({ postId: z.string().min(1) }).safeParse(payload);
        if (!parsed.success || !joinedReels.has(parsed.data.postId)) {
          ack?.({ ok: true });
          return;
        }
        const { postId } = parsed.data;
        joinedReels.delete(postId);
        await socket.leave(roomName("reel", postId));
        await redis.srem(`vyzu:reel:${postId}:viewers`, socket.id);
        const viewerCount = await redis.scard(`vyzu:reel:${postId}:viewers`);
        io.to(roomName("reel", postId)).emit("reel:viewer-count", { postId, viewerCount });
        ack?.({ ok: true, viewerCount });
      } catch (error) {
        console.error("Failed to leave reel room:", error);
        ack?.({ ok: false, error: "Unable to leave reel live chat" });
      }
    });

    socket.on("reel:chat", async (payload: unknown, ack?: (result: unknown) => void) => {
      try {
        const input = z.object({ postId: z.string().min(1), body: z.string().trim().min(1).max(500) }).parse(payload);
        if (!joinedReels.has(input.postId)) throw new ClientEventError("Join the reel before chatting");
        const post = await prisma.post.findFirst({
          where: { id: input.postId, deletedAt: null, publishedAt: { not: null } },
          select: { id: true, commentsEnabled: true }
        });
        if (!post) throw new ClientEventError("Reel not found");
        if (!post.commentsEnabled) throw new ClientEventError("Comments are turned off for this reel");
        const comment = await prisma.comment.create({
          data: { postId: input.postId, authorId: socket.data.user.id, body: input.body },
          include: { author: { select: { id: true, username: true, displayName: true } } }
        });
        const dto = toCommentDto(comment);
        io.to(roomName("reel", input.postId)).emit("reel:comment:new", dto);
        ack?.({ ok: true, comment: dto });
      } catch (error) {
        ack?.({ ok: false, error: eventErrorMessage(error, "Unable to send reel comment") });
      }
    });

    socket.on("reel:reaction", async (payload: unknown) => {
      const parsed = z.object({ postId: z.string().min(1), emoji: z.string().min(1).max(16) }).safeParse(payload);
      if (!parsed.success || !joinedReels.has(parsed.data.postId)) return;
      io.to(roomName("reel", parsed.data.postId)).emit("reel:reaction", {
        postId: parsed.data.postId,
        userId: socket.data.user.id,
        username: socket.data.user.username,
        emoji: parsed.data.emoji,
        createdAt: new Date().toISOString()
      });
    });

    socket.on("reel:typing", (payload: unknown) => {
      const parsed = z.object({ postId: z.string().min(1), isTyping: z.boolean() }).safeParse(payload);
      if (!parsed.success || !joinedReels.has(parsed.data.postId)) return;
      socket.to(roomName("reel", parsed.data.postId)).emit("reel:typing", {
        postId: parsed.data.postId,
        userId: socket.data.user.id,
        isTyping: parsed.data.isTyping
      });
    });

    socket.on("disconnect", async () => {
      try {
        for (const roomId of joinedLiveRooms) {
          await redis.srem(`vyzu:live:${roomId}:participants`, socket.id);
          const viewerCount = await redis.scard(`vyzu:live:${roomId}:participants`);
          io.to(roomName("live", roomId)).emit("live:viewer-count", { roomId, viewerCount });
        }
        for (const postId of joinedReels) {
          await redis.srem(`vyzu:reel:${postId}:viewers`, socket.id);
          const viewerCount = await redis.scard(`vyzu:reel:${postId}:viewers`);
          io.to(roomName("reel", postId)).emit("reel:viewer-count", { postId, viewerCount });
        }
      } catch (error) {
        console.error("Failed to clear live presence on disconnect:", error);
      }
    });
  });
}
