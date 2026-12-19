import { Audience, AuthProvider, PostKind, Prisma } from "@prisma/client";
import { prisma } from "./db";
import { HttpError } from "./errors";
import { redis } from "./redis";

export const VYZU_WEB_URL = "https://vyzu-web.onrender.com";
export const VYZU_API_HEALTH_URL = "https://vyzu-fld8.onrender.com/v1/health";

const SHARE_LIMIT = 5;
const SHARE_WINDOW_SECONDS = 600;

const shareQuotaScript = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title?: string;
  url?: string;
  description?: string;
  color?: number;
  fields?: DiscordEmbedField[];
  footer?: { text: string };
  timestamp?: string;
}

export interface DiscordInteractionResponse {
  type: number;
  data?: {
    content?: string;
    embeds?: DiscordEmbed[];
    flags?: number;
    allowed_mentions?: { parse: string[] };
  };
}

export interface DiscordLatestPost {
  id: string;
  kind: string;
  caption: string | null;
  publishedAt: Date;
  author: { username: string; displayName: string };
  metrics: { reactions: number; comments: number };
}

export interface DiscordShareInput {
  discordUserId: string;
  discordUsername: string;
  displayName: string;
  text: string;
}

export type DiscordShareResult =
  | { ok: true; postId: string; username: string }
  | { ok: false; reason: "rate_limited"; retryAfterSeconds: number };

export interface DiscordUserProfileInput {
  discordUserId: string;
  discordUsername: string;
  displayName?: string | null;
}

export interface DiscordLinkedUser {
  id: string;
  username: string;
  displayName: string;
}

const EPHEMERAL_FLAG = 64;

export function ephemeralMessage(content: string): DiscordInteractionResponse {
  return { type: 4, data: { content, flags: EPHEMERAL_FLAG } };
}

