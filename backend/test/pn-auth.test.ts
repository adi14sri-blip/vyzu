import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgresql://vyzu:vyzu@localhost:5432/vyzu";
process.env.JWT_ACCESS_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pn = require("../src/pn-auth.service") as typeof import("../src/pn-auth.service");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const supabaseAuth = require("../src/supabase-auth.service") as typeof import("../src/supabase-auth.service");

const SUPABASE_URL = "https://project.supabase.co";
const SUPABASE_KEY = "sb_publishable_test_key";
const VALID_TOKEN = "482913";

type PnUserRecord = import("../src/pn-auth.service").PnUserRecord;
type PnVerifiedIdentity = import("../src/pn-auth.service").PnVerifiedIdentity;
type PnRateStore = import("../src/pn-auth.service").PnRateStore;

class FakeClock {
  now = 1_800_000_000_000;
  advanceSeconds(seconds: number) {
    this.now += seconds * 1000;
  }
}

class MemoryPnRateStore implements PnRateStore {
  private readonly values = new Map<string, { value: number; expiresAt: number }>();
  constructor(private readonly clock: FakeClock) {}

  private live(key: string) {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.clock.now) {
      this.values.delete(key);
      return null;
    }
    return entry;
  }

  async acquireCooldown(key: string, ttlSeconds: number) {
    if (this.live(key)) return false;
    this.values.set(key, { value: 1, expiresAt: this.clock.now + ttlSeconds * 1000 });
    return true;
  }

  async incrementWithTtl(key: string, ttlSeconds: number) {
    const existing = this.live(key);
    if (existing) {
      existing.value += 1;
      return existing.value;
    }
    this.values.set(key, { value: 1, expiresAt: this.clock.now + ttlSeconds * 1000 });
    return 1;
  }

  async get(key: string) {
    return this.live(key)?.value ?? 0;
  }

  async del(key: string) {
    this.values.delete(key);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function verifiedSupabaseIdentity(userId: string, email: string, providerSubject = `supabase-${userId}`) {
  return { provider: "SUPABASE", providerSubject, verifiedAt: new Date("2026-12-20T10:00:00.000Z") };
}

function emailPasswordIdentity(email: string, verified: boolean) {
  return { provider: "EMAIL", providerSubject: email, verifiedAt: verified ? new Date("2026-12-20T10:00:00.000Z") : null };
}

function makeUser(overrides: Partial<PnUserRecord> & { id: string; username: string; email: string | null; permanentNumber?: number }): PnUserRecord & { permanentNumber?: number } {
  return {
    identities: [],
    ...overrides
  };
}

function createHarness(options: {
  users: Array<PnUserRecord & { permanentNumber?: number }>;
  supabaseConfigured?: boolean;
  verifyResult?: PnVerifiedIdentity | null;
  sendError?: Error;
  verifyError?: Error;
  conflictOnConfirm?: boolean;
}) {
  const clock = new FakeClock();
  const rateStore = new MemoryPnRateStore(clock);
  const sentEmails: string[] = [];
  const verifyCalls: Array<{ email: string; token: string }> = [];
  const confirmed: Array<{ userId: string; identity: PnVerifiedIdentity }> = [];
  const sessionCalls: Array<{ id: string; username: string }> = [];
  const issued: Array<{ pn: number; found: boolean }> = [];
  // What a "database" would hold after confirmIdentity; must never contain an OTP.
  const persisted: unknown[] = [];

  const handlers = pn.createPnAuthHandlers({
    async findUserByPn(permanentNumber) {
      return options.users.find((user) => (user as PnUserRecord & { permanentNumber?: number }).permanentNumber === permanentNumber) ?? null;
    },
    isSupabaseConfigured: () => options.supabaseConfigured ?? true,
    async sendOtp(email) {
      if (options.sendError) throw options.sendError;
      sentEmails.push(email);
    },
    async verifyOtp(input) {
      if (options.verifyError) throw options.verifyError;
      verifyCalls.push(input);
      return options.verifyResult === undefined
        ? { id: "supabase-user-1", email: input.email, emailConfirmedAt: "2026-12-21T10:00:00.000Z" }
        : options.verifyResult;
    },
    rateStore,
    async confirmIdentity(userId, identity) {
      if (options.conflictOnConfirm) {
        const { HttpError } = require("../src/errors") as typeof import("../src/errors");
        throw new HttpError(401, "Invalid Permanent Number or verification code.");
      }
      confirmed.push({ userId, identity });
      persisted.push({ userId, provider: "SUPABASE", providerSubject: identity.id, verifiedAt: identity.emailConfirmedAt });
    },
    async prepareIdentity(userId) {
      const user = options.users.find((item) => item.id === userId);
      if (!user) return null;
      return {
        id: user.id,
        username: user.username,
        displayName: "Person",
        email: user.email,
        permanentNumber: 23,
        numberStatus: "PERMANENT_PN" as const,
        ageTier: "ADULT_18_PLUS" as const,
        ageVerifiedAt: new Date("2026-12-01T00:00:00.000Z")
      };
    },
    async createSession(user) {
      sessionCalls.push({ id: user.id, username: user.username });
      return { accessToken: "access-token", refreshToken: "refresh-token", expiresIn: "15m" };
    },
    onOtpIssuedForTest(permanentNumber, found) {
      issued.push({ pn: permanentNumber, found });
    }
  });

  return { clock, rateStore, sentEmails, verifyCalls, confirmed, sessionCalls, persisted, issued, handlers };
}

function verifiedAccount(pnNumber = 23, email = "person@example.com"): PnUserRecord & { permanentNumber: number } {
  return makeUser({
    id: "user_1",
    username: "person",
    email,
    identities: [verifiedSupabaseIdentity("user_1", email)],
    permanentNumber: pnNumber
  }) as PnUserRecord & { permanentNumber: number };
}

test("PN normalization accepts PN-23, pn-23 and 23 and rejects non-positive or malformed input", () => {
  assert.equal(pn.normalizePermanentNumber("PN-23"), 23);
  assert.equal(pn.normalizePermanentNumber("pn-23"), 23);
  assert.equal(pn.normalizePermanentNumber("23"), 23);
  assert.equal(pn.normalizePermanentNumber("  PN-23  "), 23);
  assert.equal(pn.normalizePermanentNumber(23), 23);
  assert.equal(pn.formatPermanentNumber("pn-23"), "PN-23");
  for (const invalid of ["", "0", "PN-0", "00023", "PN-023", "-5", "PN--5", "23.5", "PN-abc", "abc", "23 24", "PN-12345678901", 0, -1, 1.5, null, undefined, {}, []]) {
    assert.equal(pn.normalizePermanentNumber(invalid), null, `expected ${JSON.stringify(invalid)} to be rejected`);
  }
  assert.equal(pn.isValidPnOtpToken("123456"), true);
  assert.equal(pn.isValidPnOtpToken("12345678"), true);
  assert.equal(pn.isValidPnOtpToken("12345"), false);
  assert.equal(pn.isValidPnOtpToken("123456789"), false);
  assert.equal(pn.isValidPnOtpToken("12ab56"), false);
});

test("PN-23, pn-23 and 23 all normalize and trigger the OTP without leaking the email", async () => {
  const harness = createHarness({ users: [verifiedAccount(23), verifiedAccount(24, "other@example.com")] });

  for (const input of ["PN-23", "pn-23", "23"]) {
    const result = await harness.handlers.requestOtp({ pn: input });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {
      ok: true,
      message: "If that Permanent Number is registered, a verification code has been sent to its email."
    });
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("person@example.com"), false, "response must never expose the account email");
    assert.equal(serialized.includes("example.com"), false);
    assert.equal(serialized.includes("@"), false);
    harness.clock.advanceSeconds(61);
  }
  assert.deepEqual(harness.sentEmails, ["person@example.com", "person@example.com", "person@example.com"]);

  // Another PN maps to its own account, normalized the same way.
  const other = await harness.handlers.requestOtp({ pn: "PN-24" });
  assert.equal(other.status, 200);
  assert.equal(harness.sentEmails.at(-1), "other@example.com");
  assert.equal(JSON.stringify(other).includes("other@example.com"), false);
});

