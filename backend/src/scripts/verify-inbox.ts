import { config } from "../config";
import { prisma } from "../db";
import { verifyRocketChatConnection } from "../rocketchat.service";
import { verifySignalConnection } from "../signal.service";

/**
 * Verifies both Inbox connectors against the live services configured in the
 * root `.env`: Rocket.Chat auth + room list and Signal /about + accounts +
 * groups. Never sends messages. Exits non-zero unless both connectors pass.
 *
 * Usage: npm run inbox:verify
 */
async function main() {
  console.log("Vyzu Inbox integration check");
  console.log("Rocket.Chat URL:", config.ROCKETCHAT_URL ?? "(not set)");
  console.log("Signal API URL:", config.SIGNAL_API_URL ?? "(not set)");
  console.log("Signal number:", config.SIGNAL_NUMBER ? "set" : "(not set)");
  console.log("");

  const [rocketchat, signal] = await Promise.all([
    verifyRocketChatConnection(),
    verifySignalConnection()
  ]);

  if (rocketchat.ok) {
    console.log(`✓ Rocket.Chat connected at ${rocketchat.url}`);
    console.log(`  auth: ${rocketchat.authMethod === "token" ? "personal access token" : "username/password"}`);
    if (rocketchat.username) console.log(`  user: @${rocketchat.username} (${rocketchat.userId ?? "unknown id"})`);
    console.log(`  rooms visible: ${rocketchat.rooms ?? 0}`);
  } else {
    console.log("✗ Rocket.Chat not verified");
    console.log(`  ${rocketchat.error ?? "unknown error"}`);
  }
  console.log("");

  if (signal.ok) {
    console.log(`✓ Signal REST API connected at ${signal.url}`);
    console.log(`  number: ${signal.number ?? "unknown"} (registered)`);
    console.log(`  mode: ${signal.mode ?? "unknown"}`);
    console.log(`  accounts on API: ${signal.accounts.length}`);
    console.log(`  groups: ${signal.groups ?? "unknown"}`);
  } else {
    console.log("✗ Signal not verified");
    console.log(`  ${signal.error ?? "unknown error"}`);
  }

  if (!rocketchat.ok || !signal.ok) {
    console.log("\nSee docs/INBOX_SETUP.md for the step-by-step setup.");
    process.exitCode = 1;
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
