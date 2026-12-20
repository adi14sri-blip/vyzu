import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";

process.env.DATABASE_URL ??= "postgresql://vyzu:vyzu@localhost:5432/vyzu";
process.env.JWT_ACCESS_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const supabaseAuth = require("../src/supabase-auth.service") as typeof import("../src/supabase-auth.service");

interface FakeUser {
  id: string;
  username: string;
  displayName: string;
  email: string;
  ageTier: "UNVERIFIED";
  ageVerifiedAt: null;
  deletedAt: null;
}

interface FakeIdentity {
  id: string;
  userId: string;
  provider: string;
  providerSubject: string;
  verifiedAt: Date | null;
}

function uniqueError() {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "7.10.1"
  });
}

function createFakeDb() {
  const users: FakeUser[] = [];
  const identities: FakeIdentity[] = [];

  const db = {
    users,
    identities,
    authIdentity: {
      async findUnique({ where }: { where: { provider_providerSubject: { provider: string; providerSubject: string } } }) {
        const key = where.provider_providerSubject;
        const identity = identities.find((item) => item.provider === key.provider && item.providerSubject === key.providerSubject);
        if (!identity) return null;
        const user = users.find((item) => item.id === identity.userId);
        return user ? { ...identity, user } : null;
      },
      async create({ data }: { data: Omit<FakeIdentity, "id"> }) {
        if (identities.some((item) => item.provider === data.provider && item.providerSubject === data.providerSubject)) {
          throw uniqueError();
        }
        const identity = { id: `identity_${identities.length + 1}`, ...data };
        identities.push(identity);
        return identity;
      }
    },
    user: {
      async findFirst({ where }: { where: { email?: string } }) {
        return users.find((item) => item.email === where.email && !item.deletedAt) ?? null;
      },
      async findUnique({ where }: { where: { username?: string; id?: string } }) {
        const user = users.find((item) => item.username === where.username || item.id === where.id);
        return user ? { id: user.id } : null;
      },
      async create({ data }: { data: { username: string; displayName: string; email: string; identities?: { create: Omit<FakeIdentity, "id" | "userId"> } } }) {
        if (users.some((item) => item.username === data.username)) throw uniqueError();
        const user: FakeUser = {
          id: `user_${users.length + 1}`,
          username: data.username,
          displayName: data.displayName,
          email: data.email,
          ageTier: "UNVERIFIED",
          ageVerifiedAt: null,
          deletedAt: null
        };
        users.push(user);
        if (data.identities?.create) {
          identities.push({
            id: `identity_${identities.length + 1}`,
            userId: user.id,
            provider: data.identities.create.provider,
            providerSubject: data.identities.create.providerSubject,
            verifiedAt: data.identities.create.verifiedAt
          });
        }
        const { id, username, displayName, ageTier, ageVerifiedAt } = user;
        return { id, username, displayName, ageTier, ageVerifiedAt };
      }
    },
    userSettings: {
      async create() {
        return {};
      }
    },
    async $transaction<T>(callback: (transaction: typeof db) => Promise<T>): Promise<T> {
      return callback(db);
    }
  };

  return db;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const SUPABASE_URL = "https://project.supabase.co";
const SUPABASE_KEY = "sb_publishable_test_key";

test("valid Supabase token creates a SUPABASE AuthIdentity and repeated sign-in resolves the same account", async () => {
  const db = createFakeDb();
  const seen: Array<{ url: string; headers: Headers }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), headers: new Headers(init.headers) });
    return jsonResponse({
      id: "supabase-user-123",
      email: "Person@Example.com",
      email_confirmed_at: "2026-12-20T10:00:00.000Z"
    });
  }) as typeof fetch;

  const verified = await supabaseAuth.verifySupabaseAccessToken("valid-access-token", {
    url: SUPABASE_URL,
    anonKey: SUPABASE_KEY,
    fetchImpl
  });
  assert.equal(verified.id, "supabase-user-123");
  assert.equal(verified.email, "person@example.com");
  assert.equal(seen[0].url, `${SUPABASE_URL}/auth/v1/user`);
  assert.equal(seen[0].headers.get("apikey"), SUPABASE_KEY);
  assert.equal(seen[0].headers.get("authorization"), "Bearer valid-access-token");

  const first = await supabaseAuth.resolveSupabaseUser({
    supabaseUser: verified,
    name: "Person Example",
    username: "person.example"
  }, db as never);
  assert.equal(first.username, "person.example");
  assert.equal(first.ageTier, "UNVERIFIED");
  assert.equal(db.users.length, 1);
  assert.equal(db.identities.length, 1);
  assert.equal(db.identities[0].provider, "SUPABASE");
  assert.equal(db.identities[0].providerSubject, "supabase-user-123");

  const second = await supabaseAuth.resolveSupabaseUser({ supabaseUser: verified }, db as never);
  assert.equal(second.id, first.id);
  assert.equal(db.users.length, 1);
  assert.equal(db.identities.length, 1);
});

