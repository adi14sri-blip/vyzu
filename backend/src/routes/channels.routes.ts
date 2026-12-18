import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";

export const channelsRouter = Router();

channelsRouter.get("/", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const channels = await prisma.broadcastChannel.findMany({
    orderBy: { createdAt: "desc" },
    take: 30,
    include: {
      owner: { select: { id: true, username: true, displayName: true, isVerified: true } },
      subscribers: { where: { userId: viewer.id }, select: { joinedAt: true } },
      messages: { orderBy: { createdAt: "desc" }, take: 1 },
      _count: { select: { subscribers: true, messages: true } }
    }
  });
  response.json({
    items: channels.map((channel) => ({
      ...channel,
      isSubscribed: channel.subscribers.length > 0
    }))
  });
});

channelsRouter.post("/", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({
    name: z.string().trim().min(2).max(120),
    description: z.string().trim().max(1000).optional()
  }).parse(request.body);
  const channel = await prisma.broadcastChannel.create({
    data: {
      ownerId: user.id,
      name: input.name,
      description: input.description ?? null,
      subscribers: { create: { userId: user.id } }
    },
    include: {
      owner: { select: { id: true, username: true, displayName: true, isVerified: true } },
      _count: { select: { subscribers: true, messages: true } }
    }
  });
  response.status(201).json({ channel: { ...channel, isSubscribed: true, messages: [] } });
});

channelsRouter.post("/:channelId/subscribe", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { channelId } = z.object({ channelId: z.string().min(1) }).parse(request.params);
  const channel = await prisma.broadcastChannel.findUnique({ where: { id: channelId }, select: { id: true } });
  if (!channel) throw new HttpError(404, "Channel not found");
  await prisma.channelSubscription.upsert({
    where: { channelId_userId: { channelId, userId: user.id } },
    create: { channelId, userId: user.id },
    update: {}
  });
  response.status(201).json({ subscribed: true });
});

channelsRouter.delete("/:channelId/subscribe", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { channelId } = z.object({ channelId: z.string().min(1) }).parse(request.params);
  await prisma.channelSubscription.deleteMany({ where: { channelId, userId: user.id } });
  response.status(204).end();
});

channelsRouter.get("/:channelId/messages", async (request, response) => {
  getAuthenticatedUser(request);
  const { channelId } = z.object({ channelId: z.string().min(1) }).parse(request.params);
  const channel = await prisma.broadcastChannel.findUnique({ where: { id: channelId }, select: { id: true } });
  if (!channel) throw new HttpError(404, "Channel not found");
  const messages = await prisma.channelMessage.findMany({
    where: { channelId },
    orderBy: { createdAt: "desc" },
    take: 50,
    include: { author: { select: { id: true, username: true, displayName: true, isVerified: true } } }
  });
  response.json({ items: messages.reverse() });
});

channelsRouter.post("/:channelId/messages", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { channelId } = z.object({ channelId: z.string().min(1) }).parse(request.params);
  const input = z.object({
    body: z.string().trim().min(1).max(5000),
    pollQuestion: z.string().trim().min(1).max(160).optional(),
    pollOptions: z.array(z.string().trim().min(1).max(60)).min(2).max(4).optional()
  }).parse(request.body);
  const channel = await prisma.broadcastChannel.findUnique({ where: { id: channelId }, select: { ownerId: true } });
  if (!channel) throw new HttpError(404, "Channel not found");
  if (channel.ownerId !== user.id) throw new HttpError(403, "Only the channel owner can broadcast messages");

  const poll = input.pollQuestion && input.pollOptions
    ? { question: input.pollQuestion, options: input.pollOptions, votes: input.pollOptions.map(() => 0) }
    : undefined;

  const message = await prisma.channelMessage.create({
    data: {
      channelId,
      authorId: user.id,
      body: input.body,
      ...(poll ? { poll: poll as Prisma.InputJsonValue } : {})
    },
    include: { author: { select: { id: true, username: true, displayName: true, isVerified: true } } }
  });
  response.status(201).json({ message });
});

channelsRouter.post("/:channelId/messages/:messageId/vote", async (request, response) => {
  getAuthenticatedUser(request);
  const { channelId, messageId } = z.object({ channelId: z.string().min(1), messageId: z.string().min(1) }).parse(request.params);
  const { optionIndex } = z.object({ optionIndex: z.number().int().min(0).max(10) }).parse(request.body);
  const message = await prisma.channelMessage.findFirst({ where: { id: messageId, channelId } });
  if (!message || !message.poll || typeof message.poll !== "object" || Array.isArray(message.poll)) {
    throw new HttpError(404, "Channel poll not found");
  }
  const poll = { ...(message.poll as Record<string, unknown>) };
  const votes = Array.isArray(poll.votes) ? poll.votes.map((value) => Number(value) || 0) : [];
  if (optionIndex >= votes.length) throw new HttpError(400, "Invalid poll option");
  votes[optionIndex] = (votes[optionIndex] ?? 0) + 1;
  poll.votes = votes;
  const updated = await prisma.channelMessage.update({
    where: { id: message.id },
    data: { poll: poll as Prisma.InputJsonValue }
  });
  response.json({ message: updated });
});
