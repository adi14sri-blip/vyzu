import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import "./vault-native";
import {
  FEED_HYGIENE_STORAGE_KEYS,
  EMPTY_FEED_HYGIENE,
  sanitizeFeedHygiene,
  type FeedHygieneState
} from "./feed-hygiene";
import {
  appendMirroredMessage,
  clearVaultAuthSession,
  mirrorBookmarks,
  mirrorConversations,
  mirrorMessages,
  mirrorNotes,
  mirrorProfile,
  readActiveVault,
  readVaultAuthSession,
  removeVaultBookmark,
  saveVaultAuthSession,
  upsertVaultBookmark
} from "./local-vault";

const RAW_API_URL = (process.env.EXPO_PUBLIC_API_URL ?? "http://localhost:4100/v1").replace(/\/+$/, "");
// Accept both "https://host" and "https://host/v1" so deployments only need the origin.
const API_URL = /\/v1$/i.test(RAW_API_URL) ? RAW_API_URL : `${RAW_API_URL}/v1`;
const SLOW_REQUEST_MS = 2_000;
const API_TIMEOUT_MS = 20_000;
const MEDIA_UPLOAD_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MESSAGE = "Vyzu took too long to respond. Check your connection and try again.";
const GUEST_REEL_ID_KEY = "vyzu.guest-reel-id";
/** Legacy plaintext token keys: only ever removed now, never written. */
const LEGACY_ACCESS_TOKEN_KEY = "vyzu.access-token";
const LEGACY_REFRESH_TOKEN_KEY = "vyzu.refresh-token";
const LEGACY_SESSION_USER_ID_KEY = "vyzu.session-user-id";
let accessToken: string | null = null;
let refreshToken: string | null = null;
let sessionUserId: string | null = null;
let sessionEpoch = 0;
let refreshInFlight: Promise<void> | null = null;
let guestReelId: string | null = null;
let slowRequestCount = 0;
const slowRequestListeners = new Set<(slow: boolean) => void>();
const authExpiredListeners = new Set<() => void>();

/**
 * Fires when a stored session can no longer be refreshed (expired/revoked),
 * so the app shell can return to the sign-in screen instead of showing stale
 * offline data forever.
 */
export function subscribeAuthExpired(listener: () => void) {
  authExpiredListeners.add(listener);
  return () => {
    authExpiredListeners.delete(listener);
  };
}

function emitAuthExpired() {
  for (const listener of [...authExpiredListeners]) {
    try {
      listener();
    } catch {
      // Listener failures must never affect the failing request.
    }
  }
}

/**
 * Notifies subscribers whenever at least one API request has been pending for
 * more than 2 seconds. Used to show the subtle "Waking up server…" cold-start pill.
 */
export function subscribeSlowRequests(listener: (slow: boolean) => void) {
  slowRequestListeners.add(listener);
  listener(slowRequestCount > 0);
  return () => {
    slowRequestListeners.delete(listener);
  };
}

function emitSlowRequests() {
  const slow = slowRequestCount > 0;
  slowRequestListeners.forEach((listener) => {
    try {
      listener(slow);
    } catch {
      // Listener failures must never affect requests.
    }
  });
}

export interface E2eePublicKeyJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export type AgeTier = "UNVERIFIED" | "UNDER_13" | "TEEN_13_17" | "ADULT_18_PLUS";

export type NumberStatus = "PENDING_SN" | "PERMANENT_PN";

export interface UserProfile {
  id: string;
  username: string;
  displayName: string;
  email?: string | null;
  bio?: string | null;
  e2eePublicKey?: E2eePublicKeyJwk | null;
  /** Server-computed age group; never supplied by the client. */
  ageTier?: AgeTier;
  ageVerifiedAt?: string | null;
  /** Server-allocated permanent Vyzu number (PN-xx). */
  permanentNumber?: number | null;
  /** Temporary Search Number (SN-xxx) while numberStatus is PENDING_SN. */
  searchNumber?: string | null;
  numberStatus?: NumberStatus;
  searchNumberExpiresAt?: string | null;
}

export interface AuthResult {
  user: UserProfile;
  accessToken: string;
  refreshToken: string;
}

export interface FeedPost {
  id: string;
  kind?: string;
  caption?: string | null;
  author: {
    id: string;
    username: string;
    displayName: string;
    isVerified?: boolean;
    avatar?: unknown;
  };
  _count?: {
    reactions: number;
    comments: number;
    reposts?: number;
  };
  createdAt: string;
  isAiGenerated?: boolean;
  media?: Array<{
    mediaAsset: {
      id: string;
      kind: string;
      status: string;
    };
  }>;
}

export type InboxSource = "vyzu" | "rocketchat" | "signal";

export interface InboxContact {
  id: string;
  username: string;
  displayName: string;
  avatarUrl?: string | null;
}

export interface InboxMessage {
  id: string;
  conversationId?: string;
  senderId: string;
  body: string | null;
  createdAt: string;
  kind: string;
  source?: InboxSource;
  expiresAt?: string | null;
  topic?: string | null;
  sender?: InboxContact;
  reactions?: Array<{ userId: string; emoji: string }>;
  media?: Array<{ mediaAsset: { id: string; kind: string; status: string } }>;
}

export interface ConversationSummary {
  id: string;
  title: string | null;
  kind: "DIRECT" | "GROUP";
  source?: InboxSource;
  vanishMode?: boolean;
  requestState?: "PENDING" | "ACCEPTED" | "BLOCKED";
  createdById?: string;
  unreadCount?: number;
  createdAt?: string;
  updatedAt?: string;
  members: Array<{
    userId: string;
    lastReadAt?: string | null;
    joinedAt?: string;
    user: UserProfile & { avatar?: unknown; avatarUrl?: string | null; e2eePublicKey?: E2eePublicKeyJwk | null };
  }>;
  messages: InboxMessage[];
}