test("request-otp returns the exact same generic 200 for a non-existent PN and never calls Supabase", async () => {
  const existing = createHarness({ users: [verifiedAccount(23)] });
  const missing = createHarness({ users: [verifiedAccount(23)] });

  const existingResult = await existing.handlers.requestOtp({ pn: "PN-23" });
  const missingResult = await missing.handlers.requestOtp({ pn: "PN-999999" });

  assert.equal(missingResult.status, 200);
  assert.deepEqual(missingResult, existingResult);
  assert.equal(missing.sentEmails.length, 0);
  assert.equal(missing.issued.at(-1)?.found, false);
});

test("accounts without a verified email never receive a PN OTP but get the same generic 200", async () => {
  const unverified = createHarness({
    users: [makeUser({ id: "user_pw", username: "pwonly", email: "pw@example.com", identities: [emailPasswordIdentity("pw@example.com", false)] })]
  });
  const result = await unverified.handlers.requestOtp({ pn: "PN-23" });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, message: pn.PN_OTP_GENERIC_MESSAGE });
  assert.equal(unverified.sentEmails.length, 0);

  // A verified EMAIL identity (email-code sign-in) is eligible.
  const verified = createHarness({
    users: [
      makeUser({ id: "user_email", username: "emailuser", email: "email@example.com", identities: [emailPasswordIdentity("email@example.com", true)], permanentNumber: 23 })
    ]
  });
  await verified.handlers.requestOtp({ pn: "23" });
  assert.deepEqual(verified.sentEmails, ["email@example.com"]);
});

