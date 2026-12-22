import { Audience } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { rankFeed } from "../feed.service";
import { getAtprotoVideoFeed, getBlueskyFeed } from "../bluesky.service";
import { getPeerTubeFeed } from "../peertube.service";
import { getPixabayFeed } from "../pixabay.service";
import { redisRateLimit } from "../rate-limit";

export const feedRouter = Router();

const peerTubeFeedLimiter = redisRateLimit({ windowMs: 60_000, limit: 60, namespace: "peertube-feed" });
const peerTubeReportLimiter = redisRateLimit({ windowMs: 10 * 60_000, limit: 40, namespace: "peertube-report" });
const blueskyFeedLimiter = redisRateLimit({ windowMs: 60_000, limit: 60, namespace: "bluesky-feed" });
const atprotoVideoFeedLimiter = redisRateLimit({ windowMs: 60_000, limit: 60, namespace: "atproto-video-feed" });
const pixabayFeedLimiter = redisRateLimit({ windowMs: 60_000, limit: 60, namespace: "pixabay-feed" });
const externalReportLimiter = redisRateLimit({ windowMs: 10 * 60_000, limit: 40, namespace: "external-report" });

/** Shared rotating pagination params for external feeds: cursor, limit, seed, rotate. */
const externalFeedQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(256).optional(),
  limit: z.coerce.number().int().min(1).max(60).optional(),
  seed: z.union([z.string().trim().min(1).max(64), z.coerce.number().finite()]).optional(),
  rotate: z.enum(["true", "1", "false", "0"]).optional()
});

function externalFeedParams(query: unknown) {
  const parsed = externalFeedQuerySchema.parse(query);
  return {
    ...(parsed.cursor ? { cursor: parsed.cursor } : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
    ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
    ...(parsed.rotate === "true" || parsed.rotate === "1" ? { rotate: true } : {})
  };
}

/** GET /v1/feed/peertube — authenticated, server-filtered PeerTube feed. */
feedRouter.get("/peertube", peerTubeFeedLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const account = await prisma.user.findFirst({
    where: { id: user.id, deletedAt: null },
    select: { ageTier: true }
  });
  if (!account) throw new HttpError(401, "User account is unavailable");
  const feed = await getPeerTubeFeed({ ageTier: account.ageTier, ...externalFeedParams(request.query) });
  response.json(feed);
});

/** GET /v1/feed/bluesky — authenticated, server-filtered public Bluesky feed. */
feedRouter.get("/bluesky", blueskyFeedLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const account = await prisma.user.findFirst({
    where: { id: user.id, deletedAt: null },
    select: { ageTier: true }
  });
  if (!account) throw new HttpError(401, "User account is unavailable");
  const feed = await getBlueskyFeed({ ageTier: account.ageTier, ...externalFeedParams(request.query) });
  response.json(feed);
});

/** GET /v1/feed/atproto-video — authenticated, server-filtered AT Protocol / Skylight video feed. */
feedRouter.get("/atproto-video", atprotoVideoFeedLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const account = await prisma.user.findFirst({
    where: { id: user.id, deletedAt: null },
    select: { ageTier: true }
  });
  if (!account) throw new HttpError(401, "User account is unavailable");
  const feed = await getAtprotoVideoFeed({ ageTier: account.ageTier, ...externalFeedParams(request.query) });
  response.json(feed);
});

/** GET /v1/feed/pixabay — optional Pixabay source; returns { configured: false } when unset. */
feedRouter.get("/pixabay", pixabayFeedLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const account = await prisma.user.findFirst({
    where: { id: user.id, deletedAt: null },
    select: { ageTier: true }
  });
  if (!account) throw new HttpError(401, "User account is unavailable");
  const feed = await getPixabayFeed({ ageTier: account.ageTier });
  response.json(feed);
});

const peerTubeReportSchema = z.object({
  videoId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  instance: z.string().trim().min(1).max(253),
  reason: z.string().trim().min(1).max(80).optional()
});

/** POST /v1/feed/peertube/report — logs a moderation flag for a PeerTube video. */
feedRouter.post("/peertube/report", peerTubeReportLimiter, async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const input = peerTubeReportSchema.parse(request.body);
  const instance = input.instance.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").slice(0, 120);
  if (!instance) throw new HttpError(400, "A valid PeerTube instance is required");
  const targetId = `${instance}/${input.videoId}`.slice(0, 128);
  await prisma.report.create({
    data: {
      reporterId: viewer.id,
      targetType: "PEERTUBE",
      targetId,
      reason: input.reason ?? "PEERTUBE_REPORT"
    }
  });
  response.status(201).json({ reported: true });
});

const externalReportSchema = z.object({
  source: z.enum(["BLUESKY", "PEERTUBE"]),
  id: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9:._~-]+$/),
  url: z.string().trim().url().max(500).optional(),
  reason: z.string().trim().min(1).max(80).optional()
});

/** POST /v1/feed/external/report — logs a moderation flag for an external Bluesky/PeerTube item. */
feedRouter.post("/external/report", externalReportLimiter, async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const input = externalReportSchema.parse(request.body);
  await prisma.report.create({
    data: {
      reporterId: viewer.id,
      targetType: input.source,
      targetId: input.id,
      reason: input.reason ?? `${input.source}_REPORT`,
      details: input.url ? `Source URL: ${input.url}`.slice(0, 2000) : null
    }
  });
  response.status(201).json({ reported: true });
});

const postReportSchema = z.object({
  postId: z.string().trim().min(1).max(64),
  reason: z.string().trim().min(1).max(80).optional()
});

/** POST /v1/feed/posts/report — logs a moderation flag for a native Vyzu post. */
feedRouter.post("/posts/report", externalReportLimiter, async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const input = postReportSchema.parse(request.body);
  const post = await prisma.post.findFirst({
    where: { id: input.postId, deletedAt: null },
    select: { id: true }
  });
  if (!post) throw new HttpError(404, "Post not found");
  await prisma.report.create({
    data: {
      reporterId: viewer.id,
      targetType: "POST",
      targetId: post.id,
      reason: input.reason ?? "POST_REPORT"
    }
  });
  response.status(201).json({ reported: true });
});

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
