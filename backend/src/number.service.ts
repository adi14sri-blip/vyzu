import { randomInt } from "node:crypto";
import { Prisma, UserNumberStatus, type PrismaClient } from "@prisma/client";
import { prisma } from "./db";

/**
 * Vyzu numbering service.
 *
 * New accounts receive a temporary 3-digit Search Number (SN) for 24 hours.
 * After the window they are promoted to a permanent, server-allocated number
 * (PN). The PN sequence is strictly monotonic and lives in the `USER_PN` row of
 * `SystemCounter`; allocation runs in one transaction that locks the counter
 * row, so concurrent promotions (or offline users returning later) can never
 * receive the same PN.
 *
 * Security: this module never touches OTP codes or other credentials. The
 * identity record it returns only contains safe public profile metadata.
 */

export const SEARCH_NUMBER_TTL_MS = 24 * 60 * 60 * 1000;
export const PN_COUNTER_KEY = "USER_PN";

export const USER_NUMBER_SELECT = {
  id: true,
  username: true,
  displayName: true,
  email: true,
  ageTier: true,
  ageVerifiedAt: true,
  permanentNumber: true,
  searchNumber: true,
  searchNumberIssuedAt: true,
  searchNumberExpiresAt: true,
  numberStatus: true
} as const;

export type UserNumberRecord = Prisma.UserGetPayload<{ select: typeof USER_NUMBER_SELECT }>;

export interface NumberStore {
  getUser(id: string): Promise<UserNumberRecord | null>;
  listActiveSearchNumbers(): Promise<string[]>;
  claimSearchNumber(id: string, searchNumber: string, issuedAt: Date, expiresAt: Date): Promise<boolean>;
  allocatePermanentNumber(id: string, hint: number | null): Promise<number>;
  touchLastSeen(id: string, now: Date): Promise<void>;
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function isRetryableTransactionError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2034" || error.code === "P2002")) {
    return true;
  }
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return code === "40001" || code === "40P01";
  }
  return false;
}

/**
 * Validates a client-reported PN hint. Hints never let a client choose a
 * number; they are only accepted as a sanity check so the server can ignore
 * arbitrary values without ever moving the sequence backwards.
 */
export function sanitizePermanentNumberHint(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > Number.MAX_SAFE_INTEGER) {
    return null;
  }
  return value;
}

/**
 * Computes the next Permanent Number from the atomic counter and the highest
 * number already stored. A client hint can never push a user ahead of the
 * server sequence, so spoofed values are safely ignored.
 */
export function nextPermanentNumber(input: {
  counterValue: number;
  highestExisting: number;
  hint?: number | null;
}): number {
  const counter = Number.isSafeInteger(input.counterValue) && input.counterValue > 0 ? input.counterValue : 0;
  const highest = Number.isSafeInteger(input.highestExisting) && input.highestExisting > 0 ? input.highestExisting : 0;
  const baseline = Math.max(counter, highest);
  const hint = sanitizePermanentNumberHint(input.hint);
  const safeHint = hint !== null && hint <= baseline ? hint : 0;
  return Math.max(baseline, safeHint) + 1;
}

function shuffle<T>(items: T[]): T[] {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const swap = randomInt(0, index + 1);
    const current = items[index] as T;
    items[index] = items[swap] as T;
    items[swap] = current;
  }
  return items;
}

/**
 * Builds a shuffled list of free Search Numbers. 3-digit slots (`001`–`999`)
 * are preferred; when every active 3-digit slot is busy the pool safely widens
 * to 4 digits so sign-up never fails because of number exhaustion.
 */
export function buildSearchNumberCandidates(activeValues: Iterable<string>): string[] {
  const active = new Set(activeValues);
  const threeDigit: string[] = [];
  for (let value = 1; value <= 999; value += 1) {
    const candidate = String(value).padStart(3, "0");
    if (!active.has(candidate)) threeDigit.push(candidate);
  }
  if (threeDigit.length > 0) return shuffle(threeDigit);

  const fourDigit: string[] = [];
  for (let value = 1000; value <= 9999; value += 1) {
    const candidate = String(value);
    if (!active.has(candidate)) fourDigit.push(candidate);
  }
  return shuffle(fourDigit);
}

