import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { Request, Response } from "express";
import { config } from "../config";
import {
  VYZU_WEB_URL,
  buildLatestPostsResponse,
  buildStatusResponse,
  ephemeralMessage,
  getLatestPublicPosts,
  shareDiscordPost,
  type DiscordInteractionResponse,
  type DiscordLatestPost,
  type DiscordShareInput,
  type DiscordShareResult
} from "../discord.service";

// Ed25519 SubjectPublicKeyInfo DER prefix (RFC 8410) followed by the 32-byte key.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

interface DiscordInteractionOption {
  name?: string;
  type?: number;
  value?: unknown;
}

interface DiscordInteractionData {
  name?: string;
  options?: DiscordInteractionOption[];
}

interface DiscordInteractionUser {
  id?: string;
  username?: string;
  global_name?: string | null;
}

interface DiscordInteractionPayload {
  type?: number;
  data?: DiscordInteractionData;
  member?: { user?: DiscordInteractionUser };
  user?: DiscordInteractionUser;
}

export interface DiscordCommandDeps {
  now: () => Date;
  uptimeSeconds: () => number;
  getLatestPosts: () => Promise<DiscordLatestPost[]>;
  sharePost: (input: DiscordShareInput) => Promise<DiscordShareResult>;
}

const defaultDeps: DiscordCommandDeps = {
  now: () => new Date(),
  uptimeSeconds: () => process.uptime(),
  getLatestPosts: () => getLatestPublicPosts(3),
  sharePost: shareDiscordPost
};

/**
 * Verifies Discord's Ed25519 request signature over `${timestamp}${rawBody}`.
 *
 * `DISCORD_PUBLIC_KEY` must be exactly 64 hex characters (a 32-byte Ed25519
 * public key). Anything else fails closed with no fallback.
 */
export function verifyDiscordSignature(input: {
  rawBody: Buffer;
  signatureHex: string | undefined;
  timestamp: string | undefined;
  publicKeyHex: string | undefined;
}): { verified: boolean; reason?: string } {
  const publicKeyHex = input.publicKeyHex?.trim() ?? "";
  if (!/^[0-9a-fA-F]{64}$/.test(publicKeyHex)) {
    return { verified: false, reason: "invalid_public_key" };
  }

  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]),
      format: "der",
      type: "spki"
    });
  } catch {
    return { verified: false, reason: "invalid_public_key" };
  }

  const timestamp = input.timestamp ?? "";
  if (!timestamp) {
    return { verified: false, reason: "missing_timestamp" };
  }

  const signature = input.signatureHex?.trim() ?? "";
  if (!/^[0-9a-fA-F]{128}$/.test(signature)) {
    return { verified: false, reason: "invalid_signature_format" };
  }

  try {
    const verified = verify(
      null,
      Buffer.concat([Buffer.from(timestamp, "utf8"), input.rawBody]),
      publicKey,
      Buffer.from(signature, "hex")
    );
    return verified ? { verified: true } : { verified: false, reason: "signature_mismatch" };
  } catch {
    return { verified: false, reason: "verification_error" };
  }
}

export function discordInteractionsInfoHandler(_request: Request, response: Response) {
  response.status(200).json({ ok: true, method: "Use POST from Discord" });
}

