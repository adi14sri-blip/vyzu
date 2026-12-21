import { AuthProvider, Prisma, type PrismaClient } from "@prisma/client";
import { config } from "./config";
import { prisma } from "./db";
import { HttpError } from "./errors";

/**
 * Minimal verified Supabase user fields we depend on. Everything here comes
 * from Supabase's `/auth/v1/user` response, never from the client request body.
 */
export interface VerifiedSupabaseUser {
  id: string;
  email: string;
  emailConfirmedAt: string;
}

export interface SupabaseVerificationOptions {
  /** Pass `null`/"" to simulate missing configuration in tests. */
  url?: string | null;
  /** Pass `null`/"" to simulate missing configuration in tests. */
  anonKey?: string | null;
  fetchImpl?: typeof fetch;
}

type SupabaseAuthDb = Pick<PrismaClient, "authIdentity" | "user" | "userSettings" | "$transaction">;

export interface ResolveSupabaseUserInput {
  supabaseUser: VerifiedSupabaseUser;
  /** Optional first-time profile hints. Ignored when linking an existing account. */
  name?: string;
  username?: string;
}

const profileSelect = {
  id: true,
  username: true,
  displayName: true,
  ageTier: true,
  ageVerifiedAt: true
} as const;

interface SupabaseUserResponse {
  id?: unknown;
  email?: unknown;
  email_confirmed_at?: unknown;
  confirmed_at?: unknown;
}

function supabaseBaseUrl(options: SupabaseVerificationOptions): string {
  const url = options.url === undefined ? config.SUPABASE_URL : options.url;
  return typeof url === "string" ? url.trim().replace(/\/+$/, "") : "";
}

function supabaseAnonKey(options: SupabaseVerificationOptions): string {
  const key = options.anonKey === undefined ? config.SUPABASE_ANON_KEY : options.anonKey;
  return typeof key === "string" ? key.trim() : "";
}

function assertSupabaseConfigured(options: SupabaseVerificationOptions) {
  const url = supabaseBaseUrl(options);
  const anonKey = supabaseAnonKey(options);
  if (!url || !anonKey) {
    throw new HttpError(503, "Supabase sign-in is not configured");
  }
  return { url, anonKey };
}

/**
 * Strictly verifies a Supabase access token by asking Supabase who it belongs
 * to. The client can never supply the email or user id: only the verified
 * response from Supabase is trusted here. Tokens are never logged.
 */
