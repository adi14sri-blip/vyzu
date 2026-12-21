import { createHash } from "node:crypto";
import { AuthProvider, Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { authenticate, createSession, getAuthenticatedUser, hashPassword, refreshSession, revokeRefreshToken, verifyPassword } from "../auth";
import { config } from "../config";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { prepareUserIdentity } from "../number.service";
import { generateOtpCode, hashOtp, sendEmailOtp, verifyOtpHash } from "../otp.service";
import {
  PN_VERIFICATION_GENERIC_ERROR,
  createPnAuthHandlers,
  createRedisPnRateStore,
  type PnRateRedisClient,
  type PnVerifiedIdentity
} from "../pn-auth.service";
import { redisRateLimit } from "../rate-limit";
import { redis } from "../redis";
import {
  requestSupabaseEmailOtp,
  resolveSupabaseUser,
  verifySupabaseAccessToken,
  verifySupabaseEmailOtp
} from "../supabase-auth.service";

export const authRouter = Router();
authRouter.use(redisRateLimit({ windowMs: 60_000, limit: 60, namespace: "auth" }));
// Tighter budget for credential attempts: 20 tries per IP every 10 minutes.
const credentialLimiter = redisRateLimit({ windowMs: 10 * 60_000, limit: 30, namespace: "auth-credentials" });

const signupSchema = z.object({
  username: z.string().trim().min(3).max(30).regex(/^[a-zA-Z0-9._]+$/),
  displayName: z.string().trim().min(1).max(80),
  email: z.string().trim().email().max(320).transform((value) => value.toLowerCase()),
  password: z.string().min(10).max(128)
});

const signinSchema = z.object({
  email: z.string().trim().email().max(320).transform((value) => value.toLowerCase()),
  password: z.string().min(1).max(128)
});

const emailOtpRequestSchema = z.object({
  email: z.string().trim().email().max(320).transform((value) => value.toLowerCase())
});
const emailOtpVerifySchema = emailOtpRequestSchema.extend({
  code: z.string().regex(/^\d{6}$/)
});
const supabaseSessionSchema = z.object({
  accessToken: z.string().trim().min(16).max(8192),
  // Optional first-time sign-up hints. Email and Supabase user id always come
  // from the verified Supabase response, never from this request body.
  name: z.string().trim().min(1).max(80).optional(),
  username: z.string().trim().min(3).max(30).regex(/^[a-zA-Z0-9._]+$/).optional()
});
const emailOtpPurpose = "SIGN_IN_EMAIL";
const emailOtpMessage = "If an account exists for that email, a sign-in code will be sent.";

authRouter.post("/otp/email/request", async (request, response) => {
  const { email } = emailOtpRequestSchema.parse(request.body);
  const destinationKey = createHash("sha256").update(email).digest("hex");
  const cooldown = await redis.set(`vyzu:otp:email:cooldown:${destinationKey}`, "1", "EX", 60, "NX");
  const dailyCount = await redis.incr(`vyzu:otp:email:daily:${destinationKey}`);
  if (dailyCount === 1) await redis.expire(`vyzu:otp:email:daily:${destinationKey}`, 86_400);
  if (!cooldown || dailyCount > 5) {
    response.status(202).json({ message: emailOtpMessage });
    return;
  }

  const user = await prisma.user.findFirst({
    where: { email, deletedAt: null },
    select: { id: true }
  });
  if (!user) {
    response.status(202).json({ message: emailOtpMessage });
    return;
  }

  const code = generateOtpCode();
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  const challenge = await prisma.$transaction(async (transaction) => {
    await transaction.otpChallenge.updateMany({
      where: { destination: email, purpose: emailOtpPurpose, consumedAt: null },
      data: { consumedAt: new Date() }
    });
    const created = await transaction.otpChallenge.create({
      data: {
        userId: user.id,
        destination: email,
        purpose: emailOtpPurpose,
        codeHash: "",
        expiresAt
      },
      select: { id: true }
    });
    await transaction.otpChallenge.update({
      where: { id: created.id },
      data: { codeHash: hashOtp(created.id, code) }
    });
    return created;
  });

  try {
    await sendEmailOtp(email, code);
  } catch (error) {
    await prisma.otpChallenge.updateMany({
      where: { id: challenge.id, consumedAt: null },
      data: { consumedAt: new Date() }
    });
    throw error;
  }

  response.status(202).json({ message: emailOtpMessage });
});

authRouter.post("/otp/email/verify", async (request, response) => {
  const { email, code } = emailOtpVerifySchema.parse(request.body);
  const challenge = await prisma.otpChallenge.findFirst({
    where: {
      destination: email,
      purpose: emailOtpPurpose,
      consumedAt: null,
      expiresAt: { gt: new Date() },
      attempts: { lt: 5 }
    },
    orderBy: { createdAt: "desc" }
  });
  if (!challenge || !verifyOtpHash(challenge.id, code, challenge.codeHash)) {
    if (challenge) {
      await prisma.otpChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null, attempts: { lt: 5 } },
        data: { attempts: { increment: 1 } }
      });
    }
    throw new HttpError(401, "Invalid or expired sign-in code");
  }
  if (!challenge.userId) throw new HttpError(401, "Invalid or expired sign-in code");

  const user = await prisma.user.findFirst({
    where: { id: challenge.userId, email, deletedAt: null },
    select: { id: true, username: true, displayName: true }
  });
  if (!user) throw new HttpError(401, "Invalid or expired sign-in code");

  const consumed = await prisma.otpChallenge.updateMany({
    where: {
      id: challenge.id,
      userId: user.id,
      consumedAt: null,
      expiresAt: { gt: new Date() },
      attempts: { lt: 5 }
    },
    data: { consumedAt: new Date() }
  });
  if (consumed.count !== 1) throw new HttpError(401, "Invalid or expired sign-in code");

  await prisma.authIdentity.upsert({
    where: { provider_providerSubject: { provider: AuthProvider.EMAIL, providerSubject: email } },
    create: { userId: user.id, provider: AuthProvider.EMAIL, providerSubject: email, verifiedAt: new Date() },
    update: { verifiedAt: new Date() }
  });
  const identity = await prepareUserIdentity(user.id);
  if (!identity) throw new HttpError(401, "Invalid or expired sign-in code");
  response.json({ user: identity, ...await createSession(identity) });
});

