import { FollowStatus, NotificationKind } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { broadcastNotification, createNotification } from "../notifications.service";

export const usersRouter = Router();

usersRouter.get("/search", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { q } = z.object({ q: z.string().trim().min(1).max(30) }).parse(request.query);
  const blocks = await prisma.userBlock.findMany({
    where: { OR: [{ blockerId: viewer.id }, { blockedId: viewer.id }] },
    select: { blockerId: true, blockedId: true }
  });
  const blockedIds = blocks.map((block) => block.blockerId === viewer.id ? block.blockedId : block.blockerId);
  const users = await prisma.user.findMany({
    where: {
      id: { notIn: [viewer.id, ...blockedIds] },
      deletedAt: null,
      OR: [
        { isPrivate: false },
        { incomingFollows: { some: { followerId: viewer.id, status: FollowStatus.ACCEPTED } } }
      ],
      AND: [{
        OR: [
          { username: { startsWith: q, mode: "insensitive" } },
          { displayName: { contains: q, mode: "insensitive" } }
        ]
      }]
    },
    select: { id: true, username: true, displayName: true, isVerified: true },
    orderBy: [{ isVerified: "desc" }, { username: "asc" }],
    take: 8
  });
  response.json({ items: users });
});

usersRouter.get("/:username", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { username } = z.object({ username: z.string().min(1).max(30) }).parse(request.params);
  const profile = await prisma.user.findFirst({
    where: { username: username.toLowerCase(), deletedAt: null },
    select: {
      id: true,
      username: true,
      displayName: true,
      bio: true,
      website: true,
      isPrivate: true,
      isVerified: true,
      isCreator: true,
      avatar: true,
      createdAt: true,
      _count: { select: { incomingFollows: true, outgoingFollows: true, posts: true } }
    }
  });
  if (!profile) throw new HttpError(404, "User not found");
  const [following, blocked] = await Promise.all([
    prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: viewer.id, followingId: profile.id } },
      select: { status: true }
    }),
    prisma.userBlock.findFirst({
      where: {
        OR: [
          { blockerId: viewer.id, blockedId: profile.id },
          { blockerId: profile.id, blockedId: viewer.id }
        ]
      },
      select: { id: true }
    })
  ]);
  if (blocked) throw new HttpError(404, "User not found");
  const canView = viewer.id === profile.id || !profile.isPrivate || following?.status === FollowStatus.ACCEPTED;
  response.json({
    profile: {
      ...profile,
      _count: canView ? profile._count : { incomingFollows: profile._count.incomingFollows, outgoingFollows: profile._count.outgoingFollows, posts: 0 },
      isFollowing: following?.status === FollowStatus.ACCEPTED,
      followRequestPending: following?.status === FollowStatus.PENDING,
      isVisible: canView
    }
  });
});

usersRouter.post("/:userId/follow", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { userId } = z.object({ userId: z.string().min(1) }).parse(request.params);
  if (userId === viewer.id) throw new HttpError(400, "You cannot follow yourself");
  const target = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: { id: true, isPrivate: true }
  });
  if (!target) throw new HttpError(404, "User not found");
  const blocked = await prisma.userBlock.findFirst({
    where: {
      OR: [
        { blockerId: viewer.id, blockedId: target.id },
        { blockerId: target.id, blockedId: viewer.id }
      ]
    }
  });
  if (blocked) throw new HttpError(404, "User not found");
  const existing = await prisma.follow.findUnique({
    where: { followerId_followingId: { followerId: viewer.id, followingId: target.id } },
    select: { status: true }
  });
  const { follow, notification } = await prisma.$transaction(async (transaction) => {
    const relation = await transaction.follow.upsert({
      where: { followerId_followingId: { followerId: viewer.id, followingId: target.id } },
      create: {
        followerId: viewer.id,
        followingId: target.id,
        status: target.isPrivate ? FollowStatus.PENDING : FollowStatus.ACCEPTED
      },
      update: {}
    });
    const createdNotification = !existing
      ? await createNotification(transaction, {
        recipientId: target.id,
        actorId: viewer.id,
        kind: target.isPrivate ? NotificationKind.FOLLOW_REQUEST : NotificationKind.FOLLOW,
        entityType: "user",
        entityId: viewer.id
      })
      : null;
    return { follow: relation, notification: createdNotification };
  });
  if (notification) broadcastNotification(notification);
  response.status(201).json({ status: follow.status });
});

usersRouter.delete("/:userId/follow", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { userId } = z.object({ userId: z.string().min(1) }).parse(request.params);
  await prisma.follow.deleteMany({ where: { followerId: viewer.id, followingId: userId } });
  response.status(204).end();
});