export async function verifySupabaseAccessToken(
  accessToken: string,
  options: SupabaseVerificationOptions = {}
): Promise<VerifiedSupabaseUser> {
  const { url, anonKey } = assertSupabaseConfigured(options);
  if (!accessToken || accessToken.length > 8192) {
    throw new HttpError(401, "Invalid or expired Supabase session");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  let response: Response;
  try {
    response = await fetchImpl(`${url}/auth/v1/user`, {
      method: "GET",
      headers: {
        apikey: anonKey,
        authorization: `Bearer ${accessToken}`,
        accept: "application/json"
      },
      signal: controller.signal
    });
  } catch {
    throw new HttpError(503, "Supabase is temporarily unavailable");
  } finally {
    clearTimeout(timeout);
  }

  if (response.status === 401 || response.status === 403) {
    throw new HttpError(401, "Invalid or expired Supabase session");
  }
  if (!response.ok) {
    throw new HttpError(503, "Supabase is temporarily unavailable");
  }

  let payload: SupabaseUserResponse;
  try {
    payload = await response.json() as SupabaseUserResponse;
  } catch {
    throw new HttpError(401, "Invalid or expired Supabase session");
  }

  const id = typeof payload.id === "string" ? payload.id.trim() : "";
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const confirmed = typeof payload.email_confirmed_at === "string" && payload.email_confirmed_at.length > 0;
  if (!id || !email) {
    throw new HttpError(401, "Invalid or expired Supabase session");
  }
  if (!confirmed) {
    throw new HttpError(401, "Verify your email before signing in");
  }

  return { id, email, emailConfirmedAt: payload.email_confirmed_at as string };
}

interface SupabaseVerifyPayload extends SupabaseUserResponse {
  confirmed_at?: unknown;
  user?: SupabaseUserResponse & { confirmed_at?: unknown };
}

function extractVerifiedUser(payload: SupabaseUserResponse & { confirmed_at?: unknown } | undefined): VerifiedSupabaseUser | null {
  if (!payload) return null;
  const id = typeof payload.id === "string" ? payload.id.trim() : "";
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const confirmedEmailAt = typeof payload.email_confirmed_at === "string" && payload.email_confirmed_at.length > 0
    ? payload.email_confirmed_at
    : null;
  const confirmedAt = typeof payload.confirmed_at === "string" && payload.confirmed_at.length > 0
    ? payload.confirmed_at
    : null;
  if (!id || !email || (!confirmedEmailAt && !confirmedAt)) return null;
  return { id, email, emailConfirmedAt: confirmedEmailAt ?? (confirmedAt as string) };
}

/**
 * Triggers Supabase's Email OTP (code + magic link) for an existing Supabase
 * user. `create_user: false` means unknown emails are never auto-registered.
 * Errors are intentionally generic and never echo the destination email.
 */
export async function requestSupabaseEmailOtp(
  email: string,
  options: SupabaseVerificationOptions = {}
): Promise<void> {
  const { url, anonKey } = assertSupabaseConfigured(options);
  const destination = email.trim().toLowerCase();
  if (!destination) throw new HttpError(400, "A destination email is required");

  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  let response: Response;
  try {
    response = await fetchImpl(`${url}/auth/v1/otp`, {
      method: "POST",
      headers: {
        apikey: anonKey,
        "content-type": "application/json",
        accept: "application/json"
      },
      body: JSON.stringify({ email: destination, create_user: false }),
      signal: controller.signal
    });
  } catch {
    throw new HttpError(503, "Verification email delivery is temporarily unavailable");
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    throw new HttpError(503, "Verification email delivery is temporarily unavailable");
  }
}

/**
 * Verifies a Supabase Email OTP server-side. Returns the verified Supabase
 * user (with a confirmed email) or `null` for any invalid/expired code. The
 * caller must still match the returned email to the account it looked up.
 */
export async function verifySupabaseEmailOtp(
  input: { email: string; token: string },
  options: SupabaseVerificationOptions = {}
): Promise<VerifiedSupabaseUser | null> {
  const { url, anonKey } = assertSupabaseConfigured(options);
  const destination = input.email.trim().toLowerCase();
  const token = input.token.trim();
  if (!destination || !/^\d{6,8}$/.test(token)) return null;

  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  let response: Response;
  try {
    response = await fetchImpl(`${url}/auth/v1/verify`, {
      method: "POST",
      headers: {
        apikey: anonKey,
        "content-type": "application/json",
        accept: "application/json"
      },
      body: JSON.stringify({ email: destination, token, type: "email" }),
      signal: controller.signal
    });
  } catch {
    throw new HttpError(503, "Verification is temporarily unavailable");
  } finally {
    clearTimeout(timeout);
  }

  if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 404 || response.status === 422) {
    return null;
  }
  if (!response.ok) {
    throw new HttpError(503, "Verification is temporarily unavailable");
  }

  let payload: SupabaseVerifyPayload;
  try {
    payload = await response.json() as SupabaseVerifyPayload;
  } catch {
    return null;
  }
  const candidate = payload.user && typeof payload.user === "object" ? payload.user : payload;
  const verified = extractVerifiedUser(candidate);
  if (!verified || verified.email !== destination) return null;
  return verified;
}

function sanitizeHandle(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9._]+/g, "")
    .replace(/^[._]+|[._]+$/g, "");
}

function fitHandle(base: string, suffix?: string): string {
  const cleanSuffix = suffix ? sanitizeHandle(suffix) : "";
  let candidate = (base || "vyzu_user").slice(0, cleanSuffix ? 30 - cleanSuffix.length - 1 : 30);
  candidate = candidate.replace(/[._]+$/g, "");
  if (candidate.length < 3) candidate = `vyzu_${candidate}`.slice(0, 30);
  if (cleanSuffix) candidate = `${candidate.slice(0, 29 - cleanSuffix.length)}_${cleanSuffix}`;
  return candidate.replace(/[._]{2,}/g, "_").slice(0, 30);
}

