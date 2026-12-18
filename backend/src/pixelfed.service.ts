import { Audience, MediaKind, MediaStatus, PostKind } from "@prisma/client";
import { prisma } from "./db";

const PIXELFED_BASE = (process.env.PIXELFED_URL ?? "https://pixelfed.social").replace(/\/+$/, "");
const GUEST_TAGS = ["reels", "reel", "shortvideo", "video", "dance", "animation", "music", "cats", "food", "art", "film"];
const SYNC_TTL_MS = 120_000;
const MAX_SYNCED_REELS = 60;
const FETCH_TIMEOUT_MS = 9_000;

let lastSyncAt = 0;
let lastSyncCount = 0;
let inFlight: Promise<number> | null = null;

interface PixelfedAccount {
  id?: unknown;
  username?: unknown;
  display_name?: unknown;
  note?: unknown;
  avatar?: unknown;
}

interface PixelfedMedia {
  id?: unknown;
  type?: unknown;
  mime?: unknown;
  url?: unknown;
  preview_url?: unknown;
  optimized_url?: unknown;
  is_nsfw?: unknown;
  meta?: unknown;
}

interface PixelfedStatus {
  id?: unknown;
  url?: unknown;
  uri?: unknown;
  content_text?: unknown;
  content?: unknown;
  created_at?: unknown;
  sensitive?: unknown;
  visibility?: unknown;
  favourites_count?: unknown;
  replies_count?: unknown;
  reblogs_count?: unknown;
  local?: unknown;
  tags?: unknown;
  account?: PixelfedAccount;
  media_attachments?: unknown;
}

