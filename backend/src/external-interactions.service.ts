import type { AgeTier } from "@prisma/client";
import { containsBlockedKeyword, getPeerTubeBlockedKeywords } from "./peertube.service";
import { HttpError } from "./errors";
import { EXTERNAL_COMMENT_MAX_LENGTH, sanitizePlainText } from "./external-comments.service";
import { syncToOrigin, type OriginProvider } from "./external-sync.service";

/**
 * Native in-app interactions (Likes, Comments, Bookmarks) for external
 * PeerTube / Bluesky / Open Web items. All data lives in Vyzu keyed by
 * `(source, externalId)`; nothing here claims or performs a write to the
 * origin service (see `syncToOrigin`).
 */
export type ExternalSourceDb = "PEERTUBE" | "BLUESKY" | "OPEN_WEB";
export type ExternalSourceSlug = "peertube" | "bluesky" | "open-web";

export const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9:._~-]{3,200}$/;
const SLUG_TO_DB: Record<ExternalSourceSlug, ExternalSourceDb> = {
  peertube: "PEERTUBE",
  bluesky: "BLUESKY",
  "open-web": "OPEN_WEB"
};

export function parseExternalSource(raw: unknown): { slug: ExternalSourceSlug; db: ExternalSourceDb } {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "peertube" || value === "bluesky" || value === "open-web") {
    return { slug: value, db: SLUG_TO_DB[value] };
  }
  throw new HttpError(400, "Unsupported external source");
}

export function parseExternalId(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!EXTERNAL_ID_PATTERN.test(value)) {
    throw new HttpError(400, "A valid external item id is required");
  }
  return value;
}

export interface ExternalInteractionUser {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface VyzuExternalComment {
  id: string;
  source: ExternalSourceDb;
  externalId: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  author: ExternalInteractionUser;
}

export interface ExternalBookmarkRecord {
  source: ExternalSourceDb;
  externalId: string;
  title: string | null;
  url: string | null;
  thumbnailUrl: string | null;
  createdAt: string;
}

export interface ExternalInteractionSummary {
  source: ExternalSourceDb;
  externalId: string;
  vyzuLikesCount: number;
  likedByMe: boolean;
  bookmarkedByMe: boolean;
  commentsCount: number;
}

export interface ExternalInteractionStore {
  readonly persistent: boolean;
  like(source: ExternalSourceDb, externalId: string, userId: string): Promise<void>;
  unlike(source: ExternalSourceDb, externalId: string, userId: string): Promise<void>;
  hasLiked(source: ExternalSourceDb, externalId: string, userId: string): Promise<boolean>;
  countLikes(source: ExternalSourceDb, externalId: string): Promise<number>;
  countLikesFor(items: ReadonlyArray<{ source: ExternalSourceDb; externalId: string }>): Promise<Map<string, number>>;
  likedAmong(items: ReadonlyArray<{ source: ExternalSourceDb; externalId: string }>, userId: string): Promise<Set<string>>;
  bookmark(
    source: ExternalSourceDb,
    externalId: string,
    userId: string,
    meta?: { title?: string | null; url?: string | null; thumbnailUrl?: string | null }
  ): Promise<void>;
  unbookmark(source: ExternalSourceDb, externalId: string, userId: string): Promise<void>;
  hasBookmarked(source: ExternalSourceDb, externalId: string, userId: string): Promise<boolean>;
  bookmarkedAmong(items: ReadonlyArray<{ source: ExternalSourceDb; externalId: string }>, userId: string): Promise<Set<string>>;
  listBookmarks(userId: string, limit: number): Promise<ExternalBookmarkRecord[]>;
  createComment(input: {
    source: ExternalSourceDb;
    externalId: string;
    authorId: string;
    parentId: string | null;
    body: string;
  }): Promise<VyzuExternalComment | null>;
  listComments(source: ExternalSourceDb, externalId: string): Promise<VyzuExternalComment[]>;
  countComments(source: ExternalSourceDb, externalId: string): Promise<number>;
  findComment(source: ExternalSourceDb, externalId: string, commentId: string): Promise<{ id: string; parentId: string | null } | null>;
  softDeleteComment(commentId: string, authorId: string): Promise<boolean>;
}

export function externalKey(source: ExternalSourceDb, externalId: string): string {
  return `${source}:${externalId}`;
}

function asOriginProvider(source: ExternalSourceDb): OriginProvider {
  return source;
}

function sanitizeMetaText(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = sanitizePlainText(raw, max).replace(/\s+/g, " ").trim();
  return cleaned || null;
}

function sanitizeMetaUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 600) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export async function likeExternalItem(
  store: ExternalInteractionStore,
  input: { source: ExternalSourceDb; externalId: string; userId: string }
) {
  await store.like(input.source, input.externalId, input.userId);
  const vyzuLikesCount = await store.countLikes(input.source, input.externalId);
  const originSync = await syncToOrigin({
    provider: asOriginProvider(input.source),
    action: "like",
    externalId: input.externalId
  });
  return { source: input.source, externalId: input.externalId, likedByMe: true, vyzuLikesCount, originSync };
}