function formatRetry(seconds: number): string {
  const rounded = Math.max(1, Math.ceil(seconds));
  if (rounded < 60) return `${rounded} second${rounded === 1 ? "" : "s"}`;
  const minutes = Math.ceil(rounded / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

async function executeShareCommand(
  payload: DiscordInteractionPayload,
  deps: DiscordCommandDeps
): Promise<DiscordInteractionResponse> {
  const options = Array.isArray(payload.data?.options) ? payload.data.options : [];
  const textOption = options.find((option) => option?.name === "text");
  const text = typeof textOption?.value === "string" ? textOption.value.trim() : "";
  if (text.length === 0 || text.length > 280) {
    return ephemeralMessage("Please share a message between 1 and 280 characters.");
  }

  const discordUser = payload.member?.user ?? payload.user;
  if (!discordUser?.id || !/^\d{5,32}$/.test(discordUser.id)) {
    return ephemeralMessage("Could not identify your Discord account. Please try again.");
  }

  const discordUsername = typeof discordUser.username === "string" ? discordUser.username : "";
  const displayName =
    (typeof discordUser.global_name === "string" && discordUser.global_name.trim()) ||
    discordUsername ||
    "Discord User";

  const result = await deps.sharePost({
    discordUserId: discordUser.id,
    discordUsername,
    displayName,
    text
  });

  if (!result.ok) {
    return ephemeralMessage(`You're sharing too quickly. Try again in ${formatRetry(result.retryAfterSeconds)}.`);
  }

  return {
    type: 4,
    data: {
      content: `Shared to Vyzu as @${result.username} — ${VYZU_WEB_URL}`,
      allowed_mentions: { parse: [] }
    }
  };
}

async function executeDiscordCommand(
  payload: DiscordInteractionPayload,
  deps: DiscordCommandDeps
): Promise<DiscordInteractionResponse> {
  const commandName = payload.data?.name?.trim();

  switch (commandName) {
    case "vyzu-status":
      return buildStatusResponse({ now: deps.now(), uptimeSeconds: deps.uptimeSeconds() });
    case "vyzu-latest":
      return buildLatestPostsResponse(await deps.getLatestPosts(), deps.now());
    case "vyzu-share":
      return executeShareCommand(payload, deps);
    default:
      return ephemeralMessage("Unknown Vyzu command.");
  }
}

/**
 * Creates the Discord Interactions endpoint handler.
 *
 * In main.ts this is mounted BEFORE `express.json()` with `express.raw()` so
 * the exact request bytes are available for Ed25519 signature verification.
 */
export function createDiscordInteractionsHandler(overrides: Partial<DiscordCommandDeps> = {}) {
  const deps: DiscordCommandDeps = {
    now: overrides.now ?? defaultDeps.now,
    uptimeSeconds: overrides.uptimeSeconds ?? defaultDeps.uptimeSeconds,
    getLatestPosts: overrides.getLatestPosts ?? defaultDeps.getLatestPosts,
    sharePost: overrides.sharePost ?? defaultDeps.sharePost
  };

  return async function handleDiscordInteraction(request: Request, response: Response): Promise<void> {
    const signature = request.header("x-signature-ed25519");
    const timestamp = request.header("x-signature-timestamp");
    const rawBody = Buffer.isBuffer(request.body) ? request.body : null;

    if (!rawBody) {
      response.status(401).json({ error: "Invalid request signature" });
      return;
    }

    const verification = verifyDiscordSignature({
      rawBody,
      signatureHex: signature,
      timestamp,
      publicKeyHex: config.DISCORD_PUBLIC_KEY
    });
    if (!verification.verified) {
      if (verification.reason === "invalid_public_key") {
        console.error("[discord] DISCORD_PUBLIC_KEY is missing or not a 64-character hex Ed25519 public key");
      }
      response.status(401).json({ error: "Invalid request signature" });
      return;
    }

    let payload: DiscordInteractionPayload;
    try {
      const parsed: unknown = JSON.parse(rawBody.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Interaction payload must be a JSON object");
      }
      payload = parsed as DiscordInteractionPayload;
    } catch {
      response.status(400).json({ error: "Invalid JSON payload" });
      return;
    }

    // PING — Discord's endpoint verification handshake.
    if (payload.type === 1) {
      response.status(200).json({ type: 1 });
      return;
    }

    // APPLICATION_COMMAND — slash commands.
    if (payload.type === 2) {
      let reply: DiscordInteractionResponse;
      try {
        reply = await executeDiscordCommand(payload, deps);
      } catch (error) {
        const commandName = typeof payload.data?.name === "string" ? payload.data.name : "unknown";
        console.error(
          `[discord] command "${commandName}" failed:`,
          error instanceof Error ? error.message : "unknown error"
        );
        reply = ephemeralMessage("Vyzu couldn't complete that command right now. Please try again shortly.");
      }
      response.status(200).json(reply);
      return;
    }

    response.status(200).json(ephemeralMessage("Unsupported interaction type."));
  };
}

export const discordInteractionsHandler = createDiscordInteractionsHandler();