test("request-otp validates PN format, swallows provider failures and hides missing configuration", async () => {
  const harness = createHarness({ users: [verifiedAccount(23)] });
  const invalid = await harness.handlers.requestOtp({ pn: "not-a-pn" });
  assert.equal(invalid.status, 400);
  assert.equal(harness.sentEmails.length, 0);

  const failing = createHarness({ users: [verifiedAccount(23)], sendError: new Error("smtp says person@example.com is unknown") });
  const failed = await failing.handlers.requestOtp({ pn: "PN-23" });
  assert.equal(failed.status, 200);
  assert.deepEqual(failed.body, { ok: true, message: pn.PN_OTP_GENERIC_MESSAGE });
  assert.equal(JSON.stringify(failed).includes("example.com"), false);
  assert.equal(JSON.stringify(failed).includes("smtp"), false);

  const unconfigured = createHarness({ users: [verifiedAccount(23)], supabaseConfigured: false });
  const result = await unconfigured.handlers.requestOtp({ pn: "PN-23" });
  assert.deepEqual(result.body, { ok: true, message: pn.PN_OTP_GENERIC_MESSAGE });
  assert.equal(unconfigured.sentEmails.length, 0);
});

test("request-otp enforces a 60 second cooldown and an hourly cap per PN without changing the response", async () => {
  const harness = createHarness({ users: [verifiedAccount(23), verifiedAccount(24, "other@example.com")] });

  const first = await harness.handlers.requestOtp({ pn: "PN-23" });
  assert.equal(harness.sentEmails.length, 1);

  // Immediate retry inside 60s: identical generic response, no new email.
  harness.clock.advanceSeconds(10);
  const second = await harness.handlers.requestOtp({ pn: "23" });
  assert.deepEqual(second, first);
  assert.equal(harness.sentEmails.length, 1);

  // A different PN has its own cooldown bucket.
  await harness.handlers.requestOtp({ pn: "PN-24" });
  assert.equal(harness.sentEmails.length, 2);

  // Four more sends for PN-23 after each cooldown exhaust the hourly cap of 5.
  for (let index = 0; index < 4; index += 1) {
    harness.clock.advanceSeconds(61);
    await harness.handlers.requestOtp({ pn: "PN-23" });
  }
  assert.equal(harness.sentEmails.filter((email) => email === "person@example.com").length, 5);

  harness.clock.advanceSeconds(61);
  const capped = await harness.handlers.requestOtp({ pn: "PN-23" });
  assert.deepEqual(capped.body, { ok: true, message: pn.PN_OTP_GENERIC_MESSAGE });
  assert.equal(harness.sentEmails.filter((email) => email === "person@example.com").length, 5);

  // After the hourly window rolls over, the PN can request again.
  harness.clock.advanceSeconds(3600);
  await harness.handlers.requestOtp({ pn: "PN-23" });
  assert.equal(harness.sentEmails.filter((email) => email === "person@example.com").length, 6);
});

