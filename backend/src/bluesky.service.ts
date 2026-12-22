import type { AgeTier } from "@prisma/client";
import { isIP } from "node:net";
import { config } from "./config";
import { containsBlockedKeyword, getPeerTubeBlockedKeywords } from "./peertube.service";
import { asRecord } from "./reels.service";
import { redis } from "./redis";

/**
 * Public, unauthenticated Bluesky AppView endpoint. We only ever call
 * getAuthorFeed for curated handles; unauthenticated searchPosts can return
 * 403 and is never used.
 */
export const PUBLIC_BLUESKY_API_ORIGIN = "https://public.api.bsky.app";
export const BLUESKY_AUTHOR_FEED_PATH = "/xrpc/app.bsky.feed.getAuthorFeed";
export const BLUESKY_GET_FEED_PATH = "/xrpc/app.bsky.feed.getFeed";
export const BLUESKY_CACHE_TTL_SECONDS = 600;
export const BLUESKY_PER_HANDLE_LIMIT = 8;
export const BLUESKY_MAX_FEED_ITEMS = 60;
export const ATPROTO_VIDEO_DEFAULT_LIMIT = 24;
export const ATPROTO_VIDEO_MAX_ITEMS = 60;
/** AT Protocol feed generator URIs are short AT-URIs under app.bsky.feed.generator. */
const ATPROTO_FEED_URI_PATTERN = /^at:\/\/did:[a-z0-9:._%-]+\/app\.bsky\.feed\.generator\/[A-Za-z0-9._~-]{1,128}$/i;

/**
 * Curated, safe public handles (science, space, photography, art, open-source
 * and tech). Operators can override with BLUESKY_SAFE_HANDLES (comma-separated).
 */
export const DEFAULT_BLUESKY_SAFE_HANDLES: readonly string[] = [
  "esa.int",
  "nature.com",
  "science.org",
  "space.com",
  "jameswebb.bsky.social",
  "unsplash.com",
  "metmuseum.org",
  "ngadc.bsky.social",
  "github.com",
  "mozilla.org",
  "eff.org",
  "arstechnica.com"
];

/**
 * Moderation labels that are always rejected for every age tier, including
 * ADULT_18_PLUS. This intentionally covers explicit, sexual, graphic, gore,
 * self-harm, hate/harassment, spam/scam and content-warning labels.
 */
export const BLUESKY_UNSAFE_LABEL_VALUES: ReadonlySet<string> = new Set([
  "porn",
  "sexual",
  "nudity",
  "graphic-media",
  "nsfw",
  "adult",
  "explicit",
  "suggestive",
  "gore",
  "gory",
  "violence",
  "violent",
  "self-harm",
  "suicide",
  "drugs",
  "hate",
  "harassment",
  "impersonation",
  "spam",
  "scam",
  "misleading",
  "spoiler",
  "!hide",
  "!warn"
]);

const HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const POST_URI_PATTERN = /^at:\/\/(did:[a-z0-9:._%-]+|[a-z0-9.-]+)\/app\.bsky\.feed\.post\/([A-Za-z0-9._~-]{1,128})$/i;
const BLUESKY_MEDIA_HOSTS = ["cdn.bsky.app", "video.bsky.app", "bsky.app"] as const;
const BLUESKY_SAFE_HOSTS = ["bsky.app"] as const;

// One cache entry can hold either the text/photo pool or the ATProto video pool,
// keyed by (feed, cursor page) so rotating cursors stay instant and polite.
const memoryCache = new Map<string, { expiresAt: number; value: BlueskyCacheEntry }>();

interface BlueskyCacheEntry {
  items: BlueskyFeedItem[];
  cursor: string | null;
}

/** Parses operator-configured AT Protocol video feed generator URIs; invalid entries are dropped. */
export function parseAtprotoVideoFeeds(raw: string | undefined | null): string[] {
  if (!raw?.trim()) return [];
  const feeds: string[] = [];
  for (const candidate of raw.split(",")) {
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > 500 || !ATPROTO_FEED_URI_PATTERN.test(trimmed)) continue;
    if (!feeds.includes(trimmed)) feeds.push(trimmed);
    if (feeds.length >= 20) break;
  }
  return feeds;
}

export function getAtprotoVideoFeeds(): string[] {
  return parseAtprotoVideoFeeds(config.ATPROTO_VIDEO_FEEDS);
}

/** Normalizes a numeric or string seed to a stable unsigned 32-bit integer. */
export function normalizeFeedSeed(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.abs(Math.floor(raw)) >>> 0;
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return 0;
  if (/^\d{1,12}$/.test(value)) return Number(value) >>> 0;
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Deterministically rotates a list so a seed starts at a different offset. */
export function rotateBySeed<T>(items: readonly T[], seed: number): T[] {
  if (items.length <= 1) return [...items];
  const offset = ((seed % items.length) + items.length) % items.length;
  return [...items.slice(offset), ...items.slice(0, offset)];
}

function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  if (isIP(host) !== 0) return false;
  return host.includes(".");
}

