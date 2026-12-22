/**
 * Device-side glue between Vyzu feeds and the private taste engine / encrypted
 * vault. Kept free of React Native imports so it can be unit tested directly.
 *
 * Nothing in this module performs network I/O. Every call only touches the
 * encrypted local vault (AES-GCM) on this device.
 */

import type { BlueskyFeedItem, FeedPost, ReelItem } from "./api";
import {
  blueskyAuthorKey,
  blueskyItemKey,
  peerTubeAuthorKey,
  peerTubeItemKey,
  vyzuAuthorKey,
  vyzuItemKey
} from "./feed-hygiene";
import {
  recordWatchedPointer,
  removeSavedPointer,
  resetVaultTaste,
  updateVaultTaste,
  upsertSavedPointer,
  type MediaPointer
} from "./local-vault";
import {
  applyTasteSignal,
  applyTasteUndo,
  extractHashtags,
  type TasteItem,
  type TasteSignal,
  type TasteSource,
  type TasteState
} from "./taste-engine";

const MAX_HANDLE = 64;
const MAX_TITLE = 140;

function cleanTitle(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE) || "Untitled";
}

function cleanHandle(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/^@+/, "").slice(0, MAX_HANDLE);
}

function cleanTags(tags: ReadonlyArray<string> | null | undefined): string[] {
  const output: string[] = [];
  for (const tag of tags ?? []) {
    if (typeof tag !== "string") continue;
    const normalized = tag.trim().replace(/^#+/, "").toLocaleLowerCase();
    if (!normalized || output.includes(normalized)) continue;
    output.push(normalized);
    if (output.length >= 8) break;
  }
  return output;
}

// ---------------------------------------------------------------------------
// Feed item → taste item
// ---------------------------------------------------------------------------

export function tasteItemFromReel(reel: ReelItem): TasteItem {
  const isPeerTube = reel.source === "peertube";
  const isBluesky = reel.source === "atproto_video";
  const id = isPeerTube
    ? peerTubeItemKey(reel.externalId, reel.id) ?? reel.id
    : isBluesky
      ? blueskyItemKey(reel.id) ?? reel.id
      : vyzuItemKey(reel.id) ?? reel.id;
  const creator = isPeerTube
    ? peerTubeAuthorKey(reel.instance, reel.channel?.name ?? reel.channel?.displayName ?? reel.author.username)
    : isBluesky
      ? blueskyAuthorKey(reel.channel?.name ?? reel.author.username)
      : vyzuAuthorKey(reel.author.id, reel.author.username);
  const description = [reel.caption, reel.title, reel.descriptionSnippet, reel.description]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ");
  return {
    id,
    // AT Protocol videos share the "bluesky" taste source so the existing
    // 70/30 mix and feed-hygiene keys keep working unchanged.
    source: (isBluesky ? "bluesky" : reel.source) as TasteSource,
    creator,
    tags: reel.tags,
    title: reel.title ?? reel.caption,
    description,
    createdAt: reel.createdAt
  };
}

export function tasteItemFromPost(post: FeedPost): TasteItem {
  const caption = post.caption ?? "";
  return {
    id: vyzuItemKey(post.id) ?? post.id,
    source: "vyzu",
    creator: vyzuAuthorKey(post.author.id, post.author.username),
    tags: extractHashtags(caption),
    title: caption,
    description: caption,
    createdAt: post.createdAt
  };
}

export function tasteItemFromPointer(pointer: MediaPointer): TasteItem {
  return {
    id: pointer.id,
    source: pointer.source as TasteSource,
    creator: pointer.authorHandle || null,
    tags: pointer.tags,
    title: pointer.title,
    description: pointer.title,
    createdAt: pointer.watchedAt
  };
}

export function tasteItemFromBluesky(item: BlueskyFeedItem): TasteItem {
  return {
    id: blueskyItemKey(item.id) ?? item.id,
    source: "bluesky",
    creator: blueskyAuthorKey(item.author.handle || item.author.username),
    tags: extractHashtags(item.text),
    title: item.author.displayName ? `${item.text}` : item.text,
    description: item.text,
    createdAt: item.createdAt
  };
}

// ---------------------------------------------------------------------------
// Compact pointers (≈200 bytes; tiny metadata only, never media bytes)
// ---------------------------------------------------------------------------

export function pointerFromReel(reel: ReelItem, now: number = Date.now()): MediaPointer {
  const isPeerTube = reel.source === "peertube";
  const isBluesky = reel.source === "atproto_video";
  const externalId = reel.externalId ?? reel.videoId ?? reel.id;
  const source: MediaPointer["source"] = isBluesky || reel.source === "atproto_video" ? "bluesky" : reel.source;
  return {
    id: reel.id,
    source,
    externalId: externalId.length <= 200 ? externalId : reel.id,
    title: cleanTitle(reel.title ?? reel.caption),
    authorHandle: cleanHandle(isPeerTube || isBluesky ? reel.channel?.name ?? reel.author.username : reel.author.username),
    thumbnailUrl: reel.thumbnailUrl ?? reel.video?.previewUrl ?? null,
    tags: cleanTags(reel.tags),
    watchedAt: new Date(now).toISOString()
  };
}

export function pointerFromBluesky(item: BlueskyFeedItem, now: number = Date.now()): MediaPointer {
  return {
    id: item.id,
    source: "bluesky",
    externalId: item.id.length <= 200 ? item.id : `bluesky:${item.rkey}`.slice(0, 200),
    title: cleanTitle(item.text || item.author.displayName),
    authorHandle: cleanHandle(item.author.handle || item.author.username),
    thumbnailUrl: item.thumbnailUrl ?? item.images[0]?.url ?? null,
    tags: cleanTags(extractHashtags(item.text)),
    watchedAt: new Date(now).toISOString()
  };
}

// ---------------------------------------------------------------------------
// Signal + pointer persistence (encrypted local vault only)
// ---------------------------------------------------------------------------

/** Applies one taste signal to the encrypted local taste state. */
export async function recordTasteSignal(
  signal: TasteSignal,
  item: TasteItem,
  now: number = Date.now()
): Promise<TasteState> {
  return updateVaultTaste((current) => applyTasteSignal(current, signal, item, now));
}

/** Balances an un-like / un-save toggle. */
export async function undoTasteSignal(
  kind: "like" | "save",
  item: TasteItem,
  now: number = Date.now()
): Promise<TasteState> {
  return updateVaultTaste((current) => applyTasteUndo(current, kind, item, now));
}

/** Remember the item in Recent / Watched (tiny pointer, upserted to front). */
export async function rememberWatchedReel(reel: ReelItem, now: number = Date.now()): Promise<MediaPointer | null> {
  return recordWatchedPointer(pointerFromReel(reel, now));
}

/** Remember a saved video/Reel pointer in the encrypted Saved list. */
export async function rememberSavedReel(reel: ReelItem, now: number = Date.now()): Promise<MediaPointer | null> {
  return upsertSavedPointer(pointerFromReel(reel, now));
}

export async function rememberSavedBluesky(
  item: BlueskyFeedItem,
  now: number = Date.now()
): Promise<MediaPointer | null> {
  return upsertSavedPointer(pointerFromBluesky(item, now));
}

export async function forgetSavedPointer(id: string): Promise<void> {
  return removeSavedPointer(id);
}

/** Reset My Taste: wipes every local weight and locally hidden item in one tap. */
export async function resetMyTaste(now: number = Date.now()): Promise<TasteState> {
  return resetVaultTaste(now);
}

// ---------------------------------------------------------------------------
// Cross-item "Search Vyzu" helpers for local pointers
// ---------------------------------------------------------------------------

export function pointerHaystack(pointer: MediaPointer): string {
  return [pointer.title, pointer.authorHandle, pointer.source, ...pointer.tags, pointer.externalId]
    .join(" ")
    .toLocaleLowerCase();
}

/** Splits a query into normalized search tokens ("#Tech video" → ["tech", "video"]). */
export function searchTokens(query: string): string[] {
  return query
    .toLocaleLowerCase()
    .replace(/[#@]/g, " ")
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

/** Deterministic local search over Watched + Saved pointers (every token must match). */
export function searchPointers(
  pointers: ReadonlyArray<MediaPointer>,
  query: string,
  limit = 6
): MediaPointer[] {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return [];
  const seen = new Set<string>();
  const scored: Array<{ pointer: MediaPointer; rank: number }> = [];
  for (const pointer of pointers) {
    if (seen.has(pointer.id)) continue;
    const haystack = pointerHaystack(pointer);
    if (!tokens.every((token) => haystack.includes(token))) continue;
    seen.add(pointer.id);
    const title = pointer.title.toLocaleLowerCase();
    const rank = tokens.every((token) => title.startsWith(token)) ? 2 : tokens.every((token) => title.includes(token)) ? 1 : 0;
    scored.push({ pointer, rank });
  }
  scored.sort((a, b) => b.rank - a.rank || Date.parse(b.pointer.watchedAt) - Date.parse(a.pointer.watchedAt));
  return scored.slice(0, Math.max(0, limit)).map((entry) => entry.pointer);
}

/** Merges Watched and Saved pointers, preferring the Saved copy on duplicates. */
export function mergePointers(
  watched: ReadonlyArray<MediaPointer>,
  saved: ReadonlyArray<MediaPointer>
): MediaPointer[] {
  const seen = new Set<string>();
  const output: MediaPointer[] = [];
  for (const pointer of [...saved, ...watched]) {
    if (seen.has(pointer.id)) continue;
    seen.add(pointer.id);
    output.push(pointer);
  }
  return output;
}

/** Parses a PeerTube external id ("peertube:<instance>:<videoId>") for re-open. */
export function parsePeerTubePointer(pointer: MediaPointer): { instance: string; videoId: string } | null {
  if (pointer.source !== "peertube") return null;
  const parts = pointer.externalId.split(":");
  if (parts.length < 3 || parts[0] !== "peertube") return null;
  const instance = parts[1] ?? "";
  const videoId = parts.slice(2).join(":");
  if (!/^[A-Za-z0-9.-]{3,120}$/.test(instance) || !/^[A-Za-z0-9_-]{1,64}$/.test(videoId)) return null;
  return { instance, videoId };
}

/** Builds the allowlisted PeerTube embed URL for a watched pointer (stream-only, never downloaded). */
export function peerTubeEmbedUrlForPointer(pointer: MediaPointer): string | null {
  const parsed = parsePeerTubePointer(pointer);
  if (!parsed) return null;
  return `https://${parsed.instance}/videos/embed/${parsed.videoId}?title=0&warningTitle=0&peertubeLink=0&api=1`;
}