export async function unlikeExternalItem(
  store: ExternalInteractionStore,
  input: { source: ExternalSourceDb; externalId: string; userId: string }
) {
  await store.unlike(input.source, input.externalId, input.userId);
  const vyzuLikesCount = await store.countLikes(input.source, input.externalId);
  const originSync = await syncToOrigin({
    provider: asOriginProvider(input.source),
    action: "unlike",
    externalId: input.externalId
  });
  return { source: input.source, externalId: input.externalId, likedByMe: false, vyzuLikesCount, originSync };
}

export async function bookmarkExternalItem(
  store: ExternalInteractionStore,
  input: {
    source: ExternalSourceDb;
    externalId: string;
    userId: string;
    title?: string | null;
    url?: string | null;
    thumbnailUrl?: string | null;
  }
) {
  const meta = {
    title: sanitizeMetaText(input.title, 300),
    url: sanitizeMetaUrl(input.url),
    thumbnailUrl: sanitizeMetaUrl(input.thumbnailUrl)
  };
  await store.bookmark(input.source, input.externalId, input.userId, meta);
  const originSync = await syncToOrigin({
    provider: asOriginProvider(input.source),
    action: "bookmark",
    externalId: input.externalId
  });
  return { source: input.source, externalId: input.externalId, bookmarkedByMe: true, originSync };
}

export async function unbookmarkExternalItem(
  store: ExternalInteractionStore,
  input: { source: ExternalSourceDb; externalId: string; userId: string }
) {
  await store.unbookmark(input.source, input.externalId, input.userId);
  const originSync = await syncToOrigin({
    provider: asOriginProvider(input.source),
    action: "unbookmark",
    externalId: input.externalId
  });
  return { source: input.source, externalId: input.externalId, bookmarkedByMe: false, originSync };
}

export async function listExternalComments(
  store: ExternalInteractionStore,
  input: { source: ExternalSourceDb; externalId: string }
) {
  const items = await store.listComments(input.source, input.externalId);
  const commentsCount = await store.countComments(input.source, input.externalId);
  return { source: input.source, externalId: input.externalId, items, total: commentsCount };
}

export async function createVyzuExternalComment(
  store: ExternalInteractionStore,
  input: {
    source: ExternalSourceDb;
    externalId: string;
    userId: string;
    body: unknown;
    parentId?: unknown;
    ageTier?: AgeTier;
    keywords?: readonly string[];
  }
) {
  const rawBody = typeof input.body === "string" ? input.body : "";
  const body = sanitizePlainText(rawBody, EXTERNAL_COMMENT_MAX_LENGTH).replace(/\n{3,}/g, "\n\n").trim();
  if (!body) throw new HttpError(400, "Write a comment first.");
  if (body.length < 1) throw new HttpError(400, "Write a comment first.");
  const keywords = input.keywords ?? getPeerTubeBlockedKeywords();
  if (containsBlockedKeyword(body, keywords)) {
    throw new HttpError(400, "That comment isn’t allowed under Vyzu’s safety rules.");
  }
  let parentId: string | null = null;
  if (input.parentId !== undefined && input.parentId !== null && input.parentId !== "") {
    const candidate = parseExternalId(input.parentId);
    const parent = await store.findComment(input.source, input.externalId, candidate);
    if (!parent) throw new HttpError(404, "The comment you’re replying to no longer exists.");
    parentId = parent.id;
  }
  const created = await store.createComment({
    source: input.source,
    externalId: input.externalId,
    authorId: input.userId,
    parentId,
    body
  });
  if (!created) throw new HttpError(404, "The comment you’re replying to no longer exists.");
  const commentsCount = await store.countComments(input.source, input.externalId);
  const originSync = await syncToOrigin({
    provider: asOriginProvider(input.source),
    action: "comment",
    externalId: input.externalId,
    body
  });
  return {
    comment: created,
    commentsCount,
    platform: store.persistent ? "VYZU" : "VYZU_EPHEMERAL",
    originSync
  };
}

