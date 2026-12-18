import type { Prisma } from "@prisma/client";
import { redis } from "./redis";

export interface ReelMeta {
  source: "pixelfed" | null;
  externalStatusId: string | null;
  externalUsername: string | null;
  externalUrl: string | null;
  playbackUrl: string | null;
  previewUrl: string | null;
  avatarUrl: string | null;
  originalLikes: number;
  originalReplies: number;
  tags: string[];
  sound: string | null;
  width: number | null;
  height: number | null;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function readReelMeta(metadata: unknown): ReelMeta {
  const record = asRecord(metadata);
  const stringOrNull = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;
  const numberOrNull = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  const tags = Array.isArray(record.tags)
    ? record.tags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.toLowerCase())
    : [];
  return {
    source: record.source === "pixelfed" ? "pixelfed" : null,
    externalStatusId: stringOrNull(record.externalStatusId),
    externalUsername: stringOrNull(record.externalUsername),
    externalUrl: stringOrNull(record.externalUrl),
    playbackUrl: stringOrNull(record.playbackUrl),
    previewUrl: stringOrNull(record.previewUrl),
    avatarUrl: stringOrNull(record.avatarUrl),
    originalLikes: numberOrNull(record.originalLikes) ?? 0,
    originalReplies: numberOrNull(record.originalReplies) ?? 0,
    tags,
    sound: stringOrNull(record.sound),
    width: numberOrNull(record.width),
    height: numberOrNull(record.height)
  };
}

export function buildReelInclude(viewerId: string | null) {
  const viewerIds = viewerId ? [viewerId] : [];
  return {
    author: { select: { id: true, username: true, displayName: true, isVerified: true } },
    media: { orderBy: { position: "asc" as const }, include: { mediaAsset: true } },
    reactions: { where: { userId: { in: viewerIds } }, select: { type: true } },
    saves: { where: { userId: { in: viewerIds } }, select: { postId: true } },
    _count: { select: { reactions: true, comments: true, reposts: true } }
  } satisfies Prisma.PostInclude;
}

export type ReelPostRecord = Prisma.PostGetPayload<{ include: ReturnType<typeof buildReelInclude> }>;

export function reelViewKey(postId: string) {
  return `vyzu:reel:views:${postId}`;
}

export async function readReelViews(postIds: string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (postIds.length === 0) return result;
  try {
    const values = await redis.mget(...postIds.map(reelViewKey));
    postIds.forEach((postId, index) => {
      result.set(postId, Number(values[index] ?? 0) || 0);
    });
  } catch (error) {
    console.error("Unable to read reel view counts:", error);
  }
  return result;
}

export interface ReelDto {
  id: string;
  source: "vyzu" | "pixelfed";
  caption: string;
  tags: string[];
  sound: string;
  createdAt: string;
  shareUrl: string | null;
  author: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    isVerified: boolean;
    following: boolean;
    isSelf: boolean;
  };
  video: {
    assetId: string;
    playbackUrl: string | null;
    previewUrl: string | null;
    width: number | null;
    height: number | null;
  };
  likes: number;
  comments: number;
  views: number;
  liked: boolean;
  saved: boolean;
  following: boolean;
}

