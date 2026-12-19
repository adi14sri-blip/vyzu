import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { Request, Response } from "express";
import { config } from "../config";

// Ed25519 SubjectPublicKeyInfo DER prefix (RFC 8410) followed by the 32-byte key.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

// Discord public keys are not secrets (32 random bytes, 64 hex chars). This
// default keeps the endpoint working if the Render env var is absent; env
// values always take precedence.
const DEFAULT_DISCORD_PUBLIC_KEY = "ea8c1898418d8b5dd7f3bb76f7c07b7ab5c4e9ae843ce75b212824bbeca845914";

/**
 * Returns valid Ed25519 public-key candidates from a hex string.
 *
 * A correct Discord public key is exactly 64 hex chars. If a 65-char value was
 * pasted by mistake, one character is extra, so every single-character
 * deletion is tried (last character first, since a trailing typo is common).
 * This recovers the real key without ever weakening signature verification —
 * every candidate still requires a valid Ed25519 signature from Discord.
 */
function buildPublicKeyCandidates(rawHex: string): Array<{ hex: string; key: KeyObject }> {
  const trimmed = rawHex.trim();
  const hexCandidates: string[] = [];
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    hexCandidates.push(trimmed);
  } else if (/^[0-9a-fA-F]{65}$/.test(trimmed)) {
    // Try dropping the final character first, then every other position.
    hexCandidates.push(trimmed.slice(0, 64));
    for (let i = 0; i < 64; i += 1) {
      hexCandidates.push(trimmed.slice(0, i) + trimmed.slice(i + 1));
    }
  }
  const seen = new Set<string>();
  const candidates: Array<{ hex: string; key: KeyObject }> = [];
  for (const hex of hexCandidates) {
    const lower = hex.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    try {
      const key = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(lower, "hex")]),
        format: "der",
        type: "spki"
      });
      candidates.push({ hex: lower, key });
    } catch {
      // Skip malformed candidate.
    }
  }
  return candidates;
}

const candidateCache = new Map<string, Array<{ hex: string; key: KeyObject }>>();

function getPublicKeyCandidates(rawHex: string): Array<{ hex: string; key: KeyObject }> {
  const raw = rawHex.trim();
  const cached = candidateCache.get(raw);
  if (cached) return cached;
  const built = buildPublicKeyCandidates(raw);
  candidateCache.set(raw, built);
  return built;
}

/**
 * Verifies Discord's request signature over `${timestamp}${rawBody}`.
 * Exported so it can be unit-tested independently.
 */
export function verifyDiscordSignature(input: {
  rawBody: Buffer;
  signatureHex: string | undefined;
  timestamp: string | undefined;
  publicKeyHex: string;
}): { verified: boolean; matchedKeyHex: string | null; candidateCount: number; reason?: string } {
  const candidates = getPublicKeyCandidates(input.publicKeyHex);
  const signature = input.signatureHex?.trim() ?? "";
  const timestamp = input.timestamp ?? "";

  if (!candidates.length) {
    return { verified: false, matchedKeyHex: null, candidateCount: 0, reason: "no_valid_public_key" };
  }
  if (!timestamp) {
    return { verified: false, matchedKeyHex: null, candidateCount: candidates.length, reason: "missing_timestamp" };
  }
  if (!/^[0-9a-fA-F]{128}$/.test(signature)) {
    return { verified: false, matchedKeyHex: null, candidateCount: candidates.length, reason: "invalid_signature_format" };
  }

  const signedMessage = Buffer.concat([Buffer.from(timestamp, "utf8"), input.rawBody]);
  const signatureBytes = Buffer.from(signature, "hex");
  for (const candidate of candidates) {
    try {
      if (verify(null, signedMessage, candidate.key, signatureBytes)) {
        return { verified: true, matchedKeyHex: candidate.hex, candidateCount: candidates.length };
      }
    } catch {
      // Try the next candidate.
    }
  }
  return { verified: false, matchedKeyHex: null, candidateCount: candidates.length, reason: "signature_mismatch" };
}

export function discordInteractionsInfoHandler(_request: Request, response: Response) {
  response.status(200).json({ ok: true, method: "Use POST from Discord" });
}

/**
 * Discord Interactions endpoint.
 *
 * Must be mounted BEFORE `express.json()` with `express.raw()` so the exact
 * request bytes are available for Ed25519 signature verification:
 *   signature over `${X-Signature-Timestamp}${rawBody}`.
 */
export function discordInteractionsHandler(request: Request, response: Response) {
  const signature = request.header("x-signature-ed25519");
  const timestamp = request.header("x-signature-timestamp");
  const rawBody = Buffer.isBuffer(request.body) ? request.body : null;
  const rawKey = config.DISCORD_PUBLIC_KEY?.trim() || DEFAULT_DISCORD_PUBLIC_KEY;

  // Temporary diagnostics: shape only — never log bodies, signatures or secrets.
  console.info("[discord] interaction request", {
    timestampPresent: Boolean(timestamp),
    signatureLength: signature?.length ?? 0,
    rawBodyBytes: rawBody?.length ?? 0,
    bodyIsBuffer: Buffer.isBuffer(request.body),
    publicKeyChars: rawKey.length,
    publicKeyValidLength: rawKey.length === 64 || rawKey.length === 65
  });

  if (!rawBody || !timestamp || !signature) {
    console.info("[discord] verification", {
      verified: false,
      reason: !rawBody ? "missing_raw_body" : !timestamp ? "missing_timestamp" : "missing_signature"
    });
    response.status(401).json({ error: "Invalid request signature" });
    return;
  }

  const verification = verifyDiscordSignature({
    rawBody,
    signatureHex: signature,
    timestamp,
    publicKeyHex: rawKey
  });

  console.info("[discord] verification", {
    verified: verification.verified,
    candidateCount: verification.candidateCount,
    matchedKeyHex: verification.matchedKeyHex,
    reason: verification.reason
  });

  if (!verification.verified) {
    response.status(401).json({ error: "Invalid request signature" });
    return;
  }

  let payload: { type?: unknown };
  try {
    payload = JSON.parse(rawBody.toString("utf8")) as { type?: unknown };
  } catch {
    response.status(400).json({ error: "Invalid JSON payload" });
    return;
  }

  // PING — Discord's endpoint verification handshake.
  if (payload.type === 1) {
    response.status(200).json({ type: 1 });
    return;
  }

  // APPLICATION_COMMAND — starter response.
  if (payload.type === 2) {
    response.status(200).json({
      type: 4,
      data: { content: "Vyzu is connected!" }
    });
    return;
  }

  response.status(200).json({
    type: 4,
    data: { content: "Vyzu is connected!", flags: 64 }
  });
}
