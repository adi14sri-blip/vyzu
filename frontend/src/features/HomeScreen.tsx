import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { AppButton, Avatar, BrandHeader, GlassCard, GlassSurface, SectionHeading, Surface } from "../components/Primitives";
import { demoPeople, demoPosts } from "./demo-data";
import { AgeVerifierModal } from "./AgeVerifierModal";
import { BlueskyPostCard } from "./BlueskyPostCard";
import { PeerTubePlayer } from "./PeerTubePlayer";
import type { BlueskyFeedItem, FeedPost, ReelItem, UserProfile } from "../services/api";
import {
  fetchBlueskyFeed,
  fetchMediaPlayback,
  fetchPeerTubeFeed,
  getApiUrl,
  getReportedBlueskyIds,
  getReportedPeerTubeIds,
  rememberReportedBlueskyId,
  rememberReportedPeerTubeId,
  removeReaction,
  reportBlueskyPost,
  reportPeerTubeVideo,
  updateReaction
} from "../services/api";
import { usePreferences } from "../services/preferences";
import { colors, radius, spacing } from "../theme/tokens";
import { webVerticalScrollStyle } from "../theme/web-scroll";

const postArts = [
  { colors: ["#231047", "#4C1D95", "#0E7490"], line: "A little\nmore color.", label: "NOTES FROM MAYA’S STUDIO", tag: "CREATIVE LIFE" },
  { colors: ["#062F2B", "#065F46", "#155E75"], line: "Take the\nlong way.", label: "FIELD NOTES · 07:42 AM", tag: "OUTDOORS" },
  { colors: ["#40130C", "#9A3412", "#713F12"], line: "Made with\na little love.", label: "SUNDAY TABLE", tag: "GOOD FOOD" }
] as const;
const reactions = ["❤️", "🥰", "👏", "😂", "✨", "🙌"];
type HomeFeedEntry =
  | { kind: "post"; key: string; post: FeedPost }
  | { kind: "bluesky"; key: string; post: BlueskyFeedItem };
const imagePostArtworkStyle: ImageStyle = {
  height: 188,
  borderRadius: 16,
  padding: 16,
  justifyContent: "space-between",
  overflow: "hidden"
};

function StoryRail({ onStory }: { onStory: (name: string) => void }) {
  return (
    <GlassSurface intensity={18} style={styles.storyCard}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.storyRail}>
        {demoPeople.map((person, index) => (
          <Pressable key={person.username} onPress={() => onStory(person.name)} style={styles.storyItem}>
            <View style={[styles.storyRing, index === 0 && styles.storyRingOwn, index > 0 && { borderColor: `${person.color[0]}B0` }]}>
              <Avatar initials={person.initials} colors={person.color} size={index === 0 ? 53 : 51} />
              {index === 0 ? <View style={styles.storyAdd}><Ionicons name="add" size={14} color="#FFFFFF" /></View> : null}
            </View>
            <Text numberOfLines={1} style={styles.storyName}>{person.name}</Text>
          </Pressable>
        ))}
      </ScrollView>
    </GlassSurface>
  );
}