export interface InboxIntegrationStatus {
  id: "rocketchat" | "signal";
  label: string;
  enabled: boolean;
  configured: boolean;
  status: "disabled" | "misconfigured" | "connecting" | "connected" | "error" | "syncing";
  url: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  authMethod?: "personal-access-token" | "password" | null;
  number?: string | null;
  mode?: string | null;
  rooms?: number;
  messages: number;
  syncIntervalMs: number;
  listening?: boolean;
}

export interface InboxIntegrationOverview {
  owner: { id: string; username: string } | null;
  viewerIsOwner: boolean;
  rocketchat: InboxIntegrationStatus;
  signal: InboxIntegrationStatus;
}

export interface InboxSyncResult {
  overview: InboxIntegrationOverview;
  rocketchat: { ok: boolean; rooms?: number; newMessages?: number; newConversations?: number; error?: string } | null;
  signal: { ok: boolean; error?: string } | null;
}

export interface InboxNote {
  id: string;
  body: string;
  musicId?: string | null;
  createdAt: string;
  expiresAt: string;
  user: { id: string; username: string; displayName: string; avatar?: unknown };
}

export interface RocketChatPersonalToken {
  token: string;
  userId: string;
  username: string | null;
  tokenName: string;
  env: { ROCKETCHAT_AUTH_TOKEN: string; ROCKETCHAT_USER_ID: string };
  persisted: boolean;
  envPath: string | null;
  restartRequired: boolean;
}

export interface RocketChatVerification {
  ok: boolean;
  url: string | null;
  authMethod: "token" | "password" | null;
  username: string | null;
  userId: string | null;
  rooms: number | null;
  error: string | null;
}

export interface SignalVerification {
  ok: boolean;
  url: string | null;
  number: string | null;
  mode: string | null;
  accounts: string[];
  accountRegistered: boolean | null;
  groups: number | null;
  listening: boolean;
  error: string | null;
}

export interface InboxIntegrationVerification {
  overview: InboxIntegrationOverview;
  rocketchat: RocketChatVerification;
  signal: SignalVerification;
}

export interface RocketChatAppliedCredentials {
  ok: true;
  username: string | null;
  userId: string;
  authMethod: "personal-access-token";
  persisted: boolean;
  envPath: string | null;
  restartRequired: boolean;
}

export interface LiveRoomSummary {
  id: string;
  title: string;
  status: "LIVE" | "SCHEDULED" | "ENDED";
  startedAt: string | null;
  host: UserProfile & { isVerified?: boolean; avatar?: unknown };
  _count: { messages: number };
}

export interface LiveRoomMessage {
  id: string;
  roomId: string;
  senderId: string;
  body: string;
  createdAt: string;
  sender: UserProfile;
}

export interface ApiFailure {
  message: string;
}

export class ApiError extends Error {
  status: number;
  code: string | null;
  details: unknown;
  constructor(message: string, status: number, code: string | null, details: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface GuestReelQuota {
  limit: number;
  watched: number;
  remaining: number;
  requiresSignIn: boolean;
}

export function getApiUrl() {
  return API_URL;
}

/** True for timeouts / unreachable network failures (not HTTP errors from a live server). */
export function isOfflineError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof ApiError) return false;
  return error.message === REQUEST_TIMEOUT_MESSAGE || error.message.startsWith("Can’t reach the Vyzu API");
}

async function safelyMirror(operation: () => Promise<void>): Promise<void> {
  try {
    await operation();
  } catch {
    // The encrypted local vault is best-effort and never blocks live API calls.
  }
}

export function getApiOrigin() {
  return API_URL.replace(/\/v1\/?$/, "");
}

export function absoluteApiUrl(path: string) {
  if (/^https?:\/\//i.test(path)) return path;
  return `${getApiOrigin()}${path.startsWith("/") ? path : `/${path}`}`;
}

export interface ReelItem {
  id: string;
  source: "vyzu" | "pixelfed" | "peertube" | "atproto_video";
  caption: string;
  tags: string[];
  sound: string;
  createdAt: string;
  shareUrl: string | null;
  author: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    isVerified: boolean;
    following: boolean;
    isSelf: boolean;
  };
  video: {
    assetId: string;
    playbackUrl: string | null;
    previewUrl: string | null;
    width: number | null;
    height: number | null;
  };
  likes: number;
  comments: number;
  views: number;
  liked: boolean;
  saved: boolean;
  following: boolean;
  /** PeerTube attribution fields (present when source === "peertube"). */
  title?: string;
  description?: string;
  descriptionSnippet?: string;
  thumbnailUrl?: string | null;
  watchUrl?: string;
  embedUrl?: string;
  duration?: number;
  license?: string;
  licenseLabel?: string;
  instance?: string;
  attribution?: string;
  videoId?: string;
  externalId?: string;
  channel?: { name: string; displayName: string; url: string | null };
  /** AT Protocol / Skylight video fields (present when source === "atproto_video"). */
  playlistUrl?: string | null;
  originalUrl?: string;
  /** AT URI (at://did:plc:.../app.bsky.feed.post/rkey) for thread lookups. */
  uri?: string;
  /** Opaque cursor for the next deeper page of this external feed. */
  cursor?: string | null;
  externalAttribution?: string;
}

export interface ExternalFeedQuery {
  cursor?: string | null;
  limit?: number;
  seed?: string | number | null;
  rotate?: boolean;
}

export interface PeerTubeFeedResult {
  items: ReelItem[];
  total: number;
  source: "peertube";
  ageTier: AgeTier;
  reason?: "UNDER_13_RESTRICTED";
  cached?: boolean;
  cursor?: string | null;
}

export interface BlueskyFeedImage {
  url: string;
  alt: string;
}