function buildHandleCandidates(input: ResolveSupabaseUserInput): string[] {
  const requested = input.username ? sanitizeHandle(input.username) : "";
  const emailLocal = input.supabaseUser.email.split("@")[0] ?? "";
  const name = input.name ? sanitizeHandle(input.name) : "";
  const base = requested || name || emailLocal || "vyzu_user";
  const id = sanitizeHandle(input.supabaseUser.id);
  const suffixes = [id.slice(-4), id.slice(-6), id.slice(-8), "vyzu"].filter((suffix) => suffix.length > 0);
  const candidates = [fitHandle(base), ...suffixes.map((suffix) => fitHandle(base, suffix))];
  return [...new Set(candidates)].filter((candidate) => /^[a-z0-9._]{3,30}$/.test(candidate));
}

function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

async function findLinkedUser(
  db: SupabaseAuthDb,
  supabaseUserId: string
) {
  const identity = await db.authIdentity.findUnique({
    where: { provider_providerSubject: { provider: AuthProvider.SUPABASE, providerSubject: supabaseUserId } },
    include: { user: { select: { ...profileSelect, deletedAt: true } } }
  });
  if (!identity) return null;
  if (identity.user.deletedAt) {
    throw new HttpError(403, "This email account is linked to a deactivated Vyzu account");
  }
  const { deletedAt: _deletedAt, ...user } = identity.user;
  return user;
}

/**
 * Resolves a verified Supabase identity to a Vyzu account:
 * 1. existing SUPABASE AuthIdentity (repeat sign-ins),
 * 2. existing Vyzu user with the same verified email (link providers),
 * 3. a brand-new user with a collision-safe handle.
 */
export async function resolveSupabaseUser(
  input: ResolveSupabaseUserInput,
  db: SupabaseAuthDb = prisma
) {
  const supabaseUserId = input.supabaseUser.id;
  const email = input.supabaseUser.email.toLowerCase();

  const linked = await findLinkedUser(db, supabaseUserId);
  if (linked) return linked;

  const existing = await db.user.findFirst({
    where: { email },
    select: { ...profileSelect, deletedAt: true }
  });
  if (existing) {
    if (existing.deletedAt) {
      throw new HttpError(403, "This email belongs to a deactivated Vyzu account");
    }
    const { deletedAt: _deletedAt, ...profile } = existing;
    try {
      await db.authIdentity.create({
        data: {
          userId: profile.id,
          provider: AuthProvider.SUPABASE,
          providerSubject: supabaseUserId,
          verifiedAt: new Date()
        }
      });
      return profile;
    } catch (error) {
      if (isUniqueConstraint(error)) {
        const raced = await findLinkedUser(db, supabaseUserId);
        if (raced) return raced;
      }
      throw error;
    }
  }

  const displayName = (input.name?.trim() || email.split("@")[0] || "Vyzu User").slice(0, 80);
  for (const candidate of buildHandleCandidates(input)) {
    const taken = await db.user.findUnique({ where: { username: candidate }, select: { id: true } });
    if (taken) continue;
    try {
      return await db.$transaction(async (transaction) => {
        const account = await transaction.user.create({
          data: {
            username: candidate,
            displayName,
            email,
            identities: {
              create: {
                provider: AuthProvider.SUPABASE,
                providerSubject: supabaseUserId,
                verifiedAt: new Date()
              }
            }
          },
          select: profileSelect
        });
        await transaction.userSettings.create({ data: { userId: account.id } });
        return account;
      });
    } catch (error) {
      if (isUniqueConstraint(error)) {
        const raced = await findLinkedUser(db, supabaseUserId);
        if (raced) return raced;
        // Handle collision with another account: try the next candidate.
        continue;
      }
      throw error;
    }
  }

  throw new HttpError(503, "Could not allocate a Vyzu handle for this email account");
}