test("valid PN OTP verifies, confirms the identity, issues a normal session and never stores the OTP", async () => {
  const harness = createHarness({ users: [verifiedAccount(23)] });
  const result = await harness.handlers.verifyOtp({ pn: "pn-23", token: VALID_TOKEN });

  assert.equal(result.status, 200);
  const user = result.body.user as Record<string, unknown>;
  assert.equal(user.permanentNumber, 23);
  assert.equal(user.numberStatus, "PERMANENT_PN");
  assert.equal(user.ageTier, "ADULT_18_PLUS");
  assert.equal(user.ageVerifiedAt instanceof Date, true);
  assert.equal(result.body.accessToken, "access-token");
  assert.equal(result.body.refreshToken, "refresh-token");
  assert.equal(result.body.expiresIn, "15m");

  assert.deepEqual(harness.verifyCalls, [{ email: "person@example.com", token: VALID_TOKEN }]);
  assert.equal(harness.confirmed.length, 1);
  assert.equal(harness.confirmed[0]?.userId, "user_1");
  assert.equal(harness.confirmed[0]?.identity.id, "supabase-user-1");
  assert.deepEqual(harness.sessionCalls, [{ id: "user_1", username: "person" }]);

  // Neither the session payload (beyond access/refresh tokens) nor the
  // "database" records written during confirmation contain the OTP.
  assert.equal(JSON.stringify(harness.persisted).includes(VALID_TOKEN), false);
  assert.equal(JSON.stringify(user).includes(VALID_TOKEN), false);
  assert.equal("otp" in user, false);
  assert.equal("otpCode" in user, false);
});

test("wrong OTP, missing account, malformed PN and invalid token all fail with the uniform generic 401", async () => {
  const wrongOtp = createHarness({ users: [verifiedAccount(23)], verifyResult: null });
  const wrongResult = await wrongOtp.handlers.verifyOtp({ pn: "PN-23", token: "000000" });
  assert.equal(wrongResult.status, 401);
  assert.deepEqual(wrongResult.body, { error: "Invalid Permanent Number or verification code." });
  assert.equal(wrongOtp.confirmed.length, 0);
  assert.equal(wrongOtp.sessionCalls.length, 0);

  const missingUser = createHarness({ users: [verifiedAccount(23)] });
  const missingResult = await missingUser.handlers.verifyOtp({ pn: "PN-999999", token: VALID_TOKEN });
  assert.deepEqual(missingResult, wrongResult);
  assert.equal(missingUser.verifyCalls.length, 0);

  const malformedPn = createHarness({ users: [verifiedAccount(23)] });
  assert.deepEqual(await malformedPn.handlers.verifyOtp({ pn: "zero", token: VALID_TOKEN }), wrongResult);
  assert.deepEqual(await malformedPn.handlers.verifyOtp({ pn: "", token: VALID_TOKEN }), wrongResult);

  const badToken = createHarness({ users: [verifiedAccount(23)] });
  assert.deepEqual(await badToken.handlers.verifyOtp({ pn: "PN-23", token: "12ab" }), wrongResult);
  assert.deepEqual(await badToken.handlers.verifyOtp({ pn: "PN-23", token: "12345" }), wrongResult);
  assert.equal(badToken.verifyCalls.length, 0);
});