// ---------------------------------------------------------------------------
// Permanent Number (PN) sign-in. PN is only an identifier: every sign-in
// requires a server-verified Supabase Email OTP sent to the account's email.
// ---------------------------------------------------------------------------
// Tight per-IP budgets (10/min, 40/hour) plus per-PN cooldown (60s) and hourly
// cap (5) enforced inside the handler.
const pnRequestLimiter = redisRateLimit({ windowMs: 60_000, limit: 10, namespace: "auth-pn-request" });
const pnRequestHourlyLimiter = redisRateLimit({ windowMs: 60 * 60_000, limit: 40, namespace: "auth-pn-request-hour" });
const pnVerifyLimiter = redisRateLimit({ windowMs: 15 * 60_000, limit: 40, namespace: "auth-pn-verify" });

async function confirmPnSupabaseIdentity(userId: string, email: string, verified: PnVerifiedIdentity) {
  const existing = await prisma.authIdentity.findUnique({
    where: { provider_providerSubject: { provider: AuthProvider.SUPABASE, providerSubject: verified.id } },
    select: { userId: true }
  });
  if (existing && existing.userId !== userId) {
    throw new HttpError(401, PN_VERIFICATION_GENERIC_ERROR);
  }
  const parsed = new Date(verified.emailConfirmedAt);
  const verifiedAt = Number.isFinite(parsed.getTime()) ? parsed : new Date();
  await prisma.$transaction(async (transaction) => {
    if (existing) {
      await transaction.authIdentity.update({
        where: { provider_providerSubject: { provider: AuthProvider.SUPABASE, providerSubject: verified.id } },
        data: { verifiedAt }
      });
    } else {
      await transaction.authIdentity.create({
        data: {
          userId,
          provider: AuthProvider.SUPABASE,
          providerSubject: verified.id,
          verifiedAt
        }
      });
    }
    // A successful mailbox OTP also confirms an existing EMAIL identity.
    await transaction.authIdentity.updateMany({
      where: { userId, provider: AuthProvider.EMAIL, providerSubject: email },
      data: { verifiedAt }
    });
  });
}

const pnAuthHandlers = createPnAuthHandlers({
  findUserByPn: (pn) => prisma.user.findFirst({
    where: { permanentNumber: pn, deletedAt: null },
    select: {
      id: true,
      username: true,
      email: true,
      identities: { select: { provider: true, providerSubject: true, verifiedAt: true } }
    }
  }),
  isSupabaseConfigured: () => Boolean(config.SUPABASE_URL && config.SUPABASE_ANON_KEY),
  sendOtp: (email) => requestSupabaseEmailOtp(email),
  verifyOtp: (input) => verifySupabaseEmailOtp(input),
  rateStore: createRedisPnRateStore(redis as unknown as PnRateRedisClient),
  confirmIdentity: (userId, verified) => confirmPnSupabaseIdentity(userId, verified.email, verified),
  prepareIdentity: (userId) => prepareUserIdentity(userId),
  createSession: (user) => createSession(user)
});

/**
 * POST /v1/auth/pn/request-otp — always returns the same generic 200 for any
 * well-formed PN. Never reveals whether the PN exists or which email is used.
 */
authRouter.post("/pn/request-otp", pnRequestLimiter, pnRequestHourlyLimiter, async (request, response) => {
  const result = await pnAuthHandlers.requestOtp(request.body);
  response.status(result.status).json(result.body);
});

/**
 * POST /v1/auth/pn/verify-otp — uniform generic 401 for any invalid PN, code
 * or missing account. Success returns a normal Vyzu session + profile.
 */
authRouter.post("/pn/verify-otp", pnVerifyLimiter, async (request, response) => {
  const result = await pnAuthHandlers.verifyOtp(request.body);
  response.status(result.status).json(result.body);
});

