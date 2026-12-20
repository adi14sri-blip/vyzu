import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

process.env.DATABASE_URL ??= "postgresql://vyzu:vyzu@localhost:5432/vyzu";
process.env.JWT_ACCESS_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const numbers = require("../src/number.service") as typeof import("../src/number.service");

type UserNumberRecord = import("../src/number.service").UserNumberRecord;
type NumberStore = import("../src/number.service").NumberStore;

function makeUser(id: string, overrides: Partial<UserNumberRecord> = {}): UserNumberRecord {
  return {
    id,
    username: `user_${id}`,
    displayName: `User ${id}`,
    email: `${id}@example.com`,
    ageTier: "UNVERIFIED",
    ageVerifiedAt: null,
    permanentNumber: null,
    searchNumber: null,
    searchNumberIssuedAt: null,
    searchNumberExpiresAt: null,
    numberStatus: "PENDING_SN",
    ...overrides
  } as UserNumberRecord;
}

function makePermanent(id: string, permanentNumber: number): UserNumberRecord {
  return makeUser(id, { permanentNumber, numberStatus: "PERMANENT_PN" });
}

/**
 * In-memory NumberStore that mimics the Postgres transaction guarantees:
 * every mutation runs through one serial queue and PN allocation reads the
 * shared counter + highest existing PN atomically.
 */
function createMemoryStore(initialUsers: UserNumberRecord[], initialCounter = 0) {
  const users = new Map(initialUsers.map((user) => [user.id, { ...user }]));
  let counter = initialCounter;
  let queue: Promise<unknown> = Promise.resolve();
  const lastSeen = new Map<string, Date>();

  const serial = <T>(operation: () => T | Promise<T>): Promise<T> => {
    const run = queue.then(operation, operation);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  const store: NumberStore = {
    async getUser(id) {
      const user = users.get(id);
      return user ? { ...user } : null;
    },
    async listActiveSearchNumbers() {
      return [...users.values()]
        .filter((user) => user.numberStatus === "PENDING_SN" && user.searchNumber !== null)
        .map((user) => user.searchNumber as string);
    },
    async claimSearchNumber(id, searchNumber, issuedAt, expiresAt) {
      return serial(() => {
        const user = users.get(id);
        if (!user || user.numberStatus !== "PENDING_SN" || user.searchNumber !== null) return false;
        for (const other of users.values()) {
          if (other.id !== id && other.searchNumber === searchNumber) return false;
        }
        user.searchNumber = searchNumber;
        user.searchNumberIssuedAt = issuedAt;
        user.searchNumberExpiresAt = expiresAt;
        return true;
      });
    },
    async allocatePermanentNumber(id, hint) {
      return serial(() => {
        const user = users.get(id);
        if (!user) throw new Error("missing user");
        if (user.numberStatus === "PERMANENT_PN" && user.permanentNumber !== null) return user.permanentNumber;
        const highestExisting = Math.max(0, ...[...users.values()].map((item) => item.permanentNumber ?? 0));
        const next = numbers.nextPermanentNumber({ counterValue: counter, highestExisting, hint });
        counter = next;
        user.permanentNumber = next;
        user.searchNumber = null;
        user.searchNumberIssuedAt = null;
        user.searchNumberExpiresAt = null;
        user.numberStatus = "PERMANENT_PN";
        return next;
      });
    },
    async touchLastSeen(id, now) {
      if (users.has(id)) lastSeen.set(id, now);
    }
  };

  return {
    store,
    users,
    lastSeen,
    getCounter: () => counter,
    setCounter: (value: number) => {
      counter = value;
    }
  };
}

test("new user receives a 3-digit SN, PENDING_SN status and 24h expiry with no OTP or secrets", async () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  const memory = createMemoryStore([makeUser("new")]);
  const identity = await numbers.prepareUserIdentity("new", { now }, memory.store);

  assert.ok(identity);
  assert.equal(identity.numberStatus, "PENDING_SN");
  assert.match(identity.searchNumber ?? "", /^\d{3}$/);
  assert.ok(Number(identity.searchNumber) >= 1 && Number(identity.searchNumber) <= 999);
  assert.equal(identity.permanentNumber, null);
  assert.equal(identity.searchNumberIssuedAt?.getTime(), now.getTime());
  assert.equal(identity.searchNumberExpiresAt?.getTime(), now.getTime() + numbers.SEARCH_NUMBER_TTL_MS);
  assert.equal(identity.searchNumberExpiresAt?.getTime(), now.getTime() + 24 * 60 * 60 * 1000);
  assert.equal(memory.lastSeen.get("new")?.getTime(), now.getTime());

  // The identity record must never contain OTP codes, hashes, passwords or tokens.
  assert.deepEqual(Object.keys(identity).sort(), [
    "ageTier",
    "ageVerifiedAt",
    "displayName",
    "email",
    "id",
    "numberStatus",
    "permanentNumber",
    "searchNumber",
    "searchNumberExpiresAt",
    "searchNumberIssuedAt",
    "username"
  ]);
  const serialized = JSON.stringify(identity);
  for (const forbidden of ['"otp"', '"code"', '"otpCode"', '"password"', '"passwordHash"', '"token"']) {
    assert.equal(serialized.includes(forbidden), false, `identity leaked ${forbidden}`);
  }
  // Nothing was written to persistent user fields beyond the allowed number fields.
  assert.equal(memory.users.get("new")?.searchNumber, identity.searchNumber);
});