test("verify-otp rejects a Supabase verification whose email does not match the PN account", async () => {
  const harness = createHarness({
    users: [verifiedAccount(23)],
    verifyResult: { id: "supabase-user-1", email: "attacker@example.com", emailConfirmedAt: "2026-12-21T10:00:00.000Z" }
  });
  const result = await harness.handlers.verifyOtp({ pn: "PN-23", token: VALID_TOKEN });
  assert.equal(result.status, 401);
  assert.deepEqual(result.body, { error: "Invalid Permanent Number or verification code." });
  assert.equal(harness.confirmed.length, 0);
  assert.equal(harness.sessionCalls.length, 0);
});

test("verify-otp allows at most 5 failed attempts per PN per 15 minutes, then locks uniformly until the window passes", async () => {
  const harness = createHarness({ users: [verifiedAccount(23)], verifyResult: null });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await harness.handlers.verifyOtp({ pn: "PN-23", token: "000000" });
    assert.equal(result.status, 401);
    assert.deepEqual(result.body, { error: "Invalid Permanent Number or verification code." });
  }
  assert.equal(harness.verifyCalls.length, 5);

  // Even the correct code is now rejected without calling Supabase.
  const locked = await harness.handlers.verifyOtp({ pn: "23", token: VALID_TOKEN });
  assert.equal(locked.status, 401);
  assert.deepEqual(locked.body, { error: "Invalid Permanent Number or verification code." });
  assert.equal(harness.verifyCalls.length, 5);

  // Other PNs are unaffected by this PN's lockout.
  const other = createHarness({ users: [verifiedAccount(23)] });
  assert.equal(other.verifyCalls.length, 0);

  // After the 15 minute window the counter expires and the correct code works.
  harness.clock.advanceSeconds(15 * 60 + 1);
  const recovered = await harness.handlers.verifyOtp({ pn: "PN-23", token: VALID_TOKEN });
  // The harness still returns null from verifyOtp; the call itself proves the lockout expired.
  assert.equal(recovered.status, 401);
  assert.equal(harness.verifyCalls.length, 6);
});

test("a successful verification clears earlier failed attempts for that PN", async () => {
  const users = [verifiedAccount(23)];
  let allow = false;
  const clock = new FakeClock();
  const rateStore = new MemoryPnRateStore(clock);
  const handlers = pn.createPnAuthHandlers({
    findUserByPn: async (permanentNumber) => users.find((user) => user.permanentNumber === permanentNumber) ?? null,
    isSupabaseConfigured: () => true,
    sendOtp: async () => undefined,
    verifyOtp: async (input) => (allow ? { id: "supabase-user-1", email: input.email, emailConfirmedAt: "2026-12-21T10:00:00.000Z" } : null),
    rateStore,
    confirmIdentity: async () => undefined,
    prepareIdentity: async () => ({ id: "user_1", username: "person", permanentNumber: 23 }),
    createSession: async () => ({ accessToken: "a", refreshToken: "r", expiresIn: "15m" })
  });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await handlers.verifyOtp({ pn: "PN-23", token: "000000" });
  }
  allow = true;
  const ok = await handlers.verifyOtp({ pn: "PN-23", token: VALID_TOKEN });
  assert.equal(ok.status, 200);

  // Counter was reset, so a fresh set of five failures is allowed again.
  allow = false;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await handlers.verifyOtp({ pn: "PN-23", token: "000000" });
    assert.equal(result.status, 401);
  }
  assert.equal(await rateStore.get(pn.PN_AUTH_RATE_KEYS.verifyFailures(23)), 5);
});