function safeHttpsUrl(raw: unknown, allowedHosts?: readonly string[]): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (!isPublicHostname(url.hostname)) return null;
    if (allowedHosts && !allowedHosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function safeBlueskyMediaUrl(raw: unknown): string | null {
  return safeHttpsUrl(raw, BLUESKY_MEDIA_HOSTS);
}

/** Parse curated handles; invalid entries are dropped and safe defaults apply when unset/empty. */
export function parseBlueskyHandles(raw: string | undefined | null): string[] {
  const source = raw?.trim() ? raw.split(",") : [...DEFAULT_BLUESKY_SAFE_HANDLES];
  const handles: string[] = [];
  const seen = new Set<string>();
  for (const candidate of source) {
    const handle = candidate.trim().replace(/^@/, "").toLowerCase();
    if (!handle || handle.length > 253 || !HANDLE_PATTERN.test(handle)) continue;
    if (seen.has(handle)) continue;
    seen.add(handle);
    handles.push(handle);
  }
  if (handles.length === 0) return raw?.trim() ? [...DEFAULT_BLUESKY_SAFE_HANDLES] : [];
  return handles;
}

export function getBlueskySafeHandles(): string[] {
  const parsed = parseBlueskyHandles(config.BLUESKY_SAFE_HANDLES);
  return parsed.length ? parsed : [...DEFAULT_BLUESKY_SAFE_HANDLES];
}

export function parseBlueskyPostUri(raw: unknown): { uri: string; did: string; rkey: string; externalId: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return null;
  const match = POST_URI_PATTERN.exec(trimmed);
  if (!match) return null;
  const did = (match[1] ?? "").toLowerCase();
  const rkey = match[2] ?? "";
  if (!did || !rkey) return null;
  return {
    uri: `at://${did}/app.bsky.feed.post/${rkey}`,
    did,
    rkey,
    externalId: `bluesky:${did}:${rkey}`
  };
}

export interface BlueskyFeedImage {
  url: string;
  alt: string;
}

export interface BlueskyFeedVideo {
  /** HTTPS HLS/MP4 playlist served by Bluesky's public video CDN. */
  playlistUrl: string;
  thumbnailUrl: string | null;
  width: number | null;
  height: number | null;
}

export interface BlueskyFeedItem {
  id: string;
  source: "bluesky" | "atproto_video";
  text: string;
  createdAt: string;
  /** Direct https://bsky.app/profile/<handle>/post/<rkey> link. */
  url: string;
  externalUrl: string;
  /** Canonical original post link (same as url); always a bsky.app permalink. */
  originalUrl: string;
  images: BlueskyFeedImage[];
  thumbnailUrl: string | null;
  /** Present for AT Protocol video posts only. */
  playlistUrl?: string | null;
  video?: BlueskyFeedVideo | null;
  likes: number;
  replies: number;
  reposts: number;
  /** Clean attribution badge: "@handle · via Bluesky" or "@handle · via AT Protocol / Bluesky". */
  attribution: string;
  uri: string;
  rkey: string;
  author: {
    id: string;
    handle: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    isVerified: boolean;
  };
}

export interface BlueskyFilterOptions {
  keywords?: readonly string[];
}

function collectLabelValues(value: unknown, labels: string[], depth = 0): void {
  if (depth > 8 || labels.length > 200) return;
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectLabelValues(entry, labels, depth + 1);
      if (labels.length > 200) return;
    }
    return;
  }
  const record = asRecord(value);
  if (Object.keys(record).length === 0) return;
  const rawLabels = record.labels;
  if (Array.isArray(rawLabels)) {
    for (const label of rawLabels) {
      const val = typeof label === "string" ? label : asRecord(label).val;
      if (typeof val === "string" && val.trim()) labels.push(val.trim().toLowerCase());
    }
  } else if (rawLabels && typeof rawLabels === "object") {
    // com.atproto.label.defs#selfLabels => { values: [{ val: "porn" }] }
    const values = asRecord(rawLabels).values;
    if (Array.isArray(values)) {
      for (const label of values) {
        const val = typeof label === "string" ? label : asRecord(label).val;
        if (typeof val === "string" && val.trim()) labels.push(val.trim().toLowerCase());
      }
    }
  }
  for (const [key, nested] of Object.entries(record)) {
    if (key === "labels") continue;
    if (nested && typeof nested === "object") {
      collectLabelValues(nested, labels, depth + 1);
      if (labels.length > 200) return;
    }
  }
}