export interface BlueskyFeedItem {
  id: string;
  source: "bluesky" | "atproto_video";
  text: string;
  createdAt: string;
  /** Direct https://bsky.app/profile/<handle>/post/<rkey> link. */
  url: string;
  externalUrl: string;
  originalUrl?: string;
  images: BlueskyFeedImage[];
  thumbnailUrl: string | null;
  /** HTTPS HLS/MP4 playlist for AT Protocol video posts. */
  playlistUrl?: string | null;
  video?: {
    playlistUrl: string;
    thumbnailUrl: string | null;
    width: number | null;
    height: number | null;
  } | null;
  likes: number;
  replies: number;
  reposts: number;
  attribution: string;
  uri: string;
  rkey: string;
  author: {
    id: string;
    handle: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    isVerified: boolean;
  };
}

export interface BlueskyFeedResult {
  items: BlueskyFeedItem[];
  total: number;
  source: "bluesky" | "atproto_video";
  ageTier: AgeTier;
  reason?: "UNDER_13_RESTRICTED";
  cached?: boolean;
  cursor?: string | null;
}

export interface ReelComment {
  id: string;
  postId: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  author: {
    id: string;
    username: string;
    displayName: string;
  };
}

export interface ReelsFeedResult {
  items: ReelItem[];
  total: number;
  topics: string[];
  guest?: GuestReelQuota;
}

/**
 * Stable anonymous id used to enforce the guest Reels preview limit (20
 * distinct reels) server-side. Persisted locally across visits.
 */
export async function getGuestReelId() {
  if (guestReelId) return guestReelId;
  try {
    const stored = await AsyncStorage.getItem(GUEST_REEL_ID_KEY);
    if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) {
      guestReelId = stored;
      return stored;
    }
  } catch {
    // Storage can be unavailable (private mode / SSR); fall back to an in-memory id.
  }
  const generated = `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 8)}`.slice(0, 48);
  guestReelId = generated;
  try {
    await AsyncStorage.setItem(GUEST_REEL_ID_KEY, generated);
  } catch {
    // Ignore storage failures; the id still persists for this app session.
  }
  return generated;
}

export async function fetchReels(topic?: string, guestId?: string) {
  const query = topic ? `?topic=${encodeURIComponent(topic)}` : "";
  const headers: Record<string, string> = guestId ? { "x-guest-id": guestId } : {};
  return request<ReelsFeedResult>(`/reels${query}`, { headers });
}

function externalFeedQueryString(options: ExternalFeedQuery = {}): string {
  const params = new URLSearchParams();
  if (options.cursor) params.set("cursor", String(options.cursor));
  if (typeof options.limit === "number" && Number.isFinite(options.limit)) params.set("limit", String(Math.round(options.limit)));
  if (options.seed !== null && options.seed !== undefined && String(options.seed).trim()) params.set("seed", String(options.seed));
  if (options.rotate === true) params.set("rotate", "true");
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** Server-filtered PeerTube source for Reels/Home (authenticated; per-age-tier safe cache). */
export async function fetchPeerTubeFeed(options: ExternalFeedQuery = {}) {
  return request<PeerTubeFeedResult>(`/feed/peertube${externalFeedQueryString(options)}`);
}

export async function reportPeerTubeVideo(input: { videoId: string; instance: string; reason?: string }) {
  return request<{ reported: boolean }>("/feed/peertube/report", {
    method: "POST",
    body: JSON.stringify(input)
  });
}

/** Server-filtered public Bluesky source for Home (authenticated; strict global safety cache). */
export async function fetchBlueskyFeed(options: ExternalFeedQuery = {}) {
  return request<BlueskyFeedResult>(`/feed/bluesky${externalFeedQueryString(options)}`);
}

/** Server-filtered AT Protocol / Skylight video feed (authenticated; rotating cursor + seed). */
export async function fetchAtprotoVideoFeed(options: ExternalFeedQuery = {}) {
  return request<BlueskyFeedResult>(`/feed/atproto-video${externalFeedQueryString(options)}`);
}

export async function reportBlueskyPost(input: { id: string; url?: string; reason?: string }) {
  return request<{ reported: boolean }>("/feed/external/report", {
    method: "POST",
    body: JSON.stringify({ source: "BLUESKY", ...input })
  });
}

/** Server-computed age tier; extra fields are never sent, only birthYear. */
export async function verifyAge(birthYear: number) {
  const result = await request<{ ageTier: AgeTier; ageVerifiedAt: string; profile: UserProfile }>("/profile/verify-age", {
    method: "POST",
    body: JSON.stringify({ birthYear })
  });
  await safelyMirror(() => mirrorProfile(result.profile));
  return result;
}

const REPORTED_PEERTUBE_KEY = "vyzu.peertube.reported.v1";

/** Locally hidden PeerTube video ids (device-only, never sent as a block list). */
export async function getReportedPeerTubeIds(): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(REPORTED_PEERTUBE_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string").slice(-200) : [];
  } catch {
    return [];
  }
}

export async function rememberReportedPeerTubeId(id: string): Promise<void> {
  try {
    const current = await getReportedPeerTubeIds();
    if (current.includes(id)) return;
    await AsyncStorage.setItem(REPORTED_PEERTUBE_KEY, JSON.stringify([...current.slice(-199), id]));
  } catch {
    // Local hiding still applies in memory for this session.
  }
}

const REPORTED_BLUESKY_KEY = "vyzu.bluesky.reported.v1";

/** Locally hidden Bluesky post ids (device-only, never sent as a block list). */
export async function getReportedBlueskyIds(): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(REPORTED_BLUESKY_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string").slice(-200) : [];
  } catch {
    return [];
  }
}

export async function rememberReportedBlueskyId(id: string): Promise<void> {
  try {
    const current = await getReportedBlueskyIds();
    if (current.includes(id)) return;
    await AsyncStorage.setItem(REPORTED_BLUESKY_KEY, JSON.stringify([...current.slice(-199), id]));
  } catch {
    // Local hiding still applies in memory for this session.
  }
}

/**
 * Device-local muted authors + hidden cards for all feeds. These are plain UI
 * preferences (no account data is sent to the server for muting/hiding).
 */
