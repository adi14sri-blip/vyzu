import type { AgeTier } from "@prisma/client";
import { isIP } from "node:net";
import { config } from "./config";
import { containsBlockedKeyword, getPeerTubeBlockedKeywords } from "./peertube.service";
import { asRecord } from "./reels.service";
import { redis } from "./redis";

/**
 * Optional Pixabay source. When PIXABAY_API_KEY is unset the endpoint fails
 * gracefully with { configured: false } and never calls Pixabay.
 */
export const PIXABAY_API_ORIGIN = "https://pixabay.com";
export const PIXABAY_CACHE_TTL_SECONDS = 24 * 60 * 60;
export const PIXABAY_SAFE_QUERY = "nature";
export const PIXABAY_PER_PAGE = 20;
export const PIXABAY_MAX_ITEMS = 36;
export const PIXABAY_LICENSE = "Pixabay Content License";
export const PIXABAY_LICENSE_URL = "https://pixabay.com/service/license-summary/";

const PIXABAY_MEDIA_HOSTS = ["pixabay.com", "vimeocdn.com"] as const;

const memoryCache = new Map<string, { expiresAt: number; items: PixabayFeedItem[] }>();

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

function safePixabayMediaUrl(raw: unknown): string | null {
  return safeHttpsUrl(raw, PIXABAY_MEDIA_HOSTS);
}

function safeNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

export interface PixabayFeedItem {
  id: string;
  source: "pixabay";
  mediaType: "photo" | "video";
  title: string;
  text: string;
  tags: string[];
  createdAt: string;
  pageUrl: string;
  previewUrl: string;
  thumbnailUrl: string;
  width: number;
  height: number;
  likes: number;
  views: number;
  downloads: number;
  /** Full contributor attribution, e.g. "Photo by <user> on Pixabay". */
  attribution: string;
  contributor: {
    username: string;
    name: string;
    url: string;
  };
  license: string;
  licenseUrl: string;
}

export interface PixabayFeedResult {
  configured: boolean;
  items: PixabayFeedItem[];
  total: number;
  source: "pixabay";
  ageTier?: AgeTier;
  reason?: "UNDER_13_RESTRICTED";
  cached?: boolean;
}

export interface GetPixabayFeedOptions {
  ageTier?: AgeTier;
  /** Explicit key override (tests). Defaults to config.PIXABAY_API_KEY. */
  apiKey?: string | null;
  fetchImpl?: typeof fetch;
  cache?: boolean;
  query?: string;
  keywords?: readonly string[];
}

function parseTags(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  const tags: string[] = [];
  for (const part of raw.split(",")) {
    const tag = part.trim().toLowerCase().slice(0, 40);
    if (tag && !tags.includes(tag)) tags.push(tag);
    if (tags.length >= 20) break;
  }
  return tags;
}

function pickPreviewUrl(hit: Record<string, unknown>, mediaType: "photo" | "video"): string | null {
  if (mediaType === "photo") {
    return safePixabayMediaUrl(hit.previewURL)
      ?? safePixabayMediaUrl(hit.webformatURL)
      ?? safePixabayMediaUrl(hit.largeImageURL);
  }
  const videos = asRecord(hit.videos);
  for (const size of ["medium", "small", "large", "tiny"]) {
    const variant = asRecord(videos[size]);
    const url = safePixabayMediaUrl(variant.thumbnail) ?? safePixabayMediaUrl(variant.url);
    if (url) return url;
  }
  return safePixabayMediaUrl(hit.previewURL) ?? safePixabayMediaUrl(hit.picture_id);
}

