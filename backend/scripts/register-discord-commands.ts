import { resolve } from "node:path";
import dotenv from "dotenv";
import { DISCORD_COMMANDS } from "../src/discord.commands";

// Load the repository-root .env when run locally, without overriding inline env vars.
dotenv.config({ path: resolve(__dirname, "../../.env") });

const DISCORD_API_BASE = "https://discord.com/api/v10";

async function main(): Promise<void> {
  const appId = process.env.DISCORD_APP_ID?.trim();
  const botToken = process.env.DISCORD_BOT_TOKEN?.trim();

  if (!appId || !/^\d{17,20}$/.test(appId)) {
    throw new Error("DISCORD_APP_ID is required (numeric Discord application ID).");
  }
  if (!botToken) {
    throw new Error("DISCORD_BOT_TOKEN is required. Pass it as an environment variable; never commit it.");
  }

  const url = `${DISCORD_API_BASE}/applications/${appId}/commands`;
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bot ${botToken}`,
      "Content-Type": "application/json",
      "User-Agent": "VyzuBot (https://vyzu-web.onrender.com, 1.0)"
    },
    body: JSON.stringify(DISCORD_COMMANDS)
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Discord command registration failed with HTTP ${response.status}: ${text.slice(0, 500)}`);
  }

  let registered: unknown;
  try {
    registered = JSON.parse(text) as unknown;
  } catch {
    throw new Error("Discord returned a non-JSON response while registering commands.");
  }

  const names = Array.isArray(registered)
    ? registered
      .map((command) => (command && typeof command === "object" && "name" in command ? String(command.name) : ""))
      .filter(Boolean)
    : [];
  console.log(`Registered ${names.length || DISCORD_COMMANDS.length} Discord command(s): ${(names.length ? names : DISCORD_COMMANDS.map((command) => command.name)).join(", ")}`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Discord command registration failed.");
    process.exitCode = 1;
  });
}