/** Prisma-backed production store. */
export class PrismaNumberStore implements NumberStore {
  constructor(private readonly db: PrismaClient = prisma) {}

  async getUser(id: string): Promise<UserNumberRecord | null> {
    return this.db.user.findUnique({ where: { id }, select: USER_NUMBER_SELECT });
  }

  async listActiveSearchNumbers(): Promise<string[]> {
    const rows = await this.db.user.findMany({
      where: { searchNumber: { not: null }, numberStatus: UserNumberStatus.PENDING_SN },
      select: { searchNumber: true }
    });
    return rows.flatMap((row) => (row.searchNumber ? [row.searchNumber] : []));
  }

  async claimSearchNumber(id: string, searchNumber: string, issuedAt: Date, expiresAt: Date): Promise<boolean> {
    try {
      const result = await this.db.user.updateMany({
        where: { id, numberStatus: UserNumberStatus.PENDING_SN, searchNumber: null },
        data: {
          searchNumber,
          searchNumberIssuedAt: issuedAt,
          searchNumberExpiresAt: expiresAt,
          numberStatus: UserNumberStatus.PENDING_SN
        }
      });
      return result.count === 1;
    } catch (error) {
      if (isUniqueConstraintError(error)) return false;
      throw error;
    }
  }

  /**
   * Atomically allocates the next PN and promotes the user. The counter row is
   * the serialization point: `UPDATE ... RETURNING` holds its lock until commit,
   * and GREATEST() folds in the highest committed PN as a belt-and-braces guard.
   */
  async allocatePermanentNumber(id: string, hint: number | null): Promise<number> {
    void hint; // Client hints are validated but never allowed to choose a PN.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        return await this.db.$transaction(async (transaction) => {
          const locked = await transaction.$queryRaw<Array<{ permanentNumber: number | null; numberStatus: UserNumberStatus }>>`
            SELECT "permanentNumber", "numberStatus"
            FROM "User"
            WHERE "id" = ${id}
            FOR UPDATE
          `;
          const row = locked[0];
          if (!row) throw new Error("User not found while allocating a permanent number");
          if (row.numberStatus === UserNumberStatus.PERMANENT_PN && row.permanentNumber !== null) {
            return row.permanentNumber;
          }

          await transaction.$executeRaw`
            INSERT INTO "SystemCounter" ("key", "value")
            VALUES (${PN_COUNTER_KEY}, 0)
            ON CONFLICT ("key") DO NOTHING
          `;
          const bumped = await transaction.$queryRaw<Array<{ value: number }>>`
            UPDATE "SystemCounter"
            SET "value" = GREATEST("value", COALESCE((SELECT MAX("permanentNumber") FROM "User"), 0)) + 1
            WHERE "key" = ${PN_COUNTER_KEY}
            RETURNING "value"
          `;
          const next = bumped[0]?.value;
          if (typeof next !== "number" || !Number.isSafeInteger(next) || next < 1) {
            throw new Error("Permanent number allocation failed");
          }

          await transaction.user.update({
            where: { id },
            data: {
              permanentNumber: next,
              searchNumber: null,
              searchNumberIssuedAt: null,
              searchNumberExpiresAt: null,
              numberStatus: UserNumberStatus.PERMANENT_PN
            }
          });
          return next;
        });
      } catch (error) {
        if (isRetryableTransactionError(error) && attempt < 5) continue;
        throw error;
      }
    }
    throw new Error("Permanent number allocation failed after retries");
  }

  async touchLastSeen(id: string, now: Date): Promise<void> {
    await this.db.user.updateMany({ where: { id, deletedAt: null }, data: { lastSeenAt: now } });
  }
}

