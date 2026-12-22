import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import {
  ActivityIndicator,
  Image,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  FadeIn,
  FadeInUp,
  FadeOutUp,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming
} from "react-native-reanimated";
import { io, type Socket } from "socket.io-client";
import { AppButton, Avatar, GlassSurface, Pill } from "../components/Primitives";
import { AgeVerifierModal } from "./AgeVerifierModal";
import { FeedModeToggle, MoodFilterBar, TasteReasonChip } from "./FeedControls";
import { LiveRoomsSheet } from "./LiveRoomsSheet";
import { ReelCommentsSheet, paletteFor } from "./ReelCommentsSheet";
import { PeerTubePlayer } from "./PeerTubePlayer";
import { AtprotoVideoPlayer } from "./AtprotoVideoPlayer";
import { ReelPlayer } from "./ReelPlayer";
import { MotionSystem } from "../motion/MotionSystem";
import type { ExternalCommentsSheetProps } from "./ExternalCommentsSheet";
import {
  ApiError,
  bookmarkExternalItem,
  createComment,
  fetchExternalInteractionBatch,
  fetchAtprotoVideoFeed,
  fetchPeerTubeFeed,
  fetchReelComments,
  fetchReels,
  followUser,
  getApiOrigin,
  getFeedHygiene,
  getGuestReelId,
  getReportedBlueskyIds,
  getReportedPeerTubeIds,
  getStoredAccessToken,
  likeExternalItem,
  recordReelView,
  removeReaction,
  rememberReportedBlueskyId,
  rememberReportedPeerTubeId,
  reportBlueskyPost,
  reportPeerTubeVideo,
  saveFeedHygiene,
  saveReel,
  unbookmarkExternalItem,
  unfollowUser,
  unlikeExternalItem,
  unsaveReel,
  updateReaction,
  type ExternalInteractionSummary,
  type GuestReelQuota,
  type ReelComment,
  type ReelItem,
  type UserProfile
} from "../services/api";
import {
  EMPTY_FEED_HYGIENE,
  blueskyAuthorKey,
  blueskyItemKey,
  filterFeedHygiene,
  peerTubeAuthorKey,
  peerTubeItemKey,
  withHiddenItem,
  vyzuAuthorKey,
  vyzuItemKey,
  type FeedHygieneState
} from "../services/feed-hygiene";
import {
  markExternalIdsSeen,
  readActiveVault,
  sanitizeSeenExternalIds,
  subscribeVault,
  type VaultSnapshot
} from "../services/local-vault";
import {
  atprotoItemToReel,
  makeFeedSeed,
  mergeUniqueById,
  shouldLoadNextCursor
} from "../services/external-feed";
import { usePreferences, type FeedMode } from "../services/preferences";
import {
  emptyTasteState,
  rankTasteItems,
  type MoodTopic,
  type TasteItem,
  type TasteSignal,
  type TasteState
} from "../services/taste-engine";
import {
  forgetSavedPointer,
  recordTasteSignal,
  rememberSavedReel,
  rememberWatchedReel,
  tasteItemFromReel,
  undoTasteSignal
} from "../services/taste-store";
import { colors } from "../theme/tokens";
import {
  webSnapContainerStyle,
  webSnapSlideStyle,
  webStickyStyle,
  webVerticalScrollStyle
} from "../theme/web-scroll";

const ExternalCommentsSheet = lazy(() => import("./ExternalCommentsSheet"));
const PRESET_TOPICS = ["Reels", "Video", "Dance", "Music", "Animation", "Cats", "Food", "Art", "Film"];
const QUICK_REACTIONS = ["❤️", "😂", "🔥", "👏", "✨", "😍"];

type ReelAck = { ok: boolean; error?: string; viewerCount?: number; comment?: ReelComment };
type ReelReactionEvent = { postId: string; userId: string; username: string; emoji: string; createdAt: string };
type FloatingReaction = { id: string; emoji: string; left: number };

