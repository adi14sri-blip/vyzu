import { Audience, FollowStatus, PostKind } from "@prisma/client";
import { createHash } from "node:crypto";
import { Router, type Request } from "express";
import { Readable } from "node:stream";
import { z } from "zod";
import { getAuthenticatedUser, optionalAuthenticate } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { pixelfedSyncStatus, syncPixelfedReels } from "../pixelfed.service";
import { assertCanViewPost } from "../posts.access";
import { redis } from "../redis";
import {
  GUEST_REEL_LIMIT,
  buildReelInclude,
  readGuestReelQuota,
  readReelMeta,
  readReelViews,
  recordGuestReelWatch,
  reelViewKey,
  scoreReel,
  toCommentDto,
  toReelDto
} from "../reels.service";

export const reelMediaProxyRouter = Router();
export const publicReelsRouter = Router();
export const reelsRouter = Router();

const MAX_CANDIDATES = 160;
const GUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Stable per-guest key. Clients send `x-guest-id` (stored locally on first
 * visit); requests without it fall back to an IP + user-agent derived key so
 * the limit cannot be bypassed by simply omitting the header.
 */
function guestIdentifier(request: Request): string {
  const provided = (request.header("x-guest-id") ?? "").trim();
  if (GUEST_ID_PATTERN.test(provided)) return provided;
  const ip = request.ip || request.socket.remoteAddress || "unknown";
  const userAgent = request.header("user-agent") ?? "";
  const digest = createHash("sha256").update(`${ip}|${userAgent}`).digest("hex").slice(0, 32);
  return `anon_${digest}`;
}

async function assertCanGuestViewReel(postId: string) {
  const post = await prisma.post.findFirst({
    where: {
      id: postId,
      kind: PostKind.VIDEO,
      deletedAt: null,
      publishedAt: { not: null },
      audience: Audience.PUBLIC,
      groupId: null,
      author: { isPrivate: false, deletedAt: null }
    },
    select: { id: true }
  });
  if (!post) throw new HttpError(404, "Post not found");
}

publicReelsRouter.get("/", optionalAuthenticate, async (request, response) => {
  const viewer = request.user ?? null;
  const query = z.object({
    topic: z.string().trim().max(30).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(30)
  }).parse(request.query);
  await syncPixelfedReels();
  const guestId = viewer ? null : guestIdentifier(request);
  const [follows, posts] = await Promise.all([
    viewer
      ? prisma.follow.findMany({
        where: { followerId: viewer.id, status: FollowStatus.ACCEPTED },
        select: { followingId: true }
      })
      : Promise.resolve([]),
    prisma.post.findMany({
      where: {
        kind: PostKind.VIDEO,
        deletedAt: null,
        publishedAt: { not: null },
        OR: viewer
          ? [
            { audience: Audience.PUBLIC, groupId: null, author: { isPrivate: false, deletedAt: null } },
            { authorId: viewer.id }
          ]
          : [
            { audience: Audience.PUBLIC, groupId: null, author: { isPrivate: false, deletedAt: null } }
          ]
      },
      orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
      take: MAX_CANDIDATES,
      include: buildReelInclude(viewer?.id ?? null)
    })
  ]);
  const followedIds = new Set(follows.map((follow) => follow.followingId));
  const views = await readReelViews(posts.map((post) => post.id));
  const topic = query.topic?.toLowerCase().replace(/^#/, "").replace(/^\+?\s*/, "").trim();
  const isForYou = !topic || topic === "foryou" || topic === "for you";
  const reels = posts
    .map((post) => toReelDto(post, { viewerId: viewer?.id ?? null, followedIds, views: views.get(post.id) ?? 0 }))
    .filter((reel) => {
      if (reel.source !== "pixelfed" && !reel.video.assetId) return false;
      if (isForYou) return true;
      return reel.tags.includes(topic) || reel.caption.toLowerCase().includes(`#${topic}`);
    })
    .sort((left, right) => scoreReel(right) - scoreReel(left));
  const tagCounts = new Map<string, number>();
  for (const reel of reels) {
    for (const tag of reel.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  const topics = [...tagCounts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 12)
    .map(([tag]) => tag);
  const guestQuota = guestId ? await readGuestReelQuota(guestId) : null;
  const limit = guestQuota ? Math.min(query.limit, GUEST_REEL_LIMIT) : query.limit;
  response.json({
    items: reels.slice(0, limit),
    total: reels.length,
    topics,
    pixelfed: pixelfedSyncStatus(),
    ...(guestQuota ? { guest: guestQuota } : {})
  });
});

publicReelsRouter.post("/:postId/view", optionalAuthenticate, async (request, response) => {
  const viewer = request.user ?? null;
  const { postId } = z.object({ postId: z.string().min(1) }).parse(request.params);
  let guestQuota = null;
  if (viewer) {
    await assertCanViewPost(postId, viewer.id);
  } else {
    await assertCanGuestViewReel(postId);
    const recorded = await recordGuestReelWatch(guestIdentifier(request), postId);
    if (!recorded.allowed) {
      response.status(403).json({
        error: `You have watched all ${recorded.quota.limit} free reels. Sign in to keep watching.`,
        code: "GUEST_REEL_LIMIT_REACHED",
        guest: recorded.quota
      });
      return;
    }
    guestQuota = recorded.quota;
  }
  let views = 0;
  try {
    views = await redis.incr(reelViewKey(postId));
  } catch (error) {
    console.error("Unable to record reel view:", error);
  }
  response.json(guestQuota ? { views, guest: guestQuota } : { views });
});

reelsRouter.post("/sync", async (_request, response) => {
  const synced = await syncPixelfedReels({ force: true });
  response.json({ synced, pixelfed: pixelfedSyncStatus() });
});

reelsRouter.get("/:postId/comments", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { postId } = z.object({ postId: z.string().min(1) }).parse(request.params);
  await assertCanViewPost(postId, viewer.id);
  const comments = await prisma.comment.findMany({
    where: { postId, deletedAt: null },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 120,
    include: { author: { select: { id: true, username: true, displayName: true } } }
  });
  response.json({ items: comments.map(toCommentDto) });
});

reelsRouter.post("/:postId/save", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { postId } = z.object({ postId: z.string().min(1) }).parse(request.params);
  await assertCanViewPost(postId, viewer.id);
  await prisma.postSave.upsert({
    where: { postId_userId: { postId, userId: viewer.id } },
    update: {},
    create: { postId, userId: viewer.id }
  });
  response.status(201).json({ saved: true });
});

reelsRouter.delete("/:postId/save", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { postId } = z.object({ postId: z.string().min(1) }).parse(request.params);
  await assertCanViewPost(postId, viewer.id);
  await prisma.postSave.deleteMany({ where: { postId, userId: viewer.id } });
  response.json({ saved: false });
});

