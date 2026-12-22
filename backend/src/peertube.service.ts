import type { AgeTier } from "@prisma/client";
import { isIP } from "node:net";
import { config } from "./config";
import { asRecord } from "./reels.service";
import { redis } from "./redis";

/**
 * Curated, safe public PeerTube defaults (education, tech, open media, art).
 * Operators can override with PEERTUBE_INSTANCES (comma-separated HTTPS
 * origins); anything that is not a clean public HTTPS origin is ignored.
 */
export const DEFAULT_PEERTUBE_INSTANCES: readonly string[] = [
  "https://framatube.org",
  "https://tilvids.com",
  "https://diode.zone",
  "https://makertube.net",
  "https://video.blender.org"
];

export const PEERTUBE_CACHE_TTL_SECONDS = 600;
export const PEERTUBE_PAGE_SIZE = 12;
export const PEERTUBE_MAX_FEED_ITEMS = 36;
export const PEERTUBE_EMBED_QUERY = "title=0&warningTitle=0&peertubeLink=0&api=1";
const PEERTUBE_EMBED_PATH_PREFIX = "/videos/embed/";
const PEERTUBE_EMBED_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Sexual/explicit/adult terms that are always rejected for every age group,
 * including adults and verified accounts. Matching is whole-word/phrase based
 * after normalisation so innocent words are not accidentally caught.
 */
export const DEFAULT_PEERTUBE_BLOCKED_KEYWORDS: readonly string[] = [
  "porn", "pornography", "pornographic", "porno", "xxx",
  "nsfw", "sex", "sexual", "sexually", "sexy", "sexting", "sex toy", "sex toys",
  "nude", "nudes", "nudity", "naked", "erotic", "erotica", "adult", "adults",
  "onlyfans", "only fans", "hentai", "ecchi", "fetish", "bdsm", "kinky",
  "milf", "camgirl", "cam boy", "webcam sex", "escort", "escorts", "prostitute",
  "prostitution", "brothel", "stripper", "strip club", "striptease", "lap dance",
  "masturbation", "masturbate", "masturbating", "orgasm", "orgasms",
  "blowjob", "blow job", "handjob", "hand job", "cumshot", "cum shot",
  "ejaculation", "ejaculate", "penetration", "dildo", "dildos", "vibrator",
  "boobs", "tits", "pussy", "dick", "cock", "penis", "vagina", "vulva",
  "clitoris", "horny", "threesome", "gangbang", "orgy", "rape", "incest",
  "pedophile", "pedophilia", "child porn", "csam", "loli", "lolicon",
  "explicit", "explicitness", "x rated", "xxx rated", "18 plus", "r18"
];

const SAFE_PEERTUBE_CATEGORY_IDS: ReadonlySet<number> = new Set([
  1, // Music
  2, // Films
  3, // Vehicles
  4, // Art
  5, // Sports
  6, // Travels
  7, // Gaming
  12, // How To
  13, // Education
  15, // Science & Technology
  16, // Animals
  17, // Kids
  18 // Food
]);

const SAFE_PEERTUBE_CATEGORY_LABELS: ReadonlySet<string> = new Set([
  "music", "films", "film", "vehicles", "art", "arts", "sports",
  "travels", "travel", "gaming", "games", "how to", "howto", "education",
  "educational", "science", "technology", "science technology", "science and technology",
  "tech", "animals", "kids", "children", "food", "documentary"
]);

const memoryCache = new Map<string, { expiresAt: number; items: PeerTubeFeedItem[] }>();

function normalizeWords(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  // Curated instances and media/thumbnail hosts must be public domain names (never IP literals).
  if (isIP(host) !== 0) return false;
  return host.includes(".");
}