function collectEmbedCopy(value: unknown, parts: string[], depth = 0): void {
  if (depth > 8 || parts.length > 200) return;
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectEmbedCopy(entry, parts, depth + 1);
      if (parts.length > 200) return;
    }
    return;
  }
  const record = asRecord(value);
  if (Object.keys(record).length === 0) return;
  for (const [key, nested] of Object.entries(record)) {
    if ((key === "alt" || key === "text") && typeof nested === "string" && nested.trim()) {
      parts.push(nested);
      continue;
    }
    if (nested && typeof nested === "object") {
      collectEmbedCopy(nested, parts, depth + 1);
      if (parts.length > 200) return;
    }
  }
}

function extractBlueskyImages(post: Record<string, unknown>): BlueskyFeedImage[] {
  const images: BlueskyFeedImage[] = [];
  const seen = new Set<string>();
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 8 || images.length >= 4) return;
    if (Array.isArray(value)) {
      for (const entry of value) {
        visit(entry, depth + 1);
        if (images.length >= 4) return;
      }
      return;
    }
    const record = asRecord(value);
    if (Object.keys(record).length === 0) return;
    const rawImages = Array.isArray(record.images) ? record.images : [];
    for (const rawImage of rawImages) {
      if (images.length >= 4) break;
      const image = asRecord(rawImage);
      const url = safeBlueskyMediaUrl(image.thumb) ?? safeBlueskyMediaUrl(image.fullsize);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const alt = typeof image.alt === "string" ? image.alt.trim().slice(0, 1000) : "";
      images.push({ url, alt });
    }
    for (const [key, nested] of Object.entries(record)) {
      if (key === "images" || key === "thumb" || key === "fullsize" || key === "avatar") continue;
      if (nested && typeof nested === "object") {
        visit(nested, depth + 1);
        if (images.length >= 4) return;
      }
    }
  };
  if (post.embed) visit(post.embed);
  return images;
}

/**
 * Extracts the first `app.bsky.embed.video#view` (or any embed carrying a
 * playlist) from a post. Playlist and thumbnail URLs must be HTTPS on
 * Bluesky's public media hosts; anything else is ignored.
 */
export function extractBlueskyVideo(post: Record<string, unknown>): BlueskyFeedVideo | null {
  let found: BlueskyFeedVideo | null = null;
  const visit = (value: unknown, depth = 0): void => {
    if (found || depth > 8 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const entry of value) {
        visit(entry, depth + 1);
        if (found) return;
      }
      return;
    }
    const record = value as Record<string, unknown>;
    const type = typeof record.$type === "string" ? record.$type : "";
    const rawPlaylist = typeof record.playlist === "string" ? record.playlist : typeof record.playlistUrl === "string" ? record.playlistUrl : null;
    if (rawPlaylist && (/video/i.test(type) || "playlist" in record || "thumbnail" in record)) {
      const playlistUrl = safeBlueskyMediaUrl(rawPlaylist);
      if (playlistUrl) {
        const aspect = asRecord(record.aspectRatio);
        const width = typeof aspect.width === "number" && Number.isFinite(aspect.width) ? Math.max(0, Math.round(aspect.width)) : null;
        const height = typeof aspect.height === "number" && Number.isFinite(aspect.height) ? Math.max(0, Math.round(aspect.height)) : null;
        found = {
          playlistUrl,
          thumbnailUrl: safeBlueskyMediaUrl(record.thumbnail) ?? safeBlueskyMediaUrl(record.thumb),
          width,
          height
        };
        return;
      }
    }
    for (const [key, nested] of Object.entries(record)) {
      if (key === "playlist" || key === "thumbnail" || key === "thumb") continue;
      if (nested && typeof nested === "object") {
        visit(nested, depth + 1);
        if (found) return;
      }
    }
  };
  if (post.embed) visit(post.embed);
  return found;
}

function passesGlobalFilters(post: unknown, keywords: readonly string[]): { record: Record<string, unknown>; text: string } | null {
  const record = asRecord(post);
  if (Object.keys(record).length === 0) return null;

  // Global zero-NSFW gate: unsafe moderation labels on the post, record,
  // embed or embedded media reject the post for EVERY age tier.
  const labels: string[] = [];
  collectLabelValues(record, labels);
  for (const label of labels) {
    if (BLUESKY_UNSAFE_LABEL_VALUES.has(label)) return null;
  }

  const postRecord = asRecord(record.record);
  const text = typeof postRecord.text === "string" ? postRecord.text.replace(/\r\n/g, "\n").trim() : "";
  const copyParts: string[] = [];
  if (text) copyParts.push(text);
  if (record.embed) collectEmbedCopy(record.embed, copyParts);
  if (containsBlockedKeyword(copyParts.join("\n"), keywords)) return null;

  return { record, text };
}

/**
 * Server-side safety gate applied to every Bluesky post for ALL users:
 * unsafe labels (porn/sexual/nudity/graphic-media/nsfw/etc.) and the shared
 * blocked-keyword list (in text or alt text) are always rejected, including
 * for ADULT_18_PLUS. UNDER_13 is fully blocked.
 */
