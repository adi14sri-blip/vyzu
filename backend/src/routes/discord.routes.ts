import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { Request, Response } from "express";
import { config } from "../config";

// Ed25519 SubjectPublicKeyInfo DER prefix (RFC 8410) followed by the 32-byte key.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

// Discord public keys are not secrets. These defaults keep the endpoint working
// if the Render env vars are not present yet; env vars always take precedence.
const DEFAULT_DISCORD_PUBLIC_KEY = "ea8c1898418d8b5dd7f3bb76f7c07b7ab5c4e9ae843ce75b212824bbeca845914";

function parseDiscordPublicKey(hex: string | undefined): KeyObject | null {
  const candidate = hex?.trim() || DEFAULT_DISCORD_PUBLIC_KEY;
  if (!/^[0-9a-fA-F]{64}$/.test(candidate)) return null;
  try {
    return createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(candidate, "hex")]),
      format: "der",
      type: "spki"
    });
  } catch {
    return null;
  }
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
  const publicKey = parseDiscordPublicKey(config.DISCORD_PUBLIC_KEY);

  if (
    !publicKey ||
    !signature ||
    !timestamp ||
    !rawBody ||
    !/^[0-9a-fA-F]{128}$/.test(signature)
  ) {
    response.status(401).json({ error: "Invalid request signature" });
    return;
  }

  let verified = false;
  try {
    verified = verify(
      null,
      Buffer.concat([Buffer.from(timestamp, "utf8"), rawBody]),
      publicKey,
      Buffer.from(signature, "hex")
    );
  } catch {
    verified = false;
  }
  if (!verified) {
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