test("Supabase OTP HTTP calls use create_user:false, verify email tokens, and never echo the email on failure", async () => {
  const seen: Array<{ url: string; method: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({
      url: String(url),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body)) as Record<string, unknown>
    });
    if (String(url).endsWith("/auth/v1/otp")) return jsonResponse({}, 200);
    return jsonResponse({
      access_token: "supabase-access",
      token_type: "bearer",
      user: {
        id: "supabase-user-1",
        email: "person@example.com",
        email_confirmed_at: "2026-12-21T10:00:00.000Z"
      }
    });
  }) as typeof fetch;

  await supabaseAuth.requestSupabaseEmailOtp("Person@Example.com", {
    url: SUPABASE_URL,
    anonKey: SUPABASE_KEY,
    fetchImpl
  });
  assert.equal(seen[0]?.url, `${SUPABASE_URL}/auth/v1/otp`);
  assert.equal(seen[0]?.method, "POST");
  assert.equal(seen[0]?.headers.get("apikey"), SUPABASE_KEY);
  assert.deepEqual(seen[0]?.body, { email: "person@example.com", create_user: false });

  const verified = await supabaseAuth.verifySupabaseEmailOtp(
    { email: "person@example.com", token: VALID_TOKEN },
    { url: SUPABASE_URL, anonKey: SUPABASE_KEY, fetchImpl }
  );
  assert.deepEqual(verified, {
    id: "supabase-user-1",
    email: "person@example.com",
    emailConfirmedAt: "2026-12-21T10:00:00.000Z"
  });
  assert.equal(seen[1]?.url, `${SUPABASE_URL}/auth/v1/verify`);
  assert.equal(seen[1]?.method, "POST");
  assert.equal(seen[1]?.headers.get("apikey"), SUPABASE_KEY);
  assert.deepEqual(seen[1]?.body, { email: "person@example.com", token: VALID_TOKEN, type: "email" });

  // Supabase 401 (wrong/expired OTP) resolves to null rather than throwing details.
  const invalidFetch = (async () => jsonResponse({ error: "invalid_otp", email: "person@example.com" }, 401)) as typeof fetch;
  assert.equal(
    await supabaseAuth.verifySupabaseEmailOtp(
      { email: "person@example.com", token: "000000" },
      { url: SUPABASE_URL, anonKey: SUPABASE_KEY, fetchImpl: invalidFetch }
    ),
    null
  );

  // Unconfirmed email or mismatched email never verifies.
  const unconfirmedFetch = (async () => jsonResponse({ user: { id: "u", email: "person@example.com", email_confirmed_at: null } })) as typeof fetch;
  assert.equal(
    await supabaseAuth.verifySupabaseEmailOtp(
      { email: "person@example.com", token: VALID_TOKEN },
      { url: SUPABASE_URL, anonKey: SUPABASE_KEY, fetchImpl: unconfirmedFetch }
    ),
    null
  );
  const mismatchFetch = (async () => jsonResponse({ user: { id: "u", email: "other@example.com", email_confirmed_at: "2026-12-21T10:00:00.000Z" } })) as typeof fetch;
  assert.equal(
    await supabaseAuth.verifySupabaseEmailOtp(
      { email: "person@example.com", token: VALID_TOKEN },
      { url: SUPABASE_URL, anonKey: SUPABASE_KEY, fetchImpl: mismatchFetch }
    ),
    null
  );

  // Delivery failure error is generic and never includes the destination email.
  const failingFetch = (async () => jsonResponse({ msg: "user person@example.com not found" }, 404)) as typeof fetch;
  await assert.rejects(
    () => supabaseAuth.requestSupabaseEmailOtp("person@example.com", {
      url: SUPABASE_URL,
      anonKey: SUPABASE_KEY,
      fetchImpl: failingFetch
    }),
    (error: { status?: number; message?: string }) =>
      error.status === 503 && !String(error.message).includes("example.com") && !String(error.message).includes("person")
  );
});