function safeHttpsUrl(raw: unknown, allowedOrigins?: ReadonlySet<string>): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (!isPublicHostname(url.hostname)) return null;
    if (allowedOrigins && !allowedOrigins.has(url.origin)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Parse curated instances; invalid/non-HTTPS/private entries are dropped, falling back to safe defaults. */
export function parsePeerTubeInstances(raw: string | undefined | null): string[] {
  const candidates = raw?.trim() ? raw.split(",") : [...DEFAULT_PEERTUBE_INSTANCES];
  const origins: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "https:" || url.username || url.password) continue;
      if (url.search || url.hash) continue;
      if (url.pathname !== "/" && url.pathname !== "") continue;
      if (!isPublicHostname(url.hostname)) continue;
      if (seen.has(url.origin)) continue;
      seen.add(url.origin);
      origins.push(url.origin);
    } catch {
      // Ignore malformed entries.
    }
  }
  if (origins.length === 0) {
    if (raw?.trim()) return [...DEFAULT_PEERTUBE_INSTANCES];
    return [];
  }
  return origins;
}

export function getPeerTubeInstances(): string[] {
  const parsed = parsePeerTubeInstances(config.PEERTUBE_INSTANCES);
  return parsed.length ? parsed : [...DEFAULT_PEERTUBE_INSTANCES];
}

function toAllowedOriginSet(allowedOrigins: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  return allowedOrigins instanceof Set ? allowedOrigins : new Set(allowedOrigins);
}

/**
 * Validate an iframe embed URL before it can ever be returned by the API.
 * Only HTTPS, public-host PeerTube origins on the supplied allowlist are
 * accepted, the path must be /videos/embed/<id>, and the query must be the
 * exact privacy-preserving PeerTube embed parameter set.
 */
export function validatePeerTubeEmbedUrl(
  raw: unknown,
  allowedOrigins: ReadonlySet<string> | readonly string[] = getPeerTubeInstances()
): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    if (!isPublicHostname(url.hostname)) return null;
    if (!toAllowedOriginSet(allowedOrigins).has(url.origin)) return null;
    if (!url.pathname.startsWith(PEERTUBE_EMBED_PATH_PREFIX)) return null;
    const embedId = url.pathname.slice(PEERTUBE_EMBED_PATH_PREFIX.length);
    if (!PEERTUBE_EMBED_ID_PATTERN.test(embedId)) return null;

    const expected = new URLSearchParams(PEERTUBE_EMBED_QUERY);
    const actualKeys = [...url.searchParams.keys()];
    if (actualKeys.length !== expected.size) return null;
    for (const [key, value] of expected) {
      if (url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key) !== value) return null;
    }
    // Rebuild from validated parts so the returned URL is always canonical.
    return `${url.origin}${PEERTUBE_EMBED_PATH_PREFIX}${embedId}?${PEERTUBE_EMBED_QUERY}`;
  } catch {
    return null;
  }
}

/** Build (and immediately validate) a safe PeerTube iframe URL for an allowlisted origin. */
export function buildPeerTubeEmbedUrl(
  instanceOrigin: string,
  videoId: string,
  allowedOrigins: ReadonlySet<string> | readonly string[] = getPeerTubeInstances()
): string | null {
  let originUrl: URL;
  try {
    originUrl = new URL(instanceOrigin);
  } catch {
    return null;
  }
  if (!safeHttpsUrl(originUrl.origin)) return null;
  if (!PEERTUBE_EMBED_ID_PATTERN.test(videoId)) return null;
  const candidate = `${originUrl.origin}${PEERTUBE_EMBED_PATH_PREFIX}${encodeURIComponent(videoId)}?${PEERTUBE_EMBED_QUERY}`;
  return validatePeerTubeEmbedUrl(candidate, allowedOrigins);
}

export function getPeerTubeBlockedKeywords(): string[] {
  const extra = (config.PEERTUBE_BLOCKED_KEYWORDS ?? "")
    .split(",")
    .map(normalizeWords)
    .filter(Boolean);
  const combined = [...DEFAULT_PEERTUBE_BLOCKED_KEYWORDS, ...extra].map(normalizeWords).filter(Boolean);
  return [...new Set(combined)];
}