export function formatUptime(uptimeSeconds: number): string {
  const total = Math.max(0, Math.floor(uptimeSeconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (days > 0 || hours > 0) parts.push(`${hours}h`);
  if (days > 0 || hours > 0 || minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

export function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 1) return "…".slice(0, maxLength);
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

export function buildStatusResponse(options: { now?: Date; uptimeSeconds?: number } = {}): DiscordInteractionResponse {
  const now = options.now ?? new Date();
  const uptimeSeconds = options.uptimeSeconds ?? process.uptime();
  return {
    type: 4,
    data: {
      embeds: [
        {
          title: "Vyzu API is online",
          url: VYZU_WEB_URL,
          color: 0x22c55e,
          fields: [
            { name: "API status", value: "ok", inline: true },
            { name: "Uptime", value: formatUptime(uptimeSeconds), inline: true },
            { name: "Health check", value: VYZU_API_HEALTH_URL, inline: false },
            { name: "Open Vyzu", value: `[${VYZU_WEB_URL}](${VYZU_WEB_URL})`, inline: false }
          ],
          footer: { text: "Vyzu" },
          timestamp: now.toISOString()
        }
      ],
      allowed_mentions: { parse: [] }
    }
  };
}

export function buildLatestPostsResponse(posts: DiscordLatestPost[], now = new Date()): DiscordInteractionResponse {
  const latest = posts.slice(0, 3);
  if (latest.length === 0) {
    return {
      type: 4,
      data: {
        content: `No public posts on Vyzu yet. Be the first — ${VYZU_WEB_URL}`,
        allowed_mentions: { parse: [] }
      }
    };
  }

  const fields: DiscordEmbedField[] = latest.map((post, index) => {
    const caption = (post.caption ?? "").replace(/\s+/g, " ").trim();
    const summary = caption ? truncateText(caption, 300) : `(${post.kind.toLowerCase()} post)`;
    const metrics = `${post.metrics.reactions} reactions · ${post.metrics.comments} comments`;
    return {
      name: `${index + 1}. @${post.author.username}`,
      value: `${summary}\n${metrics}`,
      inline: false
    };
  });

  return {
    type: 4,
    data: {
      embeds: [
        {
          title: "Latest on Vyzu",
          url: VYZU_WEB_URL,
          description: "Fresh public posts from the Vyzu community.",
          color: 0x7c3aed,
          fields,
          footer: { text: "Vyzu · vyzu-web.onrender.com" },
          timestamp: now.toISOString()
        }
      ],
      allowed_mentions: { parse: [] }
    }
  };
}

export async function getLatestPublicPosts(limit = 3): Promise<DiscordLatestPost[]> {
  const posts = await prisma.post.findMany({
    where: {
      deletedAt: null,
      publishedAt: { not: null },
      audience: Audience.PUBLIC,
      groupId: null,
      author: { isPrivate: false, deletedAt: null }
    },
    orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
    take: Math.min(Math.max(limit, 1), 3),
    select: {
      id: true,
      kind: true,
      caption: true,
      publishedAt: true,
      createdAt: true,
      author: { select: { username: true, displayName: true } },
      _count: { select: { reactions: true, comments: true } }
    }
  });
  return posts.map((post) => ({
    id: post.id,
    kind: post.kind,
    caption: post.caption,
    publishedAt: post.publishedAt ?? post.createdAt,
    author: { username: post.author.username, displayName: post.author.displayName },
    metrics: { reactions: post._count.reactions, comments: post._count.comments }
  }));
}

function sanitizeDiscordHandle(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._]/g, "")
    .replace(/^[._]+/, "")
    .replace(/[._]+$/, "")
    .slice(0, 30);
}

function fitDiscordUsername(base: string, suffix?: string): string {
  const maxBaseLength = suffix ? 30 - suffix.length - 1 : 30;
  const trimmedBase = base
    .slice(0, maxBaseLength)
    .replace(/[._]+$/, "");
  return suffix ? `${trimmedBase}_${suffix}` : trimmedBase;
}

function buildUsernameCandidates(discordUsername: string, discordUserId: string): string[] {
  const clean = sanitizeDiscordHandle(discordUsername);
  const base = `discord_${clean || "user"}`;
  const suffixes = [
    discordUserId.slice(-4),
    discordUserId.slice(-6),
    discordUserId.slice(-8),
    discordUserId.slice(0, 4)
  ].filter((suffix) => suffix.length > 0);
  const candidates = [fitDiscordUsername(base), ...suffixes.map((suffix) => fitDiscordUsername(base, suffix))];
  return [...new Set(candidates)].filter((candidate) => /^[a-z0-9._]{3,30}$/.test(candidate));
}

async function findDiscordLinkedUser(discordUserId: string): Promise<DiscordLinkedUser | null> {
  const identity = await prisma.authIdentity.findUnique({
    where: { provider_providerSubject: { provider: AuthProvider.DISCORD, providerSubject: discordUserId } },
    include: { user: { select: { id: true, username: true, displayName: true, deletedAt: true } } }
  });
  if (!identity) return null;
  if (identity.user.deletedAt) {
    throw new HttpError(403, "This Discord account is linked to a deactivated Vyzu account");
  }
  return {
    id: identity.user.id,
    username: identity.user.username,
    displayName: identity.user.displayName
  };
}

/**
 * Finds the Vyzu user linked to a Discord account, or creates a passwordless
 * Vyzu account whose handle is derived from the Discord username. The link is
 * stored as a DISCORD AuthIdentity so OAuth sign-in resolves to the same user.
 */
export async function ensureDiscordUser(profile: DiscordUserProfileInput): Promise<DiscordLinkedUser> {
  const discordUserId = profile.discordUserId.trim();
  if (!/^\d{5,32}$/.test(discordUserId)) {
    throw new HttpError(400, "Invalid Discord user id");
  }

  const existing = await findDiscordLinkedUser(discordUserId);
  if (existing) return existing;

  const displayName = (
    profile.displayName?.trim() ||
    profile.discordUsername.trim() ||
    "Discord User"
  ).slice(0, 80);
  const candidates = buildUsernameCandidates(profile.discordUsername, discordUserId);

  for (const candidate of candidates) {
    const taken = await prisma.user.findUnique({ where: { username: candidate }, select: { id: true } });
    if (taken) continue;
    try {
      return await prisma.$transaction(async (transaction) => {
        const account = await transaction.user.create({
          data: {
            username: candidate,
            displayName,
            identities: {
              create: {
                provider: AuthProvider.DISCORD,
                providerSubject: discordUserId,
                verifiedAt: new Date()
              }
            }
          },
          select: { id: true, username: true, displayName: true }
        });
        await transaction.userSettings.create({ data: { userId: account.id } });
        return account;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const raced = await findDiscordLinkedUser(discordUserId);
        if (raced) return raced;
        // Username collided with another account; try the next candidate.
        continue;
      }
      throw error;
    }
  }

  throw new HttpError(503, "Could not allocate a Vyzu handle for this Discord account");
}

async function consumeShareQuota(discordUserId: string): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const key = `vyzu:discord:share:${discordUserId}`;
  const result = await redis.eval(shareQuotaScript, 1, key, SHARE_WINDOW_SECONDS) as [number, number];
  const count = Number(result[0]);
  const ttl = Number(result[1]);
  if (count > SHARE_LIMIT) {
    return { allowed: false, retryAfterSeconds: Math.max(1, ttl > 0 ? ttl : SHARE_WINDOW_SECONDS) };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

/**
 * Creates a public TEXT post attributed to the Discord user's derived Vyzu
 * handle. Rate limited per Discord user (5 shares / 10 minutes).
 */
export async function shareDiscordPost(input: DiscordShareInput): Promise<DiscordShareResult> {
  const text = input.text.trim();
  if (text.length === 0 || text.length > 280) {
    throw new HttpError(400, "Message must be between 1 and 280 characters");
  }

  const quota = await consumeShareQuota(input.discordUserId);
  if (!quota.allowed) {
    return { ok: false, reason: "rate_limited", retryAfterSeconds: quota.retryAfterSeconds };
  }

  const user = await ensureDiscordUser({
    discordUserId: input.discordUserId,
    discordUsername: input.discordUsername,
    displayName: input.displayName
  });
  const post = await prisma.post.create({
    data: {
      authorId: user.id,
      kind: PostKind.TEXT,
      audience: Audience.PUBLIC,
      caption: text,
      publishedAt: new Date()
    },
    select: { id: true }
  });
  return { ok: true, postId: post.id, username: user.username };
}