export function toReelDto(
  post: ReelPostRecord,
  context: {
    viewerId: string | null;
    followedIds: ReadonlySet<string>;
    views: number;
  }
): ReelDto {
  const mediaLink = post.media.find((link) => link.mediaAsset.kind === "VIDEO" && link.mediaAsset.status === "READY")
    ?? post.media[0];
  const asset = mediaLink?.mediaAsset ?? null;
  const meta = readReelMeta(asset?.metadata);
  const isPixelfed = meta.source === "pixelfed";
  const handle = isPixelfed
    ? meta.externalUsername ?? post.author.username.replace(/^pf_/, "")
    : post.author.username;
  const hashtags = [...new Set([
    ...meta.tags,
    ...(post.caption?.match(/#([\p{L}\p{N}_]+)/gu) ?? []).map((match) => match.slice(1).toLowerCase())
  ])].slice(0, 12);
  const liked = post.reactions.length > 0;
  const saved = post.saves.length > 0;
  const following = context.followedIds.has(post.authorId);
  return {
    id: post.id,
    source: isPixelfed ? "pixelfed" : "vyzu",
    caption: post.caption ?? "",
    tags: hashtags,
    sound: meta.sound ?? `original audio · @${handle}`,
    createdAt: post.publishedAt?.toISOString() ?? post.createdAt.toISOString(),
    shareUrl: isPixelfed
      ? meta.externalUrl
      : null,
    author: {
      id: post.author.id,
      username: handle,
      displayName: post.author.displayName,
      avatarUrl: meta.avatarUrl,
      isVerified: post.author.isVerified,
      following,
      isSelf: context.viewerId !== null && post.author.id === context.viewerId
    },
    video: {
      assetId: asset?.id ?? "",
      playbackUrl: isPixelfed && asset ? `/v1/reels/media/${asset.id}` : null,
      previewUrl: meta.previewUrl,
      width: meta.width ?? asset?.width ?? null,
      height: meta.height ?? asset?.height ?? null
    },
    likes: post._count.reactions + meta.originalLikes,
    comments: post._count.comments + meta.originalReplies,
    views: context.views,
    liked,
    saved,
    following
  };
}

export function scoreReel(reel: ReelDto, now = Date.now()) {
  const ageDays = Math.max(0, (now - new Date(reel.createdAt).getTime()) / 86_400_000);
  const engagement = reel.likes * 1.15 + reel.comments * 2.2 + (reel.source === "pixelfed" ? 1.5 : 0);
  const relationshipBoost = reel.following && !reel.author.isSelf ? 1.8 : 1;
  return ((engagement + 1) * relationshipBoost) / Math.pow(ageDays + 2, 0.55);
}

export interface CommentRecord {
  id: string;
  postId: string;
  parentId: string | null;
  body: string;
  createdAt: Date;
  author: { id: string; username: string; displayName: string };
}

export function toCommentDto(comment: CommentRecord) {
  return {
    id: comment.id,
    postId: comment.postId,
    parentId: comment.parentId,
    body: comment.body,
    createdAt: comment.createdAt.toISOString(),
    author: {
      id: comment.author.id,
      username: comment.author.username.replace(/^pf_/, ""),
      displayName: comment.author.displayName
    }
  };
}

/**
 * Anonymous Reels preview: guests can watch at most this many distinct reels
 * before being asked to sign in. Public reels exposed to guests are capped at
 * the same number.
 */
export const GUEST_REEL_LIMIT = 20;
const GUEST_REEL_TTL_SECONDS = 30 * 24 * 60 * 60;
const GUEST_REEL_KEY_PREFIX = "vyzu:reels:guest:";

export interface GuestReelQuota {
  limit: number;
  watched: number;
  remaining: number;
  requiresSignIn: boolean;
}

export function guestQuotaFromWatched(watched: number): GuestReelQuota {
  const normalized = Math.max(0, Math.min(GUEST_REEL_LIMIT, Math.trunc(watched)));
  return {
    limit: GUEST_REEL_LIMIT,
    watched: normalized,
    remaining: GUEST_REEL_LIMIT - normalized,
    requiresSignIn: normalized >= GUEST_REEL_LIMIT
  };
}

function guestReelKey(guestId: string) {
  return `${GUEST_REEL_KEY_PREFIX}${guestId}`;
}

const RECORD_GUEST_WATCH_SCRIPT = `
local key = KEYS[1]
local postId = ARGV[1]
local limit = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
if redis.call('SISMEMBER', key, postId) == 1 then
  redis.call('EXPIRE', key, ttl)
  return redis.call('SCARD', key)
end
local count = redis.call('SCARD', key)
if count >= limit then
  return -1
end
redis.call('SADD', key, postId)
redis.call('EXPIRE', key, ttl)
return count + 1
`;

/** In-memory fallback if Redis is temporarily unavailable (best effort, per process). */
const guestMemory = new Map<string, Map<string, number>>();

function memoryWatchCount(guestId: string, now = Date.now()) {
  const entries = guestMemory.get(guestId);
  if (!entries) return 0;
  for (const [postId, expiresAt] of entries) {
    if (expiresAt <= now) entries.delete(postId);
  }
  if (entries.size === 0) guestMemory.delete(guestId);
  return entries.size;
}

function memoryRecordWatch(guestId: string, postId: string, now = Date.now()) {
  const entries = guestMemory.get(guestId) ?? new Map<string, number>();
  for (const [id, expiresAt] of entries) {
    if (expiresAt <= now) entries.delete(id);
  }
  if (entries.has(postId)) {
    entries.set(postId, now + GUEST_REEL_TTL_SECONDS * 1000);
    guestMemory.set(guestId, entries);
    return entries.size;
  }
  if (entries.size >= GUEST_REEL_LIMIT) return -1;
  entries.set(postId, now + GUEST_REEL_TTL_SECONDS * 1000);
  guestMemory.set(guestId, entries);
  return entries.size;
}

export async function readGuestReelQuota(guestId: string): Promise<GuestReelQuota> {
  try {
    const watched = Number(await redis.scard(guestReelKey(guestId))) || 0;
    return guestQuotaFromWatched(watched);
  } catch (error) {
    console.error("Unable to read guest reel quota from Redis:", error);
    return guestQuotaFromWatched(memoryWatchCount(guestId));
  }
}

export async function recordGuestReelWatch(guestId: string, postId: string): Promise<{ allowed: boolean; quota: GuestReelQuota }> {
  try {
    const result = Number(await redis.eval(
      RECORD_GUEST_WATCH_SCRIPT,
      1,
      guestReelKey(guestId),
      postId,
      GUEST_REEL_LIMIT,
      GUEST_REEL_TTL_SECONDS
    ));
    if (result < 0) return { allowed: false, quota: guestQuotaFromWatched(GUEST_REEL_LIMIT) };
    return { allowed: true, quota: guestQuotaFromWatched(result) };
  } catch (error) {
    console.error("Unable to record guest reel watch in Redis:", error);
    const count = memoryRecordWatch(guestId, postId);
    if (count < 0) return { allowed: false, quota: guestQuotaFromWatched(GUEST_REEL_LIMIT) };
    return { allowed: true, quota: guestQuotaFromWatched(count) };
  }
}
