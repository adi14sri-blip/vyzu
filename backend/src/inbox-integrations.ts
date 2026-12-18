import { config } from "./config";
import { prisma } from "./db";
import { resolveInboxOwner } from "./inbox.service";
import {
  resetRocketChatRuntime,
  rocketChatConfigured,
  rocketChatStatus,
  syncRocketChat,
  verifyRocketChatConnection
} from "./rocketchat.service";
import {
  resetSignalRuntime,
  signalConfigured,
  signalStatus,
  startSignalIngest,
  stopSignalIngest,
  syncSignalNow,
  verifySignalConnection
} from "./signal.service";

let syncTimer: ReturnType<typeof setInterval> | null = null;
let started = false;

function startRocketChatPolling() {
  if (syncTimer || !rocketChatConfigured()) return;
  void syncRocketChat({ force: true }).catch((error: unknown) => {
    console.error("Initial Rocket.Chat sync failed:", error instanceof Error ? error.message : error);
  });
  syncTimer = setInterval(() => {
    void syncRocketChat().catch((error: unknown) => {
      console.error("Rocket.Chat sync tick failed:", error instanceof Error ? error.message : error);
    });
  }, config.ROCKETCHAT_SYNC_INTERVAL_MS);
  syncTimer.unref?.();
}

/** Starts the background Rocket.Chat polling and Signal receiver. Idempotent. */
export function ensureInboxIntegrationsRunning() {
  if (signalConfigured()) startSignalIngest();
  startRocketChatPolling();
}

/** Called once from the API entrypoint. Safe to call when nothing is configured. */
export function startInboxIntegrations() {
  if (started) return;
  started = true;
  ensureInboxIntegrationsRunning();
}

export function stopInboxIntegrations() {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = null;
  stopSignalIngest();
  started = false;
}

/** Resets connector runtime state (used when tests change env configuration at runtime). */
export function resetInboxIntegrations() {
  stopInboxIntegrations();
  resetRocketChatRuntime();
  resetSignalRuntime();
}

export async function getInboxIntegrationOverview(viewerId: string) {
  const owner = await resolveInboxOwner();
  const [rocketchat, signal, rocketChatMessages, signalMessages] = await Promise.all([
    Promise.resolve(rocketChatStatus()),
    Promise.resolve(signalStatus()),
    prisma.message.count({ where: { id: { startsWith: "rcm_" } } }),
    prisma.message.count({ where: { id: { startsWith: "sigm_" } } })
  ]);
  return {
    owner: owner ? { id: owner.id, username: owner.username } : null,
    viewerIsOwner: Boolean(owner && owner.id === viewerId),
    rocketchat: { ...rocketchat, messages: rocketChatMessages },
    signal: { ...signal, messages: signalMessages }
  };
}

export type InboxIntegrationOverview = Awaited<ReturnType<typeof getInboxIntegrationOverview>>;

export async function syncAllInboxIntegrations(viewerId: string) {
  ensureInboxIntegrationsRunning();
  const [rocketchatResult, signalResult] = await Promise.allSettled([
    rocketChatConfigured() ? syncRocketChat({ force: true }) : Promise.resolve(null),
    signalConfigured() ? syncSignalNow() : Promise.resolve(null)
  ]);
  const overview = await getInboxIntegrationOverview(viewerId);
  return {
    overview,
    rocketchat: !rocketChatConfigured()
      ? null
      : rocketchatResult.status === "fulfilled"
        ? rocketchatResult.value
        : { ok: false, error: rocketchatResult.reason instanceof Error ? rocketchatResult.reason.message : "Rocket.Chat sync failed" },
    signal: !signalConfigured()
      ? null
      : signalResult.status === "fulfilled"
        ? { ok: true }
        : { ok: false, error: signalResult.reason instanceof Error ? signalResult.reason.message : "Signal sync failed" }
  };
}

/**
 * Actively verifies both connectors (Rocket.Chat auth + rooms; Signal /about +
 * registered accounts + groups) without sending any messages, and starts the
 * background loops for whichever connector passed.
 */
export async function verifyAllInboxIntegrations(viewerId: string) {
  const [rocketchat, signal] = await Promise.all([
    verifyRocketChatConnection(),
    verifySignalConnection()
  ]);
  if (rocketchat.ok || signal.ok) ensureInboxIntegrationsRunning();
  const overview = await getInboxIntegrationOverview(viewerId);
  return { overview, rocketchat, signal };
}
