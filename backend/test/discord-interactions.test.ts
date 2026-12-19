import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";

// Minimal env so config.ts can load; the Discord key is generated for the test.
process.env.DATABASE_URL ??= "postgresql://vyzu:vyzu@localhost:5432/vyzu";
process.env.JWT_ACCESS_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const spki = publicKey.export({ format: "der", type: "spki" });
const publicKeyHex = spki.subarray(spki.length - 32).toString("hex");
process.env.DISCORD_PUBLIC_KEY = publicKeyHex;

// Use require after setting env so config.ts picks up the generated test key.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createDiscordInteractionsHandler, verifyDiscordSignature } = require("../src/routes/discord.routes") as typeof import("../src/routes/discord.routes");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DISCORD_COMMANDS } = require("../src/discord.commands") as typeof import("../src/discord.commands");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildLatestPostsResponse } = require("../src/discord.service") as typeof import("../src/discord.service");

type Handler = ReturnType<typeof createDiscordInteractionsHandler>;

function signRequest(rawBody: Buffer, timestamp: string, key = privateKey): string {
  return sign(null, Buffer.concat([Buffer.from(timestamp, "utf8"), rawBody]), key).toString("hex");
}

async function invoke(
  handler: Handler,
  input: {
    payload?: unknown;
    rawBody?: Buffer;
    timestamp?: string;
    signature?: string;
    sign?: boolean;
    signingKey?: typeof privateKey;
    signedBody?: Buffer;
  }
) {
  const rawBody = input.rawBody ?? Buffer.from(JSON.stringify(input.payload ?? { type: 1 }), "utf8");
  const timestamp = input.timestamp ?? "1700000000";
  let signature = input.signature;
  if (input.sign !== false && signature === undefined) {
    signature = signRequest(input.signedBody ?? rawBody, timestamp, input.signingKey ?? privateKey);
  }

  let status = 0;
  let json: unknown;
  const request = {
    body: rawBody,
    header: (name: string) => {
      if (name === "x-signature-ed25519") return signature;
      if (name === "x-signature-timestamp") return timestamp;
      return undefined;
    }
  };
  const response = {
    status(code: number) {
      status = code;
      return this;
    },
    json(body: unknown) {
      json = body;
      return this;
    }
  };
  await handler(request as never, response as never);
  return { status, json };
}

function commandPayload(
  name: string,
  options: Array<{ name: string; type: number; value: string }> = [],
  user: { id: string; username: string; global_name?: string } | null = {
    id: "123456789012345678",
    username: "alice",
    global_name: "Alice"
  }
) {
  return {
    type: 2,
    data: { name, options },
    ...(user ? { member: { user } } : {})
  };
}

test("Discord PING with a valid real Ed25519 signature returns 200 { type: 1 }", async () => {
  const result = await invoke(createDiscordInteractionsHandler(), { payload: { type: 1 } });
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { type: 1 });
});

test("Discord interactions with an invalid, tampered, or missing signature return 401", async () => {
  const payload = commandPayload("vyzu-share", [{ name: "text", type: 3, value: "hello" }], null);
  const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
  const timestamp = "1700000001";
  const validSignature = signRequest(rawBody, timestamp);
  let shareCalled = false;
  const handler = createDiscordInteractionsHandler({
    sharePost: async () => {
      shareCalled = true;
      return { ok: true, postId: "post_1", username: "discord_alice" };
    }
  });

  // Wrong signature (signed a different payload).
  const wrongPayload = Buffer.from(JSON.stringify({ type: 2, data: { name: "vyzu-status" } }), "utf8");
  const wrongSignature = await invoke(handler, {
    rawBody: wrongPayload,
    signature: validSignature,
    timestamp
  });
  assert.equal(wrongSignature.status, 401);

  // Tampered body with the original signature.
  const tampered = await invoke(handler, {
    rawBody: Buffer.concat([rawBody, Buffer.from(" ", "utf8")]),
    signature: validSignature,
    timestamp
  });
  assert.equal(tampered.status, 401);

  // Missing signature headers entirely.
  const unsigned = await invoke(handler, { rawBody, sign: false, timestamp });
  assert.equal(unsigned.status, 401);

  // Malformed signature hex.
  const malformed = await invoke(handler, { rawBody, signature: "not-hex", timestamp });
  assert.equal(malformed.status, 401);

  // Missing raw body.
  const noBody = await invoke(handler, { rawBody, sign: false, timestamp });
  assert.equal(noBody.status, 401);

  // Signed by a different Ed25519 keypair.
  const other = generateKeyPairSync("ed25519");
  const wrongKey = await invoke(handler, { rawBody, timestamp, signingKey: other.privateKey });
  assert.equal(wrongKey.status, 401);

  assert.equal(shareCalled, false);
});

