import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { decideAgeVerification, parseVerifyAgeInput } from "../age.service";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { prepareUserIdentity } from "../number.service";
import { redisRateLimit } from "../rate-limit";
import { redis } from "../redis";

export const profileRouter = Router();

const verifyAgeLimiter = redisRateLimit({ windowMs: 10 * 60_000, limit: 12, namespace: "profile-verify-age" });
const syncIdentitySchema = z.object({
  // Validated but never trusted to choose a Permanent Number.
  permanentNumberHint: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()
});

const PROFILE_SELECT = {
  id: true,
  username: true,
  displayName: true,
  bio: true,
  website: true,
  isPrivate: true,
  isVerified: true,
  isCreator: true,
  e2eePublicKey: true,
  ageTier: true,
  ageVerifiedAt: true,
  createdAt: true
} as const;

const USER_VERIFY_LIMIT = 6;
const USER_VERIFY_WINDOW_SECONDS = 60 * 60;
const userVerifyMemory = new Map<string, { count: number; resetAt: number }>();

/** Per-account throttle on top of the per-IP limiter to slow rapid tier toggling. */
async function consumeUserVerifyBudget(userId: string): Promise<boolean> {
  const key = `vyzu:profile:verify-age:user:${userId}`;
  try {
    const count = Number(await redis.incr(key));
    if (count === 1) await redis.expire(key, USER_VERIFY_WINDOW_SECONDS);
    return count <= USER_VERIFY_LIMIT;
  } catch {
    const now = Date.now();
    const entry = userVerifyMemory.get(userId);
    if (!entry || entry.resetAt <= now) {
      userVerifyMemory.set(userId, { count: 1, resetAt: now + USER_VERIFY_WINDOW_SECONDS * 1000 });
      return true;
    }
    entry.count += 1;
    return entry.count <= USER_VERIFY_LIMIT;
  }
}

/**
 * POST /v1/profile/verify-age
 * Body: { birthYear: number }. Extra fields are ignored (never trusted).
 * Only `ageTier` and `ageVerifiedAt` are returned alongside the public profile;
 * the birth year and full DOB are never returned or logged.
 */
profileRouter.post("/verify-age", verifyAgeLimiter, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const now = new Date();
  // Validate & compute strictly on the server before touching the database.
  const input = parseVerifyAgeInput(request.body, now);
  if (!(await consumeUserVerifyBudget(user.id))) {
    throw new HttpError(429, "Too many age verification attempts; try again later.");
  }
  const existing = await prisma.user.findFirst({
    where: { id: user.id, deletedAt: null },
    select: { id: true, ageTier: true, ageVerifiedAt: true }
  });
  if (!existing) throw new HttpError(401, "User account is unavailable");

  const decision = decideAgeVerification({
    currentTier: existing.ageTier,
    ageVerifiedAt: existing.ageVerifiedAt,
    birthYear: input.birthYear,
    now
  });
  if (!decision.allowed) {
    response.setHeader("Retry-After", String(Math.max(1, Math.ceil((new Date(decision.retryAt).getTime() - now.getTime()) / 1000))));
    response.status(429).json({
      error: "Your age group was verified recently and can’t be changed yet. Try again later.",
      code: decision.reason,
      retryAt: decision.retryAt
    });
    return;
  }

  const profile = decision.changed
    ? await prisma.user.update({
      where: { id: existing.id },
      data: { birthYear: input.birthYear, ageTier: decision.ageTier, ageVerifiedAt: now },
      select: PROFILE_SELECT
    })
    : await prisma.user.findUniqueOrThrow({ where: { id: existing.id }, select: PROFILE_SELECT });

  response.json({
    ageTier: profile.ageTier,
    ageVerifiedAt: profile.ageVerifiedAt,
    profile
  });
});

/**
 * GET /v1/profile/stats — real, live counters for the account owner's profile.
 * Nothing is fabricated: zeros are returned when the account has no activity.
 */
profileRouter.get("/stats", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const [posts, reels, followers, following, reactionsReceived, commentsReceived, commentsWritten] = await Promise.all([
    prisma.post.count({ where: { authorId: user.id, deletedAt: null, publishedAt: { not: null }, kind: { not: "VIDEO" } } }),
    prisma.post.count({ where: { authorId: user.id, deletedAt: null, publishedAt: { not: null }, kind: "VIDEO" } }),
    prisma.follow.count({ where: { followingId: user.id, status: "ACCEPTED" } }),
    prisma.follow.count({ where: { followerId: user.id, status: "ACCEPTED" } }),
    prisma.postReaction.count({ where: { post: { authorId: user.id, deletedAt: null } } }),
    prisma.comment.count({ where: { post: { authorId: user.id, deletedAt: null }, deletedAt: null } }),
    prisma.comment.count({ where: { authorId: user.id, deletedAt: null } })
  ]);
  response.json({ posts, reels, followers, following, reactionsReceived, commentsReceived, commentsWritten });
});

/**
 * POST /v1/profile/sync-identity
 * Reconciles the caller's number (promoting an expired 24h SN) and returns the
 * authoritative identity snapshot used to refresh the encrypted local vault.
 * Only safe identity metadata is returned; no OTP or credential ever is.
 */
profileRouter.post("/sync-identity", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = syncIdentitySchema.parse(request.body ?? {});
  const identity = await prepareUserIdentity(user.id, {
    ...(input.permanentNumberHint === undefined ? {} : { permanentNumberHint: input.permanentNumberHint })
  });
  if (!identity) throw new HttpError(401, "User account is unavailable");
  response.json({ identity });
});