export function isBlueskyPostAllowed(
  post: unknown,
  ageTier: AgeTier,
  options: BlueskyFilterOptions = {}
): boolean {
  if (ageTier === "UNDER_13") return false;
  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  return passesGlobalFilters(post, keywords) !== null;
}

function safeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

export function normalizeBlueskyPost(
  post: unknown,
  ageTier: AgeTier,
  options: BlueskyFilterOptions = {}
): BlueskyFeedItem | null {
  if (ageTier === "UNDER_13") return null;
  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  const filtered = passesGlobalFilters(post, keywords);
  if (!filtered) return null;

  const { record, text } = filtered;
  const images = extractBlueskyImages(record);
  if (!text && images.length === 0) return null;

  const uri = typeof record.uri === "string" ? record.uri.trim() : "";
  const uriMatch = POST_URI_PATTERN.exec(uri);
  if (!uriMatch) return null;
  const uriDid = (uriMatch[1] ?? "").toLowerCase();
  const rkey = uriMatch[2] ?? "";
  if (!uriDid || !rkey) return null;

  const authorRecord = asRecord(record.author);
  const handle = typeof authorRecord.handle === "string"
    ? authorRecord.handle.trim().replace(/^@/, "").toLowerCase()
    : "";
  if (!handle || handle.length > 253 || !HANDLE_PATTERN.test(handle)) return null;

  const displayName = typeof authorRecord.displayName === "string" && authorRecord.displayName.trim()
    ? authorRecord.displayName.trim().replace(/\s+/g, " ").slice(0, 80)
    : handle;
  const avatarUrl = safeBlueskyMediaUrl(authorRecord.avatar);
  const authorDid = typeof authorRecord.did === "string" && /^did:[a-z0-9:._%-]+$/i.test(authorRecord.did.trim())
    ? authorRecord.did.trim().toLowerCase()
    : uriDid;

  const recordCreated = typeof asRecord(record.record).createdAt === "string" ? Date.parse(asRecord(record.record).createdAt as string) : NaN;
  const indexed = typeof record.indexedAt === "string" ? Date.parse(record.indexedAt) : NaN;
  const timestamp = Number.isFinite(recordCreated) ? recordCreated : Number.isFinite(indexed) ? indexed : Date.now();
  const createdAt = new Date(timestamp).toISOString();

  const likes = safeCount(record.likeCount);
  const replies = safeCount(record.replyCount);
  const reposts = safeCount(record.repostCount);
  const url = `https://bsky.app/profile/${encodeURIComponent(handle)}/post/${encodeURIComponent(rkey)}`;
  const attribution = `@${handle} · via Bluesky`;

  return {
    id: `bluesky:${uriDid}:${rkey}`,
    source: "bluesky",
    text: text.slice(0, 4000),
    createdAt,
    url,
    externalUrl: url,
    originalUrl: url,
    images,
    thumbnailUrl: images[0]?.url ?? null,
    likes,
    replies,
    reposts,
    attribution,
    uri,
    rkey,
    author: {
      id: `bluesky:${authorDid}`,
      handle,
      username: handle,
      displayName,
      avatarUrl,
      isVerified: false
    }
  };
}

/**
 * Normalizes a video-bearing AT Protocol post into an `atproto_video` item
 * (HLS/MP4 playlist + thumbnail). Applies the exact same global safety gate:
 * UNDER_13 is always rejected, unsafe labels and blocked keywords anywhere in
 * the post, embed, alt text or video metadata drop the item for every tier.
 */
