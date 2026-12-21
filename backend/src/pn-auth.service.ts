import { HttpError } from "./errors";

/**
 * Secure Permanent Number (PN) sign-in.
 *
 * A PN is a *public, guessable identifier* (PN-1, PN-2, PN-23 …), so it is
 * NEVER sufficient to sign in. It only identifies which account should receive
 * a server-side Supabase Email OTP; the OTP is what proves ownership.
 *
 * Anti-enumeration: `requestOtp` always reports the same generic success for
 * every well-formed PN (registered or not), and `verifyOtp` always fails with
 * the same generic 401 for any bad PN, bad/expired code or rate-limited PN.
 * This module never logs PN/email pairs or OTP codes.
 */

export const PN_OTP_GENERIC_MESSAGE = "If that Permanent Number is registered, a verification code has been sent to its email.";
export const PN_VERIFICATION_GENERIC_ERROR = "Invalid Permanent Number or verification code.";
export const PN_OTP_COOLDOWN_SECONDS = 60;
export const PN_OTP_HOURLY_CAP = 5;
export const PN_VERIFY_WINDOW_SECONDS = 15 * 60;
export const PN_VERIFY_MAX_FAILURES = 5;

const PN_PATTERN = /^(?:pn-)?([1-9]\d{0,9})$/i;
const OTP_TOKEN_PATTERN = /^\d{6,8}$/;

/**
 * Normalizes `"PN-23"`, `"pn-23"`, `"23"` (and the JSON number `23`) to the
 * positive integer `23`. Anything else is rejected.
 */
export function normalizePermanentNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== "string") return null;
  const match = PN_PATTERN.exec(raw.trim());
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Canonical display form, e.g. `PN-23`; null when the input is not a valid PN. */
export function formatPermanentNumber(raw: unknown): string | null {
  const value = normalizePermanentNumber(raw);
  return value === null ? null : `PN-${value}`;
}

export function isValidPnOtpToken(raw: unknown): raw is string {
  return typeof raw === "string" && OTP_TOKEN_PATTERN.test(raw.trim());
}

export interface PnIdentityRecord {
  provider: string;
  providerSubject: string;
  verifiedAt: Date | string | null;
}

export interface PnUserRecord {
  id: string;
  username: string;
  email: string | null;
  identities: PnIdentityRecord[];
}

/**
 * A PN can only trigger an email code when the account actually has a
 * verified email identity (Supabase OTP / magic-link or verified email-code
 * sign-in). Password-only accounts have not proven mailbox ownership yet.
 */
export function hasVerifiedPnEmail(user: PnUserRecord | null | undefined): boolean {
  if (!user?.email) return false;
  const email = user.email.trim().toLowerCase();
  if (!email) return false;
  return user.identities.some((identity) => {
    if (!identity.verifiedAt) return false;
    if (identity.provider === "SUPABASE") return true;
    if (identity.provider === "EMAIL") return identity.providerSubject.trim().toLowerCase() === email;
    return false;
  });
}

/** Small Redis-backed surface so cooldown/failure counters are testable. */
export interface PnRateStore {
  /** SET key 1 EX ttl NX — true when this caller acquired the cooldown slot. */
  acquireCooldown(key: string, ttlSeconds: number): Promise<boolean>;
  /** INCR + first-write EXPIRE — returns the new counter value. */
  incrementWithTtl(key: string, ttlSeconds: number): Promise<number>;
  get(key: string): Promise<number>;
  del(key: string): Promise<void>;
}

export interface PnRateRedisClient {
  set(key: string, value: string, secondsToken: "EX", seconds: number, nxToken: "NX"): Promise<unknown>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}

export function createRedisPnRateStore(client: PnRateRedisClient): PnRateStore {
  return {
    async acquireCooldown(key, ttlSeconds) {
      const result = await client.set(key, "1", "EX", ttlSeconds, "NX");
      return result === "OK";
    },
    async incrementWithTtl(key, ttlSeconds) {
      const count = await client.incr(key);
      if (count === 1) await client.expire(key, ttlSeconds);
      return count;
    },
    async get(key) {
      const raw = await client.get(key);
      const value = raw === null ? 0 : Number(raw);
      return Number.isFinite(value) && value > 0 ? value : 0;
    },
    async del(key) {
      await client.del(key);
    }
  };
}

export interface PnAuthRateKeys {
  cooldown(pn: number): string;
  hourly(pn: number): string;
  verifyFailures(pn: number): string;
}

export const PN_AUTH_RATE_KEYS: PnAuthRateKeys = {
  cooldown: (pn) => `vyzu:pn:otp:cooldown:${pn}`,
  hourly: (pn) => `vyzu:pn:otp:hourly:${pn}`,
  verifyFailures: (pn) => `vyzu:pn:otp:verify-failures:${pn}`
};

export interface PnVerifiedIdentity {
  id: string;
  email: string;
  emailConfirmedAt: string;
}

export interface PnSession {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
}

export interface PnAuthProfile {
  id: string;
  username: string;
}

export interface PnAuthDeps<TProfile extends PnAuthProfile = PnAuthProfile> {
  findUserByPn(pn: number): Promise<PnUserRecord | null>;
  isSupabaseConfigured(): boolean;
  sendOtp(email: string): Promise<void>;
  verifyOtp(input: { email: string; token: string }): Promise<PnVerifiedIdentity | null>;
  rateStore: PnRateStore;
  /**
   * Links/verifies the SUPABASE identity for this user. Must throw an
   * HttpError(401) when the Supabase identity is already bound elsewhere.
   */
  confirmIdentity(userId: string, verified: PnVerifiedIdentity): Promise<void>;
  prepareIdentity(userId: string): Promise<TProfile | null>;
  createSession(user: PnAuthProfile): Promise<PnSession>;
  /** Test/debug hook for storage assertions; never receives the OTP token. */
  onOtpIssuedForTest?(pn: number, found: boolean): void;
}