test("signature verification requires an exact 64-character public key", () => {
  const rawBody = Buffer.from(JSON.stringify({ type: 1 }), "utf8");
  const timestamp = "1700000000";
  const signature = signRequest(rawBody, timestamp);

  assert.deepEqual(
    verifyDiscordSignature({ rawBody, signatureHex: signature, timestamp, publicKeyHex }),
    { verified: true }
  );

  // The old temporary 65-character key recovery is gone: extra characters fail closed.
  const tooLong = verifyDiscordSignature({
    rawBody,
    signatureHex: signature,
    timestamp,
    publicKeyHex: `${publicKeyHex}4`
  });
  assert.equal(tooLong.verified, false);
  assert.equal(tooLong.reason, "invalid_public_key");

  const missingKey = verifyDiscordSignature({
    rawBody,
    signatureHex: signature,
    timestamp,
    publicKeyHex: undefined
  });
  assert.equal(missingKey.verified, false);
  assert.equal(missingKey.reason, "invalid_public_key");
});

test("/vyzu-status returns API health, uptime, and the Vyzu web link", async () => {
  const handler = createDiscordInteractionsHandler({
    now: () => new Date("2026-12-19T00:00:00.000Z"),
    uptimeSeconds: () => 93_784
  });
  const result = await invoke(handler, { payload: commandPayload("vyzu-status") });
  assert.equal(result.status, 200);
  const body = result.json as {
    type: number;
    data: { embeds: Array<{ title: string; fields: Array<{ name: string; value: string }> }> };
  };
  assert.equal(body.type, 4);
  assert.equal(body.data.embeds[0]?.title, "Vyzu API is online");
  const fields = Object.fromEntries((body.data.embeds[0]?.fields ?? []).map((field) => [field.name, field.value]));
  assert.equal(fields["API status"], "ok");
  assert.equal(fields["Uptime"], "1d 2h 3m 4s");
  assert.match(fields["Open Vyzu"] ?? "", /https:\/\/vyzu-web\.onrender\.com/);
});

test("/vyzu-latest returns at most 3 public posts in an embed", async () => {
  const now = new Date("2026-12-19T12:00:00.000Z");
  const posts = [1, 2, 3, 4].map((index) => ({
    id: `post_${index}`,
    kind: "TEXT",
    caption: `Post number ${index}`,
    publishedAt: now,
    author: { username: `creator_${index}`, displayName: `Creator ${index}` },
    metrics: { reactions: index, comments: index * 2 }
  }));
  const handler = createDiscordInteractionsHandler({
    now: () => now,
    getLatestPosts: async () => posts
  });
  const result = await invoke(handler, { payload: commandPayload("vyzu-latest") });
  assert.equal(result.status, 200);
  const body = result.json as {
    type: number;
    data: { embeds: Array<{ title: string; url: string; fields: Array<{ name: string; value: string }> }> };
  };
  assert.equal(body.type, 4);
  const embed = body.data.embeds[0];
  assert.equal(embed?.title, "Latest on Vyzu");
  assert.equal(embed?.url, "https://vyzu-web.onrender.com");
  assert.equal(embed?.fields.length, 3);
  assert.equal(embed?.fields[0]?.name, "1. @creator_1");
  assert.match(embed?.fields[0]?.value ?? "", /Post number 1/);
  assert.match(embed?.fields[0]?.value ?? "", /1 reactions · 2 comments/);
  assert.equal(embed?.fields[2]?.name, "3. @creator_3");
});

test("/vyzu-latest handles an empty database gracefully", async () => {
  const handler = createDiscordInteractionsHandler({ getLatestPosts: async () => [] });
  const result = await invoke(handler, { payload: commandPayload("vyzu-latest") });
  assert.equal(result.status, 200);
  const body = result.json as { type: number; data: { content: string } };
  assert.equal(body.type, 4);
  assert.match(body.data.content, /No public posts on Vyzu yet/);
  assert.match(body.data.content, /https:\/\/vyzu-web\.onrender\.com/);

  const emptyEmbed = buildLatestPostsResponse([], new Date("2026-12-19T00:00:00.000Z"));
  assert.equal(emptyEmbed.type, 4);
  assert.match(emptyEmbed.data?.content ?? "", /No public posts on Vyzu yet/);
});