function formatCount(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}K`;
  return String(value);
}

/** PeerTube and AT Protocol videos share the external interaction lifecycle. */
function isExternalReel(item: ReelItem | null | undefined): boolean {
  return item?.source === "peertube" || item?.source === "atproto_video";
}

/** External interaction namespace for a Reel (AT Protocol maps to Bluesky). */
function externalSlugFor(item: ReelItem): "peertube" | "bluesky" {
  return item.source === "peertube" ? "peertube" : "bluesky";
}

export function ReelsScreen({
  onNotice,
  authenticated,
  user,
  onSignIn,
  onCreateReel,
  onReelsCountChange,
  onOpenSettings,
  onUserUpdate,
  focusReelId = null,
  onFocusHandled
}: {
  onNotice: (message: string) => void;
  authenticated: boolean;
  user: UserProfile | null;
  onSignIn: () => void;
  onCreateReel: () => void;
  onReelsCountChange: (count: number) => void;
  onOpenSettings: () => void;
  onUserUpdate?: (user: UserProfile) => void;
  /** Re-open a local Watched/Saved native reel pointer from Search Vyzu. */
  focusReelId?: string | null;
  onFocusHandled?: () => void;
}) {
  const { prefs, update, recordReelView: recordLocalReelView } = usePreferences();
  const [reels, setReels] = useState<ReelItem[]>([]);
  const [serverTopics, setServerTopics] = useState<string[]>([]);
  const [topic, setTopic] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [muted, setMuted] = useState(Platform.OS === "web");
  const [progress, setProgress] = useState(0);
  const [clearMode, setClearMode] = useState(false);
  const autoScroll = prefs.reelsAutoScroll;
  const [showLimitGate, setShowLimitGate] = useState(false);
  const [showTuner, setShowTuner] = useState(false);
  const [liveVisible, setLiveVisible] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatDraft, setChatDraft] = useState("");
  const [liveComments, setLiveComments] = useState<ReelComment[]>([]);
  const [floating, setFloating] = useState<FloatingReaction[]>([]);
  const [viewerCount, setViewerCount] = useState(0);
  const [someoneTyping, setSomeoneTyping] = useState(false);
  const [socketReady, setSocketReady] = useState(false);
  const [commentsPost, setCommentsPost] = useState<ReelItem | null>(null);
  const [comments, setComments] = useState<ReelComment[]>([]);
  const [commentsLoading, setCommentsLoading] = useState(false);
  const [commentsDraft, setCommentsDraft] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const [guestQuota, setGuestQuota] = useState<GuestReelQuota | null>(null);
  const [guestBlocked, setGuestBlocked] = useState(false);
  const [ageGateVisible, setAgeGateVisible] = useState(false);
  const [playingPeerId, setPlayingPeerId] = useState<string | null>(null);
  const [peerInteractions, setPeerInteractions] = useState<Record<string, ExternalInteractionSummary>>({});
  const peerInteractionsRef = useRef<Record<string, ExternalInteractionSummary>>({});
  /** Compact seen-ID ring buffer (max 500 tiny ids) mirrored from the vault. */
  const [seenIds, setSeenIds] = useState<string[]>([]);
  const seenIdsRef = useRef<string[]>([]);
  /**
   * Frozen copy of seen IDs taken when the feed batch loaded. Live mark-seen
   * updates must never reorder the currently open reel, so ordering only
   * changes on the next load/rotation.
   */
  const [seenSnapshot, setSeenSnapshot] = useState<string[]>([]);
  const externalSeedRef = useRef("");
  const externalCursorsRef = useRef<{ peertube: string | null; atproto: string | null }>({
    peertube: null,
    atproto: null
  });
  const [rotation, setRotation] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState<"peertube" | "atproto" | null>(null);
  const [externalCommentsTarget, setExternalCommentsTarget] = useState<ReelItem | null>(null);
  const [reportingId, setReportingId] = useState<string | null>(null);
  const [webStageHeight, setWebStageHeight] = useState(0);
  // Private on-device taste + cached vault snapshot (never uploaded).
  const feedMode: FeedMode = prefs.feedMode;
  const setFeedMode = useCallback((mode: FeedMode) => update({ feedMode: mode }), [update]);
  const [mood, setMood] = useState<MoodTopic>("all");
  const [taste, setTaste] = useState<TasteState>(() => emptyTasteState());
  const [hygiene, setHygiene] = useState<FeedHygieneState>(EMPTY_FEED_HYGIENE);
  const hygieneRef = useRef<FeedHygieneState>(EMPTY_FEED_HYGIENE);
  const openedReelsRef = useRef<Set<string>>(new Set());
  const skippedReelsRef = useRef<Set<string>>(new Set());
  const reelShownAtRef = useRef(Date.now());
  const lastOrderedKeyRef = useRef("");

  const applyPeerInteraction = useCallback((summary: ExternalInteractionSummary) => {
    peerInteractionsRef.current = { ...peerInteractionsRef.current, [summary.externalId]: summary };
    setPeerInteractions(peerInteractionsRef.current);
  }, []);

  const heartScale = useSharedValue(0);
  const reelScrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const pendingPeerPlayRef = useRef<string | null>(null);
  const webStageRef = useRef<ComponentRef<typeof View>>(null);
  const socketRef = useRef<Socket | null>(null);
  const activeReelIdRef = useRef<string | null>(null);
  const commentsPostIdRef = useRef<string | null>(null);
  const seenCommentIdsRef = useRef<Set<string>>(new Set());
  const overlayTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const viewedRef = useRef<Set<string>>(new Set());
  const typingClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingEmitRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localTypingReelRef = useRef<string | null>(null);
  const { height } = useWindowDimensions();

  const signalTaste = useCallback((signal: TasteSignal, item: TasteItem) => {
    void recordTasteSignal(signal, item).catch(() => undefined);
  }, []);

  // Private taste state lives only in the encrypted local vault.
  useEffect(() => {
    let active = true;
    const applySnapshot = (snapshot: VaultSnapshot | null) => {
      if (!active || !snapshot) return;
      setTaste(snapshot.taste);
      setSeenIds(snapshot.seenExternalIds);
      seenIdsRef.current = snapshot.seenExternalIds;
    };
    void readActiveVault().then(applySnapshot).catch(() => undefined);
    const unsubscribe = subscribeVault((event) => applySnapshot(event.snapshot));
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Device-local muted authors + hidden cards, shared with Home.
  useEffect(() => {
    let active = true;
    void getFeedHygiene().then((loaded) => {
      if (!active) return;
      hygieneRef.current = loaded;
      setHygiene(loaded);
    });
    return () => { active = false; };
  }, []);

  const updateHygiene = useCallback((mutator: (current: FeedHygieneState) => FeedHygieneState) => {
    setHygiene((current) => {
      const next = mutator(current);
      if (next === current) return current;
      hygieneRef.current = next;
      void saveFeedHygiene(next);
      return next;
    });
  }, []);

  /**
   * Marks external item IDs as seen. The in-memory ring buffer updates
   * immediately while only the compact ID list is persisted in the encrypted
   * vault (never any media or captions).
   */
  const markSeen = useCallback((ids: readonly string[]) => {
    const clean = ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    if (!clean.length) return;
    const merged = sanitizeSeenExternalIds([...seenIdsRef.current, ...clean]);
    seenIdsRef.current = merged;
    setSeenIds(merged);
    void markExternalIdsSeen(clean).catch(() => undefined);
  }, []);

  // Open/Play +2 (deduped per session) and a tiny encrypted Watched pointer.
  const noteReelOpen = useCallback((target: ReelItem) => {
    if (isExternalReel(target)) markSeen([target.id]);
    if (openedReelsRef.current.has(target.id)) return;
    openedReelsRef.current.add(target.id);
    signalTaste("open", tasteItemFromReel(target));
    void rememberWatchedReel(target).catch(() => undefined);
  }, [markSeen, signalTaste]);

  // Quick skip -4: swiping away before a reel has had a chance to be watched.
  const noteSkipIfQuick = useCallback(() => {
    const currentId = activeReelIdRef.current;
    if (!currentId || skippedReelsRef.current.has(currentId)) return;
    if (Date.now() - reelShownAtRef.current >= 2500) return;
    const target = reels.find((item) => item.id === currentId);
    if (!target) return;
    skippedReelsRef.current.add(currentId);
    signalTaste("skip", tasteItemFromReel(target));
  }, [reels, signalTaste]);

  // Zero-storage lifecycle + on-device ranking: muted/hidden cards, strict
  // safety (zero-NSFW + AgeTier) and mood always apply first. "For You" then
  // re-ranks with 70% taste + 30% fresh discovery; "Latest" keeps feed order.
  const viewerTier = user?.ageTier ?? null;
  const rankedReels = useMemo(() => {
    const visible = filterFeedHygiene(reels, hygiene, (item) => ({
      authorKeys: [
        item.source === "peertube"
          ? peerTubeAuthorKey(item.instance, item.channel?.name ?? item.channel?.displayName ?? item.author?.username)
          : item.source === "atproto_video"
            ? blueskyAuthorKey(item.channel?.name ?? item.author?.username)
            : vyzuAuthorKey(item.author.id, item.author.username)
      ],
      itemKeys: [
        item.source === "peertube"
          ? peerTubeItemKey(item.externalId, item.id)
          : item.source === "atproto_video"
            ? blueskyItemKey(item.externalId ?? item.id)
            : vyzuItemKey(item.id)
      ]
    }));
    return rankTasteItems(
      visible.map((item) => ({ ...tasteItemFromReel(item), reel: item })),
      taste,
      { mode: feedMode, mood, viewerTier }
    );
  }, [reels, hygiene, taste, feedMode, mood, viewerTier]);
  // Already-seen external videos are strictly pushed to the bottom of the
  // ranked order (never removed mid-session, so the open reel cannot jump).
  const orderedReels = useMemo(() => {
    const ranked = rankedReels.map((entry) => entry.item.reel);
    if (seenSnapshot.length === 0) return ranked;
    const seenSet = new Set(seenSnapshot);
    const unseen = ranked.filter((item) => !seenSet.has(item.id));
    const seen = ranked.filter((item) => seenSet.has(item.id));
    return [...unseen, ...seen];
  }, [rankedReels, seenSnapshot]);
  // "You're caught up" when every external video in the batch has been seen
  // and the backend has no deeper cursor left to auto-page through.
  const allExternalSeen = useMemo(() => {
    const external = reels.filter(isExternalReel);
    if (external.length === 0) return false;
    const seenSet = new Set(seenSnapshot);
    return external.every((item) => seenSet.has(item.id));
  }, [reels, seenSnapshot]);
  const orderedIdsKey = useMemo(() => orderedReels.map((item) => item.id).join("|"), [orderedReels]);
  const reel = orderedReels[index] ?? null;
  const currentReason = feedMode === "forYou" && reel
    ? rankedReels.find((entry) => entry.item.reel.id === reel.id)?.score.reason ?? null
    : null;
  const externalReelSummary = isExternalReel(reel) ? peerInteractions[reel?.id ?? ""] : undefined;
  const reelLiked = reel ? (isExternalReel(reel) ? externalReelSummary?.likedByMe ?? false : reel.liked) : false;
  const reelSaved = reel ? (isExternalReel(reel) ? externalReelSummary?.bookmarkedByMe ?? false : reel.saved) : false;
  const reelLikeCount = reel ? reel.likes + (externalReelSummary?.vyzuLikesCount ?? 0) : 0;
  const reelCommentCount = reel ? reel.comments + (externalReelSummary?.commentsCount ?? 0) : 0;
  const ownReels = reels.filter((item) => item.author.isSelf).length;
  const playerHeight = Math.min(height - 150, 840);
  const stageHeight = Math.max(webStageHeight || playerHeight, 1);

  const scrollReelsTo = useCallback((targetIndex: number, animated = true) => {
    if (Platform.OS !== "web" || webStageHeight <= 0) return;
    reelScrollRef.current?.scrollTo({ y: targetIndex * webStageHeight, animated });
  }, [webStageHeight]);

  const handleWebReelScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (Platform.OS !== "web" || webStageHeight <= 0 || orderedReels.length === 0) return;
    const offset = event.nativeEvent.contentOffset.y;
    const nextIndex = Math.max(0, Math.min(orderedReels.length - 1, Math.round(offset / webStageHeight)));
    setIndex((current) => (current === nextIndex ? current : nextIndex));
  }, [orderedReels.length, webStageHeight]);

  // Measure the actual web stage after Reels finish loading (View onLayout can
  // be skipped on some web/Safari update paths, so observe the DOM node too).
  const hasWebReels = Platform.OS === "web" && orderedReels.length > 0;
  useEffect(() => {
    if (!hasWebReels) return;
    const node = webStageRef.current as unknown as HTMLElement | null;
    if (!node || typeof node.getBoundingClientRect !== "function") return;
    const measure = () => {
      const nextHeight = Math.max(320, Math.floor(node.getBoundingClientRect().height));
      setWebStageHeight((current) => (current === nextHeight ? current : nextHeight));
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [hasWebReels]);

  const scheduleOverlay = useCallback((callback: () => void, delay: number) => {
    const timer = setTimeout(() => {
      overlayTimersRef.current.delete(timer);
      callback();
    }, delay);
    overlayTimersRef.current.add(timer);
  }, []);

  useEffect(() => {
    return () => {
      for (const timer of overlayTimersRef.current) clearTimeout(timer);
      overlayTimersRef.current.clear();
      if (typingClearRef.current) clearTimeout(typingClearRef.current);
      if (typingEmitRef.current) clearTimeout(typingEmitRef.current);
    };
  }, []);

  const registerIncomingComment = useCallback((comment: ReelComment) => {
    if (seenCommentIdsRef.current.has(comment.id)) return;
    seenCommentIdsRef.current.add(comment.id);
    setReels((current) => current.map((item) => item.id === comment.postId
      ? { ...item, comments: item.comments + 1 }
      : item));
    if (activeReelIdRef.current === comment.postId) {
      setLiveComments((current) => [...current.slice(-4), comment]);
      scheduleOverlay(() => {
        setLiveComments((current) => current.filter((item) => item.id !== comment.id));
      }, 7000);
    }
    if (commentsPostIdRef.current === comment.postId) {
      setComments((current) => current.some((item) => item.id === comment.id) ? current : [...current, comment]);
    }
  }, [scheduleOverlay]);

  const pushFloating = useCallback((emoji: string) => {
    const entry: FloatingReaction = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      emoji,
      left: 10 + Math.random() * 64
    };
    setFloating((current) => [...current.slice(-8), entry]);
    scheduleOverlay(() => {
      setFloating((current) => current.filter((item) => item.id !== entry.id));
    }, 2200);
  }, [scheduleOverlay]);

  /**
   * Fetches one rotating PeerTube page, auto-requesting the next cursor when
   * an entire batch was already seen so fresh videos appear first.
   */
  const fetchPeerTubeBatch = useCallback(async (seed: string, cursor: string | null, hidden: Set<string>): Promise<ReelItem[]> => {
    let collected: ReelItem[] = [];
    let nextCursor = cursor;
    let pages = 0;
    for (;;) {
      const feed = await fetchPeerTubeFeed({ seed, cursor: nextCursor, rotate: true, limit: 24 });
      if (feed.reason === "UNDER_13_RESTRICTED") {
        collected = [];
        nextCursor = null;
        break;
      }
      collected = mergeUniqueById(
        collected,
        (feed.items ?? []).filter((item) => !hidden.has(item.id)),
        (item) => item.id
      );
      nextCursor = feed.cursor ?? null;
      pages += 1;
      const seen = new Set(seenIdsRef.current);
      const unseenCount = collected.filter((item) => !seen.has(item.id)).length;
      if (!shouldLoadNextCursor({ batchSize: collected.length, unseenCount, cursor: nextCursor, pagesFetched: pages })) break;
    }
    externalCursorsRef.current.peertube = nextCursor;
    return collected;
  }, []);

  /** Same rotation/auto-paging rules for AT Protocol / Skylight short videos. */
  const fetchAtprotoBatch = useCallback(async (seed: string, cursor: string | null, hidden: Set<string>): Promise<ReelItem[]> => {
    let collected: ReelItem[] = [];
    let nextCursor = cursor;
    let pages = 0;
    for (;;) {
      const feed = await fetchAtprotoVideoFeed({ seed, cursor: nextCursor, rotate: true, limit: 24 });
      if (feed.reason === "UNDER_13_RESTRICTED") {
        collected = [];
        nextCursor = null;
        break;
      }
      const mapped: ReelItem[] = [];
      for (const item of feed.items ?? []) {
        if (hidden.has(item.id)) continue;
        const mappedReel = atprotoItemToReel(item);
        if (mappedReel) mapped.push(mappedReel);
      }
      collected = mergeUniqueById(collected, mapped, (item) => item.id);
      nextCursor = feed.cursor ?? null;
      pages += 1;
      const seen = new Set(seenIdsRef.current);
      const unseenCount = collected.filter((item) => !seen.has(item.id)).length;
      if (!shouldLoadNextCursor({ batchSize: collected.length, unseenCount, cursor: nextCursor, pagesFetched: pages })) break;
    }
    externalCursorsRef.current.atproto = nextCursor;
    return collected;
  }, []);

  const filterByTopic = useCallback((items: ReelItem[]): ReelItem[] => {
    const topicNeedle = topic?.toLowerCase().replace(/^#/, "");
    if (!topicNeedle) return items;
    return items.filter((item) => {
      const haystack = `${item.title ?? item.caption} ${item.tags.join(" ")}`.toLowerCase();
      return item.tags.includes(topicNeedle) || haystack.includes(topicNeedle);
    });
  }, [topic]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    setIndex(0);
    activeReelIdRef.current = null;
    setGuestBlocked(false);
    // Freeze the seen set for this batch so a reel opened moments ago keeps
    // its position until the user rotates or reloads the feed.
    const seenAtLoad = [...seenIdsRef.current];
    setSeenSnapshot(seenAtLoad);
    const seed = makeFeedSeed();
    externalSeedRef.current = seed;
    externalCursorsRef.current = { peertube: null, atproto: null };
    const load = async () => {
      if (authenticated) {
        setGuestQuota(null);
        const canLoadExternal = Boolean(user && user.ageTier !== "UNDER_13");
        const [base, peerHiddenIds, blueskyHiddenIds] = await Promise.all([
          fetchReels(topic ?? undefined),
          canLoadExternal ? getReportedPeerTubeIds() : Promise.resolve([] as string[]),
          canLoadExternal ? getReportedBlueskyIds() : Promise.resolve([] as string[])
        ]);
        if (!canLoadExternal) return { base, externalItems: [] as ReelItem[] };
        const [peerItems, atprotoItems] = await Promise.all([
          fetchPeerTubeBatch(seed, null, new Set(peerHiddenIds)).catch(() => [] as ReelItem[]),
          fetchAtprotoBatch(seed, null, new Set(blueskyHiddenIds)).catch(() => [] as ReelItem[])
        ]);
        return { base, externalItems: filterByTopic([...peerItems, ...atprotoItems]) };
      }
      const guestId = await getGuestReelId();
      const base = await fetchReels(topic ?? undefined, guestId);
      return { base, externalItems: [] as ReelItem[] };
    };
    void load()
      .then(({ base: { items, topics: fetchedTopics, guest }, externalItems }) => {
        if (!active) return;
        setReels([...items, ...externalItems]);
        setServerTopics(fetchedTopics);
        if (Platform.OS === "web") reelScrollRef.current?.scrollTo({ y: 0, animated: false });
        if (!authenticated) {
          const quota = guest ?? { limit: 20, watched: 0, remaining: 20, requiresSignIn: false };
          setGuestQuota(quota);
          setGuestBlocked(quota.requiresSignIn);
        }
        onReelsCountChange(items.length);
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : "Could not load Reels.");
      })
      .finally(() => {
        if (active) {
          setLoading(false);
          setLoaded(true);
        }
      });
    return () => { active = false; };
  }, [authenticated, topic, refreshKey, rotation, onReelsCountChange, user?.id, user?.ageTier, fetchAtprotoBatch, fetchPeerTubeBatch, filterByTopic]);

  /** "You're caught up · Load older": pull the next deeper cursor (or re-seed). */
  const loadOlderExternal = useCallback(async () => {
    if (loadingOlder) return;
    const cursors = externalCursorsRef.current;
    const kind: "peertube" | "atproto" = cursors.peertube ? "peertube" : cursors.atproto ? "atproto" : "peertube";
    setLoadingOlder(kind);
    try {
      const cursor = cursors[kind];
      const seed = cursor && externalSeedRef.current ? externalSeedRef.current : makeFeedSeed();
      if (!cursor) externalSeedRef.current = seed;
      const more = kind === "peertube"
        ? await fetchPeerTubeBatch(seed, cursor, new Set(await getReportedPeerTubeIds()))
        : await fetchAtprotoBatch(seed, cursor, new Set(await getReportedBlueskyIds()));
      const mergeable = filterByTopic(more);
      // The deeper page is fresh content: snapshot seen IDs first so it lands
      // above the already-watched videos.
      setSeenSnapshot(seenIdsRef.current);
      setReels((current) => mergeUniqueById(current, mergeable, (item) => item.id));
    } catch {
      // Keep the current batch; the pill can be tapped again.
    } finally {
      setLoadingOlder(null);
    }
  }, [fetchAtprotoBatch, fetchPeerTubeBatch, filterByTopic, loadingOlder]);

  useEffect(() => {
    // Preview mode has no account to persist verification, so explain the
    // sign-in path while still allowing strict safe-only browsing.
    if (!authenticated) {
      setAgeGateVisible(true);
      return;
    }
    if (!user) return;
    if (!user.ageTier || user.ageTier === "UNVERIFIED" || user.ageTier === "UNDER_13") setAgeGateVisible(true);
  }, [authenticated, user?.id, user?.ageTier]);

  const externalReelKey = useMemo(
    () => reels
      .filter(isExternalReel)
      .map((item) => `${externalSlugFor(item)}:${item.id}`)
      .sort()
      .join("|"),
    [reels]
  );

  useEffect(() => {
    if (!authenticated || !externalReelKey) {
      peerInteractionsRef.current = {};
      setPeerInteractions({});
      return;
    }
    let active = true;
    const items = externalReelKey.split("|").map((entry) => {
      const separator = entry.indexOf(":");
      const source = entry.slice(0, separator) === "peertube" ? "peertube" as const : "bluesky" as const;
      return { source, externalId: entry.slice(separator + 1) };
    });
    void fetchExternalInteractionBatch(items)
      .then((result) => {
        if (!active) return;
        const next = { ...peerInteractionsRef.current };
        for (const summary of result.items) next[summary.externalId] = summary;
        peerInteractionsRef.current = next;
        setPeerInteractions(next);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [authenticated, externalReelKey]);

  // Keep the reel the viewer is currently watching anchored when an on-device
  // re-rank (mode/mood/like/not-interested) reorders or filters the list.
  useEffect(() => {
    const orderChanged = lastOrderedKeyRef.current !== orderedIdsKey;
    lastOrderedKeyRef.current = orderedIdsKey;
    if (!orderChanged) return;
    if (orderedReels.length === 0) {
      if (index !== 0) setIndex(0);
      return;
    }
    const activeId = activeReelIdRef.current;
    const foundIndex = activeId ? orderedReels.findIndex((item) => item.id === activeId) : -1;
    const target = foundIndex >= 0 ? foundIndex : Math.min(index, orderedReels.length - 1);
    if (target !== index) {
      setIndex(target);
      if (Platform.OS === "web") reelScrollRef.current?.scrollTo({ y: target * stageHeight, animated: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderedIdsKey, index, stageHeight]);

  // Re-open a native/Pixelfed reel from a local Watched pointer (Search Vyzu).
  useEffect(() => {
    if (!focusReelId || !loaded) return;
    const found = orderedReels.findIndex((item) => item.id === focusReelId);
    if (found >= 0) {
      setIndex(found);
      if (Platform.OS === "web") reelScrollRef.current?.scrollTo({ y: found * stageHeight, animated: false });
      onFocusHandled?.();
      return;
    }
    if (reels.some((item) => item.id === focusReelId)) {
      if (mood !== "all") {
        setMood("all");
        return;
      }
      if (feedMode !== "forYou") {
        setFeedMode("forYou");
        return;
      }
    }
    onNotice("That reel isn’t in the live feed right now. It stays in your local Watched & Saved pointers.");
    onFocusHandled?.();
  }, [feedMode, focusReelId, loaded, mood, onFocusHandled, onNotice, orderedReels, reels, setFeedMode, stageHeight]);

  useEffect(() => {
    activeReelIdRef.current = reel?.id ?? null;
    reelShownAtRef.current = Date.now();
    // Viewing an external video counts as seen: it moves to the bottom of the
    // next batch instead of repeating. Ordering uses a frozen snapshot, so the
    // open reel never jumps while the viewer watches it.
    if (reel && isExternalReel(reel)) markSeen([reel.id]);
    // Moving to another Reel (or overlays closing) must never leave an old
    // PeerTube iframe alive in the background: clear the active embed first.
    const canAutoplay = Boolean(
      authenticated && user?.ageTier && user.ageTier !== "UNVERIFIED" && user.ageTier !== "UNDER_13"
    );
    // AT Protocol / Skylight videos auto-play in-app when they become the
    // active reel; PeerTube waits for an explicit tap (and age verification).
    setPlayingPeerId(reel?.source === "atproto_video" && canAutoplay ? reel.id : null);
    pendingPeerPlayRef.current = null;
    setPaused(false);
    setSpeed(1);
    setProgress(0);
    setLiveComments([]);
    setViewerCount(0);
    setSomeoneTyping(false);
  }, [reel?.id, markSeen, authenticated, user?.ageTier]);

  useEffect(() => {
    if (!authenticated) return;
    const token = getStoredAccessToken();
    if (!token) return;
    const socket = io(getApiOrigin(), {
      auth: { token },
      transports: ["websocket", "polling"]
    });
    socketRef.current = socket;
    socket.on("connect", () => setSocketReady(true));
    socket.on("disconnect", () => setSocketReady(false));
    socket.on("connect_error", () => setSocketReady(false));
    socket.on("reel:viewer-count", (event: { postId: string; viewerCount: number }) => {
      if (event.postId === activeReelIdRef.current) setViewerCount(event.viewerCount);
    });
    socket.on("reel:comment:new", (comment: ReelComment) => {
      registerIncomingComment(comment);
    });
    socket.on("reel:reaction", (event: ReelReactionEvent) => {
      if (event.postId === activeReelIdRef.current) pushFloating(event.emoji);
    });
    socket.on("reel:typing", (event: { postId: string; userId: string; isTyping: boolean }) => {
      if (event.postId !== activeReelIdRef.current || event.userId === user?.id) return;
      setSomeoneTyping(event.isTyping);
      if (typingClearRef.current) clearTimeout(typingClearRef.current);
      if (event.isTyping) {
        typingClearRef.current = setTimeout(() => setSomeoneTyping(false), 2500);
      }
    });
    return () => {
      socket.disconnect();
      socketRef.current = null;
      setSocketReady(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authenticated, user?.id]);

  useEffect(() => {
    const socket = socketRef.current;
    const postId = reel?.id;
    if (!socket || !postId) return;
    const join = () => {
      socket.emit("reel:join", { postId }, (ack: ReelAck) => {
        if (ack?.ok && ack.viewerCount !== undefined && activeReelIdRef.current === postId) {
          setViewerCount(ack.viewerCount);
        }
      });
    };
    if (socket.connected) join();
    else socket.once("connect", join);
    return () => {
      socket.off("connect", join);
      socket.emit("reel:leave", { postId });
    };
  }, [reel?.id, socketReady]);

  // Anti-addiction daily counter (stored only on this device).
  useEffect(() => {
    if (authenticated && reel?.id) recordLocalReelView(reel.id);
  }, [authenticated, recordLocalReelView, reel?.id]);

  useEffect(() => {
    if (!reel) return;
    const postId = reel.id;
    if (reel.source === "peertube") return;
    if (reel.source === "atproto_video") {
      // External AT Protocol videos have no Vyzu view counter; just record
      // the local open signal + tiny Watched pointer after a brief watch.
      const timer = setTimeout(() => noteReelOpen(reel), 1200);
      return () => clearTimeout(timer);
    }
    const timer = setTimeout(() => {
      if (viewedRef.current.has(postId)) return;
      viewedRef.current.add(postId);
      // Watched for 1.2s: +2 "open" taste signal + tiny Watched pointer (local only).
      noteReelOpen(reel);
      if (authenticated) {
        recordReelView(postId)
          .then(({ views }) => {
            setReels((current) => current.map((item) => item.id === postId ? { ...item, views: Math.max(item.views, views) } : item));
          })
          .catch(() => undefined);
        return;
      }
      void getGuestReelId()
        .then((guestId) => recordReelView(postId, guestId))
        .then(({ views, guest }) => {
          setReels((current) => current.map((item) => item.id === postId ? { ...item, views: Math.max(item.views, views) } : item));
          if (guest) setGuestQuota(guest);
        })
        .catch((cause: unknown) => {
          if (cause instanceof ApiError && cause.code === "GUEST_REEL_LIMIT_REACHED") {
            const quota = (cause.details as { guest?: GuestReelQuota } | null)?.guest;
            if (quota) setGuestQuota(quota);
            setGuestBlocked(true);
          }
        });
    }, 1200);
    return () => clearTimeout(timer);
  }, [reel?.id, authenticated, noteReelOpen]);

  const todayKey = new Date().toISOString().slice(0, 10);
  const todayIds = prefs.reelDayKey === todayKey ? prefs.reelDayIds : [];
  const dailyLimitReached = authenticated && todayIds.length >= prefs.reelsDailyLimit;

  useEffect(() => {
    if (!autoScroll || !reel || paused || clearMode || liveVisible || commentsPost || externalCommentsTarget || chatOpen) return;
    if (reel.source === "peertube" && playingPeerId === reel.id) return;
    if (!authenticated && guestQuota?.requiresSignIn) return;
    const timer = setInterval(() => {
      const target = orderedReels.length ? (index + 1) % orderedReels.length : 0;
      const nextReel = orderedReels[target];
      if (authenticated && nextReel && todayIds.length >= prefs.reelsDailyLimit && !todayIds.includes(nextReel.id)) {
        setShowLimitGate(true);
        return;
      }
      setIndex(target);
      scrollReelsTo(target);
    }, 15_000);
    return () => clearInterval(timer);
  }, [autoScroll, paused, clearMode, liveVisible, commentsPost, chatOpen, orderedReels, index, reel, authenticated, guestQuota?.requiresSignIn, todayIds, prefs.reelsDailyLimit, scrollReelsTo, playingPeerId]);

  const popHeart = () => {
    heartScale.value = withSequence(
      withSpring(1.25, MotionSystem.spring.bouncy),
      withTiming(0.82, { duration: 130 }),
      withTiming(0, { duration: 420 })
    );
  };

  const toggleLike = useCallback((target: ReelItem) => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    if (isExternalReel(target)) {
      const slug = externalSlugFor(target);
      const current = peerInteractionsRef.current[target.id];
      const base: ExternalInteractionSummary = current ?? {
        source: slug === "peertube" ? "PEERTUBE" : "BLUESKY",
        externalId: target.id,
        vyzuLikesCount: 0,
        likedByMe: false,
        bookmarkedByMe: false,
        commentsCount: 0
      };
      const nextLiked = !base.likedByMe;
      applyPeerInteraction({
        ...base,
        likedByMe: nextLiked,
        vyzuLikesCount: Math.max(0, base.vyzuLikesCount + (nextLiked ? 1 : -1))
      });
      const tasteItem = tasteItemFromReel(target);
      const request = nextLiked ? likeExternalItem(slug, target.id) : unlikeExternalItem(slug, target.id);
      void request
        .then((result) => {
          applyPeerInteraction({ ...base, likedByMe: result.likedByMe, vyzuLikesCount: result.vyzuLikesCount });
          // Like +3 (or balance it back on un-like); never leaves this device.
          if (result.likedByMe) signalTaste("like", tasteItem);
          else void undoTasteSignal("like", tasteItem).catch(() => undefined);
        })
        .catch((cause: unknown) => {
          applyPeerInteraction(base);
          onNotice(cause instanceof Error ? cause.message : "Could not update your like.");
        });
      return;
    }
    const nextLiked = !target.liked;
    const tasteItem = tasteItemFromReel(target);
    const apply = (liked: boolean) => setReels((current) => current.map((item) => item.id === target.id
      ? { ...item, liked, likes: Math.max(0, item.likes + (liked ? 1 : -1)) }
      : item));
    apply(nextLiked);
    if (nextLiked) {
      void updateReaction(target.id, "LIKE")
        .then(() => signalTaste("like", tasteItem))
        .catch((cause: unknown) => {
          apply(target.liked);
          onNotice(cause instanceof Error ? cause.message : "Could not like this reel.");
        });
    } else {
      void removeReaction(target.id)
        .then(() => { void undoTasteSignal("like", tasteItem).catch(() => undefined); })
        .catch((cause: unknown) => {
          apply(target.liked);
          onNotice(cause instanceof Error ? cause.message : "Could not remove your like.");
        });
    }
  }, [applyPeerInteraction, authenticated, onNotice, onSignIn, signalTaste]);

  const doubleTapLike = useCallback(() => {
    popHeart();
    if (!reel) return;
    if (isExternalReel(reel)) {
      if (!reelLiked) toggleLike(reel);
      return;
    }
    if (!reel.liked) toggleLike(reel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reel, reelLiked, toggleLike]);

  const toggleFollow = useCallback((target: ReelItem) => {
    if (target.author.isSelf) return;
    if (!authenticated) {
      onSignIn();
      return;
    }
    if (isExternalReel(target)) {
      onNotice("Following external creators isn’t available yet — open Source to follow them there.");
      return;
    }
    const next = !target.following;
    const apply = (following: boolean) => setReels((current) => current.map((item) => item.author.id === target.author.id
      ? { ...item, following, author: { ...item.author, following } }
      : item));
    apply(next);
    const request = next ? followUser(target.author.id) : unfollowUser(target.author.id);
    void request.catch((cause: unknown) => {
      apply(target.following);
      onNotice(cause instanceof Error ? cause.message : "Could not update follow.");
    });
  }, [authenticated, onNotice, onSignIn]);

  // Save/Bookmark +2 + tiny Saved pointer; un-save balances both locally.
  const noteReelSaved = useCallback((target: ReelItem, saved: boolean) => {
    const tasteItem = tasteItemFromReel(target);
    if (saved) {
      signalTaste("save", tasteItem);
      void rememberSavedReel(target).catch(() => undefined);
    } else {
      void undoTasteSignal("save", tasteItem).catch(() => undefined);
      void forgetSavedPointer(target.id).catch(() => undefined);
    }
  }, [signalTaste]);

  const toggleSave = useCallback((target: ReelItem) => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    if (isExternalReel(target)) {
      const slug = externalSlugFor(target);
      const current = peerInteractionsRef.current[target.id];
      const base: ExternalInteractionSummary = current ?? {
        source: slug === "peertube" ? "PEERTUBE" : "BLUESKY",
        externalId: target.id,
        vyzuLikesCount: 0,
        likedByMe: false,
        bookmarkedByMe: false,
        commentsCount: 0
      };
      const nextSaved = !base.bookmarkedByMe;
      applyPeerInteraction({ ...base, bookmarkedByMe: nextSaved });
      const request = nextSaved
        ? bookmarkExternalItem(slug, target.id, {
            title: target.title ?? target.caption ?? null,
            url: target.watchUrl ?? target.originalUrl ?? target.shareUrl ?? null,
            thumbnailUrl: target.thumbnailUrl ?? null
          })
        : unbookmarkExternalItem(slug, target.id);
      void request
        .then((result) => {
          applyPeerInteraction({ ...base, bookmarkedByMe: result.bookmarkedByMe });
          noteReelSaved(target, result.bookmarkedByMe);
        })
        .catch((cause: unknown) => {
          applyPeerInteraction(base);
          onNotice(cause instanceof Error ? cause.message : "Could not update your bookmark.");
        });
      return;
    }
    const next = !target.saved;
    const apply = (saved: boolean) => setReels((current) => current.map((item) => item.id === target.id ? { ...item, saved } : item));
    apply(next);
    const request = next ? saveReel(target.id) : unsaveReel(target.id);
    void request
      .then(() => noteReelSaved(target, next))
      .catch((cause: unknown) => {
        apply(target.saved);
        onNotice(cause instanceof Error ? cause.message : "Could not save this reel.");
      });
  }, [applyPeerInteraction, authenticated, noteReelSaved, onNotice, onSignIn]);

  const shareReel = useCallback(async (target: ReelItem) => {
    const link = target.shareUrl ?? target.originalUrl ?? target.watchUrl ?? "";
    const message = [target.caption, link].filter(Boolean).join("\n");
    try {
      await Share.share({ message });
    } catch {
      onNotice(link ? `Share link: ${link}` : "Sharing is unavailable on this device.");
    }
  }, [onNotice]);

  const openComments = useCallback((target: ReelItem) => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    if (isExternalReel(target)) {
      if (target.source === "peertube" && (!target.instance || !target.videoId)) {
        onNotice("Comments aren’t available for this video.");
        return;
      }
      if (target.source === "atproto_video" && !target.uri) {
        onNotice("Comments aren’t available for this video.");
        return;
      }
      setExternalCommentsTarget(target);
      return;
    }
    commentsPostIdRef.current = target.id;
    setCommentsPost(target);
    setComments([]);
    setCommentsDraft("");
    setCommentsLoading(true);
    void fetchReelComments(target.id)
      .then(({ items }) => setComments(items))
      .catch((cause: unknown) => onNotice(cause instanceof Error ? cause.message : "Could not load comments."))
      .finally(() => setCommentsLoading(false));
  }, [authenticated, onNotice, onSignIn]);

  const closeComments = useCallback(() => {
    commentsPostIdRef.current = null;
    setCommentsPost(null);
  }, []);

  const submitComment = useCallback(async () => {
    const target = commentsPost;
    const body = commentsDraft.trim();
    if (!target || !body) return;
    setCommentBusy(true);
    try {
      const result = await createComment(target.id, body) as { comment?: ReelComment };
      setCommentsDraft("");
      if (result.comment) registerIncomingComment(result.comment);
    } catch (cause) {
      onNotice(cause instanceof Error ? cause.message : "Could not send your comment.");
    } finally {
      setCommentBusy(false);
    }
  }, [commentsDraft, commentsPost, onNotice, registerIncomingComment]);

  const handleAgeVerified = useCallback((profile: UserProfile) => {
    onUserUpdate?.(profile);
    if (profile.ageTier && profile.ageTier !== "UNVERIFIED" && profile.ageTier !== "UNDER_13") {
      const pending = pendingPeerPlayRef.current;
      pendingPeerPlayRef.current = null;
      // Only start playback when the verified request still belongs to the
      // Reel that is currently on screen.
      if (pending && pending === activeReelIdRef.current) setPlayingPeerId(pending);
    }
  }, [onUserUpdate]);

  const closeAgeGate = useCallback(() => {
    pendingPeerPlayRef.current = null;
    setAgeGateVisible(false);
  }, []);

  const handleExternalTap = useCallback((target?: ReelItem | null) => {
    if (!target || !isExternalReel(target)) return;
    if (!authenticated || !user || !user.ageTier || user.ageTier === "UNVERIFIED" || user.ageTier === "UNDER_13") {
      pendingPeerPlayRef.current = target.id;
      setAgeGateVisible(true);
      return;
    }
    setPlayingPeerId(target.id);
    // Play/Open +2 and a tiny encrypted Watched pointer (local only).
    noteReelOpen(target);
  }, [authenticated, noteReelOpen, user]);

  const openExternalSource = useCallback((target: ReelItem) => {
    const destination = target.watchUrl ?? target.originalUrl ?? target.shareUrl;
    if (destination) {
      void Linking.openURL(destination).catch(() => onNotice("Could not open the original source."));
    }
  }, [onNotice]);

  const reportPeerTubeItem = useCallback(async (target: ReelItem) => {
    if (target.source !== "peertube" || reportingId) return;
    const videoId = target.videoId ?? target.externalId ?? "";
    const instance = target.instance ?? "";
    setReportingId(target.id);
    setPlayingPeerId((current) => (current === target.id ? null : current));
    setReels((current) => current.filter((item) => item.id !== target.id));
    await rememberReportedPeerTubeId(target.id);
    // Report -10 and permanently hides this item locally (taste.hiddenItems).
    signalTaste("report", tasteItemFromReel(target));
    try {
      if (videoId && instance) await reportPeerTubeVideo({ videoId, instance, reason: "PEERTUBE_REPORT" });
      onNotice("Reported. This PeerTube video is hidden from your feed.");
    } catch (cause) {
      onNotice(cause instanceof Error ? `Hidden locally. ${cause.message}` : "Hidden locally. Moderation will retry next time.");
    } finally {
      setReportingId(null);
    }
  }, [onNotice, reportingId, signalTaste]);

  /** Report an AT Protocol video: hides locally and files a Bluesky report. */
  const reportAtprotoItem = useCallback(async (target: ReelItem) => {
    if (target.source !== "atproto_video" || reportingId) return;
    setReportingId(target.id);
    setPlayingPeerId((current) => (current === target.id ? null : current));
    setReels((current) => current.filter((item) => item.id !== target.id));
    await rememberReportedBlueskyId(target.id);
    signalTaste("report", tasteItemFromReel(target));
    try {
      await reportBlueskyPost({ id: target.id, url: target.originalUrl ?? target.shareUrl ?? undefined, reason: "BLUESKY_REPORT" });
      onNotice("Reported. This video is hidden from your feed.");
    } catch (cause) {
      onNotice(cause instanceof Error ? `Hidden locally. ${cause.message}` : "Hidden locally. Moderation will retry next time.");
    } finally {
      setReportingId(null);
    }
  }, [onNotice, reportingId, signalTaste]);
  // Not interested / Hide -4: hides the card here and trains on-device taste.
  const notInterestedReel = useCallback((target: ReelItem) => {
    const key = target.source === "peertube"
      ? peerTubeItemKey(target.externalId, target.id)
      : target.source === "atproto_video"
        ? blueskyItemKey(target.externalId ?? target.id)
        : vyzuItemKey(target.id);
    if (!key) return;
    setPlayingPeerId((current) => (current === target.id ? null : current));
    updateHygiene((current) => withHiddenItem(current, key));
    signalTaste("not_interested", tasteItemFromReel(target));
    onNotice("Noted — fewer videos like this on this device.");
  }, [onNotice, signalTaste, updateHygiene]);

  const sendLiveChat = useCallback((rawBody?: string) => {
    const target = reel;
    const body = (rawBody ?? chatDraft).trim();
    if (!target || !body) return;
    if (isExternalReel(target)) {
      onNotice("External videos don’t have Vyzu live chat — use Comments instead.");
      return;
    }
    if (!authenticated) {
      onSignIn();
      return;
    }
    const socket = socketRef.current;
    if (socket && socket.connected) {
      setChatDraft("");
      socket.emit("reel:typing", { postId: target.id, isTyping: false });
      localTypingReelRef.current = null;
      socket.emit("reel:chat", { postId: target.id, body }, (ack: ReelAck) => {
        if (!ack?.ok) {
          setChatDraft(body);
          onNotice(ack?.error ?? "Message could not be sent.");
        }
      });
      return;
    }
    setChatDraft("");
    void createComment(target.id, body)
      .then((result) => {
        const created = (result as { comment?: ReelComment }).comment;
        if (created) registerIncomingComment(created);
      })
      .catch((cause: unknown) => onNotice(cause instanceof Error ? cause.message : "Could not send your message."));
  }, [authenticated, chatDraft, onNotice, onSignIn, reel, registerIncomingComment]);

  const changeChatDraft = useCallback((value: string) => {
    setChatDraft(value);
    const socket = socketRef.current;
    const target = reel;
    if (!target || isExternalReel(target) || !socket?.connected) return;
    if (typingEmitRef.current) clearTimeout(typingEmitRef.current);
    if (value.trim()) {
      if (localTypingReelRef.current !== target.id) {
        socket.emit("reel:typing", { postId: target.id, isTyping: true });
        localTypingReelRef.current = target.id;
      }
      const postId = target.id;
      typingEmitRef.current = setTimeout(() => {
        socket.emit("reel:typing", { postId, isTyping: false });
        if (localTypingReelRef.current === postId) localTypingReelRef.current = null;
      }, 1200);
    } else if (localTypingReelRef.current === target.id) {
      socket.emit("reel:typing", { postId: target.id, isTyping: false });
      localTypingReelRef.current = null;
    }
  }, [reel]);

  const sendReaction = useCallback((emoji: string) => {
    const target = reel;
    if (!target) return;
    if (!authenticated) {
      onSignIn();
      return;
    }
    if (isExternalReel(target)) {
      pushFloating(emoji);
      return;
    }
    const socket = socketRef.current;
    if (socket?.connected) {
      socket.emit("reel:reaction", { postId: target.id, emoji });
      return;
    }
    pushFloating(emoji);
  }, [authenticated, onSignIn, pushFloating, reel]);

  const guardGuestLimit = useCallback(() => {
    if (authenticated) return false;
    if (guestQuota?.requiresSignIn) {
      setGuestBlocked(true);
      return true;
    }
    return false;
  }, [authenticated, guestQuota?.requiresSignIn]);

  const guardDailyLimit = useCallback((target: ReelItem | undefined) => {
    if (!authenticated || !target) return false;
    if (todayIds.length >= prefs.reelsDailyLimit && !todayIds.includes(target.id)) {
      setShowLimitGate(true);
      return true;
    }
    return false;
  }, [authenticated, prefs.reelsDailyLimit, todayIds]);

  const next = useCallback(() => {
    if (!orderedReels.length || guardGuestLimit()) return;
    const targetIndex = (index + 1) % orderedReels.length;
    const target = orderedReels[targetIndex];
    if (guardDailyLimit(target)) return;
    noteSkipIfQuick();
    setIndex(targetIndex);
    scrollReelsTo(targetIndex);
  }, [guardDailyLimit, guardGuestLimit, index, noteSkipIfQuick, orderedReels, scrollReelsTo]);

  const previous = useCallback(() => {
    if (!orderedReels.length || guardGuestLimit()) return;
    const targetIndex = (index - 1 + orderedReels.length) % orderedReels.length;
    const target = orderedReels[targetIndex];
    if (guardDailyLimit(target)) return;
    noteSkipIfQuick();
    setIndex(targetIndex);
    scrollReelsTo(targetIndex);
  }, [guardDailyLimit, guardGuestLimit, index, noteSkipIfQuick, orderedReels, scrollReelsTo]);

  // Keyboard navigation for desktop web (Arrow keys + Page keys).
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (chatOpen || commentsPost || externalCommentsTarget || liveVisible) return;
      if (document.querySelector('[aria-modal="true"], [role="dialog"]')) return;
      if (event.key === "ArrowDown" || event.key === "PageDown") {
        event.preventDefault();
        next();
      } else if (event.key === "ArrowUp" || event.key === "PageUp") {
        event.preventDefault();
        previous();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [chatOpen, commentsPost, externalCommentsTarget, liveVisible, next, previous]);

  const swipe = Gesture.Pan()
    .activeOffsetY([-12, 12])
    .failOffsetX([-40, 40])
    .runOnJS(true)
    .onEnd((event) => {
      if (event.translationY < -40 || event.velocityY < -500) next();
      else if (event.translationY > 40 || event.velocityY > 500) previous();
    });
  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .maxDuration(320)
    .runOnJS(true)
    .onEnd(() => doubleTapLike());
  const singleTap = Gesture.Tap()
    .numberOfTaps(1)
    .maxDuration(260)
    .runOnJS(true)
    .onEnd(() => {
      // PeerTube previews have their own Play control and an iframe once active;
      // a grid tap must not flip the "Paused" badge or unmount the embed.
      if (reel?.source === "peertube") return;
      setPaused((value) => !value);
    });
  const tap = Gesture.Exclusive(doubleTap, singleTap);
  const hold = Gesture.LongPress()
    .minDuration(260)
    .runOnJS(true)
    .onBegin(() => setSpeed(2))
    .onFinalize(() => setSpeed(1));
  const composed = Gesture.Simultaneous(swipe, tap, hold);
  const heartStyle = useAnimatedStyle(() => ({
    transform: [{ scale: heartScale.value }],
    opacity: heartScale.value > 0 ? 1 : 0
  }), [heartScale]);

  const selectTopic = (value: string | null) => {
    setShowTuner(false);
    setTopic(value);
    setIndex(0);
    if (Platform.OS === "web") reelScrollRef.current?.scrollTo({ y: 0, animated: false });
  };

  const topicLabel = topic ?? "For you";
  const allTopics = [...new Set([...PRESET_TOPICS.map((item) => item.toLowerCase()), ...serverTopics])];

  if (!authenticated && guestBlocked) {
    const freeLimit = guestQuota?.limit ?? 20;
    return (
      <View style={[styles.root, styles.gateRoot]}>
        <LinearGradient colors={["#2A0F4A", "#111827", "#09090B"]} style={StyleSheet.absoluteFill} />
        <View style={styles.gateCard}>
          <View style={styles.gateIcon}><Ionicons name="lock-closed-outline" size={32} color={colors.cyan} /></View>
          <Text style={styles.gateTitle}>You’ve watched all {freeLimit} free reels</Text>
          <Text style={styles.gateCopy}>Sign in or create a free account to keep watching Reels, like, comment, save, follow creators and join live chat.</Text>
          <AppButton title="Sign in to keep watching" onPress={onSignIn} icon={<Ionicons name="log-in-outline" size={17} color="#FFFFFF" />} style={{ minWidth: 240 }} />
        </View>
      </View>
    );
  }

  const wrapStage = (body: React.ReactNode) => {
    if (Platform.OS === "web" && orderedReels.length > 0) {
      return (
        <View
          ref={webStageRef}
          style={styles.webStage}
          onLayout={(event) => {
            const nextHeight = Math.max(320, Math.floor(event.nativeEvent.layout.height));
            setWebStageHeight((current) => (current === nextHeight ? current : nextHeight));
          }}
        >
          <ScrollView
            ref={reelScrollRef}
            style={[styles.reelScroll, webVerticalScrollStyle, webSnapContainerStyle]}
            contentContainerStyle={[styles.reelScrollContent, { height: stageHeight * orderedReels.length }]}
            onScroll={handleWebReelScroll}
            scrollEventThrottle={16}
            showsVerticalScrollIndicator
            bounces={false}
            keyboardShouldPersistTaps="handled"
          >
            <View style={[styles.webStickyStage, webStickyStyle, { height: stageHeight }]}>
              <View style={[styles.player, styles.webPlayer]}>{body}</View>
            </View>
            <View pointerEvents="none" style={StyleSheet.absoluteFill}>
              {orderedReels.map((item, itemIndex) => (
                <View
                  key={item.id}
                  pointerEvents="none"
                  style={[styles.webSnapSlide, webSnapSlideStyle, { top: itemIndex * stageHeight, height: stageHeight }]}
                />
              ))}
            </View>
          </ScrollView>
        </View>
      );
    }
    return <View style={[styles.player, { height: playerHeight }]}>{body}</View>;
  };

  return (
    <View style={styles.root}>
      {wrapStage(
        <>
        {reel ? (
          <GestureDetector gesture={composed}>
            <View style={StyleSheet.absoluteFill}>
              {reel.source === "peertube" ? (
                <PeerTubePlayer
                  key={reel.id}
                  item={reel}
                  variant="reel"
                  playing={playingPeerId === reel.id}
                  dataSaver={prefs.dataSaver}
                  paused={paused || Boolean(commentsPost) || liveVisible || chatOpen || showTuner || clearMode || showLimitGate}
                  onPlay={() => handleExternalTap(reel)}
                  onStop={() => setPlayingPeerId((current) => (current === reel.id ? null : current))}
                />
              ) : reel.source === "atproto_video" ? (
                <AtprotoVideoPlayer
                  key={reel.id}
                  item={reel}
                  variant="reel"
                  playing={playingPeerId === reel.id}
                  paused={paused || Boolean(commentsPost) || liveVisible || chatOpen || showTuner || clearMode || showLimitGate}
                  muted={muted}
                  dataSaver={prefs.dataSaver}
                  onPlay={() => handleExternalTap(reel)}
                  onStop={() => setPlayingPeerId((current) => (current === reel.id ? null : current))}
                  onProgress={setProgress}
                />
              ) : (
                <ReelPlayer
                  key={reel.id}
                  reel={reel}
                  active={!commentsPost && !liveVisible}
                  paused={paused || Boolean(commentsPost) || liveVisible}
                  speed={speed}
                  muted={muted}
                  onProgress={setProgress}
                />
              )}
            </View>
          </GestureDetector>
        ) : (
          <LinearGradient colors={["#2A0F4A", "#0E7490"]} style={[StyleSheet.absoluteFill, styles.centerBox]}>
            {loading ? <ActivityIndicator color="#FFFFFF" /> : null}
            {!loading ? (
              <>
                <Ionicons name={error ? "cloud-offline-outline" : "film-outline"} size={34} color="rgba(255,255,255,0.7)" />
                <Text style={styles.emptyTitle}>{error ? "Reels could not load" : loaded ? "No reels here yet" : "Loading reels…"}</Text>
                <Text style={styles.emptyCopy}>{error || (topic ? `Nothing tagged “${topicLabel}” right now. Try For you.` : "Pull a topic filter or create your own reel.")}</Text>
                <View style={styles.emptyActions}>
                  <AppButton title="Try again" variant="secondary" onPress={() => setRefreshKey((value) => value + 1)} style={styles.emptyButton} />
                  {topic ? <AppButton title="For you" onPress={() => selectTopic(null)} style={styles.emptyButton} /> : null}
                </View>
              </>
            ) : null}
          </LinearGradient>
        )}

        {reel && loading ? (
          <View style={styles.loadingScrim} pointerEvents="none"><ActivityIndicator color="#FFFFFF" /></View>
        ) : null}

        {!clearMode ? (
          <View style={styles.rankBar} pointerEvents="box-none">
            <FeedModeToggle mode={feedMode} onChange={setFeedMode} />
            <View style={styles.rankMoodWrap}>
              <MoodFilterBar value={mood} onChange={setMood} dark />
            </View>
          </View>
        ) : null}

        {reel && !clearMode && !loading && allExternalSeen ? (
          <View pointerEvents="box-none" style={styles.caughtUpWrap}>
            <Pressable
              onPress={() => { void loadOlderExternal(); }}
              style={styles.caughtUpPill}
              accessibilityRole="button"
              accessibilityLabel="You're caught up. Load older videos"
            >
              <Ionicons name="checkmark-done-outline" size={12} color="#FFFFFF" />
              <Text style={styles.caughtUpText}>
                {loadingOlder ? "Loading older…" : "You're caught up · Load older"}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {reel && !clearMode ? (
          <>
            <LinearGradient colors={["rgba(0,0,0,0.52)", "transparent"]} style={styles.topScrim} pointerEvents="none" />
            <LinearGradient
              colors={isExternalReel(reel)
                ? ["transparent", "rgba(10,12,20,0.58)", "rgba(4,5,10,0.97)"]
                : ["transparent", "rgba(10,12,20,0.88)"]}
              locations={isExternalReel(reel) ? [0, 0.45, 1] : [0, 1]}
              style={styles.bottomScrim}
              pointerEvents="none"
            />

            <View style={styles.reelTopBar}>
              <Pressable onPress={() => setShowTuner((value) => !value)} style={styles.tunerButton} accessibilityLabel="Choose reel topics">
                <Ionicons name="options-outline" size={16} color="#FFFFFF" />
                <Text style={styles.topButtonLabel}>{topicLabel}</Text>
                <Ionicons name="chevron-down" size={13} color="#FFFFFF" />
              </Pressable>
              <View style={styles.topBarActions}>
                <Pressable onPress={() => setMuted((value) => !value)} style={styles.iconButton} accessibilityLabel={muted ? "Unmute video" : "Mute video"}>
                  <Ionicons name={muted ? "volume-mute" : "volume-high"} size={18} color="#FFFFFF" />
                </Pressable>
                <Pressable onPress={() => setLiveVisible(true)} style={styles.liveButton} accessibilityLabel="Open live rooms">
                  <View style={styles.liveDot} /><Text style={styles.topButtonLabel}>LIVE</Text>
                </Pressable>
                <Pressable onPress={() => setClearMode(true)} style={styles.iconButton} accessibilityLabel="Enter clear mode">
                  <Ionicons name="scan-outline" size={19} color="#FFFFFF" />
                </Pressable>
              </View>
            </View>

            {!authenticated ? (
              <View pointerEvents="box-none" style={styles.guestRibbonWrap}>
                <View style={styles.previewPill}>
                  <Ionicons name="sparkles" size={12} color="#FFFFFF" />
                  <Text style={styles.previewPillText}>Browsing signed out · Sign in to verify age &amp; unlock live PeerTube videos</Text>
                  <Pressable onPress={onSignIn} style={styles.guestSignIn} accessibilityLabel="Sign in to verify age and unlock live PeerTube videos">
                    <Text style={styles.guestSignInText}>Sign in</Text>
                  </Pressable>
                </View>
                <Pressable onPress={() => setAgeGateVisible(true)} style={styles.guestCounterPill} accessibilityLabel="Preview age and safety information">
                  <Ionicons name="eye-outline" size={11} color="#FFFFFF" />
                  <Text style={styles.guestCounterText}>
                    {guestQuota ? `${guestQuota.watched}/${guestQuota.limit} free reels watched · strict safe-only preview` : "Guest preview · 20 free reels · strict safe-only preview"}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {showTuner ? (
              <Animated.View entering={FadeIn.duration(180)} style={styles.tunerPanelWrap}>
                <GlassSurface intensity={30} style={styles.tunerPanel}>
                  <View style={styles.tunerHeading}>
                    <Text style={styles.tunerTitle}>Your Reels algorithm</Text>
                    <Pressable onPress={() => setShowTuner(false)}><Ionicons name="close" size={18} color={colors.textMuted} /></Pressable>
                  </View>
                  <Text style={styles.tunerCopy}>Pick a topic to refill the feed from Vyzu and Pixelfed creators.</Text>
                  <View style={styles.topicList}>
                    <Pill label="For you" active={topic === null} onPress={() => selectTopic(null)} />
                    {allTopics.map((item) => {
                      const label = item.charAt(0).toUpperCase() + item.slice(1);
                      return <Pill key={item} label={label} active={topic === item} onPress={() => selectTopic(item)} />;
                    })}
                  </View>
                </GlassSurface>
              </Animated.View>
            ) : null}

            <View style={styles.rightRail}>
              <Pressable onPress={() => toggleFollow(reel)} style={styles.railAction} accessibilityLabel="Follow creator">
                <View style={styles.avatarWrap}>
                  {reel.author.avatarUrl ? (
                    <Image source={{ uri: reel.author.avatarUrl }} style={styles.railAvatarImage} />
                  ) : (
                    <Avatar initials={reel.author.displayName.slice(0, 1).toUpperCase()} colors={paletteFor(reel.author.id)} size={44} />
                  )}
                  {!reel.author.isSelf && !isExternalReel(reel) ? (
                    <View style={[styles.followBadge, reel.following && styles.followBadgeActive]}>
                      <Ionicons name={reel.following ? "checkmark" : "add"} size={12} color="#FFFFFF" />
                    </View>
                  ) : null}
                </View>
              </Pressable>
              <Pressable onPress={() => toggleLike(reel)} style={styles.railAction} accessibilityLabel={reelLiked ? "Unlike reel" : "Like reel"}>
                <Ionicons name={reelLiked ? "heart" : "heart-outline"} size={31} color={reelLiked ? "#FB7185" : "#FFFFFF"} />
                <Text style={styles.railCount}>{formatCount(reelLikeCount)}</Text>
              </Pressable>
              <Pressable onPress={() => openComments(reel)} style={styles.railAction} accessibilityLabel="Open comments">
                <Ionicons name="chatbubble-ellipses-outline" size={28} color="#FFFFFF" />
                <Text style={styles.railCount}>{formatCount(reelCommentCount)}</Text>
              </Pressable>
              <Pressable onPress={() => void shareReel(reel)} style={styles.railAction} accessibilityLabel="Share reel">
                <Ionicons name="paper-plane-outline" size={27} color="#FFFFFF" />
                <Text style={styles.railCount}>Share</Text>
              </Pressable>
              <Pressable onPress={() => toggleSave(reel)} style={styles.railAction} accessibilityLabel={reelSaved ? "Remove saved reel" : "Save reel"}>
                <Ionicons name={reelSaved ? "bookmark" : "bookmark-outline"} size={27} color={reelSaved ? colors.amber : "#FFFFFF"} />
                <Text style={styles.railCount}>{reelSaved ? "Saved" : "Save"}</Text>
              </Pressable>
              {isExternalReel(reel) ? (
                <Pressable
                  onPress={() => { void (reel.source === "peertube" ? reportPeerTubeItem(reel) : reportAtprotoItem(reel)); }}
                  disabled={reportingId === reel.id}
                  style={styles.railAction}
                  accessibilityLabel={reel.source === "peertube" ? "Report PeerTube video" : "Report AT Protocol video"}
                >
                  <Ionicons name="flag-outline" size={24} color={reportingId === reel.id ? colors.textQuiet : "#FFFFFF"} />
                  <Text style={styles.railCount}>{reportingId === reel.id ? "…" : "Report"}</Text>
                </Pressable>
              ) : null}
              <Pressable onPress={() => notInterestedReel(reel)} style={styles.railAction} accessibilityLabel="Not interested — show fewer reels like this">
                <Ionicons name="remove-circle-outline" size={25} color="#FFFFFF" />
                <Text style={[styles.railCount, styles.railCountWide]}>Not interested</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  if (isExternalReel(reel)) openExternalSource(reel);
                  else setChatOpen(true);
                }}
                style={styles.railAction}
                accessibilityRole={isExternalReel(reel) ? "link" : "button"}
                accessibilityLabel={isExternalReel(reel) ? "Open original source for attribution" : "Open reel sound info"}
              >
                <View style={styles.recordOuter}>
                  <View style={[styles.recordInner, isExternalReel(reel) && styles.recordInnerSource]}>
                    <Ionicons name={isExternalReel(reel) ? "open-outline" : "musical-note"} size={isExternalReel(reel) ? 11 : 13} color="#FFFFFF" />
                  </View>
                </View>
                <Text style={styles.railCount}>{isExternalReel(reel) ? "Source" : "Sound"}</Text>
              </Pressable>
            </View>

            {floating.map((item) => (
              <Animated.View
                key={item.id}
                entering={FadeInUp.duration(220)}
                exiting={FadeOutUp.duration(260)}
                pointerEvents="none"
                style={[styles.floatingReaction, { left: `${item.left}%` }]}
              >
                <Text style={styles.floatingEmoji}>{item.emoji}</Text>
              </Animated.View>
            ))}

            {!chatOpen ? (
              <>
                {liveComments.length > 0 ? (
                  <View pointerEvents="none" style={styles.liveOverlay}>
                    {liveComments.slice(-3).map((comment) => (
                      <View key={comment.id} style={styles.liveBubble}>
                        <Text style={styles.liveAuthor}>@{comment.author.username}</Text>
                        <Text numberOfLines={2} style={styles.liveBody}>{comment.body}</Text>
                      </View>
                    ))}
                  </View>
                ) : null}
                {reel.source === "peertube" ? (
                  playingPeerId === reel.id ? null : (
                    <Pressable onPress={() => handleExternalTap(reel)} style={styles.peerTubePill} accessibilityRole="button" accessibilityLabel="Play this PeerTube video inside Vyzu">
                      <Ionicons name="play-circle-outline" size={14} color="#FDE68A" />
                      <Text style={styles.chatPillText}>Play in Vyzu · {reel.instance ?? "PeerTube"}</Text>
                    </Pressable>
                  )
                ) : reel.source === "atproto_video" ? (
                  playingPeerId === reel.id ? null : (
                    <Pressable onPress={() => handleExternalTap(reel)} style={styles.peerTubePill} accessibilityRole="button" accessibilityLabel="Play this AT Protocol video inside Vyzu">
                      <Ionicons name="play-circle-outline" size={14} color="#FDE68A" />
                      <Text style={styles.chatPillText}>Play in Vyzu · AT Protocol</Text>
                    </Pressable>
                  )
                ) : (
                  <Pressable onPress={() => setChatOpen(true)} style={styles.chatPill} accessibilityLabel="Open live chat">
                    <View style={styles.liveDot} />
                    <Text style={styles.chatPillText}>{viewerCount > 0 ? `${formatCount(viewerCount)} watching · Live chat` : "Live chat"}</Text>
                    <Ionicons name="chatbubbles-outline" size={14} color="#FFFFFF" />
                  </Pressable>
                )}
              </>
            ) : null}

            {!chatOpen ? (
              <View style={styles.reelBottom}>
                {currentReason ? (
                  <View style={styles.reelReasonRow}>
                    <TasteReasonChip reason={currentReason} dark />
                  </View>
                ) : null}
                <View style={styles.creatorRow}>
                  <Text style={styles.creatorHandle}>@{reel.author.username}</Text>
                  {reel.author.isVerified ? <Ionicons name="checkmark-circle" size={14} color={colors.cyan} /> : null}
                  {reel.source === "pixelfed" ? <View style={styles.sourceBadge}><Text style={styles.sourceBadgeText}>Pixelfed</Text></View> : null}
                  {reel.source === "peertube" ? (
                    <View style={styles.peerTubeBadge} accessibilityLabel="PeerTube video attribution">
                      <Ionicons name="play-circle-outline" size={11} color="#FDE68A" />
                      <Text style={styles.peerTubeBadgeText}>{reel.attribution ?? `@${reel.author.displayName} · via PeerTube`}</Text>
                    </View>
                  ) : null}
                  {reel.source === "atproto_video" ? (
                    <View style={styles.peerTubeBadge} accessibilityLabel="AT Protocol video attribution">
                      <Ionicons name="videocam-outline" size={11} color="#FDE68A" />
                      <Text style={styles.peerTubeBadgeText}>{reel.attribution ?? `@${reel.author.displayName} · via AT Protocol / Bluesky`}</Text>
                    </View>
                  ) : null}
                  {!reel.author.isSelf && !isExternalReel(reel) ? (
                    <Pressable onPress={() => toggleFollow(reel)} style={[styles.followPill, reel.following && styles.followingPill]}>
                      <Text style={styles.followText}>{reel.following ? "Following" : "Follow"}</Text>
                    </Pressable>
                  ) : null}
                </View>
                <Text numberOfLines={3} style={styles.reelCaption}>{reel.caption}</Text>
                {reel.tags.length ? (
                  <Text numberOfLines={1} style={styles.reelTags}>{reel.tags.slice(0, 5).map((tag) => `#${tag}`).join("  ")}</Text>
                ) : null}
                {reel.sound && !isExternalReel(reel) ? (
                  <View style={styles.soundRow}>
                    <Ionicons name="musical-note" size={12} color="#FFFFFF" />
                    <Text numberOfLines={1} style={styles.soundText}>{reel.sound}</Text>
                  </View>
                ) : null}
                <View style={styles.progressRow}>
                  <View style={styles.reelProgress}><View style={[styles.reelProgressFill, { width: `${Math.round(progress * 100)}%` }]} /></View>
                  <Text style={styles.viewsLabel}>{formatCount(reel.views)} views</Text>
                </View>
              </View>
            ) : null}

            {chatOpen ? (
              <Animated.View entering={FadeIn.duration(160)} style={styles.chatPanel}>
                <View style={styles.chatPanelHeader}>
                  <View style={styles.liveBadge}><View style={styles.liveDot} /><Text style={styles.liveBadgeText}>LIVE CHAT</Text></View>
                  <View style={styles.viewerBadge}><Ionicons name="eye-outline" size={13} color="#FFFFFF" /><Text style={styles.viewerText}>{viewerCount}</Text></View>
                  <Text style={styles.chatPanelHandle}>@{reel.author.username}</Text>
                  <Pressable onPress={() => setChatOpen(false)} accessibilityLabel="Close live chat" style={styles.chatClose}>
                    <Ionicons name="close" size={17} color="#FFFFFF" />
                  </Pressable>
                </View>
                <View style={styles.chatQuickRow}>
                  {QUICK_REACTIONS.map((emoji) => (
                    <Pressable key={emoji} onPress={() => sendReaction(emoji)} style={styles.quickReactionButton}>
                      <Text style={styles.quickReactionEmoji}>{emoji}</Text>
                    </Pressable>
                  ))}
                </View>
                <View style={styles.chatMessages}>
                  {liveComments.length === 0 ? (
                    <Text style={styles.chatEmpty}>Say something kind — your message floats live over the reel.</Text>
                  ) : liveComments.slice(-5).map((comment) => (
                    <View key={comment.id} style={styles.chatRow}>
                      <Text style={styles.chatAuthor}>@{comment.author.username}</Text>
                      <Text style={styles.chatBody}>{comment.body}</Text>
                    </View>
                  ))}
                  {someoneTyping ? <Text style={styles.typingText}>Someone is typing…</Text> : null}
                </View>
                <View style={styles.chatComposer}>
                  <TextInput
                    value={chatDraft}
                    onChangeText={changeChatDraft}
                    onSubmitEditing={() => sendLiveChat()}
                    placeholder={socketReady ? "Chat live over this reel…" : "Connecting…"}
                    placeholderTextColor="rgba(255,255,255,0.62)"
                    style={styles.chatInput}
                    maxLength={500}
                    returnKeyType="send"
                    accessibilityLabel="Live chat message"
                  />
                  <Pressable onPress={() => sendLiveChat()} disabled={!chatDraft.trim()} style={[styles.chatSend, !chatDraft.trim() && { opacity: 0.45 }]} accessibilityLabel="Send live chat message">
                    <Ionicons name="arrow-up" size={18} color="#FFFFFF" />
                  </Pressable>
                </View>
              </Animated.View>
            ) : null}

            {paused && !commentsPost && !liveVisible ? (
              <View pointerEvents="none" style={styles.pausedBadge}>
                <Ionicons name="play" size={18} color="#FFFFFF" />
                <Text style={styles.pausedText}>Paused</Text>
              </View>
            ) : null}
            {speed > 1 ? <View pointerEvents="none" style={styles.speedBadge}><Text style={styles.speedText}>2× SPEED</Text></View> : null}
            <Animated.View pointerEvents="none" style={[styles.heartBurst, heartStyle]}><Ionicons name="heart" size={104} color="#FFFFFF" /></Animated.View>
          </>
        ) : null}

        {reel && clearMode ? (
          <Pressable onPress={() => setClearMode(false)} style={styles.clearExit}>
            <Ionicons name="scan-outline" size={22} color="#FFFFFF" />
            <Text style={styles.clearExitText}>Tap anywhere to exit clear mode</Text>
          </Pressable>
        ) : null}

        {authenticated && showLimitGate ? (
          <View style={styles.limitGate}>
            <View style={styles.limitGateCard}>
              <View style={styles.limitGateIcon}><Ionicons name="hourglass-outline" size={24} color={colors.cyan} /></View>
              <Text style={styles.limitGateTitle}>That’s {prefs.reelsDailyLimit} reels for today</Text>
              <Text style={styles.limitGateCopy}>You set this daily limit yourself — a gentle nudge to step away. It resets at midnight, or you can raise it any time in Settings → Comfort &amp; Privacy Lab.</Text>
              <View style={styles.limitGateActions}>
                <AppButton title="Keep watching · +5" variant="secondary" onPress={() => { update({ reelsDailyLimit: Math.min(200, prefs.reelsDailyLimit + 5) }); setShowLimitGate(false); }} style={{ flex: 1 }} />
                <AppButton title="Settings" onPress={() => { setShowLimitGate(false); onOpenSettings(); }} style={{ flex: 1 }} />
              </View>
              <Pressable onPress={() => setShowLimitGate(false)} style={styles.limitGateDismiss}><Text style={styles.limitGateDismissText}>Not now</Text></Pressable>
            </View>
          </View>
        ) : null}
        </>
      )}

      <GlassSurface intensity={22} style={styles.reelFooterControls}>
        <Pressable onPress={() => update({ reelsAutoScroll: !autoScroll })} style={styles.footerToggle}>
          <Ionicons name={autoScroll ? "play-skip-forward" : "play-skip-forward-outline"} size={16} color={autoScroll ? colors.cyan : colors.textMuted} />
          <Text style={[styles.footerToggleText, autoScroll && { color: colors.cyan }]}>Auto-scroll {autoScroll ? "on" : "off"}</Text>
        </Pressable>
        <Text style={styles.swipeHint}>
          {!authenticated && guestQuota?.requiresSignIn
            ? "Free preview limit reached · Sign in to keep watching"
            : authenticated
              ? `${todayIds.length}/${prefs.reelsDailyLimit} today · ${ownReels > 0 ? `${ownReels} of yours · ` : ""}Swipe up`
              : `${ownReels > 0 ? `${ownReels} of your reels · ` : ""}Swipe up for more`}
        </Text>
        <View style={styles.footerActions}>
          <Pressable onPress={onOpenSettings} style={styles.footerIconButton} accessibilityLabel="Open Reels settings"><Ionicons name="options-outline" size={18} color={colors.text} /></Pressable>
          <Pressable onPress={onCreateReel} style={styles.footerIconButton} accessibilityLabel="Create a reel">
            <Ionicons name="add-circle-outline" size={19} color={colors.text} />
          </Pressable>
          <Pressable onPress={previous} style={styles.footerIconButton} accessibilityLabel="Previous reel">
            <Ionicons name="chevron-up" size={18} color={colors.text} />
          </Pressable>
          <Pressable onPress={next} style={styles.footerIconButton} accessibilityLabel="Next reel">
            <Ionicons name="chevron-down" size={18} color={colors.text} />
          </Pressable>
        </View>
      </GlassSurface>

      <ReelCommentsSheet
        visible={Boolean(commentsPost)}
        reel={commentsPost}
        comments={comments}
        loading={commentsLoading}
        draft={commentsDraft}
        busy={commentBusy}
        onChangeDraft={setCommentsDraft}
        onSend={() => { void submitComment(); }}
        onClose={closeComments}
      />
      {externalCommentsTarget ? (() => {
        const target = externalCommentsTarget;
        const isPeerTube = target.source === "peertube" && Boolean(target.instance) && Boolean(target.videoId);
        const isAtproto = target.source === "atproto_video" && Boolean(target.uri);
        if (!isPeerTube && !isAtproto) return null;
        const sheetProps: ExternalCommentsSheetProps = {
          visible: true,
          onClose: () => setExternalCommentsTarget(null),
          source: isPeerTube ? "peertube" : "bluesky",
          externalId: target.id,
          origin: isPeerTube
            ? { kind: "peertube", instance: target.instance!, videoId: target.videoId! }
            : { kind: "bluesky", uri: target.uri! },
          title: isPeerTube
            ? target.title ?? target.caption ?? "PeerTube video"
            : target.attribution ?? target.title ?? target.caption ?? "AT Protocol video",
          authenticated,
          onSignIn,
          onCountChange: ({ vyzu }) => {
            const current = peerInteractionsRef.current[target.id];
            if (!current || current.commentsCount === vyzu) return;
            applyPeerInteraction({ ...current, commentsCount: vyzu });
          }
        };
        return (
          <Suspense fallback={null}>
            <ExternalCommentsSheet {...sheetProps} />
          </Suspense>
        );
      })() : null}
      <LiveRoomsSheet
        visible={liveVisible}
        authenticated={authenticated}
        user={user}
        onClose={() => setLiveVisible(false)}
        onSignIn={onSignIn}
        onNotice={onNotice}
      />
      <AgeVerifierModal
        visible={ageGateVisible}
        currentTier={user?.ageTier}
        authenticated={authenticated}
        onSignIn={onSignIn}
        onClose={closeAgeGate}
        onVerified={handleAgeVerified}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { width: "100%", alignSelf: "center", flex: 1, minHeight: 0, backgroundColor: colors.background, paddingHorizontal: 10, paddingTop: 6, paddingBottom: 8, maxWidth: 620, overflow: "hidden" },
  webStage: { flex: 1, minHeight: 0, width: "100%" },
  reelScroll: { flex: 1, minHeight: 0 },
  reelScrollContent: { position: "relative", width: "100%" },
  webStickyStage: { width: "100%" },
  webPlayer: { height: "100%", flex: undefined, minHeight: 0 },
  webSnapSlide: { position: "absolute", left: 0, right: 0, width: "100%" },
  player: { position: "relative", zIndex: 1, flex: 1, minHeight: 380, borderRadius: 28, overflow: "hidden", borderWidth: 1, borderColor: "rgba(255,255,255,0.12)", backgroundColor: "#120B20" },
  centerBox: { alignItems: "center", justifyContent: "center", paddingHorizontal: 30, gap: 10 },
  emptyTitle: { color: "#FFFFFF", fontSize: 18, fontWeight: "800", textAlign: "center", marginTop: 4 },
  emptyCopy: { color: "rgba(255,255,255,0.72)", fontSize: 11, lineHeight: 17, textAlign: "center" },
  emptyActions: { flexDirection: "row", gap: 10, marginTop: 8 },
  emptyButton: { minWidth: 120, minHeight: 42, paddingHorizontal: 16 },
  loadingScrim: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.3)" },
  gateRoot: { alignItems: "center", justifyContent: "center", paddingHorizontal: 16, borderRadius: 28, overflow: "hidden" },
  gateCard: { alignItems: "center", gap: 12, paddingHorizontal: 24 },
  gateIcon: { width: 72, height: 72, borderRadius: 26, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(6,182,212,0.16)", borderWidth: 1, borderColor: "rgba(255,255,255,0.14)" },
  gateTitle: { color: "#FFFFFF", fontSize: 24, fontWeight: "800", letterSpacing: -0.8, textAlign: "center" },
  gateCopy: { color: "rgba(255,255,255,0.75)", fontSize: 12, lineHeight: 19, textAlign: "center", marginBottom: 6 },
  rankBar: { position: "absolute", top: 58, left: 12, right: 12, zIndex: 13, flexDirection: "row", alignItems: "center", gap: 7, height: 36 },
  rankMoodWrap: { flex: 1, minWidth: 0, height: 36, justifyContent: "center" },
  guestRibbonWrap: { position: "absolute", top: 100, left: 14, right: 14, zIndex: 11, alignItems: "flex-start" },
  previewPill: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32, maxWidth: "100%", paddingLeft: 10, paddingRight: 4, paddingVertical: 4, borderRadius: 16, backgroundColor: "rgba(9,9,11,0.66)", borderWidth: 1, borderColor: "rgba(255,255,255,0.2)" },
  previewPillText: { flexShrink: 1, color: "#FFFFFF", fontSize: 9, lineHeight: 13, fontWeight: "700" },
  guestCounterPill: { flexDirection: "row", alignItems: "center", gap: 5, height: 24, marginTop: 6, paddingLeft: 9, paddingRight: 9, borderRadius: 99, backgroundColor: "rgba(9,9,11,0.56)", borderWidth: 1, borderColor: "rgba(255,255,255,0.16)" },
  guestCounterText: { color: "#FFFFFF", fontSize: 8.5, fontWeight: "700" },
  guestRibbon: { flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingLeft: 10, paddingRight: 4, borderRadius: 99, backgroundColor: "rgba(9,9,11,0.56)", borderWidth: 1, borderColor: "rgba(255,255,255,0.16)" },
  guestRibbonText: { color: "#FFFFFF", fontSize: 9, fontWeight: "700" },
  guestSignIn: { marginLeft: 2, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 99, backgroundColor: colors.violet, flexShrink: 0 },
  guestSignInText: { color: "#FFFFFF", fontSize: 8.5, fontWeight: "800" },
  reelTopBar: { position: "absolute", top: 14, left: 14, right: 14, zIndex: 12, flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  topBarActions: { flexDirection: "row", alignItems: "center", gap: 7 },
  tunerButton: { backgroundColor: "rgba(9,9,11,0.42)", borderColor: "rgba(255,255,255,0.18)", borderWidth: 1, borderRadius: 99, height: 37, flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 12 },
  topButtonLabel: { color: "#FFFFFF", fontSize: 10, fontWeight: "800", textTransform: "capitalize" },
  iconButton: { width: 37, height: 37, borderRadius: 13, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(9,9,11,0.42)", borderWidth: 1, borderColor: "rgba(255,255,255,0.14)" },
  liveButton: { backgroundColor: "rgba(225,29,72,0.9)", borderColor: "rgba(255,255,255,0.25)", borderWidth: 1, borderRadius: 99, height: 37, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12 },
  liveDot: { width: 6, height: 6, borderRadius: 4, backgroundColor: "#FFFFFF" },
  tunerPanelWrap: { position: "absolute", top: 102, left: 14, right: 14, zIndex: 20 },
  tunerPanel: { padding: 15, borderRadius: 19, backgroundColor: "rgba(17,17,22,0.9)" },
  tunerHeading: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  tunerTitle: { color: colors.text, fontSize: 13, fontWeight: "800" },
  tunerCopy: { color: colors.textMuted, fontSize: 10, marginTop: 5, marginBottom: 13 },
  topicList: { flexDirection: "row", flexWrap: "wrap", gap: 7 },
  rightRail: { position: "absolute", right: 8, bottom: 24, zIndex: 8, alignItems: "center", gap: 15 },
  railAction: { alignItems: "center", gap: 3, minWidth: 48 },
  railCount: { color: "#FFFFFF", fontSize: 9, fontWeight: "700", textShadowColor: "#000000", textShadowRadius: 6 },
  railCountWide: { fontSize: 7.5, maxWidth: 52, textAlign: "center" },
  avatarWrap: { position: "relative", marginBottom: 3 },
  railAvatarImage: { width: 44, height: 44, borderRadius: 22, borderWidth: 2, borderColor: "#FFFFFF", backgroundColor: "#222" },
  followBadge: { position: "absolute", bottom: -6, alignSelf: "center", width: 20, height: 20, borderRadius: 10, backgroundColor: colors.rose, alignItems: "center", justifyContent: "center", borderWidth: 1.5, borderColor: "#120B20" },
  followBadgeActive: { backgroundColor: colors.violet },
  recordOuter: { width: 38, height: 38, borderRadius: 19, backgroundColor: "rgba(9,9,11,0.55)", borderWidth: 1, borderColor: "rgba(255,255,255,0.55)", alignItems: "center", justifyContent: "center" },
  recordInner: { width: 25, height: 25, borderRadius: 13, backgroundColor: "#7C3AED", alignItems: "center", justifyContent: "center" },
  recordInnerSource: { width: 23, height: 23, borderRadius: 12, backgroundColor: "rgba(124,58,237,0.72)" },
  reelBottom: { position: "absolute", left: 14, right: 68, bottom: 14, zIndex: 7 },
  reelReasonRow: { alignSelf: "flex-start", marginBottom: 8 },
  creatorRow: { flexDirection: "row", alignItems: "center", gap: 7, marginBottom: 8 },
  creatorHandle: { color: "#FFFFFF", fontSize: 13, fontWeight: "800", textShadowColor: "#000000", textShadowRadius: 6 },
  followPill: { paddingVertical: 5, paddingHorizontal: 11, borderRadius: 99, borderWidth: 1, borderColor: "rgba(255,255,255,0.85)", marginLeft: 2 },
  followingPill: { backgroundColor: "rgba(255,255,255,0.16)", borderColor: "rgba(255,255,255,0.4)" },
  followText: { color: "#FFFFFF", fontSize: 9, fontWeight: "800" },
  sourceBadge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, backgroundColor: "rgba(6,182,212,0.24)", borderWidth: 1, borderColor: "rgba(6,182,212,0.5)" },
  sourceBadgeText: { color: "#A5F3FC", fontSize: 8, fontWeight: "800" },
  peerTubeBadge: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 3, borderRadius: 7, backgroundColor: "rgba(9,9,11,0.62)", borderWidth: 1, borderColor: "rgba(253,230,138,0.55)" },
  peerTubeBadgeText: { color: "#FDE68A", fontSize: 8.5, fontWeight: "800", letterSpacing: 0.1 },
  peerTubePill: { position: "absolute", left: 14, bottom: 132, zIndex: 8, flexDirection: "row", alignItems: "center", gap: 6, height: 32, paddingHorizontal: 11, borderRadius: 99, backgroundColor: "rgba(9,9,11,0.62)", borderWidth: 1, borderColor: "rgba(253,230,138,0.4)" },
  caughtUpWrap: { position: "absolute", top: 62, left: 0, right: 0, zIndex: 9, alignItems: "center" },
  caughtUpPill: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 99, backgroundColor: "rgba(9,9,11,0.72)", borderWidth: 1, borderColor: "rgba(255,255,255,0.24)" },
  caughtUpText: { color: "#FFFFFF", fontSize: 10, fontWeight: "700" },
  reelCaption: { color: "#FFFFFF", fontSize: 12, lineHeight: 17, fontWeight: "600", marginBottom: 5, textShadowColor: "rgba(0,0,0,0.5)", textShadowRadius: 8 },
  reelTags: { color: "#A5F3FC", fontSize: 10, fontWeight: "700", marginBottom: 6 },
  soundRow: { flexDirection: "row", alignItems: "center", gap: 5 },
  soundText: { color: "rgba(255,255,255,0.85)", fontSize: 9, flexShrink: 1 },
  progressRow: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 10 },
  reelProgress: { flex: 1, height: 2.5, borderRadius: 2, backgroundColor: "rgba(255,255,255,0.28)", overflow: "hidden" },
  reelProgressFill: { height: "100%", backgroundColor: "#FFFFFF" },
  viewsLabel: { color: "rgba(255,255,255,0.78)", fontSize: 9, fontWeight: "700" },
  chatPill: { position: "absolute", left: 14, bottom: 132, zIndex: 8, flexDirection: "row", alignItems: "center", gap: 6, height: 32, paddingHorizontal: 11, borderRadius: 99, backgroundColor: "rgba(9,9,11,0.52)", borderWidth: 1, borderColor: "rgba(255,255,255,0.16)" },
  chatPillText: { color: "#FFFFFF", fontSize: 9.5, fontWeight: "700" },
  liveOverlay: { position: "absolute", left: 14, right: 72, bottom: 172, zIndex: 7, gap: 6 },
  liveBubble: { alignSelf: "flex-start", maxWidth: "100%", flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: 5, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 13, backgroundColor: "rgba(9,9,11,0.5)" },
  liveAuthor: { color: "#7DD3FC", fontSize: 9.5, fontWeight: "800" },
  liveBody: { color: "#FFFFFF", fontSize: 10.5, lineHeight: 15, flexShrink: 1 },
  floatingReaction: { position: "absolute", bottom: 190, zIndex: 9 },
  floatingEmoji: { fontSize: 28 },
  chatPanel: { position: "absolute", left: 10, right: 10, bottom: 10, zIndex: 18, borderRadius: 20, padding: 12, gap: 8, backgroundColor: "rgba(9,9,11,0.78)", borderWidth: 1, borderColor: "rgba(255,255,255,0.14)" },
  chatPanelHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
  liveBadge: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 7, backgroundColor: colors.rose },
  liveBadgeText: { color: "#FFFFFF", fontSize: 8, fontWeight: "800", letterSpacing: 0.6 },
  viewerBadge: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 4, borderRadius: 7, backgroundColor: "rgba(255,255,255,0.12)" },
  viewerText: { color: "#FFFFFF", fontSize: 9, fontWeight: "700" },
  chatPanelHandle: { color: "rgba(255,255,255,0.78)", fontSize: 10, fontWeight: "700", flex: 1 },
  chatClose: { width: 28, height: 28, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(255,255,255,0.12)" },
  chatQuickRow: { flexDirection: "row", gap: 6, justifyContent: "space-between" },
  quickReactionButton: { flex: 1, height: 32, alignItems: "center", justifyContent: "center", borderRadius: 10, backgroundColor: "rgba(255,255,255,0.08)" },
  quickReactionEmoji: { fontSize: 16 },
  chatMessages: { minHeight: 66, maxHeight: 122, gap: 5, paddingHorizontal: 2 },
  chatRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: 5 },
  chatAuthor: { color: "#7DD3FC", fontSize: 10, fontWeight: "800" },
  chatBody: { color: "#FFFFFF", fontSize: 11, lineHeight: 16, flexShrink: 1 },
  chatEmpty: { color: "rgba(255,255,255,0.62)", fontSize: 10, textAlign: "center", marginTop: 18 },
  typingText: { color: colors.cyan, fontSize: 9, fontStyle: "italic" },
  chatComposer: { flexDirection: "row", alignItems: "center", gap: 8, padding: 6, paddingLeft: 11, borderRadius: 15, backgroundColor: "rgba(255,255,255,0.09)", borderWidth: 1, borderColor: "rgba(255,255,255,0.12)" },
  chatInput: { flex: 1, color: "#FFFFFF", fontSize: 11.5, minHeight: 34, paddingVertical: 4 },
  chatSend: { width: 34, height: 34, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.violet },
  pausedBadge: { position: "absolute", alignSelf: "center", top: "45%", alignItems: "center", gap: 7, backgroundColor: "rgba(9,9,11,0.42)", borderRadius: 18, padding: 16, zIndex: 11 },
  pausedText: { color: "#FFFFFF", fontSize: 10, fontWeight: "700" },
  speedBadge: { position: "absolute", top: "45%", alignSelf: "center", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 7, backgroundColor: "rgba(9,9,11,0.52)", zIndex: 11 },
  speedText: { color: "#FFFFFF", fontSize: 11, fontWeight: "800", letterSpacing: 1 },
  heartBurst: { position: "absolute", alignSelf: "center", top: "40%", zIndex: 11, shadowColor: "#EC4899", shadowRadius: 26, shadowOpacity: 0.65 },
  clearExit: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center", gap: 10, zIndex: 30 },
  clearExitText: { color: "rgba(255,255,255,0.78)", fontSize: 10, fontWeight: "600" },
  reelFooterControls: { flexShrink: 0, zIndex: 0, minHeight: 42, marginHorizontal: 10, marginTop: 4, paddingHorizontal: 11, flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderRadius: 16 },
  footerToggle: { flexDirection: "row", alignItems: "center", gap: 5 },
  footerToggleText: { color: colors.textMuted, fontSize: 9 },
  swipeHint: { color: colors.textQuiet, fontSize: 9, flexShrink: 1, marginHorizontal: 6 },
  footerActions: { flexDirection: "row", alignItems: "center", gap: 4 },
  footerIconButton: { width: 28, height: 28, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  topScrim: { position: "absolute", top: 0, left: 0, right: 0, height: 150, zIndex: 2 },
  bottomScrim: { position: "absolute", bottom: 0, left: 0, right: 0, height: 330, zIndex: 2 },
  limitGate: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 36, alignItems: "center", justifyContent: "center", padding: 18, backgroundColor: "rgba(6,8,14,0.72)" },
  limitGateCard: { width: "100%", maxWidth: 390, padding: 18, borderRadius: 22, alignItems: "center", backgroundColor: "rgba(17,17,22,0.96)", borderWidth: 1, borderColor: "rgba(255,255,255,0.12)" },
  limitGateIcon: { width: 48, height: 48, borderRadius: 17, backgroundColor: "rgba(6,182,212,0.12)", alignItems: "center", justifyContent: "center", marginBottom: 10 },
  limitGateTitle: { color: "#FFFFFF", fontSize: 16, fontWeight: "800", textAlign: "center" },
  limitGateCopy: { color: "rgba(255,255,255,0.68)", fontSize: 10.5, lineHeight: 16, textAlign: "center", marginTop: 7 },
  limitGateActions: { flexDirection: "row", gap: 8, marginTop: 14, width: "100%" },
  limitGateDismiss: { marginTop: 11, paddingVertical: 5, paddingHorizontal: 12 },
  limitGateDismissText: { color: "rgba(255,255,255,0.6)", fontSize: 10, fontWeight: "700" }
});
