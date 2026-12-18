import { Audience } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { rankFeed } from "../feed.service";

export const feedRouter = Router();

feedRouter.get("/", async (request, response) => {
  const userId = getAuthenticatedUser(request).id;
  const query = z.object({
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20)
  }).parse(request.query);
  const followees = await prisma.follow.findMany({
    where: { followerId: userId, status: "ACCEPTED" },
    select: { followingId: true }
  });
  const followedIds = followees.map(({ followingId }) => followingId);
  const groupMemberships = await prisma.groupMember.findMany({
    where: { userId },
    select: { groupId: true }
  });
  const groupIds = groupMemberships.map(({ groupId }) => groupId);
  const closeFriendLinks = await prisma.closeFriend.findMany({
    where: { memberId: userId },
    select: { ownerId: true }
  });
  const closeFriendOwnerIds = closeFriendLinks.map(({ ownerId }) => ownerId);
  const blocks = await prisma.userBlock.findMany({
    where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
    select: { blockerId: true, blockedId: true }
  });
  const blockedIds = blocks.map((block) => block.blockerId === userId ? block.blockedId : block.blockerId);
  const candidates = await prisma.post.findMany({
    where: {
      deletedAt: null,
      publishedAt: { not: null },
      authorId: { notIn: blockedIds },
      OR: [
        { audience: Audience.PUBLIC, groupId: null, author: { isPrivate: false } },
        { authorId: { in: followedIds }, groupId: null, audience: { in: [Audience.FOLLOWERS, Audience.PUBLIC] } },
        { authorId: { in: closeFriendOwnerIds }, audience: Audience.CLOSE_FRIENDS, groupId: null },
        { groupId: { in: groupIds }, audience: { in: [Audience.GROUP, Audience.PUBLIC] } },
        { authorId: userId },
        { collaborators: { some: { userId, acceptedAt: { not: null } } } }
      ]
    },
    take: 100,
    orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
    include: {
      author: { select: { id: true, username: true, displayName: true, isVerified: true, avatar: true } },
      media: { orderBy: { position: "asc" }, include: { mediaAsset: true } },
      reactions: { where: { userId }, select: { type: true } },
      _count: { select: { reactions: true, comments: true, reposts: true } }
    }
  });
  const ranked = rankFeed(candidates, new Set(followedIds));
  const cursorIndex = query.cursor ? ranked.findIndex((post) => post.id === query.cursor) : -1;
  const offset = cursorIndex >= 0 ? cursorIndex + 1 : 0;
  const page = ranked.slice(offset, offset + query.limit);
  response.json({
    items: page,
    nextCursor: offset + page.length < ranked.length ? page.at(-1)?.id ?? null : null
  });
});
