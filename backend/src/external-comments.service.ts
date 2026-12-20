import type { AgeTier } from "@prisma/client";
import { isIP } from "node:net";
import {
  BLUESKY_UNSAFE_LABEL_VALUES,
  PUBLIC_BLUESKY_API_ORIGIN,
  isBlueskyPostAllowed,
  normalizeBlueskyPost,
  parseBlueskyPostUri
} from "./bluesky.service";
import { HttpError } from "./errors";
import {
  containsBlockedKeyword,
  getPeerTubeBlockedKeywords,
  getPeerTubeInstances,
  isPeerTubeVideoAllowed
} from "./peertube.service";
import { asRecord } from "./reels.service";
import { redis } from "./redis";

/**
 * Safe, read-only proxy for real public PeerTube and Bluesky comment threads.
 * Every network request targets only allowlisted HTTPS origins with redirects
 * refused, and every returned comment is sanitized plain text that has passed
 * the shared zero-NSFW/blocked-keyword gates. Responses are cached for 10
 * minutes in Redis + memory and re-validated on every cached read.
 */
export const EXTERNAL_COMMENTS_CACHE_TTL_SECONDS = 600;
export const EXTERNAL_COMMENTS_MAX_ITEMS = 80;
export const EXTERNAL_COMMENT_MAX_LENGTH = 1000;

const PEERTUBE_VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const PEERTUBE_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface ExternalCommentItem {
  id: string;
  source: "peertube" | "bluesky";
  externalId: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  /** Always "origin" for fetched comments; Vyzu community replies are added by interactions. */
  origin: "origin";
  author: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
  };
}

export interface ExternalCommentsResult {
  source: "peertube" | "bluesky";
  externalId: string;
  items: ExternalCommentItem[];
  total: number;
  cached?: boolean;
  reason?: "UNDER_13_RESTRICTED" | "UNSAFE_SOURCE" | "UNAVAILABLE";
}

const memoryCache = new Map<string, { expiresAt: number; items: ExternalCommentItem[] }>();

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " "
};

function codePointToString(code: number): string {
  if (!Number.isFinite(code) || code < 0x20 || code > 0x10ffff) return " ";
  if (code >= 0xd800 && code <= 0xdfff) return " ";
  try {
    return String.fromCodePoint(code);
  } catch {
    return " ";
  }
}

/**
 * Converts untrusted third-party comment markup into safe, readable plain
 * text: removes script/style blocks and tags, decodes common HTML entities,
 * strips control characters, collapses whitespace and enforces a max length.
 */