export interface PnHandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export interface PnAuthHandlers {
  requestOtp(rawBody: unknown): Promise<PnHandlerResult>;
  verifyOtp(rawBody: unknown): Promise<PnHandlerResult>;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

const GENERIC_REQUEST_RESULT: PnHandlerResult = {
  status: 200,
  body: { ok: true, message: PN_OTP_GENERIC_MESSAGE }
};

const GENERIC_VERIFY_RESULT: PnHandlerResult = {
  status: 401,
  body: { error: PN_VERIFICATION_GENERIC_ERROR }
};

export function createPnAuthHandlers<TProfile extends PnAuthProfile>(
  deps: PnAuthDeps<TProfile>
): PnAuthHandlers {
  return {
    /**
     * Always returns the identical generic 200 for any well-formed PN. Missing
     * accounts, unverified emails, Supabase outages and per-PN cooldowns are
     * indistinguishable from the caller's point of view.
     */
    async requestOtp(rawBody: unknown): Promise<PnHandlerResult> {
      const pn = normalizePermanentNumber(asRecord(rawBody).pn);
      if (pn === null) {
        return { status: 400, body: { error: "Enter a valid Permanent Number, for example PN-23." } };
      }

      try {
        // Cooldown and the hourly cap are consumed for every PN (existing or
        // not) so a caller can never probe account existence by timing retries.
        const acquired = await deps.rateStore.acquireCooldown(
          PN_AUTH_RATE_KEYS.cooldown(pn),
          PN_OTP_COOLDOWN_SECONDS
        );
        if (!acquired) return GENERIC_REQUEST_RESULT;

        const hourlyCount = await deps.rateStore.incrementWithTtl(
          PN_AUTH_RATE_KEYS.hourly(pn),
          PN_OTP_COOLDOWN_SECONDS * 60
        );
        if (hourlyCount > PN_OTP_HOURLY_CAP) return GENERIC_REQUEST_RESULT;

        if (!deps.isSupabaseConfigured()) {
          deps.onOtpIssuedForTest?.(pn, false);
          return GENERIC_REQUEST_RESULT;
        }

        const user = await deps.findUserByPn(pn);
        if (!user || !hasVerifiedPnEmail(user)) {
          deps.onOtpIssuedForTest?.(pn, false);
          return GENERIC_REQUEST_RESULT;
        }

        // Deliberately swallow delivery failures: surfacing them would reveal
        // that the PN maps to an account with a deliverable email.
        try {
          await deps.sendOtp(user.email as string);
        } catch {
          // Never log the PN or destination email.
        }
        deps.onOtpIssuedForTest?.(pn, true);
      } catch {
        // Rate-store / lookup hiccups must not break the generic response.
      }
      return GENERIC_REQUEST_RESULT;
    },

    /**
     * Verifies the Supabase Email OTP for the PN's account. Every invalid PN,
     * missing account, wrong/expired code or locked-out PN returns the exact
     * same 401 payload.
     */
    async verifyOtp(rawBody: unknown): Promise<PnHandlerResult> {
      const body = asRecord(rawBody);
      const pn = normalizePermanentNumber(body.pn);
      if (pn === null) return GENERIC_VERIFY_RESULT;

      const failureKey = PN_AUTH_RATE_KEYS.verifyFailures(pn);
      const token = typeof body.token === "string" ? body.token.trim() : "";

      const priorFailures = await deps.rateStore.get(failureKey);
      if (priorFailures >= PN_VERIFY_MAX_FAILURES) return GENERIC_VERIFY_RESULT;

      const recordFailure = async () => {
        try {
          await deps.rateStore.incrementWithTtl(failureKey, PN_VERIFY_WINDOW_SECONDS);
        } catch {
          // Even if the counter store hiccups, the caller still gets a 401.
        }
      };

      if (!OTP_TOKEN_PATTERN.test(token)) {
        await recordFailure();
        return GENERIC_VERIFY_RESULT;
      }

      if (!deps.isSupabaseConfigured()) {
        throw new HttpError(503, "Permanent Number sign-in is not configured on this server");
      }

      let user: PnUserRecord | null;
      try {
        user = await deps.findUserByPn(pn);
      } catch {
        await recordFailure();
        return GENERIC_VERIFY_RESULT;
      }
      if (!user?.email || !hasVerifiedPnEmail(user)) {
        await recordFailure();
        return GENERIC_VERIFY_RESULT;
      }
      const email = user.email.trim().toLowerCase();

      let verified: PnVerifiedIdentity | null;
      try {
        verified = await deps.verifyOtp({ email, token });
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) verified = null;
        else throw error;
      }
      if (!verified || verified.email.trim().toLowerCase() !== email) {
        await recordFailure();
        return GENERIC_VERIFY_RESULT;
      }

      // Confirms the SUPABASE AuthIdentity (and never persists the OTP).
      try {
        await deps.confirmIdentity(user.id, verified);
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          await recordFailure();
          return GENERIC_VERIFY_RESULT;
        }
        throw error;
      }

      const profile = await deps.prepareIdentity(user.id);
      if (!profile) {
        await recordFailure();
        return GENERIC_VERIFY_RESULT;
      }

      const session = await deps.createSession(profile);
      try {
        await deps.rateStore.del(failureKey);
      } catch {
        // A successful sign-in must not fail because the counter cleanup did.
      }
      return { status: 200, body: { user: profile, ...session } };
    }
  };
}
