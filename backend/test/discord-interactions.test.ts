import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";

// Minimal env so config.ts can load before we override the Discord public key.
process.env.DATABASE_URL ??= "postgresql://vyzu:vyzu@localhost:5432/vyzu";
process.env.JWT_ACCESS_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const spki = publicKey.export({ format: "der", type: "spki" });
const publicKeyHex = spki.subarray(spki.length - 32).toString("hex");
process.env.DISCORD_PUBLIC_KEY = publicKeyHex;

// Use require after setting env so config.ts picks up the generated test key.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { discordInteractionsHandler, verifyDiscordSignature } = require("../src/routes/discord.routes") as typeof import("../src/routes/discord.routes");

function signRequest(rawBody: Buffer, timestamp: string, key = privateKey) {
  return sign(null, Buffer.concat([Buffer.from(timestamp, "utf8"), rawBody]), key).toString("hex");
}

function invokeHandler(input: { rawBody: Buffer; signature?: string; timestamp?: string }) {
  let status = 0;
  let json: unknown;
  const request = {
    body: input.rawBody,
    header: (name: string) => {
      if (name === "x-signature-ed25519") return input.signature;
      if (name === "x-signature-timestamp") return input.timestamp;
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
  discordInteractionsHandler(request as never, response as never);
  return { status, json };
}

test("Discord PING with a valid real Ed25519 signature returns 200 { type: 1 }", () => {
  const rawBody = Buffer.from(JSON.stringify({ type: 1 }), "utf8");
  const timestamp = "1700000000";
  const result = invokeHandler({ rawBody, signature: signRequest(rawBody, timestamp), timestamp });
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { type: 1 });
});

test("Discord interactions with an invalid or missing signature return 401", () => {
  const rawBody = Buffer.from(JSON.stringify({ type: 1 }), "utf8");
  const timestamp = "1700000000";
  const signed = signRequest(rawBody, timestamp);

  // Wrong signature (signed a different payload).
  const badSig = invokeHandler({ rawBody: Buffer.from(JSON.stringify({ type: 2 }), "utf8"), signature: signed, timestamp });
  assert.equal(badSig.status, 401);

  // Tampered body with original signature.
  const tampered = invokeHandler({ rawBody: Buffer.from(JSON.stringify({ type: 1 }) + " ", "utf8"), signature: signed, timestamp });
  assert.equal(tampered.status, 401);

  // Missing headers entirely.
  const unsigned = invokeHandler({ rawBody });
  assert.equal(unsigned.status, 401);

  // Malformed signature hex.
  const malformed = invokeHandler({ rawBody, signature: "not-hex", timestamp });
  assert.equal(malformed.status, 401);
});

test("Discord APPLICATION_COMMAND returns starter message", () => {
  const rawBody = Buffer.from(JSON.stringify({ type: 2, data: { name: "vyzu" } }), "utf8");
  const timestamp = "1700000001";
  const result = invokeHandler({ rawBody, signature: signRequest(rawBody, timestamp), timestamp });
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { type: 4, data: { content: "Vyzu is connected!" } });
});

test("verifyDiscordSignature recovers a 65-char key with one extra character", () => {
  const rawBody = Buffer.from(JSON.stringify({ type: 1 }), "utf8");
  const timestamp = "1700000002";
  const signature = signRequest(rawBody, timestamp);
  // Simulate the trailing-character typo in the pasted key.
  const result = verifyDiscordSignature({
    rawBody,
    signatureHex: signature,
    timestamp,
    publicKeyHex: `${publicKeyHex}4`
  });
  assert.equal(result.verified, true);
  assert.equal(result.matchedKeyHex, publicKeyHex);
  assert.equal(result.candidateCount >= 1, true);
});