export function normalizeBlueskyVideoPost(
  post: unknown,
  ageTier: AgeTier,
  options: BlueskyFilterOptions = {}
): BlueskyFeedItem | null {
  if (ageTier === "UNDER_13") return null;
  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  const filtered = passesGlobalFilters(post, keywords);
  if (!filtered) return null;

  const { record, text } = filtered;
  const video = extractBlueskyVideo(record);
  if (!video) return null;

  const images = extractBlueskyImages(record);
  const uri = typeof record.uri === "string" ? record.uri.trim() : "";
  const uriMatch = POST_URI_PATTERN.exec(uri);
  if (!uriMatch) return null;
  const uriDid = (uriMatch[1] ?? "").toLowerCase();
  const rkey = uriMatch[2] ?? "";
  if (!uriDid || !rkey) return null;

  const authorRecord = asRecord(record.author);
  const handle = typeof authorRecord.handle === "string"
    ? authorRecord.handle.trim().replace(/^@/, "").toLowerCase()
    : "";
  if (!handle || handle.length > 253 || !HANDLE_PATTERN.test(handle)) return null;

  const altCopy: string[] = [];
  collectEmbedCopy(record.embed, altCopy);
  const caption = text || altCopy.join("\n").trim();
  if (containsBlockedKeyword(caption, keywords)) return null;

  const displayName = typeof authorRecord.displayName === "string" && authorRecord.displayName.trim()
    ? authorRecord.displayName.trim().replace(/\s+/g, " ").slice(0, 80)
    : handle;
  const avatarUrl = safeBlueskyMediaUrl(authorRecord.avatar);
  const authorDid = typeof authorRecord.did === "string" && /^did:[a-z0-9:._%-]+$/i.test(authorRecord.did.trim())
    ? authorRecord.did.trim().toLowerCase()
    : uriDid;

  const recordCreated = typeof asRecord(record.record).createdAt === "string" ? Date.parse(asRecord(record.record).createdAt as string) : NaN;
  const indexed = typeof record.indexedAt === "string" ? Date.parse(record.indexedAt) : NaN;
  const timestamp = Number.isFinite(recordCreated) ? recordCreated : Number.isFinite(indexed) ? indexed : Date.now();
  const createdAt = new Date(timestamp).toISOString();

  const url = `https://bsky.app/profile/${encodeURIComponent(handle)}/post/${encodeURIComponent(rkey)}`;
  const thumbnailUrl = video.thumbnailUrl ?? images[0]?.url ?? null;

  return {
    id: `atproto_video:${uriDid}:${rkey}`,
    source: "atproto_video",
    text: caption.slice(0, 4000),
    createdAt,
    url,
    externalUrl: url,
    originalUrl: url,
    images,
    thumbnailUrl,
    playlistUrl: video.playlistUrl,
    video: {
      playlistUrl: video.playlistUrl,
      thumbnailUrl,
      width: video.width,
      height: video.height
    },
    likes: safeCount(record.likeCount),
    replies: safeCount(record.replyCount),
    reposts: safeCount(record.repostCount),
    attribution: `@${handle} · via AT Protocol / Bluesky`,
    uri,
    rkey,
    author: {
      id: `bluesky:${authorDid}`,
      handle,
      username: handle,
      displayName,
      avatarUrl,
      isVerified: false
    }
  };
}

export interface BlueskyFeedResult {
  items: BlueskyFeedItem[];
  total: number;
  source: "bluesky" | "atproto_video";
  ageTier: AgeTier;
  reason?: "UNDER_13_RESTRICTED";
  cached?: boolean;
  /** Opaque cursor for the next deeper page (null when the source has no more). */
  cursor: string | null;
}

export interface GetBlueskyFeedOptions {
  ageTier: AgeTier;
  fetchImpl?: typeof fetch;
  handles?: readonly string[];
  keywords?: readonly string[];
  cache?: boolean;
  cursor?: string | null;
  limit?: number;
  /** Shuffle seed so repeated calls rotate the batch instead of repeating the top items. */
  seed?: string | number | null;
  rotate?: boolean;
}

export interface GetAtprotoVideoFeedOptions extends GetBlueskyFeedOptions {
  /** Curated AT Protocol feed generator URIs (app.bsky.feed.generator). */
  feeds?: readonly string[];
}

const BLUESKY_CACHE_PREFIX = "vyzu:bluesky:feed:v2";
const ATPROTO_VIDEO_CACHE_PREFIX = "vyzu:atproto:video:v1";

function normalizeCursor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || !/^[A-Za-z0-9:._~+/=-]+$/.test(trimmed)) return null;
  return trimmed;
}

function clampLimit(raw: number | undefined, fallback: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(1, Math.round(raw)));
}

/**
 * Cached payloads are untrusted until re-validated: ids, direct bsky.app post
 * URLs, cdn.bsky.app / video.bsky.app media URLs, attribution and blocked
 * keywords are all re-checked before a cached item can be returned.
 */