export async function getFeedHygiene(): Promise<FeedHygieneState> {
  try {
    const [mutedRaw, hiddenRaw] = await Promise.all([
      AsyncStorage.getItem(FEED_HYGIENE_STORAGE_KEYS.mutedAuthors),
      AsyncStorage.getItem(FEED_HYGIENE_STORAGE_KEYS.hiddenItems)
    ]);
    const parse = (raw: string | null): unknown => {
      if (!raw) return [];
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return [];
      }
    };
    return sanitizeFeedHygiene({ mutedAuthors: parse(mutedRaw), hiddenItems: parse(hiddenRaw) });
  } catch {
    return { ...EMPTY_FEED_HYGIENE };
  }
}

export async function saveFeedHygiene(state: FeedHygieneState): Promise<void> {
  const safe = sanitizeFeedHygiene(state);
  try {
    await Promise.all([
      AsyncStorage.setItem(FEED_HYGIENE_STORAGE_KEYS.mutedAuthors, JSON.stringify(safe.mutedAuthors)),
      AsyncStorage.setItem(FEED_HYGIENE_STORAGE_KEYS.hiddenItems, JSON.stringify(safe.hiddenItems))
    ]);
  } catch {
    // In-memory state still applies for this session.
  }
}

export async function fetchReelComments(postId: string) {
  return request<{ items: ReelComment[] }>(`/reels/${encodeURIComponent(postId)}/comments`);
}

export async function saveReel(postId: string) {
  return request<{ saved: boolean }>(`/reels/${encodeURIComponent(postId)}/save`, { method: "POST" });
}

export async function unsaveReel(postId: string) {
  return request<{ saved: boolean }>(`/reels/${encodeURIComponent(postId)}/save`, { method: "DELETE" });
}

export async function recordReelView(postId: string, guestId?: string) {
  const headers: Record<string, string> = guestId ? { "x-guest-id": guestId } : {};
  return request<{ views: number; guest?: GuestReelQuota }>(`/reels/${encodeURIComponent(postId)}/view`, { method: "POST", headers });
}

export async function followUser(userId: string) {
  return request<{ status: string }>(`/users/${encodeURIComponent(userId)}/follow`, {
    method: "POST",
    body: JSON.stringify({})
  });
}

export async function unfollowUser(userId: string) {
  return request(`/users/${encodeURIComponent(userId)}/follow`, { method: "DELETE" });
}

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = API_TIMEOUT_MS
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let markedSlow = false;
  const slowTimer = setTimeout(() => {
    markedSlow = true;
    slowRequestCount += 1;
    emitSlowRequests();
  }, SLOW_REQUEST_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error(REQUEST_TIMEOUT_MESSAGE);
    throw error;
  } finally {
    clearTimeout(timeout);
    clearTimeout(slowTimer);
    if (markedSlow) {
      slowRequestCount = Math.max(0, slowRequestCount - 1);
      emitSlowRequests();
    }
  }
}

async function readStoredValue(key: string): Promise<string | null> {
  try {
    return Platform.OS === "web" ? await AsyncStorage.getItem(key) : await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

async function writeStoredValue(key: string, value: string): Promise<void> {
  try {
    if (Platform.OS === "web") await AsyncStorage.setItem(key, value);
    else await SecureStore.setItemAsync(key, value);
  } catch {
    // Keep the in-memory session usable even if device storage is unavailable.
  }
}

async function removeStoredValue(key: string): Promise<void> {
  try {
    if (Platform.OS === "web") await AsyncStorage.removeItem(key);
    else await SecureStore.deleteItemAsync(key);
  } catch {
    // Clearing the in-memory session still signs the user out for this launch.
  }
}

/**
 * Rehydrates the saved Vyzu session from the AES-GCM encrypted local vault
 * (never from plaintext localStorage). Legacy plaintext token keys left by
 * older builds are scrubbed as soon as a restore runs. Returns true when a
 * stored access + refresh token pair was restored.
 */
export async function restoreTokens(): Promise<boolean> {
  await Promise.all([
    removeStoredValue(LEGACY_ACCESS_TOKEN_KEY),
    removeStoredValue(LEGACY_REFRESH_TOKEN_KEY),
    removeStoredValue(LEGACY_SESSION_USER_ID_KEY)
  ]);
  const session = await readVaultAuthSession().catch(() => null);
  accessToken = session?.accessToken ?? null;
  refreshToken = session?.refreshToken ?? null;
  sessionUserId = session?.profile?.id ?? null;
  return Boolean(accessToken && refreshToken);
}

export async function storeTokens(
  auth: Pick<AuthResult, "accessToken" | "refreshToken"> & { user?: UserProfile }
) {
  sessionEpoch += 1;
  accessToken = auth.accessToken;
  refreshToken = auth.refreshToken;
  if (auth.user?.id) sessionUserId = auth.user.id;
  const existing = await readActiveVault().catch(() => null);
  const profile = auth.user ?? existing?.auth?.profile ?? existing?.profile ?? null;
  if (profile?.id) sessionUserId = profile.id;
  await saveVaultAuthSession({
    accessToken: auth.accessToken,
    refreshToken: auth.refreshToken,
    profile
  }).catch(() => undefined);
}

/** Remembers which account owns the current session for offline-vault checks. */
export async function rememberSessionUserId(userId: string) {
  sessionUserId = userId;
  const session = await readVaultAuthSession().catch(() => null);
  if (session) {
    await saveVaultAuthSession({ accessToken: session.accessToken, refreshToken: session.refreshToken, profile: session.profile });
  }
}

export function getSessionUserId(): string | null {
  return sessionUserId;
}

/**
 * Clears tokens from memory and the encrypted vault. Sets the `loggedOut`
 * flag unless explicitly told otherwise, so the next boot shows Sign In.
 */
export async function clearTokens(options: { loggedOut?: boolean } = {}) {
  sessionEpoch += 1;
  accessToken = null;
  refreshToken = null;
  sessionUserId = null;
  refreshInFlight = null;
  await clearVaultAuthSession({ loggedOut: options.loggedOut !== false }).catch(() => undefined);
}

/**
 * Explicit Log Out: revoke the refresh token on the server (best-effort — even
 * a sleeping server never blocks local sign-out), then wipe every trace of the
 * session from memory and the encrypted vault.
 */
export async function logoutSession(): Promise<void> {
  const currentRefreshToken = refreshToken;
  if (currentRefreshToken) {
    try {
      await request<{ ok?: boolean }>(
        "/auth/logout",
        { method: "POST", body: JSON.stringify({ refreshToken: currentRefreshToken }) },
        false
      );
    } catch {
      // Network / sleeping-server failures must never keep the user signed in.
    }
  }
  await clearTokens({ loggedOut: true });
}

/**
 * Rotates the refresh token once even when several requests receive a 401 at
 * the same time. Refresh tokens are single-use on the server, so sharing the
 * in-flight promise prevents parallel requests from revoking each other.
 * Only a genuine 401 from the refresh endpoint ends the session: network
 * errors, timeouts, CORS glitches and 502/503/504 leave the vault untouched.
 */
async function refreshSessionOnce(): Promise<void> {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      const currentRefreshToken = refreshToken;
      const epochAtStart = sessionEpoch;
      if (!currentRefreshToken) throw new ApiError("Your session has expired. Sign in again.", 401, null, null);
      try {
        const refreshed = await request<{ accessToken: string; refreshToken: string }>(
          "/auth/refresh",
          { method: "POST", body: JSON.stringify({ refreshToken: currentRefreshToken }) },
          false
        );
        // A sign-out or newer sign-in happened while we were refreshing.
        if (epochAtStart !== sessionEpoch) return;
        await storeTokens(refreshed);
      } catch (error) {
        if (epochAtStart === sessionEpoch && error instanceof ApiError && error.status === 401) {
          // Genuine revoked/expired session (after /auth/me already 401'd): double-401.
          await clearTokens({ loggedOut: true });
          emitAuthExpired();
        }
        throw error;
      }
    })().finally(() => {
      refreshInFlight = null;
    });
  }
  await refreshInFlight;
}