test("before 24h sync-identity keeps the same SN and does not promote", async () => {
  const issuedAt = new Date("2026-12-20T12:00:00.000Z");
  const memory = createMemoryStore([makeUser("u")]);
  const first = await numbers.prepareUserIdentity("u", { now: issuedAt }, memory.store);
  assert.ok(first?.searchNumber);

  const beforeExpiry = new Date(issuedAt.getTime() + 24 * 60 * 60 * 1000 - 1);
  const second = await numbers.prepareUserIdentity("u", { now: beforeExpiry }, memory.store);
  assert.ok(second);
  assert.equal(second.numberStatus, "PENDING_SN");
  assert.equal(second.searchNumber, first.searchNumber);
  assert.equal(second.permanentNumber, null);
  assert.equal(memory.getCounter(), 0);
});

test("after 24h reconcileUserNumber promotes to maxPN + 1, clears SN and sets PERMANENT_PN", async () => {
  const issuedAt = new Date("2026-12-20T12:00:00.000Z");
  const memory = createMemoryStore(
    [makePermanent("existing-1", 4), makePermanent("existing-2", 9), makeUser("promote")],
    0 // even a stale counter must never reuse an existing PN
  );
  const pending = await numbers.prepareUserIdentity("promote", { now: issuedAt }, memory.store);
  const sn = pending?.searchNumber;
  assert.ok(sn);

  const afterExpiry = new Date(issuedAt.getTime() + 24 * 60 * 60 * 1000);
  const promoted = await numbers.reconcileUserNumber("promote", { now: afterExpiry }, memory.store);
  assert.ok(promoted);
  assert.equal(promoted.numberStatus, "PERMANENT_PN");
  assert.equal(promoted.permanentNumber, 10);
  assert.equal(promoted.searchNumber, null);
  assert.equal(promoted.searchNumberIssuedAt, null);
  assert.equal(promoted.searchNumberExpiresAt, null);
  assert.equal(memory.getCounter(), 10);

  // The freed SN can be reused by a later account.
  const reclaimed = numbers.buildSearchNumberCandidates(
    await memory.store.listActiveSearchNumbers()
  );
  assert.ok(reclaimed.includes(sn));
});

test("concurrent promotions get strictly unique sequential PNs even when earlier users are offline", async () => {
  const issuedAt = new Date("2026-12-20T12:00:00.000Z");
  const offline = [makePermanent("offline-1", 2), makePermanent("offline-2", 5), makePermanent("offline-3", 7)];
  const pendingIds = Array.from({ length: 30 }, (_, index) => `pending-${index}`);
  const pending = pendingIds.map((id) => makeUser(id));
  const memory = createMemoryStore([...offline, ...pending], 7);

  for (const id of pendingIds) {
    const identity = await numbers.prepareUserIdentity(id, { now: issuedAt }, memory.store);
    assert.match(identity?.searchNumber ?? "", /^\d{3}$/);
  }

  const afterExpiry = new Date(issuedAt.getTime() + 24 * 60 * 60 * 1000 + 1000);
  const results = await Promise.all(
    pendingIds.map((id) => numbers.reconcileUserNumber(id, { now: afterExpiry }, memory.store))
  );
  const assigned = results.map((result) => result?.permanentNumber).filter((value): value is number => typeof value === "number");
  assert.equal(assigned.length, pendingIds.length);
  assert.equal(new Set(assigned).size, pendingIds.length, "Permanent Numbers must be unique");
  assert.deepEqual([...assigned].sort((a, b) => a - b), Array.from({ length: 30 }, (_, index) => 8 + index));
  assert.equal(memory.getCounter(), 37);

  for (const result of results) {
    assert.equal(result?.numberStatus, "PERMANENT_PN");
    assert.equal(result?.searchNumber, null);
  }
  // Offline users keep their original numbers untouched.
  assert.equal(memory.users.get("offline-1")?.permanentNumber, 2);
  assert.equal(memory.users.get("offline-2")?.permanentNumber, 5);
  assert.equal(memory.users.get("offline-3")?.permanentNumber, 7);
});

test("concurrent reconcile calls for the same user allocate exactly one PN", async () => {
  const issuedAt = new Date("2026-12-20T12:00:00.000Z");
  const memory = createMemoryStore([makeUser("same")], 0);
  await numbers.prepareUserIdentity("same", { now: issuedAt }, memory.store);
  const afterExpiry = new Date(issuedAt.getTime() + 24 * 60 * 60 * 1000 + 1);

  const [a, b, c] = await Promise.all([
    numbers.reconcileUserNumber("same", { now: afterExpiry }, memory.store),
    numbers.reconcileUserNumber("same", { now: afterExpiry }, memory.store),
    numbers.reconcileUserNumber("same", { now: afterExpiry }, memory.store)
  ]);
  assert.equal(a?.permanentNumber, 1);
  assert.equal(b?.permanentNumber, 1);
  assert.equal(c?.permanentNumber, 1);
  assert.equal(memory.getCounter(), 1);
});