/** Whole-word/phrase blocked-keyword check across title, description, and tags. */
export function containsBlockedKeyword(text: string, keywords: readonly string[] = getPeerTubeBlockedKeywords()): boolean {
  const normalized = ` ${normalizeWords(text)} `;
  if (normalized.trim().length === 0) return false;
  for (const keyword of keywords) {
    const token = normalizeWords(keyword);
    if (token.length >= 2 && normalized.includes(` ${token} `)) return true;
  }
  return false;
}

function categoryParts(category: unknown): { id: number | null; label: string | null } {
  if (typeof category === "number" && Number.isFinite(category)) return { id: category, label: null };
  if (typeof category === "string") return { id: null, label: category };
  const record = asRecord(category);
  const id = typeof record.id === "number" && Number.isFinite(record.id) ? record.id : null;
  const label = typeof record.label === "string" && record.label.trim() ? record.label.trim() : null;
  return { id, label };
}

export function isSafePeerTubeCategory(category: unknown): boolean {
  const { id, label } = categoryParts(category);
  if (id !== null) {
    if (!SAFE_PEERTUBE_CATEGORY_IDS.has(id)) return false;
    if (label) return SAFE_PEERTUBE_CATEGORY_LABELS.has(normalizeWords(label));
    return true;
  }
  if (!label) return false;
  return SAFE_PEERTUBE_CATEGORY_LABELS.has(normalizeWords(label));
}

function extractTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const tags: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const tag = item.trim().replace(/^#/, "").slice(0, 40);
    if (tag && !tags.includes(tag)) tags.push(tag);
    if (tags.length >= 12) break;
  }
  return tags;
}

function hasUnsafeFlags(video: Record<string, unknown>): boolean {
  if (video.nsfw === true || video.nsfw === 1 || video.nsfw === "true") return true;
  // Strict: only an explicit zero flag value is safe. Any non-zero flag
  // (1 = violent, 2 = explicit sex, or a combination) or missing value is rejected.
  const flags = video.nsfwFlags;
  return !(flags === 0 || flags === "0");
}

