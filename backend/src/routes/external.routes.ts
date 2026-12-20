import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { getBlueskyThread, getPeerTubeComments } from "../external-comments.service";
import { prismaExternalInteractionStore } from "../external-interactions.prisma";
import {
  bookmarkExternalItem,
  createVyzuExternalComment,
  deleteVyzuExternalComment,
  getBatchInteractionSummaries,
  getExternalBookmarks,
  getExternalInteractionSummary,
  likeExternalItem,
  listExternalComments,
  parseExternalId,
  parseExternalSource,
  unbookmarkExternalItem,
  unlikeExternalItem
} from "../external-interactions.service";
import { redisRateLimit } from "../rate-limit";

/**
 * Real external comment proxies + native in-app interactions, mounted under
 * `/v1/feed` behind `authenticate`.
 */
export const externalFeedRouter = Router();

const externalStore = prismaExternalInteractionStore;

const externalCommentsLimiter = redisRateLimit({ windowMs: 60_000, limit: 90, namespace: "external-comments" });
const externalReadLimiter = redisRateLimit({ windowMs: 60_000, limit: 180, namespace: "external-read" });
const externalWriteLimiter = redisRateLimit({ windowMs: 60_000, limit: 90, namespace: "external-write" });

async function viewerAgeTier(userId: string) {
  const account = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: { ageTier: true }
  });
  if (!account) throw new HttpError(401, "User account is unavailable");
  return account.ageTier;
}

/** GET /v1/feed/peertube/:instance/:videoId/comments — safe PeerTube comment proxy. */
externalFeedRouter.get("/peertube/:instance/:videoId/comments", externalCommentsLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const params = z.object({
    instance: z.string().trim().min(1).max(253),
    videoId: z.string().trim().min(1).max(64)
  }).parse(request.params);
  const ageTier = await viewerAgeTier(user.id);
  const result = await getPeerTubeComments({
    instance: params.instance,
    videoId: params.videoId,
    ageTier
  });
  response.json(result);
});

/** GET /v1/feed/bluesky/thread?uri=... — safe public Bluesky reply proxy. */
externalFeedRouter.get("/bluesky/thread", externalCommentsLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const query = z.object({ uri: z.string().trim().min(1).max(500) }).parse(request.query);
  const ageTier = await viewerAgeTier(user.id);
  const result = await getBlueskyThread({ uri: query.uri, ageTier });
  response.json(result);
});

const batchSchema = z.object({
  items: z.array(z.object({
    source: z.enum(["peertube", "bluesky", "open-web"]),
    externalId: z.string().trim().min(3).max(200)
  })).max(120)
});

/** POST /v1/feed/external/interactions/batch — live Vyzu counts/flags for visible items. */
externalFeedRouter.post("/external/interactions/batch", externalReadLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = batchSchema.parse(request.body);
  const items = input.items.map((item) => ({
    source: item.source,
    externalId: parseExternalId(item.externalId)
  }));
  const summaries = await getBatchInteractionSummaries(externalStore, { items, userId: user.id });
  response.json({ items: summaries });
});

/** GET /v1/feed/external/bookmarks — the viewer's saved external items. */
externalFeedRouter.get("/external/bookmarks", externalReadLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const query = z.object({ limit: z.coerce.number().int().min(1).max(120).default(60) }).parse(request.query);
  const result = await getExternalBookmarks(externalStore, user.id, query.limit);
  response.json(result);
});

/** GET /v1/feed/external/:source/:externalId/interactions */
externalFeedRouter.get("/external/:source/:externalId/interactions", externalReadLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const source = parseExternalSource(request.params.source);
  const externalId = parseExternalId(request.params.externalId);
  const summary = await getExternalInteractionSummary(externalStore, {
    source: source.db,
    externalId,
    userId: user.id
  });
  response.json(summary);
});

/** PUT /v1/feed/external/:source/:externalId/like */
externalFeedRouter.put("/external/:source/:externalId/like", externalWriteLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const source = parseExternalSource(request.params.source);
  const externalId = parseExternalId(request.params.externalId);
  const result = await likeExternalItem(externalStore, { source: source.db, externalId, userId: user.id });
  response.json(result);
});

/** DELETE /v1/feed/external/:source/:externalId/like */
externalFeedRouter.delete("/external/:source/:externalId/like", externalWriteLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const source = parseExternalSource(request.params.source);
  const externalId = parseExternalId(request.params.externalId);
  const result = await unlikeExternalItem(externalStore, { source: source.db, externalId, userId: user.id });
  response.json(result);
});

const bookmarkSchema = z.object({
  title: z.string().trim().max(300).optional(),
  url: z.string().trim().max(600).optional(),
  thumbnailUrl: z.string().trim().max(600).optional()
});

/** PUT /v1/feed/external/:source/:externalId/bookmark */
externalFeedRouter.put("/external/:source/:externalId/bookmark", externalWriteLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const source = parseExternalSource(request.params.source);
  const externalId = parseExternalId(request.params.externalId);
  const input = bookmarkSchema.parse(request.body ?? {});
  const result = await bookmarkExternalItem(externalStore, {
    source: source.db,
    externalId,
    userId: user.id,
    title: input.title ?? null,
    url: input.url ?? null,
    thumbnailUrl: input.thumbnailUrl ?? null
  });
  response.json(result);
});

/** DELETE /v1/feed/external/:source/:externalId/bookmark */
externalFeedRouter.delete("/external/:source/:externalId/bookmark", externalWriteLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const source = parseExternalSource(request.params.source);
  const externalId = parseExternalId(request.params.externalId);
  const result = await unbookmarkExternalItem(externalStore, { source: source.db, externalId, userId: user.id });
  response.json(result);
});

/** GET /v1/feed/external/:source/:externalId/comments — native Vyzu community replies. */
externalFeedRouter.get("/external/:source/:externalId/comments", externalReadLimiter, async (request, response) => {
  const source = parseExternalSource(request.params.source);
  const externalId = parseExternalId(request.params.externalId);
  const result = await listExternalComments(externalStore, { source: source.db, externalId });
  response.json(result);
});

const createCommentSchema = z.object({
  body: z.string().min(1).max(4000),
  parentId: z.string().trim().max(200).optional().nullable()
});

/** POST /v1/feed/external/:source/:externalId/comments — post a Vyzu community reply. */
externalFeedRouter.post("/external/:source/:externalId/comments", externalWriteLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const source = parseExternalSource(request.params.source);
  const externalId = parseExternalId(request.params.externalId);
  const input = createCommentSchema.parse(request.body ?? {});
  const ageTier = await viewerAgeTier(user.id);
  if (ageTier === "UNDER_13") throw new HttpError(403, "Comments are unavailable for this age group.");
  const result = await createVyzuExternalComment(externalStore, {
    source: source.db,
    externalId,
    userId: user.id,
    body: input.body,
    parentId: input.parentId,
    ageTier
  });
  response.status(201).json(result);
});

/** DELETE /v1/feed/external/:source/:externalId/comments/:commentId */
externalFeedRouter.delete("/external/:source/:externalId/comments/:commentId", externalWriteLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const source = parseExternalSource(request.params.source);
  const externalId = parseExternalId(request.params.externalId);
  const commentId = parseExternalId(request.params.commentId);
  const result = await deleteVyzuExternalComment(externalStore, {
    source: source.db,
    externalId,
    commentId,
    userId: user.id
  });
  response.json(result);
});
