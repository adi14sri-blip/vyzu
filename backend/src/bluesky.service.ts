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
export const BLUESKY_CACHE_TTL_SECONDS = 600;
export const BLUESKY_PER_HANDLE_LIMIT = 8;
export const BLUESKY_MAX_FEED_ITEMS = 60;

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
const BLUESKY_MEDIA_HOSTS = ["cdn.bsky.app"] as const;

const memoryCache = new Map<string, { expiresAt: number; items: BlueskyFeedItem[] }>();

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

export interface BlueskyFeedItem {
  id: string;
  source: "bluesky";
  text: string;
  createdAt: string;
  /** Direct https://bsky.app/profile/<handle>/post/<rkey> link. */
  url: string;
  externalUrl: string;
  images: BlueskyFeedImage[];
  thumbnailUrl: string | null;
  likes: number;
  replies: number;
  reposts: number;
  /** Clean attribution badge: "@handle · via Bluesky". */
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

export interface BlueskyFeedResult {
  items: BlueskyFeedItem[];
  total: number;
  source: "bluesky";
  ageTier: AgeTier;
  reason?: "UNDER_13_RESTRICTED";
  cached?: boolean;
}

export interface GetBlueskyFeedOptions {
  ageTier: AgeTier;
  fetchImpl?: typeof fetch;
  handles?: readonly string[];
  keywords?: readonly string[];
  cache?: boolean;
}

const BLUESKY_CACHE_KEY = "vyzu:bluesky:feed:v1:all";

/**
 * Cached payloads are untrusted until re-validated: ids, direct bsky.app post
 * URLs, cdn.bsky.app media URLs, attribution and blocked keywords are all
 * re-checked before a cached item can be returned.
 */
function sanitizeCachedBlueskyItems(raw: unknown, keywords: readonly string[]): BlueskyFeedItem[] | null {
  if (!Array.isArray(raw)) return null;
  const safeItems: BlueskyFeedItem[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (record.source !== "bluesky") continue;
    const id = typeof record.id === "string" ? record.id : "";
    if (!id.startsWith("bluesky:")) continue;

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

    const author = asRecord(record.author);
    const handle = typeof author.handle === "string" ? author.handle.trim().replace(/^@/, "").toLowerCase() : "";
    if (!handle || !HANDLE_PATTERN.test(handle)) continue;
    const displayName = typeof author.displayName === "string" && author.displayName.trim()
      ? author.displayName.trim().slice(0, 80)
      : handle;
    const avatarUrl = author.avatarUrl == null ? null : safeBlueskyMediaUrl(author.avatarUrl);
    const createdAtDate = typeof record.createdAt === "string" ? Date.parse(record.createdAt) : NaN;
    const createdAt = new Date(Number.isFinite(createdAtDate) ? createdAtDate : Date.now()).toISOString();

    safeItems.push({
      id,
      source: "bluesky",
      text,
      createdAt,
      url: rawUrl,
      externalUrl: rawUrl,
      images,
      thumbnailUrl: images[0]?.url ?? null,
      likes: safeCount(record.likes),
      replies: safeCount(record.replies),
      reposts: safeCount(record.reposts),
      attribution: `@${handle} · via Bluesky`,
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
    });
  }
  if (raw.length > 0 && safeItems.length === 0) return null;
  return safeItems;
}

async function readCache(keywords: readonly string[]): Promise<BlueskyFeedItem[] | null> {
  try {
    const raw = await redis.get(BLUESKY_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      const safe = sanitizeCachedBlueskyItems(parsed, keywords);
      if (safe) return safe;
    }
  } catch {
    // Fall through to in-memory cache.
  }
  const memory = memoryCache.get(BLUESKY_CACHE_KEY);
  if (memory && memory.expiresAt > Date.now()) {
    const safe = sanitizeCachedBlueskyItems(memory.items, keywords);
    if (safe) return safe;
    memoryCache.delete(BLUESKY_CACHE_KEY);
  } else if (memory) {
    memoryCache.delete(BLUESKY_CACHE_KEY);
  }
  return null;
}

async function writeCache(items: BlueskyFeedItem[]): Promise<void> {
  memoryCache.set(BLUESKY_CACHE_KEY, { expiresAt: Date.now() + BLUESKY_CACHE_TTL_SECONDS * 1000, items });
  try {
    await redis.set(BLUESKY_CACHE_KEY, JSON.stringify(items), "EX", BLUESKY_CACHE_TTL_SECONDS);
  } catch {
    // In-memory cache remains available.
  }
}

async function fetchHandleFeed(
  handle: string,
  ageTier: AgeTier,
  keywords: readonly string[],
  fetchImpl: typeof fetch
): Promise<BlueskyFeedItem[]> {
  const url = new URL(BLUESKY_AUTHOR_FEED_PATH, PUBLIC_BLUESKY_API_ORIGIN);
  url.searchParams.set("actor", handle);
  url.searchParams.set("limit", String(BLUESKY_PER_HANDLE_LIMIT));

  const response = await fetchImpl(url.toString(), {
    headers: {
      accept: "application/json",
      "user-agent": "VyzuBlueskyProxy/1.0"
    },
    redirect: "error",
    signal: AbortSignal.timeout(8_000)
  });
  if (response.ok === false) return [];
  const payload = asRecord(await response.json());
  const feed = Array.isArray(payload.feed) ? payload.feed : [];
  const items: BlueskyFeedItem[] = [];
  for (const entry of feed) {
    const entryRecord = asRecord(entry);
    // Keep the curated feed to original posts, not replies.
    if (entryRecord.reply) continue;
    const normalized = normalizeBlueskyPost(entryRecord.post, ageTier, { keywords });
    if (normalized) items.push(normalized);
  }
  return items;
}

/**
 * Fetch, strictly filter, normalize and cache safe Bluesky posts.
 * Every network request goes only to public.api.bsky.app for allowlisted
 * handles; redirects are refused and one failing handle never breaks the feed.
 */
export async function getBlueskyFeed(options: GetBlueskyFeedOptions): Promise<BlueskyFeedResult> {
  const { ageTier } = options;
  if (ageTier === "UNDER_13") {
    return { items: [], total: 0, source: "bluesky", ageTier, reason: "UNDER_13_RESTRICTED" };
  }

  const handles = (options.handles ?? getBlueskySafeHandles())
    .map((value) => value.trim().replace(/^@/, "").toLowerCase())
    .filter((value, index, all) => Boolean(value) && all.indexOf(value) === index);
  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();

  const useCache = options.cache !== false;
  if (useCache) {
    const cached = await readCache(keywords);
    if (cached) {
      return { items: cached, total: cached.length, source: "bluesky", ageTier, cached: true };
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  let anySuccess = false;
  const settled = await Promise.allSettled(handles.map(async (handle) => {
    const items = await fetchHandleFeed(handle, ageTier, keywords, fetchImpl);
    anySuccess = true;
    return items;
  }));

  const deduped = new Map<string, BlueskyFeedItem>();
  for (const result of settled) {
    if (result.status !== "fulfilled") continue;
    for (const item of result.value) {
      if (!deduped.has(item.id)) deduped.set(item.id, item);
    }
  }
  const items = [...deduped.values()]
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
    .slice(0, BLUESKY_MAX_FEED_ITEMS);

  if (useCache && anySuccess) await writeCache(items);

  return { items, total: items.length, source: "bluesky", ageTier };
}