test("/vyzu-share validates the message and creates a post attributed to the Discord handle", async () => {
  let captured: unknown;
  const handler = createDiscordInteractionsHandler({
    sharePost: async (input) => {
      captured = input;
      return { ok: true, postId: "post_shared", username: "discord_alice" };
    }
  });

  const valid = await invoke(handler, {
    payload: commandPayload("vyzu-share", [
      { name: "text", type: 3, value: "  Hello from the Vyzu HQ Discord!  " }
    ])
  });
  assert.equal(valid.status, 200);
  assert.deepEqual(captured, {
    discordUserId: "123456789012345678",
    discordUsername: "alice",
    displayName: "Alice",
    text: "Hello from the Vyzu HQ Discord!"
  });
  const validBody = valid.json as { type: number; data: { content: string } };
  assert.equal(validBody.type, 4);
  assert.match(validBody.data.content, /@discord_alice/);
  assert.match(validBody.data.content, /https:\/\/vyzu-web\.onrender\.com/);

  captured = undefined;
  for (const value of ["", "   ", "x".repeat(281)]) {
    const invalid = await invoke(handler, {
      payload: commandPayload("vyzu-share", [{ name: "text", type: 3, value }])
    });
    const body = invalid.json as { type: number; data: { content: string; flags?: number } };
    assert.equal(invalid.status, 200);
    assert.equal(body.data.flags, 64);
    assert.match(body.data.content, /between 1 and 280 characters/);
  }

  const missingOption = await invoke(handler, { payload: commandPayload("vyzu-share", []) });
  assert.equal((missingOption.json as { data: { flags?: number } }).data.flags, 64);
  assert.equal(captured, undefined);

  // A 280-character message is accepted at the boundary.
  captured = undefined;
  const boundary = await invoke(handler, {
    payload: commandPayload("vyzu-share", [{ name: "text", type: 3, value: "a".repeat(280) }])
  });
  assert.equal(boundary.status, 200);
  assert.equal((captured as { text: string }).text.length, 280);
});

test("/vyzu-share reports rate limiting and missing Discord identity cleanly", async () => {
  const limited = createDiscordInteractionsHandler({
    sharePost: async () => ({ ok: false, reason: "rate_limited", retryAfterSeconds: 120 })
  });
  const limitedResult = await invoke(limited, {
    payload: commandPayload("vyzu-share", [{ name: "text", type: 3, value: "hello" }])
  });
  assert.equal(limitedResult.status, 200);
  const limitedBody = limitedResult.json as { type: number; data: { content: string; flags?: number } };
  assert.equal(limitedBody.data.flags, 64);
  assert.match(limitedBody.data.content, /sharing too quickly/);
  assert.match(limitedBody.data.content, /2 minutes/);

  let called = false;
  const handler = createDiscordInteractionsHandler({
    sharePost: async () => {
      called = true;
      return { ok: true, postId: "post_1", username: "discord_alice" };
    }
  });
  const noUser = await invoke(handler, {
    payload: commandPayload("vyzu-share", [{ name: "text", type: 3, value: "hello" }], null)
  });
  assert.equal(noUser.status, 200);
  const noUserBody = noUser.json as { data: { content: string; flags?: number } };
  assert.equal(noUserBody.data.flags, 64);
  assert.match(noUserBody.data.content, /Could not identify your Discord account/);
  assert.equal(called, false);
});

test("unknown commands receive an ephemeral response", async () => {
  const handler = createDiscordInteractionsHandler();
  const result = await invoke(handler, { payload: commandPayload("vyzu-unknown") });
  assert.equal(result.status, 200);
  const body = result.json as { type: number; data: { content: string; flags?: number } };
  assert.equal(body.type, 4);
  assert.equal(body.data.flags, 64);
  assert.match(body.data.content, /Unknown Vyzu command/);
});

test("Discord command definitions cover all three Vyzu slash commands with a bounded text option", () => {
  assert.deepEqual(DISCORD_COMMANDS.map((command) => command.name), ["vyzu-status", "vyzu-latest", "vyzu-share"]);
  const share = DISCORD_COMMANDS.find((command) => command.name === "vyzu-share");
  const textOption = share?.options?.find((option) => option.name === "text");
  assert.equal(textOption?.type, 3);
  assert.equal(textOption?.required, true);
  assert.equal(textOption?.min_length, 1);
  assert.equal(textOption?.max_length, 280);
});