function sanitizeCachedBlueskyItems(
  raw: unknown,
  keywords: readonly string[],
  expectedSource: "bluesky" | "atproto_video" = "bluesky"
): BlueskyFeedItem[] | null {
  if (!Array.isArray(raw)) return null;
  const safeItems: BlueskyFeedItem[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (record.source !== expectedSource) continue;
    const id = typeof record.id === "string" ? record.id : "";
    if (expectedSource === "bluesky" ? !id.startsWith("bluesky:") : !id.startsWith("atproto_video:")) continue;

    const rawUrl = typeof record.url === "string" ? record.url : "";
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || url.hostname !== "bsky.app" || url.username || url.password) continue;
    if (!url.pathname.startsWith("/profile/") || !url.pathname.includes("/post/")) continue;

    const text = typeof record.text === "string" ? record.text.slice(0, 4000) : "";
    if (containsBlockedKeyword(text, keywords)) continue;

    const rawImages = Array.isArray(record.images) ? record.images : [];
    const images: BlueskyFeedImage[] = [];
    for (const rawImage of rawImages) {
      if (images.length >= 4) break;
      const image = asRecord(rawImage);
      const imageUrl = safeBlueskyMediaUrl(image.url);
      if (!imageUrl) continue;
      images.push({ url: imageUrl, alt: typeof image.alt === "string" ? image.alt.slice(0, 1000) : "" });
    }
    if (rawImages.length > 0 && images.length === 0) continue;
    if (containsBlockedKeyword(images.map((image) => image.alt).join("\n"), keywords)) continue;

    let playlistUrl: string | null = null;
    let video: BlueskyFeedVideo | null = null;
    let thumbnailUrl = images[0]?.url ?? null;
    if (expectedSource === "atproto_video") {
      const rawVideo = asRecord(record.video);
      playlistUrl = safeBlueskyMediaUrl(rawVideo.playlistUrl ?? record.playlistUrl);
      if (!playlistUrl) continue;
      const rawThumb = rawVideo.thumbnailUrl ?? record.thumbnailUrl;
      thumbnailUrl = safeBlueskyMediaUrl(rawThumb) ?? thumbnailUrl;
      const width = typeof rawVideo.width === "number" && Number.isFinite(rawVideo.width) ? Math.max(0, Math.round(rawVideo.width)) : null;
      const height = typeof rawVideo.height === "number" && Number.isFinite(rawVideo.height) ? Math.max(0, Math.round(rawVideo.height)) : null;
      video = { playlistUrl, thumbnailUrl, width, height };
    }

    const author = asRecord(record.author);
    const handle = typeof author.handle === "string" ? author.handle.trim().replace(/^@/, "").toLowerCase() : "";
    if (!handle || !HANDLE_PATTERN.test(handle)) continue;
    const displayName = typeof author.displayName === "string" && author.displayName.trim()
      ? author.displayName.trim().slice(0, 80)
      : handle;
    const avatarUrl = author.avatarUrl == null ? null : safeBlueskyMediaUrl(author.avatarUrl);
    const createdAtDate = typeof record.createdAt === "string" ? Date.parse(record.createdAt) : NaN;
    const createdAt = new Date(Number.isFinite(createdAtDate) ? createdAtDate : Date.now()).toISOString();

    const base: BlueskyFeedItem = {
      id,
      source: expectedSource,
      text,
      createdAt,
      url: rawUrl,
      externalUrl: rawUrl,
      originalUrl: rawUrl,
      images,
      thumbnailUrl,
      likes: safeCount(record.likes),
      replies: safeCount(record.replies),
      reposts: safeCount(record.reposts),
      attribution: expectedSource === "bluesky" ? `@${handle} · via Bluesky` : `@${handle} · via AT Protocol / Bluesky`,
      uri: typeof record.uri === "string" ? record.uri : "",
      rkey: typeof record.rkey === "string" ? record.rkey : "",
      author: {
        id: typeof author.id === "string" ? author.id : `bluesky:${handle}`,
        handle,
        username: handle,
        displayName,
        avatarUrl,
        isVerified: author.isVerified === true
      }
    };
    if (expectedSource === "atproto_video") {
      base.playlistUrl = playlistUrl;
      base.video = video;
    }
    safeItems.push(base);
  }
  if (raw.length > 0 && safeItems.length === 0) return null;
  return safeItems;
}

async function readCache(
  cacheKey: string,
  keywords: readonly string[],
  source: "bluesky" | "atproto_video"
): Promise<BlueskyCacheEntry | null> {
  const validate = (items: BlueskyFeedItem[], cursor: string | null): BlueskyCacheEntry | null => {
    const safe = sanitizeCachedBlueskyItems(items, keywords, source);
    if (safe) return { items: safe, cursor };
    return null;
  };
  try {
    const raw = await redis.get(cacheKey);
    if (raw) {
      const parsed = asRecord(JSON.parse(raw) as unknown);
      const items = Array.isArray(parsed.items) ? parsed.items as BlueskyFeedItem[] : [];
      const validated = validate(items, normalizeCursor(parsed.cursor));
      if (validated) return validated;
    }
  } catch {
    // Fall through to in-memory cache.
  }
  const memory = memoryCache.get(cacheKey);
  if (memory && memory.expiresAt > Date.now()) {
    const validated = validate(memory.value.items, memory.value.cursor);
    if (validated) return validated;
    memoryCache.delete(cacheKey);
  } else if (memory) {
    memoryCache.delete(cacheKey);
  }
  return null;
}

async function writeCache(cacheKey: string, entry: BlueskyCacheEntry): Promise<void> {
  memoryCache.set(cacheKey, { expiresAt: Date.now() + BLUESKY_CACHE_TTL_SECONDS * 1000, value: entry });
  try {
    await redis.set(cacheKey, JSON.stringify(entry), "EX", BLUESKY_CACHE_TTL_SECONDS);
  } catch {
    // In-memory cache remains available.
  }
}

interface FeedPage {
  items: BlueskyFeedItem[];
  cursor: string | null;
}