async function request<T>(path: string, init: RequestInit = {}, allowRefresh = true): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
  let response: Response;
  try {
    response = await fetchWithTimeout(`${API_URL}${path}`, { ...init, headers });
  } catch (error) {
    if (error instanceof Error && error.message === REQUEST_TIMEOUT_MESSAGE) throw error;
    throw new Error(`Can’t reach the Vyzu API at ${API_URL}. Start the API and check EXPO_PUBLIC_API_URL.`);
  }
  if (response.status === 401 && allowRefresh && refreshToken && path !== "/auth/refresh") {
    await refreshSessionOnce();
    return request<T>(path, init, false);
  }
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    let code: string | null = null;
    let details: unknown = null;
    try {
      const body = await response.json() as { error?: string; message?: string; code?: string };
      message = body.error ?? body.message ?? message;
      code = typeof body.code === "string" ? body.code : null;
      details = body;
    } catch {
      message = response.statusText || message;
    }
    throw new ApiError(message, response.status, code, details);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export async function signIn(email: string, password: string) {
  const result = await request<AuthResult>("/auth/signin", {
    method: "POST",
    body: JSON.stringify({ email, password })
  }, false);
  await storeTokens(result);
  await safelyMirror(() => mirrorProfile(result.user));
  return result;
}

export async function signUp(input: { username: string; displayName: string; email: string; password: string }) {
  const result = await request<AuthResult>("/auth/signup", {
    method: "POST",
    body: JSON.stringify(input)
  }, false);
  await storeTokens(result);
  await safelyMirror(() => mirrorProfile(result.user));
  return result;
}

/** Exchanges a server-verified Supabase access token for a normal Vyzu session. */
export async function signInWithSupabaseSession(input: { accessToken: string; name?: string; username?: string }) {
  const result = await request<AuthResult>("/auth/supabase/session", {
    method: "POST",
    body: JSON.stringify(input)
  }, false);
  await storeTokens(result);
  await safelyMirror(() => mirrorProfile(result.user));
  return result;
}

export interface PnRequestOtpResult {
  ok: true;
  message: string;
}

/**
 * Step 1 of Permanent Number sign-in. The server always returns the same
 * generic message for any well-formed PN, so the UI never learns whether the
 * PN exists or which email (if any) received the code.
 */
export async function requestPnOtp(pn: string) {
  return request<PnRequestOtpResult>("/auth/pn/request-otp", {
    method: "POST",
    body: JSON.stringify({ pn })
  }, false);
}

/**
 * Step 2 of Permanent Number sign-in. Only the server-verified Supabase Email
 * OTP can complete this call; the code itself is sent to the API and never
 * stored in the vault. The standard profile is mirrored with safe metadata.
 */
export async function verifyPnOtp(input: { pn: string; token: string }) {
  const result = await request<AuthResult>("/auth/pn/verify-otp", {
    method: "POST",
    body: JSON.stringify({ pn: input.pn, token: input.token })
  }, false);
  await storeTokens(result);
  await safelyMirror(() => mirrorProfile(result.user));
  return result;
}

