/**
 * On-device private taste / recommendation engine.
 *
 * This module is 100% deterministic, free and React-Native free so it can be
 * unit tested directly. It never performs network I/O and never uploads a
 * profile: the caller persists `TasteState` only inside the encrypted local
 * vault (see `local-vault.ts` / `taste-store.ts`).
 *
 * Ranking rules:
 *   - Hard safety first: zero-NSFW and AgeTier filtering always override taste.
 *   - Reported items are hidden locally from every feed.
 *   - "forYou" ranks by 70% taste match + 30% fresh, safe discovery.
 *   - "latest" keeps the original feed order (safety + hidden filters still apply).
 */

export const TASTE_STATE_VERSION = 1 as const;

export type TasteSource = "vyzu" | "pixelfed" | "peertube" | "bluesky" | "openweb";
export const TASTE_SOURCES: readonly TasteSource[] = ["vyzu", "pixelfed", "peertube", "bluesky", "openweb"];

export type AgeTier = "UNVERIFIED" | "UNDER_13" | "TEEN_13_17" | "ADULT_18_PLUS";
export type TasteAgeRating = "general" | "teen" | "adult";

export type TasteSignal = "like" | "save" | "open" | "skip" | "hide" | "not_interested" | "report";

/** Exact signal weights requested by the product spec. */
export const TASTE_SIGNAL_WEIGHTS: Record<TasteSignal, number> = {
  like: 3,
  save: 2,
  open: 2,
  skip: -4,
  hide: -4,
  not_interested: -4,
  report: -10
};

/** Inverse weights used when a user un-likes or un-saves something. */
export const TASTE_UNDO_WEIGHTS = { like: -3, save: -2 } as const;

export const TASTE_MATCH_SHARE = 0.7;
export const TASTE_DISCOVERY_SHARE = 0.3;
/** Gentle time decay: half of a taste weight fades every 21 days. */
export const TASTE_HALF_LIFE_DAYS = 21;
const DAY_MS = 86_400_000;
const MAX_TOPIC_ENTRIES = 200;
const MAX_CREATOR_ENTRIES = 120;
const MAX_SOURCE_ENTRIES = 16;
const MAX_HIDDEN_ITEMS = 500;
const MAX_WEIGHT = 100;
const MIN_WEIGHT = 0.05;
const MAX_TAGS_PER_ITEM = 12;

export interface TasteState {
  version: typeof TASTE_STATE_VERSION;
  updatedAt: string;
  topics: Record<string, number>;
  sources: Partial<Record<TasteSource, number>>;
  creators: Record<string, number>;
  /** Items permanently hidden locally (for example after a moderation report). */
  hiddenItems: string[];
  /** Number of signals applied so far (diagnostics only, never uploaded). */
  signals: number;
}

export interface TasteItem {
  /** Stable local item key (also used for permanently hidden items). */
  id: string;
  source: TasteSource;
  /** Stable creator key (handle, channel or user id). */
  creator?: string | null;
  tags?: readonly string[];
  title?: string | null;
  description?: string | null;
  createdAt?: string | null;
  /** Optional explicit age rating; defaults to "general". */
  ageRating?: TasteAgeRating;
  /** Optional explicit NSFW flag; text/tag heuristics apply as well. */
  isNsfw?: boolean;
}

export interface TasteScore {
  /** False when a hard safety rule (zero-NSFW or AgeTier) blocks the item. */
  allowed: boolean;
  /** True when the item was reported locally and must stay hidden. */
  hidden: boolean;
  /** 0..1 taste match. 0.5 is neutral (no positive or negative signal yet). */
  match: number;
  /** 0..1 fresh, deterministic discovery value. */
  discovery: number;
  /** 0.7 * match + 0.3 * discovery. */
  score: number;
  /** Strongest positive topic driving the recommendation, if any. */
  topic: string | null;
  /** Subtle UI chip copy, e.g. "Because you like #tech". */
  reason: string | null;
}

export interface TasteRankOptions {
  now?: number;
  mode?: "forYou" | "latest";
  mood?: MoodTopic | null;
  viewerTier?: AgeTier | null;
}

// ---------------------------------------------------------------------------
// Normalizers
// ---------------------------------------------------------------------------

