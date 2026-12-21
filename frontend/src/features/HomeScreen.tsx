import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  Image,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type ImageStyle,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import Animated, { FadeInDown } from "react-native-reanimated";
import { Avatar, BrandHeader, GlassCard, GlassSurface, SectionHeading } from "../components/Primitives";
import { AgeVerifierModal } from "./AgeVerifierModal";
import { BlueskyPostCard, type BlueskyCardInteraction } from "./BlueskyPostCard";
import { PeerTubePlayer } from "./PeerTubePlayer";
import type {
  BlueskyFeedItem,
  ExternalInteractionSummary,
  FeedPost,
  ReelItem,
  UserProfile
} from "../services/api";
import {
  bookmarkExternalItem,
  fetchBlueskyFeed,
  fetchExternalInteractionBatch,
  fetchMediaPlayback,
  fetchPeerTubeFeed,
  getApiUrl,
  getFeedHygiene,
  getReportedBlueskyIds,
  getReportedPeerTubeIds,
  likeExternalItem,
  reportPost,
  saveFeedHygiene,
  rememberReportedBlueskyId,
  rememberReportedPeerTubeId,
  removeReaction,
  reportBlueskyPost,
  reportPeerTubeVideo,
  unbookmarkExternalItem,
  unlikeExternalItem,
  updateReaction
} from "../services/api";
import type { ExternalCommentsSheetProps, ExternalOriginTarget, ExternalSheetSource } from "./ExternalCommentsSheet";
import {
  EMPTY_FEED_HYGIENE,
  blueskyAuthorKey,
  blueskyItemKey,
  filterFeedHygiene,
  peerTubeAuthorKey,
  peerTubeItemKey,
  withHiddenItem,
  withMutedAuthor,
  vyzuAuthorKey,
  vyzuItemKey,
  type FeedHygieneState
} from "../services/feed-hygiene";
import { usePreferences } from "../services/preferences";
import { colors, radius, spacing } from "../theme/tokens";
import { webVerticalScrollStyle } from "../theme/web-scroll";

const ExternalCommentsSheet = lazy(() => import("./ExternalCommentsSheet"));

type HomeFeedEntry =
  | { kind: "post"; key: string; post: FeedPost }
  | { kind: "bluesky"; key: string; post: BlueskyFeedItem };

interface CommentTarget {
  source: ExternalSheetSource;
  externalId: string;
  origin: ExternalOriginTarget;
  title?: string;
}

const imagePostArtworkStyle: ImageStyle = {
  height: 188,
  borderRadius: 16,
  overflow: "hidden"
};

const EMPTY_INTERACTION: BlueskyCardInteraction = {
  vyzuLikesCount: 0,
  likedByMe: false,
  bookmarkedByMe: false,
  vyzuCommentsCount: 0
};

function slugForExternalId(externalId: string): ExternalSheetSource {
  return externalId.startsWith("peertube:") ? "peertube" : "bluesky";
}

