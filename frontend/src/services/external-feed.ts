/**
 * Pure helpers for the rotating AT Protocol / Bluesky / PeerTube feeds and the
 * seen-ID ring buffer. Kept free of React Native imports so they can be unit
 * tested directly.
 */

import type { BlueskyFeedItem, ReelItem } from "./api";

/** Public Bluesky/AT Protocol media hosts accepted by the backend sanitizer. */
export const ATPROTO_MEDIA_HOSTS: readonly string[] = ["video.bsky.app", "cdn.bsky.app", "bsky.app"];

/** Client-side defense in depth for the backend-validated HLS/MP4 playlist URL. */
export function getSafeAtprotoPlaylistUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    if (!ATPROTO_MEDIA_HOSTS.includes(url.hostname.toLowerCase())) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Rotating shuffle seed: changes on every login, launch and pull-to-refresh. */
export function makeFeedSeed(now: number = Date.now(), random: () => number = Math.random): string {
  const suffix = Math.floor(Math.max(0, Math.min(0.999999, random())) * 0xffffffff).toString(36);
  return `${now.toString(36)}-${suffix}`;
}

function extractTags(text: string): string[] {
  const tags: string[] = [];
  const pattern = /#([\p{L}\p{N}_]{2,30})/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const tag = (match[1] ?? "").toLocaleLowerCase();
    if (tag && !tags.includes(tag)) tags.push(tag);
    if (tags.length >= 8) break;
  }
  return tags;
}

/**
 * Maps a backend-normalized AT Protocol video post into the ReelItem shape
 * used by Home rails and Reels. Returns null when the playlist URL is not a
 * safe HTTPS Bluesky media URL.
 */
export function atprotoItemToReel(item: BlueskyFeedItem): ReelItem | null {
  if (item.source !== "atproto_video") return null;
  const playlistUrl = getSafeAtprotoPlaylistUrl(item.video?.playlistUrl ?? item.playlistUrl ?? null);
  if (!playlistUrl) return null;
  const caption = (item.text ?? "").trim();
  const handle = (item.author.handle || item.author.username || "").replace(/^@+/, "").toLowerCase();
  const displayName = (item.author.displayName || handle || "AT Protocol creator").trim();
  const originalUrl = item.originalUrl ?? item.url;
  const title = (caption || `${displayName} on AT Protocol`).slice(0, 140);
  return {
    id: item.id,
    source: "atproto_video",
    caption: caption || title,
    title,
    tags: extractTags(caption),
    sound: "",
    createdAt: item.createdAt,
    shareUrl: originalUrl ?? null,
    author: {
      id: item.author.id || `bluesky:${handle}`,
      username: handle || item.author.username,
      displayName,
      avatarUrl: item.author.avatarUrl ?? null,
      isVerified: false,
      following: false,
      isSelf: false
    },
    video: {
      assetId: "",
      playbackUrl: playlistUrl,
      previewUrl: item.thumbnailUrl ?? null,
      width: item.video?.width ?? null,
      height: item.video?.height ?? null
    },
    likes: item.likes,
    comments: item.replies,
    views: 0,
    liked: false,
    saved: false,
    following: false,
    thumbnailUrl: item.thumbnailUrl ?? null,
    playlistUrl,
    originalUrl: originalUrl ?? undefined,
    attribution: item.attribution || `@${handle} · via AT Protocol / Bluesky`,
    externalId: item.id,
    uri: item.uri,
    instance: "atproto",
    channel: { name: handle, displayName, url: originalUrl ?? null }
  };
}

/** Maps backend ATProto video items, dropping anything without a safe playlist. */
export function atprotoItemsToReels(items: readonly BlueskyFeedItem[]): ReelItem[] {
  const output: ReelItem[] = [];
  for (const item of items) {
    const reel = atprotoItemToReel(item);
    if (reel) output.push(reel);
  }
  return output;
}

/**
 * Splits already-ranked items into unseen (top) and seen (strictly at the
 * bottom). `allSeen` is true when the batch has items but none are unseen.
 */
export function splitSeenItems<T>(
  items: readonly T[],
  seenIds: Iterable<string>,
  getId: (item: T) => string
): { unseen: T[]; seen: T[]; allSeen: boolean } {
  const seenSet = seenIds instanceof Set ? (seenIds as Set<string>) : new Set(seenIds);
  const unseen: T[] = [];
  const seen: T[] = [];
  for (const item of items) {
    if (seenSet.has(getId(item))) seen.push(item);
    else unseen.push(item);
  }
  return { unseen, seen, allSeen: items.length > 0 && unseen.length === 0 };
}

/**
 * Auto-paging rule: when a whole batch was already seen and the backend gave
 * us a cursor, request the next deeper page before recycling seen items.
 */
export function shouldLoadNextCursor(input: {
  batchSize: number;
  unseenCount: number;
  cursor: string | null | undefined;
  pagesFetched: number;
  maxPages?: number;
}): boolean {
  return Boolean(input.cursor)
    && input.batchSize > 0
    && input.unseenCount === 0
    && input.pagesFetched < (input.maxPages ?? 3);
}

/** Appends only items whose id is not already present, preserving order. */
export function mergeUniqueById<T>(
  current: readonly T[],
  incoming: readonly T[],
  getId: (item: T) => string
): T[] {
  const seen = new Set(current.map(getId));
  const output = [...current];
  for (const item of incoming) {
    const id = getId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    output.push(item);
  }
  return output;
}

/** Stable seen-ID getter for a ReelItem (PeerTube/ATProto/Vyzu ids are already unique). */
export function reelSeenId(reel: Pick<ReelItem, "id">): string {
  return reel.id;
}