async function callBlueskyFeed(
  url: URL,
  ageTier: AgeTier,
  keywords: readonly string[],
  fetchImpl: typeof fetch,
  normalize: (post: unknown, ageTier: AgeTier, options: BlueskyFilterOptions) => BlueskyFeedItem | null,
  skipReplies: boolean
): Promise<FeedPage> {
  const response = await fetchImpl(url.toString(), {
    headers: {
      accept: "application/json",
      "user-agent": "VyzuBlueskyProxy/1.0"
    },
    redirect: "error",
    signal: AbortSignal.timeout(8_000)
  });
  if (response.ok === false) return { items: [], cursor: null };
  const payload = asRecord(await response.json());
  const feed = Array.isArray(payload.feed) ? payload.feed : [];
  const items: BlueskyFeedItem[] = [];
  for (const entry of feed) {
    const entryRecord = asRecord(entry);
    // Keep curated feeds to original posts, not replies (same rule as text feed).
    if (skipReplies && entryRecord.reply) continue;
    const normalized = normalize(entryRecord.post, ageTier, { keywords });
    if (normalized) items.push(normalized);
  }
  return { items, cursor: normalizeCursor(payload.cursor) };
}

async function fetchHandleFeed(
  handle: string,
  ageTier: AgeTier,
  keywords: readonly string[],
  fetchImpl: typeof fetch,
  options: { cursor?: string | null; limit?: number; video?: boolean } = {}
): Promise<FeedPage> {
  const url = new URL(BLUESKY_AUTHOR_FEED_PATH, PUBLIC_BLUESKY_API_ORIGIN);
  url.searchParams.set("actor", handle);
  url.searchParams.set("limit", String(options.limit ?? BLUESKY_PER_HANDLE_LIMIT));
  if (options.cursor) url.searchParams.set("cursor", options.cursor);
  return callBlueskyFeed(
    url,
    ageTier,
    keywords,
    fetchImpl,
    options.video ? normalizeBlueskyVideoPost : normalizeBlueskyPost,
    true
  );
}

async function fetchFeedGenerator(
  feedUri: string,
  ageTier: AgeTier,
  keywords: readonly string[],
  fetchImpl: typeof fetch,
  options: { cursor?: string | null; limit?: number; video?: boolean } = {}
): Promise<FeedPage> {
  // Only validated AT Protocol feed generator URIs are ever requested.
  if (!ATPROTO_FEED_URI_PATTERN.test(feedUri)) return { items: [], cursor: null };
  const url = new URL(BLUESKY_GET_FEED_PATH, PUBLIC_BLUESKY_API_ORIGIN);
  url.searchParams.set("feed", feedUri);
  url.searchParams.set("limit", String(options.limit ?? ATPROTO_VIDEO_DEFAULT_LIMIT));
  if (options.cursor) url.searchParams.set("cursor", options.cursor);
  return callBlueskyFeed(
    url,
    ageTier,
    keywords,
    fetchImpl,
    options.video ? normalizeBlueskyVideoPost : normalizeBlueskyPost,
    false
  );
}

async function collectFeedPages(
  jobs: Array<() => Promise<FeedPage>>
): Promise<{ items: BlueskyFeedItem[]; cursor: string | null; anySuccess: boolean }> {
  let anySuccess = false;
  let firstCursor: string | null = null;
  const settled = await Promise.allSettled(jobs.map(async (job) => {
    const page = await job();
    anySuccess = true;
    if (!firstCursor && page.cursor) firstCursor = page.cursor;
    return page.items;
  }));
  const deduped = new Map<string, BlueskyFeedItem>();
  for (const result of settled) {
    if (result.status !== "fulfilled") continue;
    for (const item of result.value) {
      if (!deduped.has(item.id)) deduped.set(item.id, item);
    }
  }
  const items = [...deduped.values()].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  return { items, cursor: firstCursor, anySuccess };
}

function sanitizeHandles(raw: readonly string[]): string[] {
  return raw
    .map((value) => value.trim().replace(/^@/, "").toLowerCase())
    .filter((value, index, all) => Boolean(value) && HANDLE_PATTERN.test(value) && all.indexOf(value) === index);
}

/**
 * Fetch, strictly filter, normalize and cache safe Bluesky posts.
 * Every network request goes only to public.api.bsky.app for allowlisted
 * handles; redirects are refused and one failing handle never breaks the feed.
 * `cursor` walks deeper pages; `seed` / `rotate` deterministically rotates the
 * merged pool so repeated calls return different batches.
 */