/**
 * Exchanges a Supabase email OTP / magic-link access token for a normal Vyzu
 * session. The token is verified server-side against Supabase before any
 * account is linked or created. Access tokens and OTP codes are never logged.
 */
authRouter.post("/supabase/session", credentialLimiter, async (request, response) => {
  const input = supabaseSessionSchema.parse(request.body);
  const supabaseUser = await verifySupabaseAccessToken(input.accessToken);
  const user = await resolveSupabaseUser({
    supabaseUser,
    ...(input.name ? { name: input.name } : {}),
    ...(input.username ? { username: input.username } : {})
  });
  const identity = (await prepareUserIdentity(user.id)) ?? user;
  response.json({ user: identity, ...await createSession(identity) });
});

const signupEmailConflict = "An account with this email already exists. Sign in or use an email code instead.";
const signupUsernameConflict = "That username is already taken. Try another.";

async function findSignupConflict(username: string, email: string) {
  const [usernameOwner, emailOwner] = await Promise.all([
    prisma.user.findUnique({ where: { username }, select: { id: true } }),
    prisma.user.findUnique({ where: { email }, select: { id: true, deletedAt: true } })
  ]);
  if (emailOwner) {
    return emailOwner.deletedAt ? "This email belongs to a deactivated Vyzu account." : signupEmailConflict;
  }
  if (usernameOwner) return signupUsernameConflict;
  return null;
}

authRouter.post("/signup", credentialLimiter, async (request, response) => {
  const input = signupSchema.parse(request.body);
  const username = input.username.toLowerCase();
  const conflict = await findSignupConflict(username, input.email);
  if (conflict) throw new HttpError(409, conflict);
  let user: { id: string; username: string; displayName: string; ageTier: string; ageVerifiedAt: Date | null };
  try {
    user = await prisma.$transaction(async (transaction) => {
      const account = await transaction.user.create({
        data: {
          username,
          displayName: input.displayName,
          email: input.email,
          identities: {
            create: {
              provider: AuthProvider.EMAIL,
              providerSubject: input.email,
              passwordHash: await hashPassword(input.password)
            }
          }
        },
        select: { id: true, username: true, displayName: true, ageTier: true, ageVerifiedAt: true }
      });
      await transaction.userSettings.create({ data: { userId: account.id } });
      return account;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const raced = await findSignupConflict(username, input.email);
      throw new HttpError(409, raced ?? "That username or email is already in use. Try signing in instead.");
    }
    throw error;
  }
  const identity = await prepareUserIdentity(user.id);
  if (!identity) throw new HttpError(500, "Could not finish creating your account");
  response.status(201).json({ user: identity, ...await createSession(identity) });
});

authRouter.post("/signin", credentialLimiter, async (request, response) => {
  const input = signinSchema.parse(request.body);
  const identity = await prisma.authIdentity.findFirst({
    where: { provider: AuthProvider.EMAIL, providerSubject: input.email },
    include: { user: true }
  });
  if (!identity?.passwordHash || identity.user.deletedAt || !(await verifyPassword(input.password, identity.passwordHash))) {
    throw new HttpError(401, "Invalid email or password");
  }
  const user = await prepareUserIdentity(identity.user.id);
  if (!user) throw new HttpError(401, "Invalid email or password");
  response.json({
    user,
    ...await createSession(user)
  });
});

authRouter.post("/refresh", async (request, response) => {
  const input = z.object({ refreshToken: z.string().min(32).max(256) }).parse(request.body);
  response.json(await refreshSession(input.refreshToken));
});

authRouter.post("/logout", authenticate, async (request, response) => {
  const input = z.object({ refreshToken: z.string().min(32).max(256) }).parse(request.body);
  await revokeRefreshToken(input.refreshToken, getAuthenticatedUser(request).id);
  response.status(204).end();
});

authRouter.get("/me", authenticate, async (request, response) => {
  const user = getAuthenticatedUser(request);
  await prepareUserIdentity(user.id);
  const profile = await prisma.user.findUniqueOrThrow({
    where: { id: user.id },
    select: {
      id: true,
      username: true,
      displayName: true,
      email: true,
      bio: true,
      website: true,
      isPrivate: true,
      isVerified: true,
      isCreator: true,
      e2eePublicKey: true,
      ageTier: true,
      ageVerifiedAt: true,
      permanentNumber: true,
      searchNumber: true,
      searchNumberIssuedAt: true,
      searchNumberExpiresAt: true,
      numberStatus: true,
      createdAt: true
    }
  });
  response.json({ user: profile });
});

const e2eePublicKeySchema = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().min(20).max(200),
  y: z.string().min(20).max(200)
});

/**
 * Publishes the public half of a client-generated ECDH P-256 identity key.
 * Private keys never reach the server; message bodies are encrypted with
 * AES-GCM in the browser before upload.
 */
authRouter.put("/me/e2ee-key", authenticate, async (request, response) => {
  const user = getAuthenticatedUser(request);
  const publicKey = e2eePublicKeySchema.parse(request.body);
  await prisma.user.update({
    where: { id: user.id },
    data: { e2eePublicKey: publicKey }
  });
  response.json({ ok: true, publicKey });
});