export function sanitizePlainText(raw: unknown, maxLength = EXTERNAL_COMMENT_MAX_LENGTH): string {
  if (typeof raw !== "string") return "";
  let text = raw
    .replace(/\r\n?/g, "\n")
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|blockquote|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, " ");
  // Decode entities twice so double-escaped markup can never survive as tags.
  for (let pass = 0; pass < 2; pass += 1) {
    text = text
      .replace(/&#x([0-9a-f]{1,6});/gi, (_match, hex: string) => codePointToString(parseInt(hex, 16)))
      .replace(/&#(\d{1,7});/g, (_match, dec: string) => codePointToString(parseInt(dec, 10)))
      .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (_match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? " ");
  }
  // Any leftover angle brackets are neutralized so the result can never look like markup.
  text = text
    .replace(/[<>]/g, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length > maxLength) text = `${text.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
  return text;
}

function safeAvatarUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    if (!host.includes(".") || host === "localhost" || isIP(host) !== 0) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function timestampOrNow(raw: unknown): string {
  const parsed = typeof raw === "string" || typeof raw === "number" ? Date.parse(String(raw)) : NaN;
  return new Date(Number.isFinite(parsed) ? parsed : Date.now()).toISOString();
}

/**
 * Resolve the `:instance` hostname parameter to a curated/configured HTTPS
 * PeerTube origin. Anything that is not an allowlisted public HTTPS domain is
 * rejected before any network call is made (SSRF protection).
 */
export function resolvePeerTubeInstanceOrigin(
  instance: unknown,
  instances: readonly string[] = getPeerTubeInstances()
): string | null {
  if (typeof instance !== "string") return null;
  const hostname = instance.trim().toLowerCase().replace(/\.$/, "");
  if (!hostname || hostname.length > 253) return null;
  if (hostname.includes("/") || hostname.includes("@") || hostname.includes(":") || hostname.includes("?") || hostname.includes("#")) return null;
  if (!PEERTUBE_HOST_PATTERN.test(hostname) || isIP(hostname) !== 0) return null;
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) return null;
  const candidate = `https://${hostname}`;
  return instances.includes(candidate) ? candidate : null;
}

function cacheKey(source: "peertube" | "bluesky", ageTier: AgeTier, externalId: string): string {
  return `vyzu:external:comments:v1:${source}:${ageTier}:${externalId}`;
}

function revalidateCachedItems(
  raw: unknown,
  source: "peertube" | "bluesky",
  externalId: string,
  keywords: readonly string[]
): ExternalCommentItem[] | null {
  if (!Array.isArray(raw)) return null;
  const safe: ExternalCommentItem[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (record.source !== source || record.externalId !== externalId) continue;
    const body = sanitizePlainText(record.body);
    if (!body || containsBlockedKeyword(body, keywords)) continue;
    const author = asRecord(record.author);
    const id = typeof record.id === "string" ? record.id.slice(0, 160) : "";
    const username = typeof author.username === "string" ? author.username.slice(0, 80) : "";
    const displayName = typeof author.displayName === "string" ? author.displayName.slice(0, 80) : "";
    if (!id || !username || !displayName) continue;
    safe.push({
      id,
      source,
      externalId,
      parentId: typeof record.parentId === "string" ? record.parentId.slice(0, 160) : null,
      body,
      createdAt: timestampOrNow(record.createdAt),
      origin: "origin",
      author: {
        id: typeof author.id === "string" ? author.id.slice(0, 160) : `${source}:${username}`,
        username,
        displayName,
        avatarUrl: safeAvatarUrl(author.avatarUrl)
      }
    });
    if (safe.length >= EXTERNAL_COMMENTS_MAX_ITEMS) break;
  }
  if (raw.length > 0 && safe.length === 0) return null;
  return safe;
}

async function readCommentsCache(
  key: string,
  source: "peertube" | "bluesky",
  externalId: string,
  keywords: readonly string[]
): Promise<ExternalCommentItem[] | null> {
  try {
    const raw = await redis.get(key);
    if (raw) {
      const safe = revalidateCachedItems(JSON.parse(raw) as unknown, source, externalId, keywords);
      if (safe) return safe;
    }
  } catch {
    // Fall through to the in-memory cache.
  }
  const memory = memoryCache.get(key);
  if (memory && memory.expiresAt > Date.now()) {
    const safe = revalidateCachedItems(memory.items, source, externalId, keywords);
    if (safe) return safe;
    memoryCache.delete(key);
  } else if (memory) {
    memoryCache.delete(key);
  }
  return null;
}

async function writeCommentsCache(key: string, items: ExternalCommentItem[]): Promise<void> {
  memoryCache.set(key, { expiresAt: Date.now() + EXTERNAL_COMMENTS_CACHE_TTL_SECONDS * 1000, items });
  try {
    await redis.set(key, JSON.stringify(items), "EX", EXTERNAL_COMMENTS_CACHE_TTL_SECONDS);
  } catch {
    // In-memory cache remains available.
  }
}

function normalizePeerTubeComment(
  raw: unknown,
  externalId: string,
  hostname: string,
  keywords: readonly string[],
  parentId: string | null,
  depth: number,
  output: ExternalCommentItem[]
): void {
  if (depth > 3 || output.length >= EXTERNAL_COMMENTS_MAX_ITEMS) return;
  const thread = asRecord(raw);
  const comment = asRecord(thread.comment && Object.keys(asRecord(thread.comment)).length > 0 ? thread.comment : thread);
  const rawId = comment.id;
  const id = typeof rawId === "string" || typeof rawId === "number" ? String(rawId).slice(0, 160) : "";
  if (!id) return;
  const body = sanitizePlainText(comment.text ?? comment.body, EXTERNAL_COMMENT_MAX_LENGTH);
  if (body && !containsBlockedKeyword(body, keywords)) {
    const account = asRecord(comment.account);
    const rawName = typeof account.name === "string" && account.name.trim()
      ? account.name.trim()
      : typeof account.username === "string" && account.username.trim()
        ? account.username.trim()
        : "peertube";
    const username = rawName.replace(/^@/, "").slice(0, 80);
    const displayName = typeof account.displayName === "string" && account.displayName.trim()
      ? account.displayName.trim().slice(0, 80)
      : username;
    const accountHost = typeof account.host === "string" && account.host.trim() ? account.host.trim().toLowerCase() : hostname;
    const avatars = Array.isArray(account.avatars) ? account.avatars : [];
    const avatarUrl = avatars.map((avatar) => safeAvatarUrl(asRecord(avatar).fileUrl)).find(Boolean) ?? null;
    output.push({
      id: `peertube:${hostname}:${id}`,
      source: "peertube",
      externalId,
      parentId,
      body,
      createdAt: timestampOrNow(comment.createdAt),
      origin: "origin",
      author: {
        id: `peertube:${username.toLowerCase()}@${accountHost}`.slice(0, 160),
        username,
        displayName,
        avatarUrl
      }
    });
  }
  const children = Array.isArray(thread.children) ? thread.children : [];
  for (const child of children) {
    normalizePeerTubeComment(child, externalId, hostname, keywords, `peertube:${hostname}:${id}`, depth + 1, output);
  }
}

export interface GetPeerTubeCommentsOptions {
  instance: string;
  videoId: string;
  ageTier: AgeTier;
  fetchImpl?: typeof fetch;
  instances?: readonly string[];
  keywords?: readonly string[];
  cache?: boolean;
}

/**
 * GET /v1/feed/peertube/:instance/:videoId/comments backing service.
 * Rejects non-allowlisted hosts and invalid ids (throws HttpError 400),
 * blocks UNDER_13 without fetching, re-checks the video's NSFW/safety flags
 * and filters every comment through the shared blocked-keyword filter.
 */
export async function getPeerTubeComments(options: GetPeerTubeCommentsOptions): Promise<ExternalCommentsResult> {
  const { ageTier } = options;
  const hostname = typeof options.instance === "string" ? options.instance.trim().toLowerCase().replace(/\.$/, "") : "";
  const videoId = typeof options.videoId === "string" ? options.videoId.trim() : "";
  if (!PEERTUBE_VIDEO_ID_PATTERN.test(videoId)) throw new HttpError(400, "A valid PeerTube video id is required");
  const instances = options.instances ?? getPeerTubeInstances();
  const origin = resolvePeerTubeInstanceOrigin(hostname, instances);
  if (!origin) throw new HttpError(400, "This PeerTube instance is not on the allowlist");
  const externalId = `peertube:${hostname}:${videoId}`;
  if (ageTier === "UNDER_13") {
    return { source: "peertube", externalId, items: [], total: 0, reason: "UNDER_13_RESTRICTED" };
  }

  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  const useCache = options.cache !== false;
  const key = cacheKey("peertube", ageTier, externalId);
  if (useCache) {
    const cached = await readCommentsCache(key, "peertube", externalId, keywords);
    if (cached) return { source: "peertube", externalId, items: cached, total: cached.length, cached: true };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const init: RequestInit = {
    headers: { accept: "application/json", "user-agent": "VyzuPeerTubeProxy/1.0" },
    redirect: "error",
    signal: AbortSignal.timeout(8_000)
  };
  const videoUrl = new URL(`/api/v1/videos/${encodeURIComponent(videoId)}`, origin);
  const commentsUrl = new URL(`/api/v1/videos/${encodeURIComponent(videoId)}/comment-threads`, origin);
  commentsUrl.searchParams.set("count", "60");

  const [videoResponse, commentsResponse] = await Promise.all([
    fetchImpl(videoUrl.toString(), init).catch(() => null),
    fetchImpl(commentsUrl.toString(), init).catch(() => null)
  ]);
  if (!videoResponse || videoResponse.ok === false) {
    return { source: "peertube", externalId, items: [], total: 0, reason: "UNAVAILABLE" };
  }
  let videoRecord: Record<string, unknown>;
  try {
    videoRecord = asRecord(await videoResponse.json());
  } catch {
    return { source: "peertube", externalId, items: [], total: 0, reason: "UNAVAILABLE" };
  }
  if (Object.keys(videoRecord).length === 0 || !isPeerTubeVideoAllowed(videoRecord, ageTier, { keywords })) {
    if (useCache) await writeCommentsCache(key, []);
    return { source: "peertube", externalId, items: [], total: 0, reason: "UNSAFE_SOURCE" };
  }
  if (!commentsResponse || commentsResponse.ok === false) {
    return { source: "peertube", externalId, items: [], total: 0, reason: "UNAVAILABLE" };
  }
  let payload: unknown;
  try {
    payload = await commentsResponse.json();
  } catch {
    return { source: "peertube", externalId, items: [], total: 0, reason: "UNAVAILABLE" };
  }
  const threads = Array.isArray(payload) ? payload : asRecord(payload).data;
  const items: ExternalCommentItem[] = [];
  if (Array.isArray(threads)) {
    for (const thread of threads) {
      normalizePeerTubeComment(thread, externalId, hostname, keywords, null, 0, items);
      if (items.length >= EXTERNAL_COMMENTS_MAX_ITEMS) break;
    }
  }
  if (useCache) await writeCommentsCache(key, items);
  return { source: "peertube", externalId, items, total: items.length };
}

function collectReplyComments(
  replies: unknown,
  externalId: string,
  keywords: readonly string[],
  parentId: string | null,
  depth: number,
  output: ExternalCommentItem[]
): void {
  if (!Array.isArray(replies) || depth > 3) return;
  for (const entry of replies) {
    if (output.length >= EXTERNAL_COMMENTS_MAX_ITEMS) return;
    const node = asRecord(entry);
    const post = node.post;
    if (post) {
      const normalized = normalizeBlueskyPost(post, "TEEN_13_17", { keywords });
      if (normalized) {
        const body = sanitizePlainText(normalized.text, EXTERNAL_COMMENT_MAX_LENGTH);
        if (body && !containsBlockedKeyword(body, keywords)) {
          output.push({
            id: normalized.id,
            source: "bluesky",
            externalId,
            parentId,
            body,
            createdAt: timestampOrNow(normalized.createdAt),
            origin: "origin",
            author: {
              id: normalized.author.id.slice(0, 160),
              username: normalized.author.handle.slice(0, 80),
              displayName: normalized.author.displayName.slice(0, 80),
              avatarUrl: safeAvatarUrl(normalized.author.avatarUrl)
            }
          });
          collectReplyComments(node.replies, externalId, keywords, normalized.id, depth + 1, output);
          continue;
        }
      }
    }
    // Unsafe/hidden reply nodes are skipped, but safe nested replies are still inspected.
    collectReplyComments(node.replies, externalId, keywords, parentId, depth + 1, output);
  }
}

function collectUnsafeLabels(value: unknown, labels: string[], depth = 0): void {
  if (depth > 6 || labels.length > 100) return;
  if (Array.isArray(value)) {
    for (const entry of value) collectUnsafeLabels(entry, labels, depth + 1);
    return;
  }
  const record = asRecord(value);
  for (const [key, nested] of Object.entries(record)) {
    if (key === "labels" && Array.isArray(nested)) {
      for (const label of nested) {
        const val = typeof label === "string" ? label : asRecord(label).val;
        if (typeof val === "string") labels.push(val.trim().toLowerCase());
      }
    } else if (nested && typeof nested === "object") {
      collectUnsafeLabels(nested, labels, depth + 1);
    }
  }
}

function threadHasUnsafeLabel(raw: unknown): boolean {
  const labels: string[] = [];
  collectUnsafeLabels(raw, labels);
  return labels.some((label) => BLUESKY_UNSAFE_LABEL_VALUES.has(label));
}

export interface GetBlueskyThreadOptions {
  uri: string;
  ageTier: AgeTier;
  fetchImpl?: typeof fetch;
  keywords?: readonly string[];
  cache?: boolean;
}

/**
 * GET /v1/feed/bluesky/thread?uri=... backing service.
 * Only public.api.bsky.app is contacted; redirects are refused; unsafe labels
 * and blocked keywords are rejected for every age tier; UNDER_13 never fetches.
 */
export async function getBlueskyThread(options: GetBlueskyThreadOptions): Promise<ExternalCommentsResult> {
  const { ageTier } = options;
  const parsed = parseBlueskyPostUri(options.uri);
  if (!parsed) throw new HttpError(400, "A valid Bluesky post URI is required");
  const externalId = parsed.externalId;
  if (ageTier === "UNDER_13") {
    return { source: "bluesky", externalId, items: [], total: 0, reason: "UNDER_13_RESTRICTED" };
  }

  const keywords = options.keywords ?? getPeerTubeBlockedKeywords();
  const useCache = options.cache !== false;
  const key = cacheKey("bluesky", ageTier, externalId);
  if (useCache) {
    const cached = await readCommentsCache(key, "bluesky", externalId, keywords);
    if (cached) return { source: "bluesky", externalId, items: cached, total: cached.length, cached: true };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const url = new URL("/xrpc/app.bsky.feed.getPostThread", PUBLIC_BLUESKY_API_ORIGIN);
  url.searchParams.set("uri", parsed.uri);
  url.searchParams.set("depth", "2");
  url.searchParams.set("parentHeight", "0");

  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      headers: { accept: "application/json", "user-agent": "VyzuBlueskyProxy/1.0" },
      redirect: "error",
      signal: AbortSignal.timeout(8_000)
    });
  } catch {
    return { source: "bluesky", externalId, items: [], total: 0, reason: "UNAVAILABLE" };
  }
  if (response.ok === false) {
    return { source: "bluesky", externalId, items: [], total: 0, reason: "UNAVAILABLE" };
  }
  let payload: Record<string, unknown>;
  try {
    payload = asRecord(await response.json());
  } catch {
    return { source: "bluesky", externalId, items: [], total: 0, reason: "UNAVAILABLE" };
  }
  const thread = asRecord(payload.thread);
  const rootPost = thread.post;
  if (!rootPost || threadHasUnsafeLabel(rootPost) || !isBlueskyPostAllowed(rootPost, ageTier, { keywords })) {
    if (useCache) await writeCommentsCache(key, []);
    return { source: "bluesky", externalId, items: [], total: 0, reason: "UNSAFE_SOURCE" };
  }
  const items: ExternalCommentItem[] = [];
  collectReplyComments(thread.replies, externalId, keywords, null, 0, items);
  if (useCache) await writeCommentsCache(key, items);
  return { source: "bluesky", externalId, items, total: items.length };
}