const PostCard = memo(function PostCard({
  post,
  index,
  authenticated,
  onComment,
  onNotice
}: {
  post: FeedPost;
  index: number;
  authenticated: boolean;
  onComment: (post: FeedPost) => void;
  onNotice: (message: string) => void;
}) {
  const [liked, setLiked] = useState(false);
  const [saved, setSaved] = useState(false);
  const [count, setCount] = useState(post._count?.reactions ?? 0);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const { prefs } = usePreferences();
  const art = postArts[index % postArts.length]!;
  const initials = post.author.displayName.split(" ").map((name) => name[0]).join("").slice(0, 2).toUpperCase();
  const colorset = index % 3 === 0 ? ["#7C3AED", "#EC4899"] as const : index % 3 === 1 ? ["#0891B2", "#2563EB"] as const : ["#F97316", "#E11D48"] as const;
  const time = useMemo(() => {
    const minutes = Math.max(1, Math.floor((Date.now() - new Date(post.createdAt).getTime()) / 60_000));
    if (minutes < 60) return `${minutes}m`;
    return `${Math.floor(minutes / 60)}h`;
  }, [post.createdAt]);

  useEffect(() => {
    let active = true;
    const asset = post.media?.find((item) => item.mediaAsset.kind === "IMAGE" && item.mediaAsset.status === "READY");
    if (!asset) {
      setMediaUrl(null);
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
  }, [post.media, onNotice]);

  const toggleLike = async () => {
    const nextLiked = !liked;
    setLiked(nextLiked);
    setCount((value) => Math.max(0, value + (nextLiked ? 1 : -1)));
    if (!authenticated || post.id.startsWith("demo-")) {
      if (authenticated) onNotice("Sample post reaction is only a local preview.");
      return;
    }
    try {
      if (nextLiked) await updateReaction(post.id, "LOVE");
      else await removeReaction(post.id);
    } catch (error) {
      setLiked(!nextLiked);
      setCount((value) => Math.max(0, value + (nextLiked ? -1 : 1)));
      onNotice(error instanceof Error ? error.message : "Could not update reaction.");
    }
  };

  return (
    <Animated.View entering={FadeInDown.delay(index * 70).duration(360)}>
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
          <Pressable onPress={() => onNotice("More post actions are coming soon.")} hitSlop={9}><Ionicons name="ellipsis-horizontal" size={21} color={colors.textMuted} /></Pressable>
        </View>
        {post.caption ? <Text style={[styles.postCaption, { fontSize: prefs.fontSize, lineHeight: Math.round(prefs.fontSize * 1.5) }]}>{post.caption}</Text> : null}
        <Pressable onPress={toggleLike} accessibilityLabel="React to this post">
          {mediaUrl ? <Image source={{ uri: mediaUrl }} resizeMode="cover" style={imagePostArtworkStyle} /> : (
            <LinearGradient colors={[...art.colors]} start={{ x: 0, y: 1 }} end={{ x: 1, y: 0 }} style={styles.postArtwork}>
              <View style={styles.artHalo} />
              <View style={styles.artShapeLarge} />
              <View style={styles.artShapeSmall} />
              <View style={styles.artworkTop}><Text style={styles.artworkLabel}>{art.label}</Text><Ionicons name="sparkles" size={14} color="rgba(255,255,255,0.82)" /></View>
              <Text style={styles.artworkHeadline}>{art.line}</Text>
              <View style={styles.artworkBottom}><Text style={styles.artworkTag}>{art.tag}</Text><Text style={styles.artworkSignature}>vyzu ✳</Text></View>
            </LinearGradient>
          )}
        </Pressable>
        <View style={styles.reactionSummary}>
          <View style={styles.reactionFaces}><Text style={styles.reactionEmoji}>❤️</Text><Text style={[styles.reactionEmoji, { marginLeft: -4 }]}>✨</Text><Text style={[styles.reactionEmoji, { marginLeft: -4 }]}>🙌</Text></View>
          <Text style={styles.summaryText}><Text style={styles.summaryStrong}>{count.toLocaleString()}</Text> good feelings</Text>
          <Text style={[styles.summaryText, { marginLeft: "auto" }]}>{post._count?.comments ?? 0} replies</Text>
        </View>
        <View style={styles.postActions}>
          <Pressable onPress={toggleLike} style={styles.postAction}><Ionicons name={liked ? "heart" : "heart-outline"} size={20} color={liked ? colors.rose : colors.textMuted} /><Text style={[styles.actionText, liked && { color: colors.rose }]}>Love</Text></Pressable>
          <Pressable onPress={() => onComment(post)} style={styles.postAction}><Ionicons name="chatbubble-ellipses-outline" size={19} color={colors.textMuted} /><Text style={styles.actionText}>Reply</Text></Pressable>
          <Pressable onPress={() => onNotice("Share sheet is coming soon.")} style={styles.postAction}><Ionicons name="paper-plane-outline" size={19} color={colors.textMuted} /><Text style={styles.actionText}>Send</Text></Pressable>
          <Pressable onPress={() => setSaved((value) => !value)} style={styles.saveAction}><Ionicons name={saved ? "bookmark" : "bookmark-outline"} size={20} color={saved ? colors.violetLight : colors.textMuted} /></Pressable>
        </View>
        <View style={styles.quickReactions}>{reactions.map((reaction) => <Pressable key={reaction} onPress={() => { if (!liked) void toggleLike(); onNotice(`You sent ${reaction}`); }} style={styles.quickReaction}><Text style={styles.quickReactionText}>{reaction}</Text></Pressable>)}</View>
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
  const [playingPeerId, setPlayingPeerId] = useState<string | null>(null);
  const [ageGateVisible, setAgeGateVisible] = useState(false);
  const [reportingPeerId, setReportingPeerId] = useState<string | null>(null);
  const [reportingBlueskyId, setReportingBlueskyId] = useState<string | null>(null);
  const pendingPeerPlayRef = useRef<string | null>(null);
  const pendingBlueskyUrlRef = useRef<string | null>(null);
  const listRef = useRef<FlatList<HomeFeedEntry>>(null);
  const scrollOffsetRef = useRef(0);
  const viewportHeightRef = useRef(0);
  const { prefs } = usePreferences();
  const { width } = useWindowDimensions();
  const maxWidth = width > 800 ? 680 : 620;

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
    pendingBlueskyUrlRef.current = null;
    setAgeGateVisible(false);
  };

  const handleAgeVerified = (profile: UserProfile) => {
    onUserUpdate?.(profile);
    if (profile.ageTier && profile.ageTier !== "UNVERIFIED" && profile.ageTier !== "UNDER_13") {
      const pending = pendingPeerPlayRef.current;
      pendingPeerPlayRef.current = null;
      if (pending) setPlayingPeerId(pending);
      const pendingBlueskyUrl = pendingBlueskyUrlRef.current;
      pendingBlueskyUrlRef.current = null;
      if (pendingBlueskyUrl) {
        void Linking.openURL(pendingBlueskyUrl).catch(() => onNotice("Could not open Bluesky."));
      }
    }
  };

  const canOpenExternal = Boolean(
    authenticated && user?.ageTier && user.ageTier !== "UNVERIFIED" && user.ageTier !== "UNDER_13"
  );

  const openBlueskyPost = useCallback((item: BlueskyFeedItem) => {
    if (!canOpenExternal) {
      pendingBlueskyUrlRef.current = item.url;
      setAgeGateVisible(true);
      return;
    }
    void Linking.openURL(item.url).catch(() => onNotice("Could not open Bluesky."));
  }, [canOpenExternal, onNotice]);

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

  const renderEntry = useCallback(({ item, index }: ListRenderItemInfo<HomeFeedEntry>) => {
    if (item.kind === "bluesky") {
      return (
        <BlueskyPostCard
          item={item.post}
          index={index}
          fontSize={prefs.fontSize}
          canOpenExternal={canOpenExternal}
          reporting={reportingBlueskyId === item.post.id}
          onOpen={openBlueskyPost}
          onReport={reportBlueskyItem}
        />
      );
    }
    return <PostCard post={item.post} index={index} authenticated={authenticated} onComment={onComment} onNotice={onNotice} />;
  }, [authenticated, onComment, onNotice, prefs.fontSize, canOpenExternal, reportingBlueskyId, openBlueskyPost, reportBlueskyItem]);

  const basePosts = useMemo(() => (posts.length ? posts : authenticated ? [] : demoPosts), [posts, authenticated]);
  const displayPosts = useMemo(
    () => (feedFilter === "topics" ? basePosts.filter((post) => /#\w+/.test(post.caption ?? "")) : basePosts),
    [basePosts, feedFilter]
  );
  const displayBluesky = useMemo(
    () => (feedFilter === "topics" ? blueskyItems.filter((item) => /#\w+/.test(item.text)) : blueskyItems),
    [blueskyItems, feedFilter]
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
          <Pressable onPress={onInbox} style={styles.iconButton}><Ionicons name="paper-plane-outline" size={19} color={colors.text} /><View style={styles.notificationDot} /></Pressable>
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
        <Pressable onPress={onSignIn} style={styles.previewBanner} accessibilityRole="button" accessibilityLabel="Preview mode. Sign in to verify age and unlock live PeerTube videos">
          <LinearGradient colors={["rgba(124,58,237,0.18)", "rgba(6,182,212,0.09)"]} style={StyleSheet.absoluteFill} />
          <Ionicons name="sparkles" size={16} color={colors.violetLight} />
          <Text style={styles.previewBannerText}>Preview mode · Sign in to verify age &amp; unlock live PeerTube videos</Text>
          <View style={styles.previewSignIn}><Text style={styles.previewSignInText}>Sign in</Text></View>
        </Pressable>
      ) : null}
      <View style={styles.storySection}>
        <SectionHeading title="Your circle" action="See all" onAction={() => onNotice("Your full story archive is coming soon.")} />
        <StoryRail onStory={(name) => onNotice(`${name}’s story preview is coming soon.`)} />
      </View>
      <View style={styles.composerRow}>
        <Avatar initials={user?.displayName?.slice(0, 1) ?? "Y"} colors={["#7C3AED", "#06B6D4"]} size={42} />
        <Pressable onPress={onCreate} style={styles.composerInput}><Text style={styles.composerPlaceholder}>What’s on your mind?</Text><Ionicons name="image-outline" size={19} color={colors.green} /></Pressable>
        <Pressable onPress={onCreate} style={styles.composerPlus}><Ionicons name="add" size={22} color="#FFFFFF" /></Pressable>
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
      {authenticated && peerTubeItems.length > 0 ? (
        <View style={styles.peerTubeSection}>
          <View style={styles.peerTubeHeading}>
            <View style={styles.peerTubeHeadingIcon}><Ionicons name="play-circle-outline" size={16} color={colors.amber} /></View>
            <View style={{ flex: 1 }}>
              <Text style={styles.peerTubeHeadingTitle}>From PeerTube</Text>
              <Text style={styles.peerTubeHeadingCopy}>Free &amp; open videos · safely filtered for your age group</Text>
            </View>
            <Text style={styles.peerTubeCount}>{peerTubeItems.length}</Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.peerTubeRail}>
            {peerTubeItems.map((item) => (
              <View key={item.id} style={styles.peerTubeCard}>
                <View style={styles.peerTubeMedia}>
                  <PeerTubePlayer
                    item={item}
                    variant="card"
                    playing={playingPeerId === item.id}
                    onPlay={() => handlePeerTubeTap(item)}
                    onStop={() => setPlayingPeerId((current) => (current === item.id ? null : current))}
                  />
                </View>
                <View style={styles.peerTubeCardActions}>
                  <Text numberOfLines={2} style={styles.peerTubeSnippet}>
                    {item.descriptionSnippet ?? item.description ?? "Tap Play to watch inside Vyzu."}
                  </Text>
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
                    {item.watchUrl ? (
                      <Pressable
                        onPress={() => openPeerTubeSource(item)}
                        style={styles.peerTubeSource}
                        hitSlop={6}
                        accessibilityRole="link"
                        accessibilityLabel="Open PeerTube source for license attribution"
                      >
                        <Ionicons name="open-outline" size={11} color={colors.textQuiet} />
                        <Text style={styles.peerTubeSourceText}>Source</Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              </View>
            ))}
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
      {feedFilter === "topics" && (basePosts.length > 0 || blueskyItems.length > 0) && !displayPosts.length && !displayBluesky.length && !normalizedQuery ? (
        <View style={styles.emptyFeed}><Ionicons name="pricetags-outline" size={25} color={colors.violetLight} /><Text style={styles.emptyFeedTitle}>No topic posts yet</Text><Text style={styles.emptyFeedCopy}>Add a #topic to your next post and it will show up here.</Text></View>
      ) : null}
      {authenticated && !displayPosts.length && !displayBluesky.length && !normalizedQuery && feedFilter !== "topics" ? (
        <View style={styles.emptyFeed}><Ionicons name="leaf-outline" size={25} color={colors.violetLight} /><Text style={styles.emptyFeedTitle}>Room for your next moment</Text><Text style={styles.emptyFeedCopy}>Follow people you love, or share your first post.</Text><Pressable onPress={onCreate} style={styles.emptyFeedAction}><Text style={styles.emptyFeedActionText}>Create a post</Text><Ionicons name="arrow-forward" size={13} color={colors.violetLight} /></Pressable></View>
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
  notificationDot: { position: "absolute", right: 9, top: 8, width: 7, height: 7, borderRadius: 4, backgroundColor: colors.rose, borderColor: colors.background, borderWidth: 1 },
  previewBanner: { minHeight: 44, overflow: "hidden", borderWidth: 1, borderColor: "rgba(124,58,237,0.28)", borderRadius: 13, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 8 },
  previewBannerText: { flex: 1, color: colors.text, fontSize: 11, lineHeight: 15, fontWeight: "600" },
  previewSignIn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 99, backgroundColor: colors.violet },
  previewSignInText: { color: "#FFFFFF", fontSize: 9.5, fontWeight: "800" },
  storySection: { gap: 0 },
  storyCard: { paddingVertical: 6, borderRadius: radius.md },
  storyRail: { paddingHorizontal: 12, gap: 15 },
  storyItem: { width: 62, alignItems: "center", gap: 5 },
  storyRing: { width: 58, height: 58, borderRadius: 30, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  storyRingOwn: { borderColor: colors.borderStrong },
  storyAdd: { position: "absolute", right: -1, bottom: 0, width: 19, height: 19, borderRadius: 10, borderWidth: 2, borderColor: colors.surface, backgroundColor: colors.violet, alignItems: "center", justifyContent: "center" },
  storyName: { width: 66, color: colors.textMuted, fontSize: 9, textAlign: "center" },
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
  postArtwork: { overflow: "hidden", height: 188, borderRadius: 16, padding: 16, justifyContent: "space-between" },
  artHalo: { position: "absolute", width: 210, height: 210, borderRadius: 110, backgroundColor: "rgba(255,255,255,0.08)", right: -42, top: -32 },
  artShapeLarge: { position: "absolute", width: 115, height: 165, borderRadius: 80, backgroundColor: "rgba(255,255,255,0.12)", right: 50, top: 32, transform: [{ rotate: "34deg" }] },
  artShapeSmall: { position: "absolute", width: 64, height: 120, borderRadius: 42, backgroundColor: "rgba(6,182,212,0.28)", right: 102, top: 70, transform: [{ rotate: "-35deg" }] },
  artworkTop: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  artworkLabel: { color: "rgba(255,255,255,0.77)", fontSize: 8, fontWeight: "700", letterSpacing: 1.4 },
  artworkHeadline: { color: "#FFFFFF", fontSize: 32, lineHeight: 34, fontWeight: "800", letterSpacing: -1.2, textShadowColor: "rgba(0,0,0,0.22)", textShadowRadius: 8 },
  artworkBottom: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  artworkTag: { color: "rgba(255,255,255,0.84)", fontSize: 8, letterSpacing: 1.3, fontWeight: "700" },
  artworkSignature: { color: "rgba(255,255,255,0.85)", fontSize: 12, fontWeight: "800" },
  reactionSummary: { flexDirection: "row", alignItems: "center", marginTop: 11 },
  reactionFaces: { flexDirection: "row", marginRight: 7 },
  reactionEmoji: { fontSize: 12, backgroundColor: colors.surfaceElevated, width: 19, height: 19, borderRadius: 10, textAlign: "center", overflow: "hidden", borderWidth: 1, borderColor: colors.surface },
  summaryText: { color: colors.textQuiet, fontSize: 10 },
  summaryStrong: { color: colors.textMuted, fontWeight: "700" },
  postActions: { flexDirection: "row", alignItems: "center", borderTopWidth: 1, borderBottomWidth: 1, borderColor: colors.border, marginTop: 11, paddingVertical: 9 },
  postAction: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, flex: 1, paddingVertical: 4 },
  actionText: { color: colors.textMuted, fontSize: 10, fontWeight: "600" },
  saveAction: { width: 34, alignItems: "flex-end", paddingVertical: 3 },
  quickReactions: { flexDirection: "row", justifyContent: "space-between", paddingTop: 9 },
  quickReaction: { width: 37, height: 30, alignItems: "center", justifyContent: "center", borderRadius: 12, backgroundColor: "rgba(255,255,255,0.035)" },
  quickReactionText: { fontSize: 15 },
  memoryCard: { flexDirection: "row", alignItems: "center", gap: 12, padding: 14, overflow: "hidden" },
  memoryIcon: { width: 38, height: 38, borderRadius: 13, backgroundColor: "rgba(6,182,212,0.11)", alignItems: "center", justifyContent: "center" },
  memoryTitle: { color: colors.text, fontWeight: "700", fontSize: 12 },
  memoryCopy: { color: colors.textMuted, fontSize: 10, marginTop: 4, lineHeight: 14 },
  emptyFeed: { alignItems: "center", justifyContent: "center", padding: 28, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, gap: 8 },
  emptyFeedTitle: { color: colors.text, fontSize: 13, fontWeight: "700", marginTop: 5 },
  emptyFeedCopy: { color: colors.textMuted, fontSize: 10, textAlign: "center" },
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
  peerTubeSnippet: { color: colors.textMuted, fontSize: 9.5, lineHeight: 14 },
  peerTubeActionRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  peerTubeReport: { flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 3, paddingHorizontal: 6, borderRadius: 8, backgroundColor: "rgba(255,255,255,0.04)" },
  peerTubeReportText: { color: colors.textMuted, fontSize: 9, fontWeight: "700" },
  peerTubeSource: { flexDirection: "row", alignItems: "center", gap: 3, paddingVertical: 3, paddingHorizontal: 4 },
  peerTubeSourceText: { color: colors.textQuiet, fontSize: 9, fontWeight: "700" }
});
