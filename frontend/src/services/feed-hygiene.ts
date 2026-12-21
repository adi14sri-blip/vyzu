/**
 * Pure feed-hygiene helpers shared by native Vyzu posts and external
 * (Bluesky / PeerTube) cards. Kept free of React Native imports so the
 * filtering and persistence rules can be unit tested directly.
 *
 * - Mute author: hides every card from that author locally, on this device.
 * - Hide: hides one specific card until the list is cleared from storage.
 * - Report: records a moderation flag; local hide is applied separately.
 */

export interface FeedHygieneState {
  mutedAuthors: string[];
  hiddenItems: string[];
}

export const EMPTY_FEED_HYGIENE: FeedHygieneState = { mutedAuthors: [], hiddenItems: [] };

/** Local storage keys (plain, non-sensitive UI preferences). */
export const FEED_HYGIENE_STORAGE_KEYS = {
  mutedAuthors: "vyzu.feed.mutedAuthors.v1",
  hiddenItems: "vyzu.feed.hiddenItems.v1"
} as const;

const MAX_ENTRIES = 500;
const KEY_PATTERN = /^[A-Za-z0-9:._~@-]{1,200}$/;

export function normalizeHygieneKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 200 || !KEY_PATTERN.test(trimmed)) return null;
  return trimmed;
}

export function normalizeHygieneList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const output: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const key = normalizeHygieneKey(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    output.push(key);
    if (output.length >= MAX_ENTRIES) break;
  }
  return output;
}

export function sanitizeFeedHygiene(raw: unknown): FeedHygieneState {
  const input = raw && typeof raw === "object" ? raw as Partial<FeedHygieneState> : {};
  return {
    mutedAuthors: normalizeHygieneList(input.mutedAuthors),
    hiddenItems: normalizeHygieneList(input.hiddenItems)
  };
}

/** Returns a new list with the key added (or removed when already present). */
export function toggleHygieneList(list: readonly string[], rawKey: string): string[] {
  const key = normalizeHygieneKey(rawKey);
  if (!key) return [...list];
  if (list.includes(key)) return list.filter((item) => item !== key);
  return [...list, key].slice(-MAX_ENTRIES);
}

export function withMutedAuthor(state: FeedHygieneState, rawKey: string): FeedHygieneState {
  const key = normalizeHygieneKey(rawKey);
  if (!key || state.mutedAuthors.includes(key)) return state;
  return { ...state, mutedAuthors: [...state.mutedAuthors, key].slice(-MAX_ENTRIES) };
}

export function withUnmutedAuthor(state: FeedHygieneState, rawKey: string): FeedHygieneState {
  const key = normalizeHygieneKey(rawKey);
  if (!key) return state;
  return { ...state, mutedAuthors: state.mutedAuthors.filter((item) => item !== key) };
}

export function withHiddenItem(state: FeedHygieneState, rawKey: string): FeedHygieneState {
  const key = normalizeHygieneKey(rawKey);
  if (!key || state.hiddenItems.includes(key)) return state;
  return { ...state, hiddenItems: [...state.hiddenItems, key].slice(-MAX_ENTRIES) };
}

export function withUnhiddenItem(state: FeedHygieneState, rawKey: string): FeedHygieneState {
  const key = normalizeHygieneKey(rawKey);
  if (!key) return state;
  return { ...state, hiddenItems: state.hiddenItems.filter((item) => item !== key) };
}

export function clearFeedHygiene(): FeedHygieneState {
  return { mutedAuthors: [], hiddenItems: [] };
}

// ---------------------------------------------------------------------------
// Stable keys
// ---------------------------------------------------------------------------

export function blueskyAuthorKey(handle: string | null | undefined): string | null {
  const value = handle?.trim().replace(/^@+/, "").toLowerCase();
  return value ? `bsky:${value}` : null;
}

export function blueskyItemKey(id: string | null | undefined): string | null {
  const value = id?.trim();
  return value ? `bsky:item:${value}` : null;
}

export function peerTubeAuthorKey(instance: string | null | undefined, channelName: string | null | undefined, fallback?: string | null): string | null {
  const host = instance?.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const channel = channelName?.trim().toLowerCase();
  if (host && channel) return `pt:${host}:${channel}`;
  const fallbackValue = fallback?.trim().toLowerCase();
  return fallbackValue ? `pt:${fallbackValue}` : null;
}

export function peerTubeItemKey(externalId: string | null | undefined, fallbackId?: string | null): string | null {
  const value = externalId?.trim() || fallbackId?.trim();
  return value ? normalizeHygieneKey(`pt:item:${value}`) : null;
}

export function vyzuAuthorKey(id: string | null | undefined, username?: string | null): string | null {
  const value = id?.trim() || username?.trim().toLowerCase();
  return value ? normalizeHygieneKey(`vyzu:${value}`) : null;
}

export function vyzuItemKey(postId: string | null | undefined): string | null {
  const value = postId?.trim();
  return value ? normalizeHygieneKey(`vyzu:item:${value}`) : null;
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

export interface HygieneCandidate {
  authorKeys?: ReadonlyArray<string | null | undefined>;
  itemKeys?: ReadonlyArray<string | null | undefined>;
}

function collect(keys: ReadonlyArray<string | null | undefined> | undefined): string[] {
  const output: string[] = [];
  if (!keys) return output;
  for (const key of keys) {
    const normalized = normalizeHygieneKey(key);
    if (normalized) output.push(normalized);
  }
  return output;
}

/** True when any of the candidate's author keys is muted. */
export function isCandidateMuted(state: FeedHygieneState, candidate: HygieneCandidate): boolean {
  if (state.mutedAuthors.length === 0) return false;
  const muted = new Set(state.mutedAuthors);
  return collect(candidate.authorKeys).some((key) => muted.has(key));
}

/** True when any of the candidate's item keys is hidden. */
export function isCandidateHidden(state: FeedHygieneState, candidate: HygieneCandidate): boolean {
  if (state.hiddenItems.length === 0) return false;
  const hidden = new Set(state.hiddenItems);
  return collect(candidate.itemKeys).some((key) => hidden.has(key));
}

export function shouldShowCandidate(state: FeedHygieneState, candidate: HygieneCandidate): boolean {
  return !isCandidateMuted(state, candidate) && !isCandidateHidden(state, candidate);
}

/** Filters a feed list with the same rules used by the cards' own visibility. */
export function filterFeedHygiene<T>(
  items: readonly T[],
  state: FeedHygieneState,
  describe: (item: T, index: number) => HygieneCandidate
): T[] {
  if (state.mutedAuthors.length === 0 && state.hiddenItems.length === 0) return [...items];
  return items.filter((item, index) => shouldShowCandidate(state, describe(item, index)));
}
