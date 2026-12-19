import assert from "node:assert/strict";
import test from "node:test";

// Force the OAuth credentials to look unconfigured even if the shell has them.
process.env.DATABASE_URL ??= "postgresql://vyzu:vyzu@localhost:5432/vyzu";
process.env.JWT_ACCESS_SECRET ??= "test-secret-that-is-at-least-32-characters-long";
process.env.DISCORD_APP_ID = "1583648915208554679";
process.env.DISCORD_CLIENT_SECRET = "";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { discordAuthCallbackHandler, discordAuthStartHandler } = require("../src/routes/discord-auth.routes") as typeof import("../src/routes/discord-auth.routes");

function fakeResponse() {
  let status = 0;
  let json: unknown;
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
  return { response, result: () => ({ status, json }) };
}

test("Discord OAuth routes return 503 cleanly when DISCORD_CLIENT_SECRET is not configured", async () => {
  const start = fakeResponse();
  await discordAuthStartHandler({ header: () => undefined } as never, start.response as never);
  assert.equal(start.result().status, 503);
  assert.deepEqual(start.result().json, { error: "Discord sign-in is not configured" });

  const callback = fakeResponse();
  await discordAuthCallbackHandler({ header: () => undefined } as never, callback.response as never);
  assert.equal(callback.result().status, 503);
  assert.deepEqual(callback.result().json, { error: "Discord sign-in is not configured" });
});