export const prismaNumberStore = new PrismaNumberStore();

/**
 * Ensures a PENDING_SN account has a collision-free temporary Search Number.
 * Unique conflicts are retried against a fresh view of active numbers.
 */
export async function ensureSearchNumber(
  userId: string,
  options: { now?: Date } = {},
  store: NumberStore = prismaNumberStore
): Promise<UserNumberRecord | null> {
  const now = options.now ?? new Date();
  const existing = await store.getUser(userId);
  if (!existing) return null;
  if (existing.numberStatus === UserNumberStatus.PERMANENT_PN || existing.searchNumber) return existing;

  const expiresAt = new Date(now.getTime() + SEARCH_NUMBER_TTL_MS);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidates = buildSearchNumberCandidates(await store.listActiveSearchNumbers());
    if (candidates.length === 0) return store.getUser(userId);
    for (const candidate of candidates.slice(0, 64)) {
      const claimed = await store.claimSearchNumber(userId, candidate, now, expiresAt);
      if (claimed) return store.getUser(userId);
      const current = await store.getUser(userId);
      if (!current) return null;
      if (current.numberStatus === UserNumberStatus.PERMANENT_PN || current.searchNumber) return current;
    }
  }
  return store.getUser(userId);
}

export interface ReconcileNumberOptions {
  now?: Date;
  /** Internal admin/recovery path; clients can never force early promotion. */
  force?: boolean;
  /** Optional device-reported PN hint. Validated but never used to choose a PN. */
  permanentNumberHint?: unknown;
}

/**
 * Promotes a user to PERMANENT_PN once the 24h SN window has elapsed (or when
 * an internal recovery path forces it). The store performs the atomic
 * counter/Counter update; this function only decides whether promotion applies.
 */
export async function reconcileUserNumber(
  userId: string,
  options: ReconcileNumberOptions = {},
  store: NumberStore = prismaNumberStore
): Promise<UserNumberRecord | null> {
  const now = options.now ?? new Date();
  const user = await store.getUser(userId);
  if (!user) return null;
  if (user.numberStatus === UserNumberStatus.PERMANENT_PN && user.permanentNumber !== null) return user;

  const expiresAt = user.searchNumberExpiresAt;
  const expired = expiresAt !== null && expiresAt.getTime() <= now.getTime();
  if (!options.force && !expired) return user;

  const permanentNumber = await store.allocatePermanentNumber(user.id, sanitizePermanentNumberHint(options.permanentNumberHint));
  const updated = await store.getUser(userId);
  if (updated) return updated;
  return {
    ...user,
    permanentNumber,
    searchNumber: null,
    searchNumberIssuedAt: null,
    searchNumberExpiresAt: null,
    numberStatus: UserNumberStatus.PERMANENT_PN
  };
}

export interface PrepareIdentityOptions extends ReconcileNumberOptions {
  touchLastSeen?: boolean;
}

/**
 * Lightweight reconciliation used by `/auth/me`, sign-in and `sync-identity`:
 * promotes expired SNs, issues missing SNs and records a last-seen timestamp.
 */
export async function prepareUserIdentity(
  userId: string,
  options: PrepareIdentityOptions = {},
  store: NumberStore = prismaNumberStore
): Promise<UserNumberRecord | null> {
  const now = options.now ?? new Date();
  let user = await reconcileUserNumber(userId, {
    now,
    ...(options.force === undefined ? {} : { force: options.force }),
    ...(options.permanentNumberHint === undefined ? {} : { permanentNumberHint: options.permanentNumberHint })
  }, store);
  if (!user) return null;

  if (user.numberStatus === UserNumberStatus.PENDING_SN && !user.searchNumber) {
    user = (await ensureSearchNumber(userId, { now }, store)) ?? user;
  }
  if (options.touchLastSeen !== false) {
    await store.touchLastSeen(userId, now);
  }
  return user;
}