reelMediaProxyRouter.get("/:assetId", async (request, response) => {
  const { assetId } = z.object({ assetId: z.string().min(1).max(128) }).parse(request.params);
  const asset = await prisma.mediaAsset.findFirst({
    where: { id: assetId, kind: "VIDEO", status: "READY", deletedAt: null },
    select: { metadata: true }
  });
  const meta = readReelMeta(asset?.metadata);
  const upstreamUrl = meta.source === "pixelfed" ? meta.playbackUrl : null;
  if (!upstreamUrl || !upstreamUrl.startsWith("https://")) {
    throw new HttpError(404, "Reel media not found");
  }
  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), 20_000);
  let upstream: Response;
  try {
    const headers: Record<string, string> = {
      "user-agent": "Mozilla/5.0 (compatible; VyzuReels/1.0)",
      "accept": "video/*,*/*;q=0.8"
    };
    if (typeof request.headers.range === "string") headers.range = request.headers.range;
    upstream = await fetch(upstreamUrl, { headers, redirect: "follow", signal: controller.signal });
  } catch (error) {
    clearTimeout(connectTimer);
    console.error("Reel media upstream fetch failed:", error instanceof Error ? error.message : error);
    throw new HttpError(502, "Reel source is unavailable right now");
  }
  clearTimeout(connectTimer);
  if (!upstream.ok && upstream.status !== 206) {
    throw new HttpError(502, `Reel source responded with ${upstream.status}`);
  }
  response.status(upstream.status);
  response.setHeader("content-type", upstream.headers.get("content-type") ?? "video/mp4");
  response.setHeader("accept-ranges", upstream.headers.get("accept-ranges") ?? "bytes");
  response.setHeader("cache-control", "public, max-age=600");
  response.setHeader("cross-origin-resource-policy", "cross-origin");
  response.setHeader("access-control-allow-origin", "*");
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) response.setHeader("content-length", contentLength);
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) response.setHeader("content-range", contentRange);
  if (!upstream.body) {
    response.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  request.on("close", () => controller.abort());
  stream.on("error", () => {
    if (!response.headersSent) response.status(502);
    response.end();
  });
  stream.pipe(response);
});
