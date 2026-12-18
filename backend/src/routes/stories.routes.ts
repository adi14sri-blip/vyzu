import { Prisma, StickerKind, StoryVisibility } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";

export const storiesRouter = Router();

storiesRouter.get("/", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const followees = await prisma.follow.findMany({
    where: { followerId: viewer.id, status: "ACCEPTED" },
    select: { followingId: true }
  });
  const followedIds = followees.map((row) => row.followingId);
  const closeFriendLinks = await prisma.closeFriend.findMany({
    where: { memberId: viewer.id },
    select: { ownerId: true }
  });
  const closeFriendOwners = closeFriendLinks.map((row) => row.ownerId);

  const stories = await prisma.story.findMany({
    where: {
      expiresAt: { gt: new Date() },
      OR: [
        { ownerId: viewer.id },
        { visibility: StoryVisibility.EVERYONE },
        { ownerId: { in: followedIds }, visibility: StoryVisibility.FOLLOWERS },
        { ownerId: { in: closeFriendOwners }, visibility: StoryVisibility.CLOSE_FRIENDS }
      ]
    },
    orderBy: { createdAt: "desc" },
    take: 40,
    include: {
      owner: { select: { id: true, username: true, displayName: true, isVerified: true } },
      stickers: true,
      views: { where: { viewerId: viewer.id }, select: { viewedAt: true } },
      _count: { select: { views: true, replies: true } }
    }
  });
  response.json({ items: stories });
});

storiesRouter.post("/", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({
    caption: z.string().trim().min(1).max(1000),
    visibility: z.nativeEnum(StoryVisibility).default(StoryVisibility.EVERYONE),
    pollQuestion: z.string().trim().min(1).max(140).optional(),
    pollOptions: z.array(z.string().trim().min(1).max(60)).min(2).max(4).optional()
  }).parse(request.body);

  const story = await prisma.story.create({
    data: {
      ownerId: user.id,
      caption: input.caption,
      visibility: input.visibility,
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      ...(input.pollQuestion && input.pollOptions ? {
        stickers: {
          create: {
            kind: StickerKind.POLL,
            positionX: 0.5,
            positionY: 0.68,
            payload: {
              question: input.pollQuestion,
              options: input.pollOptions,
              votes: input.pollOptions.map(() => 0)
            }
          }
        }
      } : {})
    },
    include: {
      owner: { select: { id: true, username: true, displayName: true, isVerified: true } },
      stickers: true,
      views: { where: { viewerId: user.id }, select: { viewedAt: true } },
      _count: { select: { views: true, replies: true } }
    }
  });
  response.status(201).json({ story });
});

storiesRouter.post("/:storyId/view", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { storyId } = z.object({ storyId: z.string().min(1) }).parse(request.params);
  const story = await prisma.story.findFirst({ where: { id: storyId, expiresAt: { gt: new Date() } }, select: { id: true } });
  if (!story) throw new HttpError(404, "Story not found or expired");
  await prisma.storyView.upsert({
    where: { storyId_viewerId: { storyId, viewerId: viewer.id } },
    create: { storyId, viewerId: viewer.id },
    update: {}
  });
  response.status(204).end();
});

storiesRouter.post("/:storyId/reply", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { storyId } = z.object({ storyId: z.string().min(1) }).parse(request.params);
  const { body } = z.object({ body: z.string().trim().min(1).max(2000) }).parse(request.body);
  const story = await prisma.story.findFirst({ where: { id: storyId, expiresAt: { gt: new Date() } }, select: { id: true } });
  if (!story) throw new HttpError(404, "Story not found or expired");
  const reply = await prisma.storyReply.create({
    data: { storyId, authorId: viewer.id, body }
  });
  response.status(201).json({ reply });
});

storiesRouter.post("/:storyId/stickers/:stickerId/interact", async (request, response) => {
  getAuthenticatedUser(request);
  const { storyId, stickerId } = z.object({ storyId: z.string().min(1), stickerId: z.string().min(1) }).parse(request.params);
  const { optionIndex } = z.object({ optionIndex: z.number().int().min(0).max(10) }).parse(request.body);
  const sticker = await prisma.storySticker.findFirst({
    where: { id: stickerId, storyId, story: { expiresAt: { gt: new Date() } } }
  });
  if (!sticker) throw new HttpError(404, "Story sticker not found");
  const payload = (typeof sticker.payload === "object" && sticker.payload !== null && !Array.isArray(sticker.payload))
    ? { ...(sticker.payload as Record<string, unknown>) }
    : {};
  const votes = Array.isArray(payload.votes) ? payload.votes.map((value) => Number(value) || 0) : [];
  if (optionIndex >= votes.length) throw new HttpError(400, "Invalid poll option");
  votes[optionIndex] = (votes[optionIndex] ?? 0) + 1;
  payload.votes = votes;
  const updated = await prisma.storySticker.update({
    where: { id: sticker.id },
    data: { payload: payload as Prisma.InputJsonValue }
  });
  response.json({ sticker: updated });
});