test("client PN hints can never spoof an arbitrary Permanent Number", async () => {
  const issuedAt = new Date("2026-12-20T12:00:00.000Z");
  const memory = createMemoryStore([makeUser("hinted")], 0);
  await numbers.prepareUserIdentity("hinted", { now: issuedAt }, memory.store);
  const afterExpiry = new Date(issuedAt.getTime() + 24 * 60 * 60 * 1000 + 1);
  const promoted = await numbers.reconcileUserNumber(
    "hinted",
    { now: afterExpiry, permanentNumberHint: 999_999 },
    memory.store
  );
  assert.equal(promoted?.permanentNumber, 1);
  assert.equal(numbers.sanitizePermanentNumberHint("23"), null);
  assert.equal(numbers.sanitizePermanentNumberHint(-4), null);
  assert.equal(numbers.sanitizePermanentNumberHint(1e30), null);
  assert.equal(
    numbers.nextPermanentNumber({ counterValue: 7, highestExisting: 7, hint: 999_999 }),
    8
  );
});

test("SN allocation widens safely to 4 digits when all 999 active 3-digit slots are busy", async () => {
  const active = Array.from({ length: 999 }, (_, index) => String(index + 1).padStart(3, "0"));
  const candidates = numbers.buildSearchNumberCandidates(active);
  assert.ok(candidates.length > 0);
  assert.ok(candidates.every((candidate) => /^\d{4}$/.test(candidate)));
  assert.ok(Number(candidates[0]) >= 1000 && Number(candidates[0]) <= 9999);

  const now = new Date("2026-12-20T12:00:00.000Z");
  const busyUsers = active.map((searchNumber, index) =>
    makeUser(`busy-${index}`, {
      searchNumber,
      searchNumberIssuedAt: now,
      searchNumberExpiresAt: new Date(now.getTime() + numbers.SEARCH_NUMBER_TTL_MS)
    })
  );
  const memory = createMemoryStore([...busyUsers, makeUser("wide")]);
  const identity = await numbers.prepareUserIdentity("wide", { now }, memory.store);
  assert.equal(identity?.numberStatus, "PENDING_SN");
  assert.match(identity?.searchNumber ?? "", /^\d{4}$/);
  assert.equal(new Set(busyUsers.map((user) => user.searchNumber)).has(identity?.searchNumber), false);
});

test("migration backfills existing users sequentially by createdAt and seeds the USER_PN counter", () => {
  const migration = readFileSync(
    path.resolve(__dirname, "../prisma/migrations/20261220200000_user_numbering/migration.sql"),
    "utf8"
  );
  assert.match(migration, /CREATE TYPE "UserNumberStatus" AS ENUM \('PENDING_SN', 'PERMANENT_PN'\)/);
  assert.match(migration, /ADD COLUMN "permanentNumber" INTEGER/);
  assert.match(migration, /ADD COLUMN "searchNumber" VARCHAR\(8\)/);
  assert.match(migration, /CREATE UNIQUE INDEX "User_permanentNumber_key"/);
  assert.match(migration, /CREATE UNIQUE INDEX "User_searchNumber_key"/);
  assert.match(migration, /ROW_NUMBER\(\) OVER \(ORDER BY "createdAt" ASC, "id" ASC\)/);
  assert.match(migration, /SET "permanentNumber" = ordered\.rn/);
  assert.match(migration, /"numberStatus" = 'PERMANENT_PN'/);
  assert.match(migration, /VALUES \('USER_PN', COALESCE\(\(SELECT MAX\("permanentNumber"\) FROM "User"\), 0\)\)/);
  assert.match(migration, /ON CONFLICT \("key"\) DO UPDATE SET "value" = EXCLUDED\."value"/);

  // Mirror the migration ordering to verify 1..N assignment and counter seeding.
  const existing = [
    { id: "third", createdAt: "2026-12-03T00:00:00.000Z" },
    { id: "first", createdAt: "2026-12-01T00:00:00.000Z" },
    { id: "second", createdAt: "2026-12-02T00:00:00.000Z" },
    { id: "fourth", createdAt: "2026-12-04T00:00:00.000Z" }
  ];
  const ordered = [...existing].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const assigned = new Map(ordered.map((user, index) => [user.id, index + 1]));
  assert.deepEqual(Object.fromEntries(assigned), { first: 1, second: 2, third: 3, fourth: 4 });
  const counter = Math.max(0, ...assigned.values());

  assert.equal(
    numbers.nextPermanentNumber({ counterValue: counter, highestExisting: counter }),
    5
  );
});
