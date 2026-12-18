import { LiveRoomStatus } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";

export const liveRouter = Router();

liveRouter.get("/", async (_request, response) => {
  const rooms = await prisma.liveRoom.findMany({
    where: { status: LiveRoomStatus.LIVE },
    orderBy: { startedAt: "desc" },
    take: 50,
    include: {
      host: { select: { id: true, username: true, displayName: true, avatar: true, isVerified: true } },
      _count: { select: { messages: true } }
    }
  });
  response.json({ items: rooms });
});

liveRouter.get("/:roomId/messages", async (request, response) => {
  const { roomId } = z.object({ roomId: z.string().min(1) }).parse(request.params);
  const query = z.object({
    before: z.coerce.date().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50)
  }).parse(request.query);
  const room = await prisma.liveRoom.findFirst({
    where: { id: roomId, status: LiveRoomStatus.LIVE },
    select: { id: true }
  });
  if (!room) throw new HttpError(404, "Live room not found");
  const messages = await prisma.liveMessage.findMany({
    where: {
      roomId,
      ...(query.before ? { createdAt: { lt: query.before } } : {})
    },
    orderBy: { createdAt: "desc" },
    take: query.limit,
    include: { sender: { select: { id: true, username: true, displayName: true } } }
  });
  response.json({ items: messages.reverse() });
});

liveRouter.post("/", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({ title: z.string().trim().min(1).max(200), scheduledAt: z.coerce.date().optional() }).parse(request.body);
  const room = await prisma.liveRoom.create({
    data: {
      hostId: user.id,
      title: input.title,
      scheduledAt: input.scheduledAt ?? null,
      status: input.scheduledAt ? LiveRoomStatus.SCHEDULED : LiveRoomStatus.LIVE,
      startedAt: input.scheduledAt ? null : new Date()
    },
    include: {
      host: { select: { id: true, username: true, displayName: true, avatar: true, isVerified: true } },
      _count: { select: { messages: true } }
    }
  });
  response.status(201).json({ room });
});

liveRouter.post("/:roomId/end", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { roomId } = z.object({ roomId: z.string() }).parse(request.params);
  const room = await prisma.liveRoom.findFirst({
    where: { id: roomId, hostId: user.id, status: LiveRoomStatus.LIVE }
  });
  if (!room) throw new HttpError(404, "Live room not found");
  const ended = await prisma.liveRoom.update({
    where: { id: room.id },
    data: { status: LiveRoomStatus.ENDED, endedAt: new Date() }
  });
  response.json({ room: ended });
});

liveRouter.post("/:roomId/start", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { roomId } = z.object({ roomId: z.string() }).parse(request.params);
  const room = await prisma.liveRoom.findFirst({
    where: { id: roomId, hostId: user.id, status: LiveRoomStatus.SCHEDULED }
  });
  if (!room) throw new HttpError(404, "Scheduled live room not found");
  if (room.scheduledAt && room.scheduledAt > new Date()) throw new HttpError(409, "Live room is not scheduled to start yet");
  const started = await prisma.liveRoom.update({
    where: { id: room.id },
    data: { status: LiveRoomStatus.LIVE, startedAt: new Date() }
  });
  response.json({ room: started });
});