const PostCard = memo(function PostCard({
  post,
  index,
  authenticated,
  onComment,
  onSignIn,
  onNotice,
  onReport,
  onMuteAuthor,
  onHide
}: {
  post: FeedPost;
  index: number;
  authenticated: boolean;
  onComment: (post: FeedPost) => void;
  onSignIn: () => void;
  onNotice: (message: string) => void;
  onReport: (post: FeedPost) => void;
  onMuteAuthor: (post: FeedPost) => void;
  onHide: (post: FeedPost) => void;
}) {
  const [liked, setLiked] = useState(false);
  const [count, setCount] = useState(post._count?.reactions ?? 0);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [mediaRevealed, setMediaRevealed] = useState(false);
  const { prefs } = usePreferences();
  const hasImage = Boolean(post.media?.some((item) => item.mediaAsset.kind === "IMAGE" && item.mediaAsset.status === "READY"));
  // Data-Saver Media: don't even request the playback URL until the viewer taps.
  const shouldLoadMedia = hasImage && (!prefs.dataSaver || mediaRevealed);
  const initials = post.author.displayName.split(" ").map((name) => name[0]).join("").slice(0, 2).toUpperCase();
  const colorset = index % 3 === 0 ? ["#7C3AED", "#EC4899"] as const : index % 3 === 1 ? ["#0891B2", "#2563EB"] as const : ["#F97316", "#E11D48"] as const;
  const time = useMemo(() => {
    const minutes = Math.max(1, Math.floor((Date.now() - new Date(post.createdAt).getTime()) / 60_000));
    if (minutes < 60) return `${minutes}m`;
    if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
    return `${Math.floor(minutes / 1440)}d`;
  }, [post.createdAt]);

  useEffect(() => {
    let active = true;
    const asset = post.media?.find((item) => item.mediaAsset.kind === "IMAGE" && item.mediaAsset.status === "READY");
    if (!asset || !shouldLoadMedia) {
      if (!shouldLoadMedia) setMediaUrl(null);
      return;
    }
    fetchMediaPlayback(asset.mediaAsset.id)
      .then(({ url }) => {
        if (active) setMediaUrl(url.startsWith("/") ? `${new URL(getApiUrl()).origin}${url}` : url);
      })
      .catch((error: unknown) => {
        if (active) onNotice(error instanceof Error ? error.message : "Could not load this image.");
      });
    return () => { active = false; };
  }, [post.media, onNotice, shouldLoadMedia]);

  const toggleLike = async () => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    const nextLiked = !liked;
    setLiked(nextLiked);
    setCount((value) => Math.max(0, value + (nextLiked ? 1 : -1)));
    try {
      if (nextLiked) await updateReaction(post.id, "LOVE");
      else await removeReaction(post.id);
    } catch (error) {
      setLiked(!nextLiked);
      setCount((value) => Math.max(0, value + (nextLiked ? -1 : 1)));
      onNotice(error instanceof Error ? error.message : "Could not update reaction.");
    }
  };

  const reply = () => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    onComment(post);
  };

  return (
    <Animated.View entering={FadeInDown.delay(Math.min(index, 6) * 60).duration(340)}>
      <GlassSurface intensity={16} style={styles.postCard}>
        <View style={styles.postHeader}>
          <Avatar initials={initials} colors={colorset} size={42} />
          <View style={styles.postAuthor}>
            <View style={styles.authorNameRow}>
              <Text style={styles.authorName}>{post.author.displayName}</Text>
              {post.author.isVerified ? <Ionicons name="checkmark-circle" size={14} color={colors.cyan} /> : null}
              <Text style={styles.authorHandle}>@{post.author.username}</Text>
            </View>
            <View style={styles.postMetaRow}>
              <Text style={styles.postMeta}>{time} ago · <Ionicons name="earth-outline" size={10} color={colors.textQuiet} /> Public</Text>
              {post.isAiGenerated ? (
                <View style={styles.aiBadge} accessibilityLabel="AI-generated content">
                  <Ionicons name="sparkles-outline" size={9} color={colors.cyan} />
                  <Text style={styles.aiBadgeText}>AI-generated</Text>
                </View>
              ) : null}
            </View>
          </View>
          <Pressable onPress={() => onHide(post)} hitSlop={9} accessibilityRole="button" accessibilityLabel={`Hide post by ${post.author.displayName}`}><Ionicons name="eye-off-outline" size={19} color={colors.textMuted} /></Pressable>
        </View>
        {post.caption ? <Text style={[styles.postCaption, { fontSize: prefs.fontSize, lineHeight: Math.round(prefs.fontSize * 1.5) }]}>{post.caption}</Text> : null}
        {hasImage && prefs.dataSaver && !mediaRevealed ? (
          <Pressable
            onPress={() => setMediaRevealed(true)}
            style={[imagePostArtworkStyle, styles.saverPlaceholder]}
            accessibilityRole="button"
            accessibilityLabel="Data-Saver paused this image. Tap to load it."
          >
            <Ionicons name="cloud-offline-outline" size={20} color={colors.textMuted} />
            <Text style={styles.saverPlaceholderText}>Data-Saver · tap to load image</Text>
          </Pressable>
        ) : mediaUrl ? (
          <Pressable onPress={() => { void toggleLike(); }} accessibilityLabel="React to this post">
            <Image source={{ uri: mediaUrl }} resizeMode="cover" style={imagePostArtworkStyle} />
          </Pressable>
        ) : null}
        <View style={styles.reactionSummary}>
          <Text style={styles.summaryText}><Text style={styles.summaryStrong}>{count.toLocaleString()}</Text> {count === 1 ? "reaction" : "reactions"}</Text>
          <Text style={[styles.summaryText, { marginLeft: "auto" }]}>{post._count?.comments ?? 0} {(post._count?.comments ?? 0) === 1 ? "reply" : "replies"}</Text>
        </View>
        <View style={styles.postActions}>
          <Pressable onPress={() => { void toggleLike(); }} style={styles.postAction} accessibilityRole="button" accessibilityLabel={liked ? "Remove your love reaction" : "Love this post"}><Ionicons name={liked ? "heart" : "heart-outline"} size={20} color={liked ? colors.rose : colors.textMuted} /><Text style={[styles.actionText, liked && { color: colors.rose }]}>Love</Text></Pressable>
          <Pressable onPress={reply} style={styles.postAction} accessibilityRole="button" accessibilityLabel="Reply to this post"><Ionicons name="chatbubble-ellipses-outline" size={19} color={colors.textMuted} /><Text style={styles.actionText}>Reply</Text></Pressable>
          <Pressable onPress={() => onNotice("Sharing posts in messages is coming soon.")} style={styles.postAction} accessibilityRole="button" accessibilityLabel="Send this post"><Ionicons name="paper-plane-outline" size={19} color={colors.textMuted} /><Text style={styles.actionText}>Send</Text></Pressable>
        </View>
        <View style={styles.postHygieneRow}>
          <Pressable onPress={() => onReport(post)} style={styles.postHygieneButton} hitSlop={6} accessibilityRole="button" accessibilityLabel="Report this post"><Ionicons name="flag-outline" size={12} color={colors.textMuted} /><Text style={styles.postHygieneText}>Report</Text></Pressable>
          <Pressable onPress={() => onMuteAuthor(post)} style={styles.postHygieneButton} hitSlop={6} accessibilityRole="button" accessibilityLabel={`Mute author @${post.author.username}`}><Ionicons name="volume-mute-outline" size={12} color={colors.textMuted} /><Text style={styles.postHygieneText}>Mute author</Text></Pressable>
          <Pressable onPress={() => onHide(post)} style={styles.postHygieneButton} hitSlop={6} accessibilityRole="button" accessibilityLabel="Hide this post"><Ionicons name="eye-off-outline" size={12} color={colors.textMuted} /><Text style={styles.postHygieneText}>Hide</Text></Pressable>
        </View>
      </GlassSurface>
    </Animated.View>
  );
});

