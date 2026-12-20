import type { AgeTier } from "@prisma/client";
import { z } from "zod";

/**
 * Age verification is intentionally coarse and privacy-minimal: clients only
 * submit a birth year and the server derives the age group. Full dates of
 * birth, IDs, and client-supplied tiers are never trusted or stored.
 */
export const AGE_TIER_UNVERIFIED: AgeTier = "UNVERIFIED";
export const AGE_TIER_UNDER_13: AgeTier = "UNDER_13";
export const AGE_TIER_TEEN: AgeTier = "TEEN_13_17";
export const AGE_TIER_ADULT: AgeTier = "ADULT_18_PLUS";

/**
 * Once a user is placed in a restricted group (under 13 or 13–17), changing
 * that answer is locked for a cooldown so repeated submissions can't be used
 * to bounce out of the safer filter tier.
 */
export const AGE_TIER_CHANGE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export function currentYearFor(now: Date = new Date()): number {
  return now.getUTCFullYear();
}

export function createVerifyAgeSchema(now: Date = new Date()) {
  // Unknown keys (e.g. client-supplied ageTier/adult flags) are stripped by zod.
  return z.object({
    birthYear: z.number().int().min(1900).max(currentYearFor(now))
  });
}

export function parseVerifyAgeInput(input: unknown, now: Date = new Date()): { birthYear: number; ageTier: AgeTier } {
  const { birthYear } = createVerifyAgeSchema(now).parse(input);
  return { birthYear, ageTier: computeAgeTier(birthYear, now) };
}

/**
 * With only a birth year available, age is computed from the year difference
 * (the earliest possible birthday in that year). This is deliberately strict:
 * someone who turns 13 later this year is still treated as 12 until then.
 */
export function computeAgeTier(birthYear: number, now: Date = new Date()): AgeTier {
  const age = currentYearFor(now) - birthYear;
  if (age < 13) return AGE_TIER_UNDER_13;
  if (age < 18) return AGE_TIER_TEEN;
  return AGE_TIER_ADULT;
}

export type AgeVerificationDecision =
  | { allowed: true; ageTier: AgeTier; changed: boolean }
  | { allowed: false; reason: "AGE_TIER_LOCKED"; retryAt: string };

export function decideAgeVerification(input: {
  currentTier: AgeTier;
  ageVerifiedAt: Date | null;
  birthYear: number;
  now?: Date;
}): AgeVerificationDecision {
  const now = input.now ?? new Date();
  const ageTier = computeAgeTier(input.birthYear, now);
  // Re-submitting an answer in the same tier is harmless and does not refresh
  // the verification timestamp.
  if (ageTier === input.currentTier) return { allowed: true, ageTier, changed: false };

  const restricted = input.currentTier === AGE_TIER_UNDER_13 || input.currentTier === AGE_TIER_TEEN;
  if (restricted && input.ageVerifiedAt) {
    const unlockAt = input.ageVerifiedAt.getTime() + AGE_TIER_CHANGE_COOLDOWN_MS;
    if (now.getTime() < unlockAt) {
      return {
        allowed: false,
        reason: "AGE_TIER_LOCKED",
        retryAt: new Date(unlockAt).toISOString()
      };
    }
  }
  return { allowed: true, ageTier, changed: true };
}