const TOPIC_PATTERN = /^[\p{L}\p{N}_-]{1,32}$/u;
const CREATOR_PATTERN = /^[A-Za-z0-9:._~@-]{1,120}$/;
const ITEM_ID_PATTERN = /^[A-Za-z0-9:._~@/+-]{1,200}$/;

export function normalizeTopic(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^#+/, "").toLocaleLowerCase();
  if (!cleaned || !TOPIC_PATTERN.test(cleaned)) return null;
  return cleaned;
}

export function normalizeCreator(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^@+/, "").toLocaleLowerCase();
  if (!cleaned || !CREATOR_PATTERN.test(cleaned)) return null;
  return cleaned;
}

export function normalizeTasteItemId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length > 200 || !ITEM_ID_PATTERN.test(cleaned)) return null;
  return cleaned;
}

export function normalizeTasteSource(raw: unknown): TasteSource | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLocaleLowerCase();
  if (value === "open-web" || value === "open_web" || value === "openweb") return "openweb";
  return (TASTE_SOURCES as readonly string[]).includes(value) ? (value as TasteSource) : null;
}

/** Extracts #hashtags from free text (captions, titles, descriptions). */
export function extractHashtags(text: string | null | undefined): string[] {
  if (!text) return [];
  const output: string[] = [];
  const seen = new Set<string>();
  const matches = text.match(/#[\p{L}\p{N}_-]{1,32}/gu) ?? [];
  for (const match of matches) {
    const tag = normalizeTopic(match);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    output.push(tag);
    if (output.length >= MAX_TAGS_PER_ITEM) break;
  }
  return output;
}

/** Collects normalized, deduplicated tags from explicit tags plus text hashtags. */
export function collectTasteTopics(item: Pick<TasteItem, "tags" | "title" | "description">): string[] {
  const output: string[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown) => {
    const tag = normalizeTopic(raw);
    if (!tag || seen.has(tag) || output.length >= MAX_TAGS_PER_ITEM) return;
    seen.add(tag);
    output.push(tag);
  };
  for (const tag of item.tags ?? []) add(tag);
  for (const tag of extractHashtags(item.title)) add(tag);
  for (const tag of extractHashtags(item.description)) add(tag);
  return output;
}

// ---------------------------------------------------------------------------
// State creation / sanitization / decay
// ---------------------------------------------------------------------------

export function emptyTasteState(now: number = Date.now()): TasteState {
  return {
    version: TASTE_STATE_VERSION,
    updatedAt: new Date(now).toISOString(),
    topics: {},
    sources: {},
    creators: {},
    hiddenItems: [],
    signals: 0
  };
}

export function resetTasteState(now: number = Date.now()): TasteState {
  return emptyTasteState(now);
}

function roundWeight(value: number): number {
  const clamped = Math.max(-MAX_WEIGHT, Math.min(MAX_WEIGHT, value));
  return Math.round(clamped * 1000) / 1000;
}

function sanitizeBucket(raw: unknown, maxEntries: number, normalizeKey?: (key: string) => string | null): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const output: Record<string, number> = {};
  const entries: Array<[string, number]> = [];
  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) continue;
    const key = normalizeKey ? normalizeKey(rawKey) : rawKey;
    if (!key) continue;
    const value = roundWeight(rawValue);
    if (Math.abs(value) < MIN_WEIGHT) continue;
    entries.push([key, (output[key] ?? 0) + value]);
  }
  // Keep the most meaningful entries when the bucket grows too large.
  entries.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  for (const [key, value] of entries.slice(0, maxEntries)) {
    const rounded = roundWeight(value);
    if (Math.abs(rounded) >= MIN_WEIGHT) output[key] = rounded;
  }
  return output;
}