function stripDescription(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function snippet(value: string, maxLength = 220): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

function resolveAssetUrl(
  raw: unknown,
  instanceOrigin: string,
  allowedOrigins: ReadonlySet<string>
): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const value = raw.trim();
  if (/^https?:\/\//i.test(value)) return safeHttpsUrl(value, allowedOrigins);
  try {
    return safeHttpsUrl(new URL(value.startsWith("/") ? value : `/${value}`, instanceOrigin).toString(), allowedOrigins);
  } catch {
    return null;
  }
}

function firstAvatar(record: Record<string, unknown>): string | null {
  const avatars = Array.isArray(record.avatars) ? record.avatars : [];
  for (const avatar of avatars) {
    const fileUrl = asRecord(avatar).fileUrl;
    if (typeof fileUrl === "string") return fileUrl;
  }
  return null;
}

export interface PeerTubeFeedItem {
  id: string;
  source: "peertube";
  title: string;
  caption: string;
  description: string;
  descriptionSnippet: string;
  tags: string[];
  sound: string;
  createdAt: string;
  shareUrl: string;
  watchUrl: string;
  embedUrl: string;
  thumbnailUrl: string | null;
  duration: number;
  license: string;
  licenseLabel: string;
  instance: string;
  channel: { name: string; displayName: string; url: string | null };
  attribution: string;
  videoId: string;
  externalId: string;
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

export interface PeerTubeFilterOptions {
  keywords?: readonly string[];
  allowedOrigins?: ReadonlySet<string>;
}

function passesGlobalFilters(video: unknown, keywords: readonly string[]): Record<string, unknown> | null {
  const record = asRecord(video);
  if (Object.keys(record).length === 0) return null;
  if (hasUnsafeFlags(record)) return null;
  const title = typeof record.name === "string" ? record.name.trim() : "";
  if (!title) return null;
  const tags = extractTags(record.tags);
  const description = stripDescription(record.description ?? record.truncatedDescription);
  if (containsBlockedKeyword(`${title} ${description} ${tags.join(" ")}`, keywords)) return null;
  return { ...record, __title: title, __description: description, __tags: tags };
}

/**
 * Server-side safety gate applied to every PeerTube video for ALL users:
 * explicit nsfw, any non-zero nsfwFlags (violent, explicit sex, or combined),
 * and blocked sexual/adult keywords are always rejected. UNDER_13 is fully
 * blocked. UNVERIFIED (strict default) and TEEN_13_17 additionally require a
 * safe category; ADULT_18_PLUS skips only the category restriction.
 */
export function isPeerTubeVideoAllowed(
  video: unknown,
  ageTier: AgeTier,
  options: PeerTubeFilterOptions = {}
): boolean {
  if (ageTier === "UNDER_13") return false;
  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  const filtered = passesGlobalFilters(video, keywords);
  if (!filtered) return false;
  if (ageTier === "ADULT_18_PLUS") return true;
  return isSafePeerTubeCategory(filtered.category);
}

export function normalizePeerTubeVideo(
  video: unknown,
  instanceOrigin: string,
  ageTier: AgeTier,
  options: PeerTubeFilterOptions = {}
): PeerTubeFeedItem | null {
  if (ageTier === "UNDER_13") return null;
  let originUrl: URL;
  try {
    originUrl = new URL(instanceOrigin);
  } catch {
    return null;
  }
  if (!safeHttpsUrl(originUrl.origin)) return null;
  const instanceOriginNormalized = originUrl.origin;
  // Default to the curated/config allowlist; callers (including tests) may
  // supply an explicit allowlist, but an unlisted origin is always rejected.
  const allowedOrigins = options.allowedOrigins ?? new Set(getPeerTubeInstances());
  if (!allowedOrigins.has(instanceOriginNormalized)) return null;

  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  const filtered = passesGlobalFilters(video, keywords);
  if (!filtered) return null;
  if (ageTier !== "ADULT_18_PLUS" && !isSafePeerTubeCategory(filtered.category)) return null;

  const rawUuid = typeof filtered.uuid === "string" && filtered.uuid.trim()
    ? filtered.uuid.trim()
    : typeof filtered.shortUUID === "string" && filtered.shortUUID.trim()
      ? filtered.shortUUID.trim()
      : typeof filtered.id === "number" ? String(filtered.id) : null;
  if (!rawUuid || !/^[A-Za-z0-9_-]{1,64}$/.test(rawUuid)) return null;

  const title = filtered.__title as string;
  const description = filtered.__description as string;
  const tags = filtered.__tags as string[];
  const hostname = originUrl.hostname.toLowerCase();
  const watchUrl = `${instanceOriginNormalized}/w/${encodeURIComponent(rawUuid)}`;
  const embedUrl = buildPeerTubeEmbedUrl(instanceOriginNormalized, rawUuid, allowedOrigins);
  if (!embedUrl) return null;

  const channelRecord = asRecord(filtered.channel);
  const accountRecord = asRecord(filtered.account);
  const rawChannelName = typeof channelRecord.name === "string" && channelRecord.name.trim()
    ? channelRecord.name.trim()
    : typeof accountRecord.name === "string" && accountRecord.name.trim()
      ? accountRecord.name.trim()
      : "peertube";
  const rawDisplayName = typeof channelRecord.displayName === "string" && channelRecord.displayName.trim()
    ? channelRecord.displayName.trim()
    : typeof accountRecord.displayName === "string" && accountRecord.displayName.trim()
      ? accountRecord.displayName.trim()
      : rawChannelName;
  const channelName = rawChannelName.replace(/^@/, "").slice(0, 80);
  const channelDisplayName = rawDisplayName.replace(/^@/, "").slice(0, 80);

  const thumbnails = Array.isArray(filtered.thumbnails) ? filtered.thumbnails : [];
  const thumbnailCandidates: unknown[] = [
    filtered.thumbnailUrl,
    filtered.thumbnailPath,
    filtered.previewUrl,
    filtered.previewPath,
    asRecord(thumbnails[0]).fileUrl,
    asRecord(thumbnails[0]).url
  ];
  let thumbnailUrl: string | null = null;
  for (const candidate of thumbnailCandidates) {
    const resolved = resolveAssetUrl(candidate, instanceOriginNormalized, allowedOrigins);
    if (resolved) {
      thumbnailUrl = resolved;
      break;
    }
  }
  const avatarUrl = resolveAssetUrl(firstAvatar(channelRecord) ?? firstAvatar(accountRecord), instanceOriginNormalized, allowedOrigins);

  const licenceRecord = asRecord(filtered.licence ?? filtered.license);
  const licenseLabel = typeof licenceRecord.label === "string" && licenceRecord.label.trim()
    ? licenceRecord.label.trim().slice(0, 80)
    : "Unknown license";
  const licenseId = licenceRecord.id;
  const license = typeof licenseId === "number" || typeof licenseId === "string" ? String(licenseId) : licenseLabel;

  const published = typeof filtered.publishedAt === "string" ? Date.parse(filtered.publishedAt) : NaN;
  const created = typeof filtered.createdAt === "string" ? Date.parse(filtered.createdAt) : NaN;
  const timestamp = Number.isFinite(published) ? published : Number.isFinite(created) ? created : Date.now();
  const createdAt = new Date(timestamp).toISOString();

  const rawDuration = typeof filtered.duration === "number" && Number.isFinite(filtered.duration) ? filtered.duration : 0;
  const duration = Math.max(0, Math.round(rawDuration));
  const rawViews = typeof filtered.views === "number" && Number.isFinite(filtered.views) ? filtered.views : 0;
  const views = Math.max(0, Math.round(rawViews));
  const descriptionText = snippet(description);
  const attribution = `@${channelDisplayName} · via PeerTube`;
  const caption = descriptionText ? `${title} — ${descriptionText}` : title;

  return {
    id: `peertube:${hostname}:${rawUuid}`,
    source: "peertube",
    title,
    caption,
    description: descriptionText,
    descriptionSnippet: descriptionText,
    tags,
    sound: attribution,
    createdAt,
    shareUrl: watchUrl,
    watchUrl,
    embedUrl,
    thumbnailUrl,
    duration,
    license,
    licenseLabel,
    instance: hostname,
    channel: { name: channelName, displayName: channelDisplayName, url: null },
    attribution,
    videoId: rawUuid,
    externalId: rawUuid,
    author: {
      id: `peertube:${hostname}:${channelName.toLowerCase()}`,
      username: channelName,
      displayName: channelDisplayName,
      avatarUrl,
      isVerified: false,
      following: false,
      isSelf: false
    },
    video: {
      assetId: "",
      playbackUrl: null,
      previewUrl: thumbnailUrl,
      width: null,
      height: null
    },
    likes: 0,
    comments: 0,
    views,
    liked: false,
    saved: false,
    following: false
  };
}

function normalizeSeedValue(seed: string | number): number {
  if (typeof seed === "number" && Number.isFinite(seed)) return Math.abs(Math.floor(seed)) >>> 0;
  const value = String(seed).trim();
  if (/^\d{1,12}$/.test(value)) return Number(value) >>> 0;
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function rotatePool<T>(items: readonly T[], seed: number): T[] {
  if (items.length <= 1) return [...items];
  const offset = ((seed % items.length) + items.length) % items.length;
  return [...items.slice(offset), ...items.slice(0, offset)];
}

function parsePeerTubeStart(raw: string | number | null | undefined): number {
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(100_000, Math.floor(value));
}

export interface PeerTubeFeedResult {
  items: PeerTubeFeedItem[];
  total: number;
  source: "peertube";
  ageTier: AgeTier;
  reason?: "UNDER_13_RESTRICTED";
  cached?: boolean;
  /** Numeric offset string for the next deeper page. */
  cursor: string | null;
}

export interface GetPeerTubeFeedOptions {
  ageTier: AgeTier;
  fetchImpl?: typeof fetch;
  instances?: readonly string[];
  keywords?: readonly string[];
  cache?: boolean;
  cursor?: string | number | null;
  limit?: number;
  seed?: string | number | null;
  rotate?: boolean;
}

function cacheKey(ageTier: AgeTier, start: number): string {
  return `vyzu:peertube:feed:v3:${ageTier}:${start}`;
}

/**
 * Cached payloads are untrusted until re-validated: every item must still carry
 * an allowlisted HTTPS embedUrl with the exact /videos/embed/ path and query,
 * plus allowlisted HTTPS attribution/thumbnail URLs. Anything else is dropped.
 */
function sanitizeCachedPeerTubeItems(raw: unknown, allowedOrigins: ReadonlySet<string>): PeerTubeFeedItem[] | null {
  if (!Array.isArray(raw)) return null;
  const safeItems: PeerTubeFeedItem[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (record.source !== "peertube") continue;
    const embedUrl = validatePeerTubeEmbedUrl(record.embedUrl, allowedOrigins);
    if (!embedUrl) continue;
    const watchUrl = safeHttpsUrl(record.watchUrl, allowedOrigins);
    if (!watchUrl) continue;
    const shareUrl = safeHttpsUrl(record.shareUrl, allowedOrigins) ?? watchUrl;
    const thumbnailUrl = record.thumbnailUrl == null ? null : safeHttpsUrl(record.thumbnailUrl, allowedOrigins);
    const item = entry as PeerTubeFeedItem;
    const previewUrl = item.video?.previewUrl == null ? null : safeHttpsUrl(item.video.previewUrl, allowedOrigins);
    safeItems.push({
      ...item,
      embedUrl,
      watchUrl,
      shareUrl,
      thumbnailUrl,
      video: {
        ...item.video,
        previewUrl
      }
    });
  }
  // If a non-empty cache contained only rejected entries, force a refetch.
  if (raw.length > 0 && safeItems.length === 0) return null;
  return safeItems;
}

async function readCache(key: string, allowedOrigins: ReadonlySet<string>): Promise<PeerTubeFeedItem[] | null> {
  try {
    const raw = await redis.get(key);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      const safe = sanitizeCachedPeerTubeItems(parsed, allowedOrigins);
      if (safe) return safe;
    }
  } catch {
    // Fall through to in-memory cache.
  }
  const memory = memoryCache.get(key);
  if (memory && memory.expiresAt > Date.now()) {
    const safe = sanitizeCachedPeerTubeItems(memory.items, allowedOrigins);
    if (safe) return safe;
    memoryCache.delete(key);
  } else if (memory) {
    memoryCache.delete(key);
  }
  return null;
}

async function writeCache(key: string, items: PeerTubeFeedItem[]): Promise<void> {
  memoryCache.set(key, { expiresAt: Date.now() + PEERTUBE_CACHE_TTL_SECONDS * 1000, items });
  try {
    await redis.set(key, JSON.stringify(items), "EX", PEERTUBE_CACHE_TTL_SECONDS);
  } catch {
    // In-memory cache remains available.
  }
}

async function fetchInstanceVideos(
  origin: string,
  ageTier: AgeTier,
  keywords: readonly string[],
  allowedOrigins: ReadonlySet<string>,
  fetchImpl: typeof fetch,
  start = 0,
  count = PEERTUBE_PAGE_SIZE
): Promise<PeerTubeFeedItem[]> {
  const url = new URL("/api/v1/videos", origin);
  url.searchParams.set("nsfw", "false");
  url.searchParams.set("sort", "-publishedAt");
  url.searchParams.set("count", String(count));
  if (start > 0) url.searchParams.set("start", String(start));

  const response = await fetchImpl(url.toString(), {
    headers: {
      accept: "application/json",
      "user-agent": "VyzuPeerTubeProxy/1.0"
    },
    redirect: "error",
    signal: AbortSignal.timeout(8_000)
  });
  if (response.ok === false) return [];
  const payload = await response.json() as unknown;
  const list = Array.isArray(payload) ? payload : asRecord(payload).data;
  if (!Array.isArray(list)) return [];
  const items: PeerTubeFeedItem[] = [];
  for (const video of list) {
    const normalized = normalizePeerTubeVideo(video, origin, ageTier, { keywords, allowedOrigins });
    if (normalized) items.push(normalized);
  }
  return items;
}

/**
 * Fetch, filter, normalize, and cache PeerTube videos per age tier.
 * Every network request goes only to the parsed allowlisted HTTPS origins;
 * redirects are refused. Failures on one instance never break the feed.
 */
export async function getPeerTubeFeed(options: GetPeerTubeFeedOptions): Promise<PeerTubeFeedResult> {
  const { ageTier } = options;
  if (ageTier === "UNDER_13") {
    return { items: [], total: 0, source: "peertube", ageTier, reason: "UNDER_13_RESTRICTED", cursor: null };
  }

  const instances = (options.instances ?? getPeerTubeInstances())
    .map((value) => parsePeerTubeInstances(value))
    .flat()
    .filter((origin, index, all) => all.indexOf(origin) === index);
  const allowedOrigins = new Set(instances);
  const start = parsePeerTubeStart(options.cursor);
  const rawLimit = typeof options.limit === "number" && Number.isFinite(options.limit) ? Math.round(options.limit) : PEERTUBE_MAX_FEED_ITEMS;
  const limit = Math.min(PEERTUBE_MAX_FEED_ITEMS, Math.max(1, rawLimit));
  const seed = options.seed == null ? null : normalizeSeedValue(options.seed);
  const rotate = options.rotate === true || seed !== null;
  const key = cacheKey(ageTier, start);
  const nextCursor = String(start + PEERTUBE_PAGE_SIZE);

  const useCache = options.cache !== false;
  let pool: PeerTubeFeedItem[];
  let cachedHit = false;
  const cached = useCache ? await readCache(key, allowedOrigins) : null;
  if (cached) {
    pool = cached;
    cachedHit = true;
  } else {
    const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
    const fetchImpl = options.fetchImpl ?? fetch;
    const orderedInstances = rotate && seed !== null ? rotatePool(instances, seed) : instances;

    let anySuccess = false;
    const settled = await Promise.allSettled(orderedInstances.map(async (origin) => {
      const items = await fetchInstanceVideos(origin, ageTier, keywords, allowedOrigins, fetchImpl, start, PEERTUBE_PAGE_SIZE);
      anySuccess = true;
      return items;
    }));

    const deduped = new Map<string, PeerTubeFeedItem>();
    for (const result of settled) {
      if (result.status !== "fulfilled") continue;
      for (const item of result.value) {
        if (!deduped.has(item.id)) deduped.set(item.id, item);
      }
    }
    pool = [...deduped.values()]
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .slice(0, PEERTUBE_MAX_FEED_ITEMS);

    if (useCache && anySuccess) await writeCache(key, pool);
  }

  const rotated = rotate && seed !== null ? rotatePool(pool, seed) : pool;
  const items = rotated.slice(0, limit);
  return {
    items,
    total: items.length,
    source: "peertube",
    ageTier,
    cursor: nextCursor,
    ...(cachedHit ? { cached: true } : {})
  };
}