interface PixelfedVideoItem {
  statusId: string;
  caption: string;
  createdAt: string;
  accountId: string;
  accountUsername: string;
  accountDisplayName: string;
  accountBio: string;
  accountAvatar: string | null;
  mediaId: string;
  playbackUrl: string;
  previewUrl: string | null;
  mimeType: string;
  width: number | null;
  height: number | null;
  tags: string[];
  favorites: number;
  replies: number;
  shareUrl: string | null;
  localPreferred: boolean;
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function optionalCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractTags(status: PixelfedStatus, caption: string): string[] {
  const tags = new Set<string>();
  if (Array.isArray(status.tags)) {
    for (const tag of status.tags) {
      const name = typeof tag === "object" && tag !== null ? text((tag as Record<string, unknown>).name) : text(tag);
      if (name) tags.add(name.toLowerCase());
    }
  }
  for (const match of caption.matchAll(/#([\p{L}\p{N}_]+)/gu)) {
    if (match[1]) tags.add(match[1].toLowerCase());
  }
  return [...tags].slice(0, 10);
}

function toVideoItem(status: PixelfedStatus): PixelfedVideoItem | null {
  const statusId = text(status.id);
  const account = status.account ?? {};
  const accountUsername = text(account.username);
  if (!statusId || !accountUsername) return null;
  if (status.sensitive === true || status.visibility === "private" || status.visibility === "direct") return null;
  const attachments = Array.isArray(status.media_attachments) ? status.media_attachments as PixelfedMedia[] : [];
  const media = attachments.find((attachment) => {
    const type = text(attachment.type).toLowerCase();
    const mime = text(attachment.mime).toLowerCase();
    return type === "video" || type === "gifv" || mime.startsWith("video/");
  });
  if (!media || media.is_nsfw === 1 || media.is_nsfw === true) return null;
  const playbackUrl = text(media.url) || text(media.optimized_url);
  if (!playbackUrl.startsWith("https://")) return null;
  let host = "";
  try {
    host = new URL(playbackUrl).hostname;
  } catch {
    return null;
  }
  const rawCaption = text(status.content_text) || stripHtml(text(status.content));
  const caption = rawCaption.slice(0, 1200) || `A moment from @${accountUsername} on Pixelfed.`;
  const meta = record(media.meta);
  const original = record(meta.original);
  const createdAt = text(status.created_at);
  const parsedDate = createdAt ? new Date(createdAt) : new Date();
  const validDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
  return {
    statusId,
    caption,
    createdAt: validDate.toISOString(),
    accountId: text(account.id) || accountUsername,
    accountUsername,
    accountDisplayName: text(account.display_name) || accountUsername,
    accountBio: stripHtml(text(account.note)).slice(0, 500),
    accountAvatar: text(account.avatar) || null,
    mediaId: text(media.id) || `${statusId}-0`,
    playbackUrl,
    previewUrl: text(media.preview_url) || text(media.optimized_url) || null,
    mimeType: text(media.mime) || "video/mp4",
    width: optionalCount(original.width),
    height: optionalCount(original.height),
    tags: extractTags(status, caption),
    favorites: count(status.favourites_count),
    replies: count(status.replies_count),
    shareUrl: text(status.url) || text(status.uri) || null,
    localPreferred: host.endsWith("pxscdn.com") || host.endsWith("pixelfed.social")
  };
}

async function fetchTagStatuses(tag: string): Promise<PixelfedStatus[]> {
  const url = `${PIXELFED_BASE}/api/v1.2/public/tags/${encodeURIComponent(tag)}/statuses?_pe=1&limit=24`;
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "VyzuReels/1.0 (+https://vyzu.app)" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (!response.ok) return [];
  const payload: unknown = await response.json();
  return Array.isArray(payload) ? payload as PixelfedStatus[] : [];
}

async function ensureShadowUser(item: PixelfedVideoItem) {
  const cleaned = item.accountUsername.toLowerCase().replace(/[^a-z0-9._]/g, "") || "creator";
  const username = `pf_${cleaned}`.slice(0, 30);
  const existing = await prisma.user.findUnique({ where: { username }, select: { id: true } });
  if (existing) {
    await prisma.user.update({
      where: { id: existing.id },
      data: { displayName: item.accountDisplayName.slice(0, 80) }
    }).catch(() => undefined);
    return existing.id;
  }
  try {
    const created = await prisma.user.create({
      data: {
        username,
        displayName: item.accountDisplayName.slice(0, 80),
        bio: item.accountBio || `Pixelfed creator @${item.accountUsername}`,
        isCreator: true
      },
      select: { id: true }
    });
    return created.id;
  } catch {
    const raced = await prisma.user.findUnique({ where: { username }, select: { id: true } });
    if (!raced) throw new Error(`Unable to create shadow user for ${item.accountUsername}`);
    return raced.id;
  }
}

async function upsertPixelfedReel(item: PixelfedVideoItem) {
  const authorId = await ensureShadowUser(item);
  const storageKey = `pixelfed/${item.statusId}/${item.mediaId}`;
  const metadata = {
    source: "pixelfed",
    externalStatusId: item.statusId,
    externalUsername: item.accountUsername,
    externalUrl: item.shareUrl,
    playbackUrl: item.playbackUrl,
    previewUrl: item.previewUrl,
    avatarUrl: item.accountAvatar,
    originalLikes: item.favorites,
    originalReplies: item.replies,
    tags: item.tags,
    sound: `original audio · @${item.accountUsername}`,
    width: item.width,
    height: item.height,
    mimeType: item.mimeType
  };
  const asset = await prisma.mediaAsset.upsert({
    where: { storageKey },
    update: {
      uploaderId: authorId,
      kind: MediaKind.VIDEO,
      status: MediaStatus.READY,
      mimeType: item.mimeType,
      width: item.width,
      height: item.height,
      metadata
    },
    create: {
      uploaderId: authorId,
      kind: MediaKind.VIDEO,
      status: MediaStatus.READY,
      storageKey,
      mimeType: item.mimeType,
      width: item.width,
      height: item.height,
      metadata
    },
    select: { id: true }
  });
  const postId = `pf_${item.statusId}`;
  const publishedAt = new Date(item.createdAt);
  const existingPost = await prisma.post.findUnique({ where: { id: postId }, select: { id: true } });
  if (existingPost) {
    await prisma.post.update({
      where: { id: postId },
      data: { caption: item.caption, publishedAt, audience: Audience.PUBLIC }
    });
    const link = await prisma.postMedia.findUnique({
      where: { postId_mediaAssetId: { postId, mediaAssetId: asset.id } },
      select: { postId: true }
    });
    if (!link) {
      await prisma.postMedia.create({ data: { postId, mediaAssetId: asset.id, position: 0 } });
    }
  } else {
    await prisma.post.create({
      data: {
        id: postId,
        authorId,
        kind: PostKind.VIDEO,
        audience: Audience.PUBLIC,
        caption: item.caption,
        publishedAt,
        media: { create: [{ mediaAssetId: asset.id, position: 0 }] }
      }
    });
  }
  await prisma.reel.upsert({
    where: { postId },
    update: {},
    create: { postId, creatorId: authorId, allowRemix: true, allowComments: true }
  });
}

async function runSync(): Promise<number> {
  const results = await Promise.allSettled(GUEST_TAGS.map((tag) => fetchTagStatuses(tag)));
  const byStatusId = new Map<string, PixelfedVideoItem>();
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    for (const status of result.value) {
      const item = toVideoItem(status);
      if (!item) continue;
      const previous = byStatusId.get(item.statusId);
      if (!previous || (item.localPreferred && !previous.localPreferred)) {
        byStatusId.set(item.statusId, item);
      }
    }
  }
  const items = [...byStatusId.values()]
    .sort((left, right) => {
      if (left.localPreferred !== right.localPreferred) return left.localPreferred ? -1 : 1;
      return right.createdAt.localeCompare(left.createdAt);
    })
    .slice(0, MAX_SYNCED_REELS);
  let synced = 0;
  for (const item of items) {
    try {
      await upsertPixelfedReel(item);
      synced += 1;
    } catch (error) {
      console.error(`Failed to sync Pixelfed reel ${item.statusId}:`, error instanceof Error ? error.message : error);
    }
  }
  if (synced > 0 || byStatusId.size === 0) {
    lastSyncAt = Date.now();
    lastSyncCount = synced;
  }
  return synced;
}

export async function syncPixelfedReels(options: { force?: boolean } = {}): Promise<number> {
  if (!options.force && Date.now() - lastSyncAt < SYNC_TTL_MS) return lastSyncCount;
  if (inFlight) return inFlight;
  inFlight = runSync()
    .catch((error: unknown) => {
      console.error("Pixelfed sync failed:", error instanceof Error ? error.message : error);
      return 0;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

export function pixelfedSyncStatus() {
  return { lastSyncAt: lastSyncAt ? new Date(lastSyncAt).toISOString() : null, lastSyncCount };
}