export function sanitizeTasteState(raw: unknown, now: number = Date.now()): TasteState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyTasteState(now);
  const input = raw as Partial<TasteState> & { version?: unknown };
  if (input.version !== undefined && input.version !== TASTE_STATE_VERSION) return emptyTasteState(now);
  const sourcesRaw = sanitizeBucket(input.sources, MAX_SOURCE_ENTRIES);
  const sources: Partial<Record<TasteSource, number>> = {};
  for (const [key, value] of Object.entries(sourcesRaw)) {
    const source = normalizeTasteSource(key);
    if (source) sources[source] = value;
  }
  const hidden: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(input.hiddenItems)) {
    for (const entry of input.hiddenItems) {
      const id = normalizeTasteItemId(entry);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      hidden.push(id);
      if (hidden.length >= MAX_HIDDEN_ITEMS) break;
    }
  }
  const updatedAt =
    typeof input.updatedAt === "string" && Number.isFinite(Date.parse(input.updatedAt))
      ? new Date(input.updatedAt).toISOString()
      : new Date(now).toISOString();
  const signals =
    typeof input.signals === "number" && Number.isFinite(input.signals) ? Math.max(0, Math.round(input.signals)) : 0;
  return {
    version: TASTE_STATE_VERSION,
    updatedAt,
    topics: sanitizeBucket(input.topics, MAX_TOPIC_ENTRIES, normalizeTopic),
    sources,
    creators: sanitizeBucket(input.creators, MAX_CREATOR_ENTRIES, normalizeCreator),
    hiddenItems: hidden,
    signals
  };
}

/** Scales every weight by 0.5 ** (elapsedDays / halfLife). Pure and deterministic. */
export function decayTasteWeights(state: TasteState, now: number = Date.now()): TasteState {
  const updatedMs = Date.parse(state.updatedAt);
  const elapsedMs = Number.isFinite(updatedMs) ? Math.max(0, now - updatedMs) : 0;
  const updatedAt = new Date(now).toISOString();
  if (elapsedMs < 1_000) return { ...state, updatedAt };
  const factor = 0.5 ** (elapsedMs / DAY_MS / TASTE_HALF_LIFE_DAYS);
  const decayBucket = (bucket: Record<string, number>): Record<string, number> => {
    const output: Record<string, number> = {};
    for (const [key, value] of Object.entries(bucket)) {
      const next = roundWeight(value * factor);
      if (Math.abs(next) >= MIN_WEIGHT) output[key] = next;
    }
    return output;
  };
  const sources: Partial<Record<TasteSource, number>> = {};
  for (const [key, value] of Object.entries(state.sources)) {
    const source = normalizeTasteSource(key);
    if (!source || typeof value !== "number") continue;
    const next = roundWeight(value * factor);
    if (Math.abs(next) >= MIN_WEIGHT) sources[source] = next;
  }
  return {
    ...state,
    updatedAt,
    topics: decayBucket(state.topics),
    creators: decayBucket(state.creators),
    sources,
    hiddenItems: [...state.hiddenItems]
  };
}