export async function getBlueskyFeed(options: GetBlueskyFeedOptions): Promise<BlueskyFeedResult> {
  const { ageTier } = options;
  if (ageTier === "UNDER_13") {
    return { items: [], total: 0, source: "bluesky", ageTier, reason: "UNDER_13_RESTRICTED", cursor: null };
  }

  const handles = sanitizeHandles(options.handles ?? getBlueskySafeHandles());
  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  const cursor = normalizeCursor(options.cursor);
  const limit = clampLimit(options.limit, BLUESKY_MAX_FEED_ITEMS, BLUESKY_MAX_FEED_ITEMS);
  const seed = options.seed == null ? null : normalizeFeedSeed(options.seed);
  const rotate = options.rotate === true || seed !== null;
  const cacheKey = `${BLUESKY_CACHE_PREFIX}:bluesky:${cursor ?? "first"}`;

  const useCache = options.cache !== false;
  let pool: BlueskyFeedItem[] = [];
  let nextCursor: string | null = null;
  let cachedHit = false;
  if (useCache) {
    const cached = await readCache(cacheKey, keywords, "bluesky");
    if (cached) {
      pool = cached.items;
      nextCursor = cached.cursor;
      cachedHit = true;
    }
  }

  if (!cachedHit) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const orderedHandles = rotate && seed !== null ? rotateBySeed(handles, seed) : handles;
    const collected = await collectFeedPages(orderedHandles.map((handle) => () =>
      fetchHandleFeed(handle, ageTier, keywords, fetchImpl, { cursor })
    ));
    pool = collected.items.slice(0, BLUESKY_MAX_FEED_ITEMS);
    nextCursor = collected.cursor;
    if (useCache && collected.anySuccess) await writeCache(cacheKey, { items: pool, cursor: nextCursor });
  }

  const rotated = rotate && seed !== null ? rotateBySeed(pool, seed) : pool;
  const items = rotated.slice(0, limit);
  return {
    items,
    total: items.length,
    source: "bluesky",
    ageTier,
    cursor: nextCursor,
    ...(cachedHit ? { cached: true } : {})
  };
}

/**
 * Fetch, filter, normalize and cache AT Protocol / Skylight-compatible short
 * videos. Pulls video posts from curated handles via `getAuthorFeed` and from
 * configured public feed generators (`ATPROTO_VIDEO_FEEDS`) via `getFeed`.
 * Only posts carrying an `app.bsky.embed.video#view` playlist are returned.
 */
export async function getAtprotoVideoFeed(options: GetAtprotoVideoFeedOptions): Promise<BlueskyFeedResult> {
  const { ageTier } = options;
  if (ageTier === "UNDER_13") {
    return { items: [], total: 0, source: "atproto_video", ageTier, reason: "UNDER_13_RESTRICTED", cursor: null };
  }

  const handles = sanitizeHandles(options.handles ?? getBlueskySafeHandles());
  const feeds = (options.feeds ?? getAtprotoVideoFeeds())
    .map((value) => value.trim())
    .filter((value, index, all) => ATPROTO_FEED_URI_PATTERN.test(value) && all.indexOf(value) === index);
  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  const cursor = normalizeCursor(options.cursor);
  const limit = clampLimit(options.limit, ATPROTO_VIDEO_DEFAULT_LIMIT, ATPROTO_VIDEO_MAX_ITEMS);
  const seed = options.seed == null ? null : normalizeFeedSeed(options.seed);
  const rotate = options.rotate === true || seed !== null;
  const cacheKey = `${ATPROTO_VIDEO_CACHE_PREFIX}:atproto_video:${cursor ?? "first"}`;

  const useCache = options.cache !== false;
  let pool: BlueskyFeedItem[] = [];
  let nextCursor: string | null = null;
  let cachedHit = false;
  if (useCache) {
    const cached = await readCache(cacheKey, keywords, "atproto_video");
    if (cached) {
      pool = cached.items;
      nextCursor = cached.cursor;
      cachedHit = true;
    }
  }

  if (!cachedHit) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const orderedHandles = rotate && seed !== null ? rotateBySeed(handles, seed) : handles;
    const orderedFeeds = rotate && seed !== null ? rotateBySeed(feeds, seed) : feeds;
    const jobs: Array<() => Promise<FeedPage>> = [
      ...orderedFeeds.map((feedUri) => () =>
        fetchFeedGenerator(feedUri, ageTier, keywords, fetchImpl, { cursor, limit: limit, video: true })
      ),
      ...orderedHandles.map((handle) => () =>
        fetchHandleFeed(handle, ageTier, keywords, fetchImpl, { cursor, limit: Math.min(limit, 30), video: true })
      )
    ];
    const collected = await collectFeedPages(jobs);
    pool = collected.items.slice(0, ATPROTO_VIDEO_MAX_ITEMS);
    nextCursor = collected.cursor;
    if (useCache && collected.anySuccess) await writeCache(cacheKey, { items: pool, cursor: nextCursor });
  }

  const rotated = rotate && seed !== null ? rotateBySeed(pool, seed) : pool;
  const items = rotated.slice(0, limit);
  return {
    items,
    total: items.length,
    source: "atproto_video",
    ageTier,
    cursor: nextCursor,
    ...(cachedHit ? { cached: true } : {})
  };
}