export function HomeScreen({
  user,
  authenticated,
  posts,
  refreshing,
  onRefresh,
  onComment,
  onNotice,
  onCreate,
  onInbox,
  onOpenSettings,
  onSignIn,
  onUserUpdate
}: {
  user: UserProfile | null;
  authenticated: boolean;
  posts: FeedPost[];
  refreshing: boolean;
  onRefresh: () => void;
  onComment: (post: FeedPost) => void;
  onNotice: (message: string) => void;
  onCreate: () => void;
  onInbox: () => void;
  onOpenSettings: () => void;
  onSignIn: () => void;
  onUserUpdate?: (user: UserProfile) => void;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [feedFilter, setFeedFilter] = useState<"following" | "close" | "topics">("following");
  const [peerTubeItems, setPeerTubeItems] = useState<ReelItem[]>([]);
  const [blueskyItems, setBlueskyItems] = useState<BlueskyFeedItem[]>([]);
  const [externalInteractions, setExternalInteractions] = useState<Record<string, ExternalInteractionSummary>>({});
  const interactionsRef = useRef<Record<string, ExternalInteractionSummary>>({});
  const [commentTarget, setCommentTarget] = useState<CommentTarget | null>(null);
  const [playingPeerId, setPlayingPeerId] = useState<string | null>(null);
  const [ageGateVisible, setAgeGateVisible] = useState(false);
  const [reportingPeerId, setReportingPeerId] = useState<string | null>(null);
  const [reportingBlueskyId, setReportingBlueskyId] = useState<string | null>(null);
  const [hygiene, setHygiene] = useState<FeedHygieneState>(EMPTY_FEED_HYGIENE);
  const hygieneRef = useRef<FeedHygieneState>(EMPTY_FEED_HYGIENE);
  const [reportingNativeId, setReportingNativeId] = useState<string | null>(null);
  const pendingPeerPlayRef = useRef<string | null>(null);
  const listRef = useRef<FlatList<HomeFeedEntry>>(null);
  const scrollOffsetRef = useRef(0);
  const viewportHeightRef = useRef(0);
  const { prefs } = usePreferences();
  const { width } = useWindowDimensions();
  const maxWidth = width > 800 ? 680 : 620;

  // Device-local muted authors + hidden cards, loaded once and persisted on tap.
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

  const applyInteraction = useCallback((summary: ExternalInteractionSummary) => {
    interactionsRef.current = { ...interactionsRef.current, [summary.externalId]: summary };
    setExternalInteractions(interactionsRef.current);
  }, []);

  // Keyboard scrolling for desktop web (Arrow keys + Page keys).
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (document.querySelector('[aria-modal="true"], [role="dialog"]')) return;
      const page = Math.max(120, (viewportHeightRef.current || window.innerHeight) * 0.86);
      let delta = 0;
      if (event.key === "ArrowDown") delta = 120;
      else if (event.key === "ArrowUp") delta = -120;
      else if (event.key === "PageDown") delta = page;
      else if (event.key === "PageUp") delta = -page;
      else return;
      event.preventDefault();
      listRef.current?.scrollToOffset({
        offset: Math.max(0, scrollOffsetRef.current + delta),
        animated: true
      });
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const handleListScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
  }, []);

  const keyExtractor = useCallback((item: HomeFeedEntry) => item.key, []);

  useEffect(() => {
    if (!authenticated || !user || user.ageTier === "UNDER_13") {
      setPeerTubeItems([]);
      return;
    }
    let active = true;
    void Promise.all([fetchPeerTubeFeed().catch(() => null), getReportedPeerTubeIds()]).then(([feed, hiddenIds]) => {
      if (!active) return;
      const hidden = new Set(hiddenIds);
      setPeerTubeItems((feed?.items ?? []).filter((item) => !hidden.has(item.id)));
    });
    return () => { active = false; };
  }, [authenticated, user?.id, user?.ageTier]);

  useEffect(() => {
    if (!authenticated || !user || user.ageTier === "UNDER_13") {
      setBlueskyItems([]);
      return;
    }
    let active = true;
    void Promise.all([fetchBlueskyFeed().catch(() => null), getReportedBlueskyIds()]).then(([feed, hiddenIds]) => {
      if (!active) return;
      if (feed?.reason === "UNDER_13_RESTRICTED") {
        setBlueskyItems([]);
        return;
      }
      const hidden = new Set(hiddenIds);
      setBlueskyItems((feed?.items ?? []).filter((item) => !hidden.has(item.id)));
    });
    return () => { active = false; };
  }, [authenticated, user?.id, user?.ageTier]);

  // Live native Like/Bookmark/Comment counts for the visible external items.
  useEffect(() => {
    if (!authenticated) {
      interactionsRef.current = {};
      setExternalInteractions({});
      return;
    }
    const items = [
      ...peerTubeItems.map((item) => ({ source: "peertube" as const, externalId: item.id })),
      ...blueskyItems.map((item) => ({ source: "bluesky" as const, externalId: item.id }))
    ];
    if (!items.length) return;
    let active = true;
    void fetchExternalInteractionBatch(items)
      .then((result) => {
        if (!active) return;
        const next = { ...interactionsRef.current };
        for (const summary of result.items) next[summary.externalId] = summary;
        interactionsRef.current = next;
        setExternalInteractions(next);
      })
      .catch(() => {
        // Counts stay at zero until the next refresh; interactions still work on tap.
      });
    return () => { active = false; };
  }, [authenticated, peerTubeItems, blueskyItems]);

  useEffect(() => {
    if (playingPeerId && !peerTubeItems.some((item) => item.id === playingPeerId)) {
      setPlayingPeerId(null);
    }
  }, [peerTubeItems, playingPeerId]);

  const canPlayPeerTube = (targetUser: UserProfile | null): boolean =>
    Boolean(authenticated && targetUser?.ageTier && targetUser.ageTier !== "UNVERIFIED" && targetUser.ageTier !== "UNDER_13");

  const handlePeerTubeTap = (item: ReelItem) => {
    if (!canPlayPeerTube(user)) {
      pendingPeerPlayRef.current = item.id;
      setAgeGateVisible(true);
      return;
    }
    setPlayingPeerId(item.id);
  };

  const openPeerTubeSource = useCallback((item: ReelItem) => {
    if (item.watchUrl) {
      void Linking.openURL(item.watchUrl).catch(() => onNotice("Could not open PeerTube for attribution."));
    }
  }, [onNotice]);

  const closeAgeGate = () => {
    pendingPeerPlayRef.current = null;
    setAgeGateVisible(false);
  };

  const handleAgeVerified = (profile: UserProfile) => {
    onUserUpdate?.(profile);
    if (profile.ageTier && profile.ageTier !== "UNVERIFIED" && profile.ageTier !== "UNDER_13") {
      const pending = pendingPeerPlayRef.current;
      pendingPeerPlayRef.current = null;
      if (pending) setPlayingPeerId(pending);
    }
  };

  const toggleExternalLike = useCallback(async (source: ExternalSheetSource, externalId: string) => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    const current = interactionsRef.current[externalId];
    const wasLiked = current?.likedByMe ?? false;
    const base: ExternalInteractionSummary = current ?? {
      source: source === "peertube" ? "PEERTUBE" : "BLUESKY",
      externalId,
      vyzuLikesCount: 0,
      likedByMe: false,
      bookmarkedByMe: false,
      commentsCount: 0
    };
    applyInteraction({
      ...base,
      likedByMe: !wasLiked,
      vyzuLikesCount: Math.max(0, base.vyzuLikesCount + (wasLiked ? -1 : 1))
    });
    try {
      const result = wasLiked
        ? await unlikeExternalItem(source, externalId)
        : await likeExternalItem(source, externalId);
      applyInteraction({ ...base, likedByMe: result.likedByMe, vyzuLikesCount: result.vyzuLikesCount });
    } catch (error) {
      applyInteraction(base);
      onNotice(error instanceof Error ? error.message : "Could not update your like.");
    }
  }, [applyInteraction, authenticated, onNotice, onSignIn]);

  const toggleExternalSave = useCallback(async (
    source: ExternalSheetSource,
    externalId: string,
    meta?: { title?: string | null; url?: string | null; thumbnailUrl?: string | null }
  ) => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    const current = interactionsRef.current[externalId];
    const wasSaved = current?.bookmarkedByMe ?? false;
    const base: ExternalInteractionSummary = current ?? {
      source: source === "peertube" ? "PEERTUBE" : "BLUESKY",
      externalId,
      vyzuLikesCount: 0,
      likedByMe: false,
      bookmarkedByMe: false,
      commentsCount: 0
    };
    applyInteraction({ ...base, bookmarkedByMe: !wasSaved });
    try {
      const result = wasSaved
        ? await unbookmarkExternalItem(source, externalId)
        : await bookmarkExternalItem(source, externalId, meta);
      applyInteraction({ ...base, bookmarkedByMe: result.bookmarkedByMe });
    } catch (error) {
      applyInteraction(base);
      onNotice(error instanceof Error ? error.message : "Could not update your bookmark.");
    }
  }, [applyInteraction, authenticated, onNotice, onSignIn]);

  const openComments = useCallback((target: CommentTarget) => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    setCommentTarget(target);
  }, [authenticated, onSignIn]);

  const openBlueskyComments = useCallback((item: BlueskyFeedItem) => {
    openComments({
      source: "bluesky",
      externalId: item.id,
      origin: { kind: "bluesky", uri: item.uri },
      title: `@${item.author.handle} · Bluesky`
    });
  }, [openComments]);

  const openPeerTubeComments = useCallback((item: ReelItem) => {
    if (!item.instance || !item.videoId) {
      onNotice("Comments aren’t available for this video.");
      return;
    }
    openComments({
      source: "peertube",
      externalId: item.id,
      origin: { kind: "peertube", instance: item.instance, videoId: item.videoId },
      title: item.title ?? item.caption ?? "PeerTube video"
    });
  }, [onNotice, openComments]);

  const handleExternalCommentCount = useCallback((externalId: string, counts: { total: number; vyzu: number }) => {
    const current = interactionsRef.current[externalId];
    if (!current || current.commentsCount === counts.vyzu) return;
    applyInteraction({ ...current, commentsCount: counts.vyzu });
  }, [applyInteraction]);

  const toggleBlueskyLike = useCallback((item: BlueskyFeedItem) => {
    void toggleExternalLike("bluesky", item.id);
  }, [toggleExternalLike]);

  const toggleBlueskySave = useCallback((item: BlueskyFeedItem) => {
    void toggleExternalSave("bluesky", item.id, {
      title: item.author.displayName,
      url: item.url,
      thumbnailUrl: item.thumbnailUrl
    });
  }, [toggleExternalSave]);

  const reportingBlueskyRef = useRef<string | null>(null);

  const reportBlueskyItem = useCallback(async (item: BlueskyFeedItem) => {
    if (reportingBlueskyRef.current) return;
    reportingBlueskyRef.current = item.id;
    setReportingBlueskyId(item.id);
    setBlueskyItems((current) => current.filter((entry) => entry.id !== item.id));
    await rememberReportedBlueskyId(item.id);
    try {
      await reportBlueskyPost({ id: item.id, url: item.url, reason: "BLUESKY_REPORT" });
      onNotice("Reported. This Bluesky post is hidden from your feed.");
    } catch (cause) {
      onNotice(cause instanceof Error ? `Hidden locally. ${cause.message}` : "Hidden locally. Moderation will retry next time.");
    } finally {
      reportingBlueskyRef.current = null;
      setReportingBlueskyId(null);
    }
  }, [onNotice]);

  const reportPeerTubeItem = async (item: ReelItem) => {
    if (reportingPeerId) return;
    const videoId = item.videoId ?? item.externalId ?? "";
    const instance = item.instance ?? "";
    setReportingPeerId(item.id);
    setPlayingPeerId((current) => (current === item.id ? null : current));
    setPeerTubeItems((current) => current.filter((entry) => entry.id !== item.id));
    await rememberReportedPeerTubeId(item.id);
    try {
      if (videoId && instance) await reportPeerTubeVideo({ videoId, instance, reason: "PEERTUBE_REPORT" });
      onNotice("Reported. This PeerTube video is hidden from your feed.");
    } catch (cause) {
      onNotice(cause instanceof Error ? `Hidden locally. ${cause.message}` : "Hidden locally. Moderation will retry next time.");
    } finally {
      setReportingPeerId(null);
    }
  };

  // --- 1-tap feed hygiene (Report / Mute author / Hide) -------------------
  const hideBlueskyItem = useCallback((item: BlueskyFeedItem) => {
    const key = blueskyItemKey(item.id);
    if (!key) return;
    updateHygiene((current) => withHiddenItem(current, key));
    onNotice("Hidden on this device.");
  }, [onNotice, updateHygiene]);

  const muteBlueskyAuthor = useCallback((item: BlueskyFeedItem) => {
    const key = blueskyAuthorKey(item.author.handle || item.author.username);
    if (!key) return;
    updateHygiene((current) => withMutedAuthor(current, key));
    onNotice(`Muted @${item.author.handle || item.author.username}. Their posts are hidden on this device.`);
  }, [onNotice, updateHygiene]);

  const hidePeerTubeItem = useCallback((item: ReelItem) => {
    const key = peerTubeItemKey(item.externalId, item.id);
    if (!key) return;
    setPlayingPeerId((current) => (current === item.id ? null : current));
    updateHygiene((current) => withHiddenItem(current, key));
    onNotice("Hidden on this device.");
  }, [onNotice, updateHygiene]);

  const mutePeerTubeAuthor = useCallback((item: ReelItem) => {
    const key = peerTubeAuthorKey(item.instance, item.channel?.name ?? item.channel?.displayName ?? item.author?.username);
    if (!key) {
      onNotice("This video doesn’t list an author to mute.");
      return;
    }
    setPlayingPeerId((current) => (current === item.id ? null : current));
    updateHygiene((current) => withMutedAuthor(current, key));
    onNotice(`Muted ${item.channel?.displayName ?? item.attribution ?? "this channel"}. Their videos are hidden on this device.`);
  }, [onNotice, updateHygiene]);

  const hideNativePost = useCallback((post: FeedPost) => {
    const key = vyzuItemKey(post.id);
    if (!key) return;
    updateHygiene((current) => withHiddenItem(current, key));
    onNotice("Post hidden on this device.");
  }, [onNotice, updateHygiene]);

  const muteNativeAuthor = useCallback((post: FeedPost) => {
    const key = vyzuAuthorKey(post.author.id, post.author.username);
    if (!key) return;
    updateHygiene((current) => withMutedAuthor(current, key));
    onNotice(`Muted @${post.author.username}. Their posts are hidden on this device.`);
  }, [onNotice, updateHygiene]);

  const reportNativePost = useCallback(async (post: FeedPost) => {
    if (reportingNativeId) return;
    if (!authenticated) {
      onSignIn();
      return;
    }
    setReportingNativeId(post.id);
    try {
      await reportPost({ postId: post.id, reason: "COMMUNITY_REPORT" });
      const key = vyzuItemKey(post.id);
      if (key) updateHygiene((current) => withHiddenItem(current, key));
      onNotice("Reported to moderation and hidden from your feed.");
    } catch (cause) {
      onNotice(cause instanceof Error ? cause.message : "Could not send this report. Try again.");
    } finally {
      setReportingNativeId(null);
    }
  }, [authenticated, onNotice, onSignIn, reportingNativeId, updateHygiene]);

  const blueskyInteractions = useMemo(() => {
    const map: Record<string, BlueskyCardInteraction> = {};
    for (const item of blueskyItems) {
      const summary = externalInteractions[item.id];
      map[item.id] = summary
        ? {
            vyzuLikesCount: summary.vyzuLikesCount,
            likedByMe: summary.likedByMe,
            bookmarkedByMe: summary.bookmarkedByMe,
            vyzuCommentsCount: summary.commentsCount
          }
        : EMPTY_INTERACTION;
    }
    return map;
  }, [blueskyItems, externalInteractions]);

  const renderEntry = useCallback(({ item, index }: ListRenderItemInfo<HomeFeedEntry>) => {
    if (item.kind === "bluesky") {
      return (
        <BlueskyPostCard
          item={item.post}
          index={index}
          fontSize={prefs.fontSize}
          reporting={reportingBlueskyId === item.post.id}
          dataSaver={prefs.dataSaver}
          interaction={blueskyInteractions[item.post.id] ?? EMPTY_INTERACTION}
          onToggleLike={toggleBlueskyLike}
          onToggleSave={toggleBlueskySave}
          onOpenComments={openBlueskyComments}
          onReport={reportBlueskyItem}
          onMuteAuthor={muteBlueskyAuthor}
          onHide={hideBlueskyItem}
        />
      );
    }
    return (
      <PostCard
        post={item.post}
        index={index}
        authenticated={authenticated}
        onComment={onComment}
        onSignIn={onSignIn}
        onNotice={onNotice}
        onReport={(target) => { void reportNativePost(target); }}
        onMuteAuthor={muteNativeAuthor}
        onHide={hideNativePost}
      />
    );
  }, [
    authenticated,
    blueskyInteractions,
    hideBlueskyItem,
    hideNativePost,
    muteBlueskyAuthor,
    muteNativeAuthor,
    onComment,
    onNotice,
    onSignIn,
    openBlueskyComments,
    prefs.dataSaver,
    prefs.fontSize,
    reportBlueskyItem,
    reportNativePost,
    reportingBlueskyId,
    toggleBlueskyLike,
    toggleBlueskySave
  ]);

  const basePosts = useMemo(() => {
    const native = authenticated ? posts : [];
    return filterFeedHygiene(native, hygiene, (post) => ({
      authorKeys: [vyzuAuthorKey(post.author.id, post.author.username)],
      itemKeys: [vyzuItemKey(post.id)]
    }));
  }, [posts, authenticated, hygiene]);
  const displayPosts = useMemo(
    () => (feedFilter === "topics" ? basePosts.filter((post) => /#\w+/.test(post.caption ?? "")) : basePosts),
    [basePosts, feedFilter]
  );
  // Muted authors and hidden cards are filtered before anything reaches the list.
  const visibleBlueskyItems = useMemo(
    () => filterFeedHygiene(blueskyItems, hygiene, (item) => ({
      authorKeys: [blueskyAuthorKey(item.author.handle || item.author.username)],
      itemKeys: [blueskyItemKey(item.id)]
    })),
    [blueskyItems, hygiene]
  );
  const visiblePeerTubeItems = useMemo(
    () => filterFeedHygiene(peerTubeItems, hygiene, (item) => ({
      authorKeys: [peerTubeAuthorKey(item.instance, item.channel?.name ?? item.channel?.displayName ?? item.author?.username)],
      itemKeys: [peerTubeItemKey(item.externalId, item.id)]
    })),
    [peerTubeItems, hygiene]
  );
  const displayBluesky = useMemo(
    () => (feedFilter === "topics" ? visibleBlueskyItems.filter((item) => /#\w+/.test(item.text)) : visibleBlueskyItems),
    [visibleBlueskyItems, feedFilter]
  );
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const filteredPosts = useMemo(
    () => (normalizedQuery
      ? displayPosts.filter((post) =>
          [post.caption, post.author.displayName, post.author.username]
            .some((value) => value?.toLocaleLowerCase().includes(normalizedQuery))
        )
      : displayPosts),
    [displayPosts, normalizedQuery]
  );
  const filteredBluesky = useMemo(
    () => (normalizedQuery
      ? displayBluesky.filter((item) =>
          [item.text, item.author.displayName, item.author.handle, item.author.username]
            .some((value) => value?.toLocaleLowerCase().includes(normalizedQuery))
        )
      : displayBluesky),
    [displayBluesky, normalizedQuery]
  );
  // Merge safe Bluesky posts into the main Home feed: one after every three
  // Vyzu posts (or all of them when the Vyzu feed is empty).
  const feedEntries = useMemo<HomeFeedEntry[]>(() => {
    const entries: HomeFeedEntry[] = [];
    let blueskyIndex = 0;
    const step = filteredPosts.length > 0 ? 3 : 1;
    for (let postIndex = 0; postIndex < filteredPosts.length; postIndex += 1) {
      const post = filteredPosts[postIndex];
      if (!post) continue;
      entries.push({ kind: "post", key: post.id, post });
      if ((postIndex + 1) % step === 0 && blueskyIndex < filteredBluesky.length) {
        const blueskyItem = filteredBluesky[blueskyIndex];
        if (blueskyItem) {
          entries.push({ kind: "bluesky", key: blueskyItem.id, post: blueskyItem });
          blueskyIndex += 1;
        }
      }
    }
    while (blueskyIndex < filteredBluesky.length) {
      const blueskyItem = filteredBluesky[blueskyIndex];
      if (blueskyItem) entries.push({ kind: "bluesky", key: blueskyItem.id, post: blueskyItem });
      blueskyIndex += 1;
    }
    return entries;
  }, [filteredPosts, filteredBluesky]);
  const headerGap = prefs.density === "compact" ? 11 : prefs.density === "airy" ? 20 : 15;

  const listHeader = (
    <View style={[styles.headerStack, { gap: headerGap, marginBottom: 11 }]}>
      <View style={styles.topBar}>
        <BrandHeader subtitle={authenticated ? `Good to see you, ${user?.displayName.split(" ")[0] ?? "friend"}` : "A little more you, every day"} />
        <View style={styles.topActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={searchOpen ? "Close feed search" : "Search feed"}
            onPress={() => {
              setSearchOpen((open) => !open);
              setSearchQuery("");
            }}
            style={styles.iconButton}
          ><Ionicons name={searchOpen ? "close-outline" : "search-outline"} size={19} color={colors.text} /></Pressable>
          <Pressable onPress={onInbox} style={styles.iconButton} accessibilityLabel="Open Inbox"><Ionicons name="paper-plane-outline" size={19} color={colors.text} /></Pressable>
          <Pressable onPress={onOpenSettings} style={styles.iconButton} accessibilityLabel="Open Comfort & Privacy settings"><Ionicons name="options-outline" size={19} color={colors.text} /></Pressable>
        </View>
      </View>
      {searchOpen ? (
        <View style={styles.searchField}>
          <Ionicons name="search-outline" size={17} color={colors.textQuiet} />
          <TextInput
            accessibilityLabel="Search posts and creators"
            autoFocus
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Search posts and creators"
            placeholderTextColor={colors.textQuiet}
            returnKeyType="search"
            autoCapitalize="none"
            style={styles.searchInput}
          />
          {searchQuery ? <Pressable accessibilityLabel="Clear search" onPress={() => setSearchQuery("")} hitSlop={8}><Ionicons name="close-circle" size={17} color={colors.textQuiet} /></Pressable> : null}
        </View>
      ) : null}
      {!authenticated ? (
        <Pressable onPress={onSignIn} style={styles.previewBanner} accessibilityRole="button" accessibilityLabel="Sign in to see your live feed and unlock PeerTube and Bluesky">
          <LinearGradient colors={["rgba(124,58,237,0.18)", "rgba(6,182,212,0.09)"]} style={StyleSheet.absoluteFill} />
          <Ionicons name="sparkles" size={16} color={colors.violetLight} />
          <Text style={styles.previewBannerText}>You’re browsing signed out · Sign in to see your live feed and interact</Text>
          <View style={styles.previewSignIn}><Text style={styles.previewSignInText}>Sign in</Text></View>
        </Pressable>
      ) : null}
      <View style={styles.composerRow}>
        <Avatar initials={user?.displayName?.slice(0, 1) ?? "Y"} colors={["#7C3AED", "#06B6D4"]} size={42} />
        <Pressable onPress={authenticated ? onCreate : onSignIn} style={styles.composerInput}><Text style={styles.composerPlaceholder}>{authenticated ? "What’s on your mind?" : "Sign in to share a post"}</Text><Ionicons name="image-outline" size={19} color={colors.green} /></Pressable>
        <Pressable onPress={authenticated ? onCreate : onSignIn} style={styles.composerPlus} accessibilityLabel="Create a post"><Ionicons name="add" size={22} color="#FFFFFF" /></Pressable>
      </View>
      <View style={styles.feedFilterRow}>
        {([
          { id: "following" as const, label: "Following", icon: "people-outline" as const },
          { id: "close" as const, label: "Close Friends", icon: "heart-outline" as const },
          { id: "topics" as const, label: "Topics", icon: "pricetags-outline" as const }
        ]).map((item) => {
          const active = feedFilter === item.id;
          return (
            <Pressable
              key={item.id}
              onPress={() => {
                setFeedFilter(item.id);
                if (item.id === "close") onNotice("Close Friends shows posts shared with your inner circle. Follow people to fill it up.");
              }}
              style={[styles.feedChip, active && styles.feedChipActive]}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
            >
              <Ionicons name={item.icon} size={12} color={active ? colors.violetLight : colors.textMuted} />
              <Text style={[styles.feedChipText, active && { color: colors.text }]}>{item.label}</Text>
            </Pressable>
          );
        })}
        <Pressable onPress={onRefresh} style={styles.refreshButton} accessibilityLabel="Refresh feed"><Ionicons name="refresh-outline" size={16} color={refreshing ? colors.violetLight : colors.textQuiet} /></Pressable>
      </View>
      {authenticated && visiblePeerTubeItems.length > 0 ? (
        <View style={styles.peerTubeSection}>
          <View style={styles.peerTubeHeading}>
            <View style={styles.peerTubeHeadingIcon}><Ionicons name="play-circle-outline" size={16} color={colors.amber} /></View>
            <View style={{ flex: 1 }}>
              <Text style={styles.peerTubeHeadingTitle}>From PeerTube</Text>
              <Text style={styles.peerTubeHeadingCopy}>Free &amp; open videos · safely filtered for your age group</Text>
            </View>
            <Text style={styles.peerTubeCount}>{visiblePeerTubeItems.length}</Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.peerTubeRail}>
            {visiblePeerTubeItems.map((item) => {
              const summary = externalInteractions[item.id];
              const liked = summary?.likedByMe ?? false;
              const saved = summary?.bookmarkedByMe ?? false;
              const likeCount = (item.likes ?? 0) + (summary?.vyzuLikesCount ?? 0);
              const commentCount = summary?.commentsCount ?? 0;
              return (
                <View key={item.id} style={styles.peerTubeCard}>
                  <View style={styles.peerTubeMedia}>
                    <PeerTubePlayer
                      item={item}
                      variant="card"
                      playing={playingPeerId === item.id}
                      dataSaver={prefs.dataSaver}
                      onPlay={() => handlePeerTubeTap(item)}
                      onStop={() => setPlayingPeerId((current) => (current === item.id ? null : current))}
                    />
                  </View>
                  <View style={styles.peerTubeCardActions}>
                    <Text numberOfLines={2} style={styles.peerTubeSnippet}>
                      {item.title ?? item.descriptionSnippet ?? item.description ?? "Tap Play to watch inside Vyzu."}
                    </Text>
                    <View style={styles.peerTubeEngagement}>
                      <Pressable
                        onPress={() => { void toggleExternalLike("peertube", item.id); }}
                        style={styles.peerTubeEngageButton}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel={`${liked ? "Unlike" : "Like"} this video. ${likeCount} likes`}
                      >
                        <Ionicons name={liked ? "heart" : "heart-outline"} size={14} color={liked ? colors.rose : colors.textMuted} />
                        <Text style={[styles.peerTubeEngageText, liked && { color: colors.rose }]}>{likeCount}</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => openPeerTubeComments(item)}
                        style={styles.peerTubeEngageButton}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel={`Comments. ${commentCount} Vyzu comments`}
                      >
                        <Ionicons name="chatbubble-outline" size={13} color={colors.textMuted} />
                        <Text style={styles.peerTubeEngageText}>{commentCount}</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => {
                          void toggleExternalSave("peertube", item.id, {
                            title: item.title ?? item.caption ?? null,
                            url: item.watchUrl ?? null,
                            thumbnailUrl: item.thumbnailUrl ?? null
                          });
                        }}
                        style={styles.peerTubeEngageButton}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel={saved ? "Remove bookmark" : "Bookmark this video"}
                      >
                        <Ionicons name={saved ? "bookmark" : "bookmark-outline"} size={14} color={saved ? colors.violetLight : colors.textMuted} />
                      </Pressable>
                    </View>
                    <View style={styles.peerTubeActionRow}>
                      <Pressable
                        onPress={() => { void reportPeerTubeItem(item); }}
                        disabled={reportingPeerId === item.id}
                        style={styles.peerTubeReport}
                        accessibilityLabel="Report PeerTube video"
                      >
                        <Ionicons name="flag-outline" size={12} color={colors.textMuted} />
                        <Text style={styles.peerTubeReportText}>{reportingPeerId === item.id ? "Reporting…" : "Report"}</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => mutePeerTubeAuthor(item)}
                        style={styles.peerTubeReport}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel={`Mute ${item.channel?.displayName ?? item.attribution ?? "author"}`}
                      >
                        <Ionicons name="volume-mute-outline" size={12} color={colors.textMuted} />
                        <Text style={styles.peerTubeReportText}>Mute</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => hidePeerTubeItem(item)}
                        style={styles.peerTubeReport}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel="Hide this PeerTube video"
                      >
                        <Ionicons name="eye-off-outline" size={12} color={colors.textMuted} />
                        <Text style={styles.peerTubeReportText}>Hide</Text>
                      </Pressable>
                      {item.watchUrl ? (
                        <Pressable
                          onPress={() => openPeerTubeSource(item)}
                          style={styles.peerTubeSource}
                          hitSlop={6}
                          accessibilityRole="link"
                          accessibilityLabel="Source: open PeerTube page for license attribution"
                        >
                          <Text style={styles.peerTubeSourceText}>Source</Text>
                          <Ionicons name="open-outline" size={10} color={colors.textQuiet} />
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                </View>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );

  const listFooter = (
    <View style={[styles.headerStack, { gap: headerGap, marginTop: feedEntries.length ? 0 : 11 }]}>
      {normalizedQuery && !feedEntries.length ? (
        <View style={styles.emptyFeed}><Ionicons name="search-outline" size={25} color={colors.violetLight} /><Text style={styles.emptyFeedTitle}>No matches yet</Text><Text style={styles.emptyFeedCopy}>Try another post caption or creator name.</Text></View>
      ) : null}
      {feedFilter === "topics" && (basePosts.length > 0 || visibleBlueskyItems.length > 0) && !displayPosts.length && !displayBluesky.length && !normalizedQuery ? (
        <View style={styles.emptyFeed}><Ionicons name="pricetags-outline" size={25} color={colors.violetLight} /><Text style={styles.emptyFeedTitle}>No topic posts yet</Text><Text style={styles.emptyFeedCopy}>Add a #topic to your next post and it will show up here.</Text></View>
      ) : null}
      {authenticated && !displayPosts.length && !displayBluesky.length && !normalizedQuery && feedFilter !== "topics" ? (
        <View style={styles.emptyFeed}><Ionicons name="leaf-outline" size={25} color={colors.violetLight} /><Text style={styles.emptyFeedTitle}>No posts yet</Text><Text style={styles.emptyFeedCopy}>Explore live feeds or create your first post — follow people to fill this up.</Text><Pressable onPress={onCreate} style={styles.emptyFeedAction}><Text style={styles.emptyFeedActionText}>Create a post</Text><Ionicons name="arrow-forward" size={13} color={colors.violetLight} /></Pressable></View>
      ) : null}
      {!authenticated && !normalizedQuery ? (
        <View style={styles.emptyFeed}><Ionicons name="lock-closed-outline" size={25} color={colors.violetLight} /><Text style={styles.emptyFeedTitle}>Sign in to see your feed</Text><Text style={styles.emptyFeedCopy}>Live posts from people you follow, plus safely filtered PeerTube and Bluesky picks.</Text><Pressable onPress={onSignIn} style={styles.emptyFeedAction}><Text style={styles.emptyFeedActionText}>Sign in</Text><Ionicons name="arrow-forward" size={13} color={colors.violetLight} /></Pressable></View>
      ) : null}
      <GlassCard style={styles.memoryCard}>
        <LinearGradient colors={["rgba(6,182,212,0.13)", "rgba(124,58,237,0.14)"]} style={StyleSheet.absoluteFill} />
        <View style={styles.memoryIcon}><Ionicons name="time-outline" size={18} color={colors.cyan} /></View>
        <View style={{ flex: 1 }}><Text style={styles.memoryTitle}>A little look back</Text><Text style={styles.memoryCopy}>Your memories and the moments you saved, all in one place.</Text></View>
        <Ionicons name="chevron-forward" size={16} color={colors.textQuiet} />
      </GlassCard>
      <View style={{ height: 24 }} />
    </View>
  );

  const commentSheetProps: ExternalCommentsSheetProps | null = commentTarget
    ? {
        visible: true,
        onClose: () => setCommentTarget(null),
        source: commentTarget.source,
        externalId: commentTarget.externalId,
        origin: commentTarget.origin,
        title: commentTarget.title,
        authenticated,
        onSignIn,
        onCountChange: (counts) => handleExternalCommentCount(commentTarget.externalId, counts)
      }
    : null;

  return (
    <>
    <FlatList
      ref={listRef}
      data={feedEntries}
      renderItem={renderEntry}
      keyExtractor={keyExtractor}
      style={[styles.page, webVerticalScrollStyle]}
      contentContainerStyle={[styles.pageContent, { maxWidth, paddingHorizontal: Math.max(10, Math.min(spacing.md, width * 0.05)) }]}
      showsVerticalScrollIndicator
      onScroll={handleListScroll}
      onLayout={(event) => { viewportHeightRef.current = event.nativeEvent.layout.height; }}
      scrollEventThrottle={16}
      ListHeaderComponent={listHeader}
      ListFooterComponent={listFooter}
      initialNumToRender={4}
      maxToRenderPerBatch={6}
      windowSize={7}
      updateCellsBatchingPeriod={40}
      removeClippedSubviews={false}
      keyboardShouldPersistTaps="handled"
    />
    <AgeVerifierModal
      visible={ageGateVisible}
      currentTier={user?.ageTier}
      authenticated={authenticated}
      onSignIn={onSignIn}
      onClose={closeAgeGate}
      onVerified={handleAgeVerified}
    />
    {commentSheetProps ? (
      <Suspense fallback={null}>
        <ExternalCommentsSheet {...commentSheetProps} />
      </Suspense>
    ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, minHeight: 0, backgroundColor: "transparent" },
  pageContent: { width: "100%", alignSelf: "center", paddingTop: 10, paddingBottom: 28 },
  headerStack: { width: "100%" },
  topBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingBottom: 6 },
  topActions: { flexDirection: "row", gap: 9 },
  iconButton: { width: 40, height: 40, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1 },
  searchField: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 13, borderRadius: 14, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.borderStrong },
  searchInput: { flex: 1, color: colors.text, fontSize: 12, paddingVertical: 9, outlineWidth: 0 },
  previewBanner: { minHeight: 44, overflow: "hidden", borderWidth: 1, borderColor: "rgba(124,58,237,0.28)", borderRadius: 13, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 8 },
  previewBannerText: { flex: 1, color: colors.text, fontSize: 11, lineHeight: 15, fontWeight: "600" },
  previewSignIn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 99, backgroundColor: colors.violet },
  previewSignInText: { color: "#FFFFFF", fontSize: 9.5, fontWeight: "800" },
  composerRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  composerInput: { flex: 1, height: 46, borderRadius: 15, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 14, flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  composerPlaceholder: { color: colors.textQuiet, fontSize: 12 },
  composerPlus: { width: 42, height: 42, borderRadius: 15, alignItems: "center", justifyContent: "center", backgroundColor: colors.violet },
  feedFilterRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 1 },
  feedChip: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, height: 31, borderRadius: 99, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  feedChipActive: { backgroundColor: "rgba(124,58,237,0.16)", borderColor: "rgba(167,139,250,0.42)" },
  feedChipText: { color: colors.textMuted, fontSize: 10, fontWeight: "700" },
  refreshButton: { marginLeft: "auto", padding: 5 },
  postMetaRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 3, flexWrap: "wrap" },
  aiBadge: { flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 99, backgroundColor: "rgba(6,182,212,0.10)", borderWidth: 1, borderColor: "rgba(6,182,212,0.24)" },
  aiBadgeText: { color: colors.cyan, fontSize: 8, fontWeight: "700", letterSpacing: 0.2 },
  postCard: { padding: 13, borderRadius: radius.lg, marginBottom: 11 },
  postHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  postAuthor: { flex: 1 },
  authorNameRow: { flexDirection: "row", alignItems: "center", gap: 5 },
  authorName: { color: colors.text, fontWeight: "700", fontSize: 12 },
  authorHandle: { color: colors.textQuiet, fontSize: 10, marginLeft: 2 },
  postMeta: { color: colors.textQuiet, fontSize: 10, marginTop: 0 },
  postCaption: { color: colors.text, fontSize: 14, lineHeight: 21, marginTop: 9, marginBottom: 10, opacity: 0.92 },
  reactionSummary: { flexDirection: "row", alignItems: "center", marginTop: 11 },
  summaryText: { color: colors.textQuiet, fontSize: 10 },
  summaryStrong: { color: colors.textMuted, fontWeight: "700" },
  postActions: { flexDirection: "row", alignItems: "center", borderTopWidth: 1, borderBottomWidth: 1, borderColor: colors.border, marginTop: 11, paddingVertical: 9 },
  postAction: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, flex: 1, paddingVertical: 4 },
  actionText: { color: colors.textMuted, fontSize: 10, fontWeight: "600" },
  memoryCard: { flexDirection: "row", alignItems: "center", gap: 12, padding: 14, overflow: "hidden" },
  memoryIcon: { width: 38, height: 38, borderRadius: 13, backgroundColor: "rgba(6,182,212,0.11)", alignItems: "center", justifyContent: "center" },
  memoryTitle: { color: colors.text, fontWeight: "700", fontSize: 12 },
  memoryCopy: { color: colors.textMuted, fontSize: 10, marginTop: 4, lineHeight: 14 },
  emptyFeed: { alignItems: "center", justifyContent: "center", padding: 28, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, gap: 8 },
  emptyFeedTitle: { color: colors.text, fontSize: 13, fontWeight: "700", marginTop: 5 },
  emptyFeedCopy: { color: colors.textMuted, fontSize: 10, textAlign: "center", lineHeight: 15 },
  emptyFeedAction: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 5 },
  emptyFeedActionText: { color: colors.violetLight, fontSize: 10, fontWeight: "700" },
  peerTubeSection: { gap: 9 },
  peerTubeHeading: { flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 2 },
  peerTubeHeadingIcon: { width: 32, height: 32, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(253,230,138,0.12)", borderWidth: 1, borderColor: "rgba(253,230,138,0.24)" },
  peerTubeHeadingTitle: { color: colors.text, fontSize: 12, fontWeight: "800", letterSpacing: -0.1 },
  peerTubeHeadingCopy: { color: colors.textQuiet, fontSize: 9, marginTop: 2 },
  peerTubeCount: { color: "#FDE68A", fontSize: 10, fontWeight: "800", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 99, backgroundColor: "rgba(253,230,138,0.12)" },
  peerTubeRail: { gap: 11, paddingRight: 6, paddingBottom: 2 },
  peerTubeCard: { width: 264, borderRadius: radius.lg, overflow: "hidden", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  peerTubeMedia: { width: "100%", aspectRatio: 16 / 9, overflow: "hidden", backgroundColor: "#120B20" },
  peerTubeCardActions: { padding: 10, gap: 7 },
  peerTubeSnippet: { color: colors.textMuted, fontSize: 10, lineHeight: 14, fontWeight: "600" },
  peerTubeEngagement: { flexDirection: "row", alignItems: "center", gap: 14, borderTopWidth: 1, borderColor: colors.border, paddingTop: 7 },
  peerTubeEngageButton: { flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 2 },
  peerTubeEngageText: { color: colors.textMuted, fontSize: 10, fontWeight: "600" },
  peerTubeActionRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  peerTubeReport: { flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 3, paddingHorizontal: 6, borderRadius: 8, backgroundColor: "rgba(255,255,255,0.04)" },
  peerTubeReportText: { color: colors.textMuted, fontSize: 9, fontWeight: "700" },
  peerTubeSource: { flexDirection: "row", alignItems: "center", gap: 3, paddingVertical: 3, paddingHorizontal: 4 },
  peerTubeSourceText: { color: colors.textQuiet, fontSize: 8.5, fontWeight: "700" },
  postHygieneRow: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", gap: 6, marginTop: 8 },
  postHygieneButton: { flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 4, paddingHorizontal: 7, borderRadius: 8, backgroundColor: "rgba(255,255,255,0.04)" },
  postHygieneText: { color: colors.textMuted, fontSize: 9, fontWeight: "700" },
  saverPlaceholder: { alignItems: "center", justifyContent: "center", gap: 6, backgroundColor: "rgba(18,11,32,0.9)", borderWidth: 1, borderColor: colors.border, marginTop: 4 },
  saverPlaceholderText: { color: colors.textMuted, fontSize: 9.5, fontWeight: "700" }
});