/** Visualizes the decay applied by a signal without mutating anything. */
export function effectiveTasteWeights(state: TasteState, now: number = Date.now()): TasteState {
  return decayTasteWeights(state, now);
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

export function tasteWeightForSignal(signal: TasteSignal): number {
  return TASTE_SIGNAL_WEIGHTS[signal];
}

export function isTasteItemHidden(state: TasteState, itemId: string | null | undefined): boolean {
  const id = normalizeTasteItemId(itemId);
  return id ? state.hiddenItems.includes(id) : false;
}

/**
 * Applies one signal (+3 like / +2 save / +2 open / -4 skip, hide, not
 * interested / -10 report). A report also permanently hides the item locally.
 */
export function applyTasteSignal(
  state: TasteState,
  signal: TasteSignal,
  item: TasteItem,
  now: number = Date.now()
): TasteState {
  const base = decayTasteWeights(sanitizeTasteState(state, now), now);
  const weight = TASTE_SIGNAL_WEIGHTS[signal];
  if (typeof weight !== "number") return base;
  const add = (bucket: Record<string, number>, key: string, delta: number): void => {
    bucket[key] = roundWeight((bucket[key] ?? 0) + delta);
  };
  const topics = { ...base.topics };
  const creators = { ...base.creators };
  const sources: Partial<Record<TasteSource, number>> = { ...base.sources };
  const topicKeys = collectTasteTopics(item);
  for (const topic of topicKeys) add(topics, topic, weight);
  const creator = normalizeCreator(item.creator);
  if (creator) add(creators, creator, weight);
  const source = normalizeTasteSource(item.source);
  if (source) sources[source] = roundWeight((sources[source] ?? 0) + weight);
  const hiddenItems = [...base.hiddenItems];
  if (signal === "report") {
    const id = normalizeTasteItemId(item.id);
    if (id && !hiddenItems.includes(id)) hiddenItems.push(id);
  }
  return sanitizeTasteState(
    {
      version: TASTE_STATE_VERSION,
      updatedAt: new Date(now).toISOString(),
      topics,
      creators,
      sources,
      hiddenItems: hiddenItems.slice(-MAX_HIDDEN_ITEMS),
      signals: base.signals + 1
    },
    now
  );
}

/** Small helper for un-like / un-save so toggling stays balanced. */
export function applyTasteUndo(
  state: TasteState,
  kind: keyof typeof TASTE_UNDO_WEIGHTS,
  item: TasteItem,
  now: number = Date.now()
): TasteState {
  const base = decayTasteWeights(sanitizeTasteState(state, now), now);
  const delta = TASTE_UNDO_WEIGHTS[kind];
  const add = (bucket: Record<string, number>, key: string): void => {
    bucket[key] = roundWeight((bucket[key] ?? 0) + delta);
  };
  const topics = { ...base.topics };
  const creators = { ...base.creators };
  const sources: Partial<Record<TasteSource, number>> = { ...base.sources };
  for (const topic of collectTasteTopics(item)) add(topics, topic);
  const creator = normalizeCreator(item.creator);
  if (creator) add(creators, creator);
  const source = normalizeTasteSource(item.source);
  if (source) sources[source] = roundWeight((sources[source] ?? 0) + delta);
  return sanitizeTasteState(
    { ...base, updatedAt: new Date(now).toISOString(), topics, creators, sources },
    now
  );
}

// ---------------------------------------------------------------------------
// Safety (always evaluated before taste)
// ---------------------------------------------------------------------------

const NSFW_PATTERN =
  /\b(nsfw|porn|porno|pornography|xxx|hentai|nude|nudes|nudity|erotic|erotica|sexual|sex|sexy|onlyfans|fetish|bdsm|camgirl|camgirls|escort|escorts|explicit|r18|lewd|topless|lingerie|sensual|orgasm|masturbat\w*|nipples?)\b/i;
const NSFW_TAG_FRAGMENTS = [
  "nsfw",
  "porn",
  "xxx",
  "nude",
  "nudity",
  "sexual",
  "erotic",
  "hentai",
  "lewd",
  "onlyfans",
  "r18",
  "18+"
];

/**
 * Strict zero-NSFW gate. Any explicit flag, tag fragment or word match marks the
 * item unsafe. This check can never be overridden by positive taste weights.
 */
export function containsNsfwSignal(item: Pick<TasteItem, "isNsfw" | "tags" | "title" | "description">): boolean {
  if (item.isNsfw === true) return true;
  for (const tag of item.tags ?? []) {
    if (typeof tag !== "string") continue;
    const normalized = tag.trim().toLocaleLowerCase().replace(/^#+/, "");
    if (!normalized) continue;
    if (NSFW_TAG_FRAGMENTS.some((fragment) => normalized.includes(fragment))) return true;
  }
  const text = [item.title, item.description].filter((value): value is string => typeof value === "string").join(" ");
  return NSFW_PATTERN.test(text);
}

function ageRatingOf(item: Pick<TasteItem, "ageRating">): TasteAgeRating {
  return item.ageRating === "adult" || item.ageRating === "teen" ? item.ageRating : "general";
}

/** AgeTier gate: under-13/unverified see general only; teens add teen; adults see all. */
export function isAgeAllowed(item: Pick<TasteItem, "ageRating">, viewerTier?: AgeTier | null): boolean {
  const rating = ageRatingOf(item);
  if (rating === "general") return true;
  if (!viewerTier || viewerTier === "UNDER_13" || viewerTier === "UNVERIFIED") return false;
  if (viewerTier === "TEEN_13_17") return rating === "teen";
  return true;
}

/** Safety gate used by every feed before any taste re-ranking. */
export function isTasteItemSafe(item: TasteItem, viewerTier?: AgeTier | null): boolean {
  if (containsNsfwSignal(item)) return false;
  return isAgeAllowed(item, viewerTier);
}

// ---------------------------------------------------------------------------
// Mood / topic filter
// ---------------------------------------------------------------------------

export const MOOD_TOPICS = ["all", "tech", "science", "art", "music", "calm", "learning"] as const;
export type MoodTopic = (typeof MOOD_TOPICS)[number];

export const MOOD_LABELS: Record<MoodTopic, string> = {
  all: "All",
  tech: "Tech",
  science: "Science",
  art: "Art",
  music: "Music",
  calm: "Calm",
  learning: "Learning"
};

const MOOD_ICONS: Record<MoodTopic, string> = {
  all: "sparkles-outline",
  tech: "hardware-chip-outline",
  science: "flask-outline",
  art: "color-palette-outline",
  music: "musical-notes-outline",
  calm: "leaf-outline",
  learning: "school-outline"
};

export function moodIcon(mood: MoodTopic): string {
  return MOOD_ICONS[mood];
}

/** Topic tag used for the server-side Reels topic filter when a mood is selected. */
export const MOOD_QUERY_TOPICS: Record<Exclude<MoodTopic, "all">, readonly string[]> = {
  tech: ["tech", "technology", "coding", "code", "programming", "software", "ai", "gadget", "gadgets", "developer", "dev", "computer", "computers", "robotics", "startup", "engineering", "cyber", "hardware"],
  science: ["science", "physics", "chemistry", "biology", "space", "astronomy", "nature", "research", "experiment", "math", "mathematics", "environment", "climate", "medicine", "health", "cosmos"],
  art: ["art", "drawing", "painting", "illustration", "design", "photography", "craft", "crafts", "sculpture", "animation", "comics", "artist", "sketch", "digitalart"],
  music: ["music", "song", "songs", "guitar", "piano", "singing", "singer", "band", "concert", "beat", "beats", "producer", "vinyl", "melody", "rap", "hiphop", "lofi"],
  calm: ["calm", "relax", "relaxing", "meditation", "mindfulness", "yoga", "sleep", "asmr", "peaceful", "wellness", "breathing", "ambient", "slow", "sunset", "ocean", "rain", "quiet", "cozy"],
  learning: ["learning", "learn", "education", "educational", "tutorial", "howto", "lesson", "lessons", "study", "course", "lecture", "history", "diy", "explained", "guide", "tips", "school", "university", "knowledge"]
};

export function isMoodTopic(raw: unknown): raw is MoodTopic {
  return typeof raw === "string" && (MOOD_TOPICS as readonly string[]).includes(raw);
}

export function moodLabel(mood: MoodTopic): string {
  return MOOD_LABELS[mood] ?? "All";
}

function tokenizeForMood(text: string | null | undefined): string[] {
  if (!text) return [];
  return text
    .toLocaleLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
}

/** True when the item's tags/title/description match the selected mood topic. */
export function itemMatchesMood(
  item: Pick<TasteItem, "tags" | "title" | "description">,
  mood: MoodTopic | null | undefined
): boolean {
  if (!mood || mood === "all") return true;
  const keywords = new Set<string>(MOOD_QUERY_TOPICS[mood]);
  const tagTokens: string[] = [];
  for (const tag of item.tags ?? []) {
    const normalized = normalizeTopic(tag);
    if (!normalized) continue;
    tagTokens.push(normalized);
    for (const part of normalized.split(/[-_]+/)) if (part) tagTokens.push(part);
    // Hashtags such as #learncoding contain a keyword as a prefix.
    for (const keyword of keywords) {
      if (normalized.startsWith(keyword)) return true;
    }
  }
  const textTokens = [...tokenizeForMood(item.title), ...tokenizeForMood(item.description)];
  for (const token of [...tagTokens, ...textTokens]) {
    if (keywords.has(token)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Scoring / ranking
// ---------------------------------------------------------------------------

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** Deterministic 0..1 hash of a string (FNV-1a 32-bit), used for fresh discovery. */
export function stableUnitHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 0x1_0000_0000;
}

/** Freshness component: 1 for brand-new items, fading with a 48-hour time constant. */
export function discoveryFreshness(createdAt: string | null | undefined, now: number): number {
  if (!createdAt) return 0.5;
  const created = Date.parse(createdAt);
  if (!Number.isFinite(created)) return 0.5;
  const ageHours = Math.max(0, now - created) / 3_600_000;
  return Math.exp(-ageHours / 48);
}

/** 0..1 fresh safe discovery value, deterministic for a given item and clock. */
export function discoveryScore(item: Pick<TasteItem, "id" | "createdAt">, now: number = Date.now()): number {
  return clamp01(0.5 * stableUnitHash(item.id) + 0.5 * discoveryFreshness(item.createdAt, now));
}

/** 70% taste match + 30% fresh discovery. */
export function blendTasteScore(match: number, discovery: number): number {
  return TASTE_MATCH_SHARE * clamp01(match) + TASTE_DISCOVERY_SHARE * clamp01(discovery);
}

/** Raw taste match in 0..1 derived from topic, creator and source weights. */
export function tasteMatchForItem(item: TasteItem, state: TasteState): { match: number; topic: string | null } {
  const topics = collectTasteTopics(item);
  let topicSum = 0;
  let topicCount = 0;
  let bestTopic: string | null = null;
  let bestTopicWeight = 0;
  for (const topic of topics) {
    const weight = state.topics[topic];
    if (typeof weight !== "number") continue;
    topicSum += weight;
    topicCount += 1;
    if (weight > bestTopicWeight) {
      bestTopicWeight = weight;
      bestTopic = topic;
    }
  }
  const topicAvg = topicCount > 0 ? topicSum / topicCount : 0;
  const creator = normalizeCreator(item.creator);
  const creatorWeight = creator ? state.creators[creator] ?? 0 : 0;
  const source = normalizeTasteSource(item.source);
  const sourceWeight = source ? state.sources[source] ?? 0 : 0;
  const raw = 0.6 * topicAvg + 0.25 * creatorWeight + 0.15 * sourceWeight;
  const match = clamp01(0.5 + raw / 12);
  return { match, topic: bestTopicWeight >= 1.5 ? bestTopic : null };
}

/**
 * Scores one item. Safety is evaluated first and cannot be outweighed by any
 * positive taste weight; reported items stay hidden.
 */
export function scoreTasteItem(item: TasteItem, state: TasteState, now: number = Date.now()): TasteScore {
  const safe = isTasteItemSafe(item);
  const hidden = isTasteItemHidden(state, item.id);
  const { match, topic } = tasteMatchForItem(item, state);
  const discovery = discoveryScore(item, now);
  const score = blendTasteScore(match, discovery);
  const reason = safe && !hidden && topic && match > 0.5 ? `Because you like #${topic}` : null;
  return { allowed: safe, hidden, match, discovery, score, topic: reason ? topic : null, reason };
}

export interface RankedTasteItem<T extends TasteItem> {
  item: T;
  score: TasteScore;
}

/**
 * Filters with hard safety + local hidden items, applies the optional mood
 * filter, then orders the feed. `latest` preserves the original order entirely
 * (no taste re-ranking); `forYou` sorts by the 70/30 blend.
 */
export function rankTasteItems<T extends TasteItem>(
  items: readonly T[],
  state: TasteState,
  options: TasteRankOptions = {}
): Array<RankedTasteItem<T>> {
  const now = options.now ?? Date.now();
  const mode = options.mode ?? "forYou";
  const mood = options.mood ?? "all";
  const ranked: Array<RankedTasteItem<T> & { originalIndex: number }> = [];
  items.forEach((item, originalIndex) => {
    if (!isTasteItemSafe(item, options.viewerTier)) return;
    if (isTasteItemHidden(state, item.id)) return;
    if (mood !== "all" && !itemMatchesMood(item, mood)) return;
    const score = scoreTasteItem(item, state, now);
    ranked.push({ item, score, originalIndex });
  });
  if (mode === "forYou") {
    ranked.sort((a, b) => b.score.score - a.score.score || a.originalIndex - b.originalIndex);
  }
  return ranked.map(({ item, score }) => ({
    item,
    // "Latest" bypasses taste re-ranking entirely, including reason chips.
    score: mode === "latest" ? { ...score, topic: null, reason: null } : score
  }));
}

/** Convenience wrapper returning only the ordered items. */
export function orderTasteItems<T extends TasteItem>(
  items: readonly T[],
  state: TasteState,
  options: TasteRankOptions = {}
): T[] {
  return rankTasteItems(items, state, options).map((entry) => entry.item);
}

/** Top positive topics, strongest first (used for diagnostics and chips). */
export function topTasteTopics(state: TasteState, limit = 5): Array<{ topic: string; weight: number }> {
  return Object.entries(state.topics)
    .filter(([, weight]) => weight > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, Math.max(0, limit))
    .map(([topic, weight]) => ({ topic, weight }));
}