usersRouter.post("/:userId/follow-requests/accept", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { userId: followerId } = z.object({ userId: z.string().min(1) }).parse(request.params);
  const pending = await prisma.follow.findFirst({
    where: { followerId, followingId: viewer.id, status: FollowStatus.PENDING },
    select: { id: true }
  });
  if (!pending) throw new HttpError(404, "Pending follow request not found");
  const notification = await prisma.$transaction(async (transaction) => {
    await transaction.follow.update({
      where: { followerId_followingId: { followerId, followingId: viewer.id } },
      data: { status: FollowStatus.ACCEPTED }
    });
    return createNotification(transaction, {
      recipientId: followerId,
      actorId: viewer.id,
      kind: NotificationKind.FOLLOW,
      entityType: "user",
      entityId: viewer.id
    });
  });
  broadcastNotification(notification);
  response.status(204).end();
});

usersRouter.delete("/:userId/follow-requests", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { userId: followerId } = z.object({ userId: z.string().min(1) }).parse(request.params);
  await prisma.follow.deleteMany({
    where: { followerId, followingId: viewer.id, status: FollowStatus.PENDING }
  });
  response.status(204).end();
});

usersRouter.put("/:userId/block", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { userId: blockedId } = z.object({ userId: z.string().min(1) }).parse(request.params);
  if (blockedId === viewer.id) throw new HttpError(400, "You cannot block yourself");
  if (!(await prisma.user.findFirst({ where: { id: blockedId, deletedAt: null }, select: { id: true } }))) {
    throw new HttpError(404, "User not found");
  }
  await prisma.$transaction([
    prisma.userBlock.upsert({
      where: { blockerId_blockedId: { blockerId: viewer.id, blockedId } },
      create: { blockerId: viewer.id, blockedId },
      update: {}
    }),
    prisma.follow.deleteMany({
      where: {
        OR: [
          { followerId: viewer.id, followingId: blockedId },
          { followerId: blockedId, followingId: viewer.id }
        ]
      }
    }),
    prisma.closeFriend.deleteMany({
      where: {
        OR: [
          { ownerId: viewer.id, memberId: blockedId },
          { ownerId: blockedId, memberId: viewer.id }
        ]
      }
    })
  ]);
  response.status(204).end();
});

usersRouter.delete("/:userId/block", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { userId: blockedId } = z.object({ userId: z.string().min(1) }).parse(request.params);
  await prisma.userBlock.deleteMany({ where: { blockerId: viewer.id, blockedId } });
  response.status(204).end();
});

usersRouter.get("/:username/posts", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { username } = z.object({ username: z.string().min(1).max(30) }).parse(request.params);
  const target = await prisma.user.findFirst({
    where: { username: username.toLowerCase(), deletedAt: null },
    select: { id: true, isPrivate: true }
  });
  if (!target) throw new HttpError(404, "User not found");
  const [follow, block] = await Promise.all([
    prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: viewer.id, followingId: target.id } },
      select: { status: true }
    }),
    prisma.userBlock.findFirst({
      where: {
        OR: [
          { blockerId: viewer.id, blockedId: target.id },
          { blockerId: target.id, blockedId: viewer.id }
        ]
      },
      select: { id: true }
    })
  ]);
  if (block) throw new HttpError(404, "User not found");
  if (target.isPrivate && viewer.id !== target.id && follow?.status !== FollowStatus.ACCEPTED) {
    throw new HttpError(403, "Follow this private account to view posts");
  }
  const [closeFriend, blockedAuthors] = await Promise.all([
    prisma.closeFriend.findUnique({
      where: { ownerId_memberId: { ownerId: target.id, memberId: viewer.id } },
      select: { id: true }
    }),
    prisma.userBlock.findMany({
      where: { OR: [{ blockerId: viewer.id }, { blockedId: viewer.id }] },
      select: { blockerId: true, blockedId: true }
    })
  ]);
  const hiddenAuthorIds = blockedAuthors.map((block) => block.blockerId === viewer.id ? block.blockedId : block.blockerId);
  const posts = await prisma.post.findMany({
    where: {
      authorId: { equals: target.id, notIn: hiddenAuthorIds },
      deletedAt: null,
      publishedAt: { not: null },
      OR: [
        { audience: "PUBLIC", groupId: null, author: { isPrivate: false } },
        ...(follow?.status === FollowStatus.ACCEPTED ? [{ audience: "FOLLOWERS" as const, groupId: null }] : []),
        ...(closeFriend ? [{ audience: "CLOSE_FRIENDS" as const, groupId: null }] : []),
        ...(viewer.id === target.id ? [{ authorId: target.id }] : [])
      ]
    },
    orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
    take: 30,
    include: {
      media: { orderBy: { position: "asc" }, include: { mediaAsset: true } },
      _count: { select: { reactions: true, comments: true } }
    }
  });
  response.json({ items: posts });
});