export async function getExternalInteractionSummary(
  store: ExternalInteractionStore,
  input: { source: ExternalSourceDb; externalId: string; userId: string }
): Promise<ExternalInteractionSummary> {
  const [vyzuLikesCount, likedByMe, bookmarkedByMe, commentsCount] = await Promise.all([
    store.countLikes(input.source, input.externalId),
    store.hasLiked(input.source, input.externalId, input.userId),
    store.hasBookmarked(input.source, input.externalId, input.userId),
    store.countComments(input.source, input.externalId)
  ]);
  return {
    source: input.source,
    externalId: input.externalId,
    vyzuLikesCount,
    likedByMe,
    bookmarkedByMe,
    commentsCount
  };
}

export interface ExternalBatchItem {
  source: ExternalSourceSlug;
  externalId: string;
}

export interface ExternalBatchSummary extends ExternalInteractionSummary {
  slug: ExternalSourceSlug;
}

export async function getBatchInteractionSummaries(
  store: ExternalInteractionStore,
  input: { items: ReadonlyArray<ExternalBatchItem>; userId: string }
): Promise<ExternalBatchSummary[]> {
  const unique: Array<{ source: ExternalSourceDb; externalId: string; slug: ExternalSourceSlug; key: string }> = [];
  const seen = new Set<string>();
  for (const item of input.items) {
    const source = SLUG_TO_DB[item.source];
    if (!source) continue;
    if (!EXTERNAL_ID_PATTERN.test(item.externalId)) continue;
    const key = externalKey(source, item.externalId);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ source, externalId: item.externalId, slug: item.source, key });
  }
  const keys = unique.map((entry) => ({ source: entry.source, externalId: entry.externalId }));
  const [likeCounts, likedSet, bookmarkedSet, commentCounts] = await Promise.all([
    store.countLikesFor(keys),
    store.likedAmong(keys, input.userId),
    store.bookmarkedAmong(keys, input.userId),
    Promise.all(unique.map((entry) => store.countComments(entry.source, entry.externalId)))
  ]);
  return unique.map((entry, index) => ({
    source: entry.source,
    slug: entry.slug,
    externalId: entry.externalId,
    vyzuLikesCount: likeCounts.get(entry.key) ?? 0,
    likedByMe: likedSet.has(entry.key),
    bookmarkedByMe: bookmarkedSet.has(entry.key),
    commentsCount: commentCounts[index] ?? 0
  }));
}

export async function getExternalBookmarks(store: ExternalInteractionStore, userId: string, limit = 60) {
  const items = await store.listBookmarks(userId, Math.min(Math.max(limit, 1), 120));
  return { items };
}

export async function deleteVyzuExternalComment(
  store: ExternalInteractionStore,
  input: { source: ExternalSourceDb; externalId: string; commentId: string; userId: string }
) {
  const existing = await store.findComment(input.source, input.externalId, input.commentId);
  if (!existing) throw new HttpError(404, "Comment not found.");
  const removed = await store.softDeleteComment(existing.id, input.userId);
  if (!removed) throw new HttpError(403, "You can only delete your own comment.");
  const commentsCount = await store.countComments(input.source, input.externalId);
  return { deleted: true, commentsCount };
}
