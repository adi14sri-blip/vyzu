/**
 * Future optional origin-sync bridge.
 *
 * Vyzu never writes to a third-party service unless the user has explicitly
 * connected an authenticated account for that origin. Until those OAuth/App
 * password flows exist, every write stays native to Vyzu and this stub
 * reports `synced: false` with a truthful reason so no caller can claim an
 * external write happened.
 */
export type OriginProvider = "PEERTUBE" | "BLUESKY" | "OPEN_WEB";

export interface SyncToOriginInput {
  provider: OriginProvider;
  action: "like" | "unlike" | "bookmark" | "unbookmark" | "comment";
  externalId: string;
  /** Set when a future connected-account integration has linked an origin account. */
  connectedAccountId?: string | null;
  body?: string;
}

export interface SyncToOriginResult {
  synced: false;
  provider: OriginProvider;
  reason: "NOT_CONNECTED" | "NOT_IMPLEMENTED";
}

/**
 * Stub for future optional connected OAuth accounts (Bluesky/PeerTube/Mastodon).
 * Always returns `synced: false`; never performs a network write or pretends
 * an external action succeeded.
 */
export async function syncToOrigin(input: SyncToOriginInput): Promise<SyncToOriginResult> {
  if (!input.connectedAccountId) {
    return { synced: false, provider: input.provider, reason: "NOT_CONNECTED" };
  }
  return { synced: false, provider: input.provider, reason: "NOT_IMPLEMENTED" };
}