export function normalizePixabayHit(
  raw: unknown,
  mediaType: "photo" | "video",
  options: { keywords?: readonly string[]; now?: Date } = {}
): PixabayFeedItem | null {
  const hit = asRecord(raw);
  const numericId = typeof hit.id === "number" && Number.isFinite(hit.id) && hit.id > 0
    ? Math.round(hit.id)
    : typeof hit.id === "string" && /^\d{1,20}$/.test(hit.id) ? Number(hit.id) : NaN;
  if (!Number.isFinite(numericId) || numericId <= 0) return null;

  const tags = parseTags(hit.tags);
  const user = typeof hit.user === "string" ? hit.user.trim().slice(0, 80) : "";
  const userId = typeof hit.user_id === "number" && Number.isFinite(hit.user_id) && hit.user_id > 0
    ? Math.round(hit.user_id)
    : typeof hit.user_id === "string" && /^\d{1,20}$/.test(hit.user_id) ? Number(hit.user_id) : NaN;
  if (!user || !Number.isFinite(userId)) return null;

  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  if (containsBlockedKeyword(`${tags.join(" ")} ${user}`, keywords)) return null;

  const pageUrl = safeHttpsUrl(hit.pageURL, ["pixabay.com"]);
  if (!pageUrl) return null;
  const previewUrl = pickPreviewUrl(hit, mediaType);
  if (!previewUrl) return null;

  const width = safeNonNegativeInt(hit.imageWidth ?? hit.videoWidth ?? asRecord(asRecord(hit.videos).medium).width);
  const height = safeNonNegativeInt(hit.imageHeight ?? hit.videoHeight ?? asRecord(asRecord(hit.videos).medium).height);
  const mediaLabel = mediaType === "photo" ? "Photo" : "Video";
  const attribution = `${mediaLabel} by ${user} on Pixabay`;
  const contributorUrl = `https://pixabay.com/users/${encodeURIComponent(user)}-${userId}/`;
  const createdAt = (options.now ?? new Date()).toISOString();
  const text = tags.length > 0 ? tags.join(", ") : `${mediaLabel} on Pixabay`;

  return {
    id: `pixabay:${mediaType}:${numericId}`,
    source: "pixabay",
    mediaType,
    title: text,
    text,
    tags,
    createdAt,
    pageUrl,
    previewUrl,
    thumbnailUrl: previewUrl,
    width,
    height,
    likes: safeNonNegativeInt(hit.likes),
    views: safeNonNegativeInt(hit.views),
    downloads: safeNonNegativeInt(hit.downloads),
    attribution,
    contributor: { username: user, name: user, url: contributorUrl },
    license: PIXABAY_LICENSE,
    licenseUrl: PIXABAY_LICENSE_URL
  };
}

function sanitizeCachedPixabayItems(raw: unknown, keywords: readonly string[]): PixabayFeedItem[] | null {
  if (!Array.isArray(raw)) return null;
  const safeItems: PixabayFeedItem[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (record.source !== "pixabay") continue;
    if (record.mediaType !== "photo" && record.mediaType !== "video") continue;
    const id = typeof record.id === "string" ? record.id : "";
    if (!/^pixabay:(photo|video):\d+$/.test(id)) continue;
    const pageUrl = safeHttpsUrl(record.pageUrl, ["pixabay.com"]);
    const previewUrl = safePixabayMediaUrl(record.previewUrl);
    if (!pageUrl || !previewUrl) continue;
    const contributor = asRecord(record.contributor);
    const username = typeof contributor.username === "string" ? contributor.username.trim().slice(0, 80) : "";
    if (!username) continue;
    const rawContributorUrl = safeHttpsUrl(contributor.url, ["pixabay.com"]);
    const contributorUrl = rawContributorUrl && rawContributorUrl.startsWith("https://pixabay.com/users/")
      ? rawContributorUrl
      : `https://pixabay.com/users/${encodeURIComponent(username)}/`;
    const tags = Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === "string").slice(0, 20) : [];
    const text = typeof record.text === "string" ? record.text.slice(0, 500) : tags.join(", ");
    if (containsBlockedKeyword(`${text} ${tags.join(" ")} ${username}`, keywords)) continue;
    const mediaLabel = record.mediaType === "photo" ? "Photo" : "Video";
    safeItems.push({
      id,
      source: "pixabay",
      mediaType: record.mediaType,
      title: typeof record.title === "string" ? record.title.slice(0, 200) : text,
      text,
      tags,
      createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date().toISOString(),
      pageUrl,
      previewUrl,
      thumbnailUrl: safePixabayMediaUrl(record.thumbnailUrl) ?? previewUrl,
      width: safeNonNegativeInt(record.width),
      height: safeNonNegativeInt(record.height),
      likes: safeNonNegativeInt(record.likes),
      views: safeNonNegativeInt(record.views),
      downloads: safeNonNegativeInt(record.downloads),
      attribution: typeof record.attribution === "string" && record.attribution.includes("Pixabay")
        ? record.attribution.slice(0, 160)
        : `${mediaLabel} by ${username} on Pixabay`,
      contributor: {
        username,
        name: typeof contributor.name === "string" && contributor.name.trim() ? contributor.name.trim().slice(0, 80) : username,
        url: contributorUrl
      },
      license: PIXABAY_LICENSE,
      licenseUrl: PIXABAY_LICENSE_URL
    });
  }
  if (raw.length > 0 && safeItems.length === 0) return null;
  return safeItems;
}

function cacheKey(query: string): string {
  return `vyzu:pixabay:feed:v1:${encodeURIComponent(query.toLowerCase()).slice(0, 80)}`;
}