test("verified Supabase email links to an existing Vyzu account by email", async () => {
  const db = createFakeDb();
  const existing = await db.user.create({
    data: { username: "existing.user", displayName: "Existing", email: "same@example.com" }
  });

  const linked = await supabaseAuth.resolveSupabaseUser({
    supabaseUser: { id: "supabase-linked", email: "same@example.com", emailConfirmedAt: "2026-12-20T10:00:00.000Z" }
  }, db as never);

  assert.equal(linked.id, existing.id);
  assert.equal(db.users.length, 1);
  assert.equal(db.identities[0].provider, "SUPABASE");
  assert.equal(db.identities[0].userId, existing.id);
});

test("unverified email and invalid or expired tokens are rejected with 401", async () => {
  const db = createFakeDb();
  const unverifiedFetch = (async () => jsonResponse({
    id: "unverified-user",
    email: "unverified@example.com",
    email_confirmed_at: null
  })) as typeof fetch;

  await assert.rejects(
    () => supabaseAuth.verifySupabaseAccessToken("token", { url: SUPABASE_URL, anonKey: SUPABASE_KEY, fetchImpl: unverifiedFetch }),
    (error: { status?: number; message?: string }) => error.status === 401 && /verify your email/i.test(error.message ?? "")
  );

  const expiredFetch = (async () => jsonResponse({ error: "invalid_jwt" }, 401)) as typeof fetch;
  await assert.rejects(
    () => supabaseAuth.verifySupabaseAccessToken("expired", { url: SUPABASE_URL, anonKey: SUPABASE_KEY, fetchImpl: expiredFetch }),
    (error: { status?: number }) => error.status === 401
  );

  assert.equal(db.users.length, 0);
});

test("missing Supabase configuration returns 503 without trusting the token", async () => {
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return jsonResponse({ id: "never", email: "never@example.com", email_confirmed_at: "2026-12-20T10:00:00.000Z" });
  }) as typeof fetch;

  await assert.rejects(
    () => supabaseAuth.verifySupabaseAccessToken("token", { url: null, anonKey: null, fetchImpl }),
    (error: { status?: number }) => error.status === 503
  );
  assert.equal(called, false);
});

test("client-supplied email and id are ignored in favor of the verified Supabase user", async () => {
  const db = createFakeDb();
  const input = {
    supabaseUser: { id: "verified-id", email: "real@example.com", emailConfirmedAt: "2026-12-20T10:00:00.000Z" },
    name: "Real Person",
    username: "real.person",
    email: "attacker@example.com",
    supabaseUserId: "attacker-id"
  };

  const user = await supabaseAuth.resolveSupabaseUser(input, db as never);
  assert.equal(user.username, "real.person");
  assert.equal(db.users[0].email, "real@example.com");
  assert.equal(db.users[0].id, "user_1");
  assert.equal(db.identities[0].providerSubject, "verified-id");
});

test("handle collisions fall back to a collision-safe suffix", async () => {
  const db = createFakeDb();
  await db.user.create({ data: { username: "taken_handle", displayName: "Taken", email: "taken@example.com" } });

  const user = await supabaseAuth.resolveSupabaseUser({
    supabaseUser: { id: "supabase-collision-abcd1234", email: "collision@example.com", emailConfirmedAt: "2026-12-20T10:00:00.000Z" },
    username: "taken_handle"
  }, db as never);
  assert.ok(user);

  assert.notEqual(user.username, "taken_handle");
  assert.match(user.username, /^taken_handle_/);
  assert.equal(db.users.length, 2);
});