/** Reports a native Vyzu post for moderation. */
export async function reportPost(input: { postId: string; reason?: string }) {
  return request<{ reported: boolean }>("/feed/posts/report", {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function fetchFeed() {
  return request<{ items: FeedPost[]; nextCursor: string | null }>("/feed");
}

export async function fetchMe() {
  const result = await request<{ user: UserProfile }>("/auth/me");
  await safelyMirror(() => mirrorProfile(result.user));
  return result;
}

/**
 * Asks the server to reconcile the account's SN/PN state (promoting an expired
 * temporary Search Number) and mirrors the authoritative identity into the
 * encrypted local vault. The response never includes OTP codes or secrets.
 */
export async function syncIdentity(permanentNumberHint?: number) {
  const result = await request<{ identity: UserProfile }>("/profile/sync-identity", {
    method: "POST",
    body: JSON.stringify(permanentNumberHint === undefined ? {} : { permanentNumberHint })
  });
  await safelyMirror(() => mirrorProfile(result.identity));
  return result.identity;
}

export interface MentionCandidate {
  id: string;
  username: string;
  displayName: string;
  isVerified: boolean;
}

export async function searchMentionCandidates(query: string) {
  return request<{ items: MentionCandidate[] }>(`/users/search?q=${encodeURIComponent(query)}`);
}

export async function fetchMediaPlayback(assetId: string) {
  return request<{ url: string }>(`/media/${encodeURIComponent(assetId)}/playback`);
}

export async function updateReaction(postId: string, type: string) {
  return request(`/posts/${encodeURIComponent(postId)}/reaction`, {
    method: "PUT",
    body: JSON.stringify({ type })
  });
}

export async function createComment(postId: string, body: string) {
  return request(`/posts/${encodeURIComponent(postId)}/comments`, {
    method: "POST",
    body: JSON.stringify({ body })
  });
}

export async function fetchConversations() {
  const result = await request<{ items: ConversationSummary[] }>("/inbox/conversations");
  await safelyMirror(() => mirrorConversations(result.items));
  return result;
}

export async function createConversation(input: {
  participantIds: string[];
  title?: string;
  vanishMode?: boolean;
}) {
  return request<{ conversation: ConversationSummary }>(
    "/inbox/conversations",
    { method: "POST", body: JSON.stringify(input) }
  );
}

export async function fetchMessages(conversationId: string) {
  const result = await request<{ items: InboxMessage[] }>(
    `/inbox/conversations/${encodeURIComponent(conversationId)}/messages`
  );
  await safelyMirror(() => mirrorMessages(conversationId, result.items));
  return result;
}

export async function sendMessage(
  conversationId: string,
  body: string,
  options: { topic?: string | null; silent?: boolean } = {}
) {
  const result = await request<{ message: InboxMessage }>(
    `/inbox/conversations/${encodeURIComponent(conversationId)}/messages`,
    {
      method: "POST",
      body: JSON.stringify({
        body,
        ...(options.topic ? { topic: options.topic } : {}),
        ...(options.silent ? { silent: true } : {})
      })
    }
  );
  await safelyMirror(() => appendMirroredMessage(result.message));
  return result;
}

export async function acceptConversationRequest(conversationId: string) {
  return request<{ conversation: ConversationSummary }>(
    `/inbox/conversations/${encodeURIComponent(conversationId)}/accept`,
    { method: "POST", body: JSON.stringify({}) }
  );
}

export async function blockConversationRequest(conversationId: string) {
  return request<{ blocked: boolean }>(
    `/inbox/conversations/${encodeURIComponent(conversationId)}/block`,
    { method: "POST", body: JSON.stringify({}) }
  );
}

export async function saveE2eePublicKey(publicKey: E2eePublicKeyJwk) {
  return request<{ ok: boolean }>("/auth/me/e2ee-key", {
    method: "PUT",
    body: JSON.stringify(publicKey)
  });
}

export async function fetchInboxIntegrations() {
  return request<InboxIntegrationOverview>("/inbox/integrations/status");
}

export async function syncInboxIntegrations() {
  return request<InboxSyncResult>("/inbox/integrations/sync", { method: "POST" });
}

export async function generateRocketChatPersonalToken(tokenName: string, twoFactorCode?: string, persist = true) {
  return request<RocketChatPersonalToken>("/inbox/integrations/rocketchat/personal-token", {
    method: "POST",
    body: JSON.stringify({
      tokenName,
      persist,
      ...(twoFactorCode?.trim() ? { twoFactorCode: twoFactorCode.trim() } : {})
    })
  });
}

export async function verifyInboxIntegrations() {
  return request<InboxIntegrationVerification>("/inbox/integrations/verify", { method: "POST", body: JSON.stringify({}) });
}

export async function applyRocketChatToken(authToken: string, userId: string, persist = true) {
  return request<RocketChatAppliedCredentials>("/inbox/integrations/rocketchat/apply-token", {
    method: "POST",
    body: JSON.stringify({ authToken, userId, persist })
  });
}

export async function fetchNotes() {
  const result = await request<{ items: InboxNote[] }>("/inbox/notes");
  await safelyMirror(() => mirrorNotes(result.items));
  return result;
}

export type ExternalSourceSlug = "peertube" | "bluesky" | "open-web";
export type ExternalSourceDb = "PEERTUBE" | "BLUESKY" | "OPEN_WEB";

export interface ExternalBookmark {
  source: ExternalSourceDb;
  externalId: string;
  title: string | null;
  url: string | null;
  thumbnailUrl: string | null;
  createdAt: string;
}

export interface ExternalInteractionSummary {
  source: ExternalSourceDb;
  slug?: ExternalSourceSlug;
  externalId: string;
  vyzuLikesCount: number;
  likedByMe: boolean;
  bookmarkedByMe: boolean;
  commentsCount: number;
}

export interface ExternalCommentItem {
  id: string;
  source: "peertube" | "bluesky";
  externalId: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  origin: "origin";
  author: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
  };
}

export interface VyzuExternalComment {
  id: string;
  source: ExternalSourceDb;
  externalId: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  author: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
  };
}

export interface ExternalCommentsResult {
  source: "peertube" | "bluesky";
  externalId: string;
  items: ExternalCommentItem[];
  total: number;
  cached?: boolean;
  reason?: "UNDER_13_RESTRICTED" | "UNSAFE_SOURCE" | "UNAVAILABLE";
}

export interface OriginSyncInfo {
  synced: boolean;
  provider: ExternalSourceDb;
  reason: "NOT_CONNECTED" | "NOT_IMPLEMENTED" | string;
}

export interface ExternalLikeResult {
  source: ExternalSourceDb;
  externalId: string;
  likedByMe: boolean;
  vyzuLikesCount: number;
  originSync: OriginSyncInfo;
}

export interface ExternalBookmarkResult {
  source: ExternalSourceDb;
  externalId: string;
  bookmarkedByMe: boolean;
  originSync: OriginSyncInfo;
}

export interface ExternalCommentCreateResult {
  comment: VyzuExternalComment;
  commentsCount: number;
  originSync: OriginSyncInfo;
}

export interface ProfileStats {
  posts: number;
  reels: number;
  followers: number;
  following: number;
  reactionsReceived: number;
  commentsReceived: number;
  commentsWritten: number;
}

export interface HubGroup {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  mode: string;
  createdAt: string;
  _count?: { members: number; posts: number };
}

export interface HubListing {
  id: string;
  title: string;
  description: string;
  category: string;
  price: string | number;
  currency: string;
  locationName: string | null;
  status: string;
  createdAt: string;
  seller?: { id: string; username: string; displayName: string; isVerified?: boolean };
  _count?: { saves?: number };
}

export interface HubEvent {
  id: string;
  title: string;
  description: string | null;
  startsAt: string;
  endsAt: string | null;
  locationName: string | null;
  onlineUrl: string | null;
  host?: { id: string; username: string; displayName: string };
  _count?: { rsvps: number };
}

function externalPath(source: ExternalSourceSlug, externalId: string): string {
  return `/feed/external/${source}/${encodeURIComponent(externalId)}`;
}

export async function fetchPeerTubeComments(instance: string, videoId: string) {
  return request<ExternalCommentsResult>(
    `/feed/peertube/${encodeURIComponent(instance)}/${encodeURIComponent(videoId)}/comments`
  );
}

export async function fetchBlueskyThread(uri: string) {
  return request<ExternalCommentsResult>(`/feed/bluesky/thread?uri=${encodeURIComponent(uri)}`);
}

export async function fetchExternalInteractionBatch(
  items: ReadonlyArray<{ source: ExternalSourceSlug; externalId: string }>
) {
  return request<{ items: ExternalInteractionSummary[] }>("/feed/external/interactions/batch", {
    method: "POST",
    body: JSON.stringify({ items })
  });
}

export async function fetchExternalInteractionSummary(source: ExternalSourceSlug, externalId: string) {
  return request<ExternalInteractionSummary>(`${externalPath(source, externalId)}/interactions`);
}

export async function likeExternalItem(source: ExternalSourceSlug, externalId: string) {
  return request<ExternalLikeResult>(`${externalPath(source, externalId)}/like`, { method: "PUT", body: JSON.stringify({}) });
}

export async function unlikeExternalItem(source: ExternalSourceSlug, externalId: string) {
  return request<ExternalLikeResult>(`${externalPath(source, externalId)}/like`, { method: "DELETE" });
}

export async function bookmarkExternalItem(
  source: ExternalSourceSlug,
  externalId: string,
  meta?: { title?: string | null; url?: string | null; thumbnailUrl?: string | null }
) {
  const result = await request<ExternalBookmarkResult>(`${externalPath(source, externalId)}/bookmark`, {
    method: "PUT",
    body: JSON.stringify(meta ?? {})
  });
  if (result.bookmarkedByMe) {
    const dbSource = source === "peertube" ? "PEERTUBE" : source === "bluesky" ? "BLUESKY" : "OPEN_WEB";
    await safelyMirror(() => upsertVaultBookmark({
      source: dbSource,
      externalId,
      title: meta?.title ?? null,
      url: meta?.url ?? null,
      thumbnailUrl: meta?.thumbnailUrl ?? null,
      createdAt: new Date().toISOString()
    }));
  }
  return result;
}

export async function unbookmarkExternalItem(source: ExternalSourceSlug, externalId: string) {
  const result = await request<ExternalBookmarkResult>(`${externalPath(source, externalId)}/bookmark`, { method: "DELETE" });
  const dbSource = source === "peertube" ? "PEERTUBE" : source === "bluesky" ? "BLUESKY" : "OPEN_WEB";
  await safelyMirror(() => removeVaultBookmark(dbSource, externalId));
  return result;
}

export async function fetchExternalBookmarks() {
  const result = await request<{ items: ExternalBookmark[] }>("/feed/external/bookmarks");
  await safelyMirror(() => mirrorBookmarks(result.items));
  return result;
}

export async function fetchExternalComments(source: ExternalSourceSlug, externalId: string) {
  return request<{ source: ExternalSourceDb; externalId: string; items: VyzuExternalComment[]; total: number }>(
    `${externalPath(source, externalId)}/comments`
  );
}

export async function createExternalComment(
  source: ExternalSourceSlug,
  externalId: string,
  body: string,
  parentId?: string | null
) {
  return request<ExternalCommentCreateResult>(`${externalPath(source, externalId)}/comments`, {
    method: "POST",
    body: JSON.stringify({ body, ...(parentId ? { parentId } : {}) })
  });
}

export async function deleteExternalComment(source: ExternalSourceSlug, externalId: string, commentId: string) {
  return request<{ deleted: boolean; commentsCount: number }>(
    `${externalPath(source, externalId)}/comments/${encodeURIComponent(commentId)}`,
    { method: "DELETE" }
  );
}

export async function fetchProfileStats() {
  return request<ProfileStats>("/profile/stats");
}

export async function fetchHubGroups(q?: string) {
  return request<{ items: HubGroup[] }>(`/hub/groups${q ? `?q=${encodeURIComponent(q)}` : ""}`);
}

export async function joinHubGroup(groupId: string) {
  return request<{ member: { groupId: string; role: string } }>(`/hub/groups/${encodeURIComponent(groupId)}/join`, {
    method: "POST",
    body: JSON.stringify({})
  });
}

export async function fetchHubListings(category?: string) {
  return request<{ items: HubListing[] }>(`/hub/listings${category ? `?category=${encodeURIComponent(category)}` : ""}`);
}

export async function fetchSavedHubListings() {
  return request<{ items: HubListing[] }>("/hub/listings/saved");
}

export async function saveHubListing(listingId: string) {
  await request<void>(`/hub/listings/${encodeURIComponent(listingId)}/save`, { method: "PUT", body: JSON.stringify({}) });
  return { saved: true };
}

export async function unsaveHubListing(listingId: string) {
  await request<void>(`/hub/listings/${encodeURIComponent(listingId)}/save`, { method: "DELETE" });
  return { saved: false };
}

export async function fetchHubEvents() {
  return request<{ items: HubEvent[] }>("/hub/events");
}

export async function rsvpHubEvent(eventId: string, status: "GOING" | "INTERESTED") {
  return request<{ rsvp: { eventId: string; userId: string; status: string } }>(
    `/hub/events/${encodeURIComponent(eventId)}/rsvp`,
    { method: "POST", body: JSON.stringify({ status }) }
  );
}

export async function fetchLiveRooms() {
  return request<{ items: LiveRoomSummary[] }>("/live");
}

export async function createLiveRoom(title: string) {
  return request<{ room: LiveRoomSummary }>("/live", {
    method: "POST",
    body: JSON.stringify({ title })
  });
}

export async function fetchLiveMessages(roomId: string) {
  return request<{ items: LiveRoomMessage[] }>(`/live/${encodeURIComponent(roomId)}/messages`);
}

export async function endLiveRoom(roomId: string) {
  return request<{ room: LiveRoomSummary }>(`/live/${encodeURIComponent(roomId)}/end`, {
    method: "POST"
  });
}

export async function createNote(body: string) {
  return request("/inbox/notes", { method: "POST", body: JSON.stringify({ body }) });
}

export async function removeReaction(postId: string) {
  return request(`/posts/${encodeURIComponent(postId)}/reaction`, { method: "DELETE" });
}

export async function createPost(input: {
  kind: "PHOTO" | "TEXT" | "VIDEO";
  caption: string;
  audience: "PUBLIC" | "FOLLOWERS";
  mediaAssetIds?: string[];
  mentionUsernames?: string[];
  isAiGenerated?: boolean;
}) {
  return request<{ post: FeedPost }>("/posts", {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function uploadPostImage(image: {
  uri: string;
  mimeType: string;
  fileSize?: number;
}, onProgress?: (message: string) => void) {
  return uploadPostMedia(image, "IMAGE", onProgress);
}

export async function uploadPostVideo(video: {
  uri: string;
  mimeType: string;
  fileSize?: number;
}, onProgress?: (message: string) => void) {
  return uploadPostMedia(video, "VIDEO", onProgress);
}

async function uploadPostMedia(media: {
  uri: string;
  mimeType: string;
  fileSize?: number;
}, kind: "IMAGE" | "VIDEO", onProgress?: (message: string) => void) {
  if (!accessToken) throw new Error("Sign in to upload a post.");
  onProgress?.(kind === "VIDEO" ? "Preparing your Reel…" : "Preparing your photo…");
  const fileResponse = await fetchWithTimeout(media.uri);
  if (!fileResponse.ok) throw new Error(`Could not read the selected ${kind.toLowerCase()}.`);
  const blob = await fileResponse.blob();
  const mimeType = media.mimeType || blob.type || (kind === "VIDEO" ? "video/mp4" : "image/jpeg");
  const initialized = await request<{
    asset: { id: string };
    uploadUrl: string;
  }>("/media/uploads", {
    method: "POST",
    body: JSON.stringify({
      kind,
      mimeType,
      byteSize: media.fileSize ?? blob.size
    })
  });
  onProgress?.(kind === "VIDEO" ? "Uploading your Reel…" : "Uploading your photo…");
  let uploaded: Response;
  try {
    uploaded = await fetchWithTimeout(initialized.uploadUrl, {
      method: "PUT",
      headers: { "content-type": mimeType },
      body: blob
    }, MEDIA_UPLOAD_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof Error && error.message === REQUEST_TIMEOUT_MESSAGE) {
      throw new Error("Upload timed out. Check your connection or try a smaller file.");
    }
    throw new Error(`${kind === "VIDEO" ? "Video" : "Image"} upload did not reach object storage. You can try again.`);
  }
  if (!uploaded.ok) throw new Error(`${kind === "VIDEO" ? "Video" : "Image"} upload failed (${uploaded.status}).`);
  await request(`/media/${encodeURIComponent(initialized.asset.id)}/complete`, { method: "POST" });
  if (kind === "VIDEO") {
    onProgress?.("Processing your Reel… This may take a few minutes.");
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const { status } = await request<{ status: "PROCESSING" | "READY" | "FAILED" | "DELETED" }>(
        `/media/${encodeURIComponent(initialized.asset.id)}/status`
      );
      if (status === "READY") return initialized.asset.id;
      if (status === "FAILED" || status === "DELETED") throw new Error("Video processing failed. Try another video.");
    }
    throw new Error("Video is still processing. Please try publishing it again in a moment.");
  }
  return initialized.asset.id;
}

export async function fetchMyReels() {
  return request<{ items: FeedPost[]; count: number }>("/posts/my/reels");
}

export async function signOut() {
  const currentRefreshToken = refreshToken;
  if (currentRefreshToken && accessToken) {
    try {
      await request("/auth/logout", {
        method: "POST",
        body: JSON.stringify({ refreshToken: currentRefreshToken })
      }, false);
    } finally {
      await clearTokens();
    }
    return;
  }
  await clearTokens();
}

export function getStoredAccessToken() {
  return accessToken;
}