async function readCache(key: string, keywords: readonly string[]): Promise<PixabayFeedItem[] | null> {
  try {
    const raw = await redis.get(key);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      const safe = sanitizeCachedPixabayItems(parsed, keywords);
      if (safe) return safe;
    }
  } catch {
    // Fall through to in-memory cache.
  }
  const memory = memoryCache.get(key);
  if (memory && memory.expiresAt > Date.now()) {
    const safe = sanitizeCachedPixabayItems(memory.items, keywords);
    if (safe) return safe;
    memoryCache.delete(key);
  } else if (memory) {
    memoryCache.delete(key);
  }
  return null;
}

async function writeCache(key: string, items: PixabayFeedItem[]): Promise<void> {
  memoryCache.set(key, { expiresAt: Date.now() + PIXABAY_CACHE_TTL_SECONDS * 1000, items });
  try {
    await redis.set(key, JSON.stringify(items), "EX", PIXABAY_CACHE_TTL_SECONDS);
  } catch {
    // In-memory cache remains available.
  }
}

async function fetchPixabayEndpoint(
  endpointPath: string,
  apiKey: string,
  query: string,
  mediaType: "photo" | "video",
  keywords: readonly string[],
  fetchImpl: typeof fetch
): Promise<PixabayFeedItem[]> {
  const url = new URL(endpointPath, PIXABAY_API_ORIGIN);
  url.searchParams.set("key", apiKey);
  url.searchParams.set("q", query);
  url.searchParams.set("safesearch", "true");
  url.searchParams.set("per_page", String(PIXABAY_PER_PAGE));
  url.searchParams.set("order", "popular");
  if (mediaType === "photo") url.searchParams.set("image_type", "photo");

  const response = await fetchImpl(url.toString(), {
    headers: {
      accept: "application/json",
      "user-agent": "VyzuPixabayProxy/1.0"
    },
    redirect: "error",
    signal: AbortSignal.timeout(8_000)
  });
  if (response.ok === false) return [];
  const payload = asRecord(await response.json());
  const hits = Array.isArray(payload.hits) ? payload.hits : [];
  const items: PixabayFeedItem[] = [];
  for (const hit of hits) {
    const normalized = normalizePixabayHit(hit, mediaType, { keywords });
    if (normalized) items.push(normalized);
  }
  return items;
}

/**
 * Optional Pixabay feed. Returns { configured: false, items: [] } without any
 * network call when no API key is set. When configured, requests safe photos
 * and videos (safesearch=true) and caches normalized results for 24 hours per
 * the Pixabay API terms.
 */
export async function getPixabayFeed(options: GetPixabayFeedOptions = {}): Promise<PixabayFeedResult> {
  const rawKey = options.apiKey === undefined ? config.PIXABAY_API_KEY : options.apiKey;
  const apiKey = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!apiKey) {
    return {
      configured: false,
      items: [],
      total: 0,
      source: "pixabay",
      ...(options.ageTier ? { ageTier: options.ageTier } : {})
    };
  }
  if (options.ageTier === "UNDER_13") {
    return {
      configured: true,
      items: [],
      total: 0,
      source: "pixabay",
      ageTier: options.ageTier,
      reason: "UNDER_13_RESTRICTED"
    };
  }

  const query = (options.query ?? PIXABAY_SAFE_QUERY).trim().slice(0, 100) || PIXABAY_SAFE_QUERY;
  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  const key = cacheKey(query);
  const useCache = options.cache !== false;
  if (useCache) {
    const cached = await readCache(key, keywords);
    if (cached) {
      return {
        configured: true,
        items: cached,
        total: cached.length,
        source: "pixabay",
        ...(options.ageTier ? { ageTier: options.ageTier } : {}),
        cached: true
      };
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  let anySuccess = false;
  const settled = await Promise.allSettled([
    fetchPixabayEndpoint("/api/", apiKey, query, "photo", keywords, fetchImpl).then((items) => {
      anySuccess = true;
      return items;
    }),
    fetchPixabayEndpoint("/api/videos/", apiKey, query, "video", keywords, fetchImpl).then((items) => {
      anySuccess = true;
      return items;
    })
  ]);

  const deduped = new Map<string, PixabayFeedItem>();
  for (const result of settled) {
    if (result.status !== "fulfilled") continue;
    for (const item of result.value) {
      if (!deduped.has(item.id)) deduped.set(item.id, item);
    }
  }
  const items = [...deduped.values()].slice(0, PIXABAY_MAX_ITEMS);
  if (useCache && anySuccess) await writeCache(key, items);

  return {
    configured: true,
    items,
    total: items.length,
    source: "pixabay",
    ...(options.ageTier ? { ageTier: options.ageTier } : {})
  };
}
