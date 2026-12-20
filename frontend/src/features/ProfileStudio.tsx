import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, Linking, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { AppButton, Avatar, GlassSurface, SectionHeading } from "../components/Primitives";
import { NumberBadge } from "../components/NumberBadge";
import {
  clearTokens,
  fetchExternalBookmarks,
  fetchProfileStats,
  signOut as requestSignOut,
  type ExternalBookmark,
  type ProfileStats,
  type UserProfile
} from "../services/api";
import { colors, spacing } from "../theme/tokens";

const SOURCE_LABEL: Record<ExternalBookmark["source"], string> = {
  PEERTUBE: "PeerTube",
  BLUESKY: "Bluesky",
  OPEN_WEB: "Open Web"
};

const SOURCE_ICON: Record<ExternalBookmark["source"], "play-circle-outline" | "cloud-outline" | "globe-outline"> = {
  PEERTUBE: "play-circle-outline",
  BLUESKY: "cloud-outline",
  OPEN_WEB: "globe-outline"
};

const EMPTY_STATS: ProfileStats = {
  posts: 0,
  reels: 0,
  followers: 0,
  following: 0,
  reactionsReceived: 0,
  commentsReceived: 0,
  commentsWritten: 0
};

function compactCount(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return value.toLocaleString();
}

function bookmarkDate(iso: string): string {
  const stamp = Date.parse(iso);
  if (!Number.isFinite(stamp)) return "";
  return new Date(stamp).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Profile + Creator studio view backed by live account stats and real saved bookmarks. */
export function ProfileStudio({
  user,
  authenticated,
  onBack,
  onNotice,
  onSignOut,
  onSignIn
}: {
  user: UserProfile | null;
  authenticated: boolean;
  onBack: () => void;
  onNotice: (message: string) => void;
  onSignOut: () => void;
  onSignIn: () => void;
}) {
  const { width } = useWindowDimensions();
  const compact = width < 360;
  const maxWidth = width > 800 ? 720 : 620;
  const [stats, setStats] = useState<ProfileStats>(EMPTY_STATS);
  const [bookmarks, setBookmarks] = useState<ExternalBookmark[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!authenticated) {
      setStats(EMPTY_STATS);
      setBookmarks([]);
      setLoaded(false);
      setLoadError(null);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadError(null);
    void Promise.all([fetchProfileStats(), fetchExternalBookmarks()])
      .then(([statsResult, bookmarkResult]) => {
        if (!active) return;
        setStats(statsResult);
        setBookmarks(bookmarkResult.items);
      })
      .catch((cause: unknown) => {
        if (active) setLoadError(cause instanceof Error ? cause.message : "Could not load your live profile data.");
      })
      .finally(() => {
        if (!active) return;
        setLoading(false);
        setLoaded(true);
      });
    return () => { active = false; };
  }, [authenticated, reloadKey]);

  const logout = useCallback(() => {
    Alert.alert("Sign out?", "You can sign back in whenever you like.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Sign out",
        style: "destructive",
        onPress: () => {
          void requestSignOut().catch(async () => clearTokens()).finally(onSignOut);
        }
      }
    ]);
  }, [onSignOut]);

  const openBookmarkSource = useCallback((bookmark: ExternalBookmark) => {
    if (!bookmark.url) {
      onNotice("This saved item has no source link.");
      return;
    }
    void Linking.openURL(bookmark.url).catch(() => onNotice("Could not open the source link."));
  }, [onNotice]);

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={[styles.content, { maxWidth, paddingHorizontal: Math.max(10, Math.min(spacing.md, width * 0.05)) }]}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.profileTop}>
        <Pressable onPress={onBack} style={styles.backButton} accessibilityLabel="Back to inbox">
          <Ionicons name="arrow-back" size={18} color={colors.text} />
        </Pressable>
        <Text style={styles.pageTitle}>Your profile</Text>
        <Pressable onPress={authenticated ? logout : onSignIn} style={styles.backButton} accessibilityLabel={authenticated ? "Sign out" : "Sign in"}>
          <Ionicons name={authenticated ? "log-out-outline" : "log-in-outline"} size={18} color={colors.textMuted} />
        </Pressable>
      </View>
      <GlassSurface intensity={18} style={styles.profileCard}>
        <LinearGradient colors={["rgba(124,58,237,0.2)", "rgba(6,182,212,0.08)"]} style={StyleSheet.absoluteFill} />
        <View style={styles.profileHero}>
          <View style={[styles.profileAvatarRing, compact && styles.profileAvatarRingCompact]}>
            <Avatar initials={user?.displayName?.slice(0, 1) ?? "Y"} colors={["#7C3AED", "#06B6D4"]} size={compact ? 62 : 80} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={styles.profileName}>{user?.displayName ?? "Your Vyzu"}</Text>
            <Text numberOfLines={1} style={styles.profileHandle}>@{user?.username ?? "your-next-chapter"}</Text>
            <View style={styles.profileBadge}>
              <Ionicons name="sparkles" size={11} color={colors.violetLight} />
              <Text style={styles.profileBadgeText}>{authenticated ? "Creator profile" : "Preview profile"}</Text>
            </View>
            {authenticated ? <View style={styles.numberBadgeRow}><NumberBadge user={user} showNote /></View> : null}
          </View>
          <Pressable onPress={() => onNotice("Profile editing is coming soon.")} style={styles.editIcon}>
            <Ionicons name="create-outline" size={17} color={colors.text} />
          </Pressable>
        </View>
        <Text style={styles.profileBio}>{user?.bio ?? "No bio yet — add a few words about yourself."}</Text>
        <View style={styles.profileStats}>
          <ProfileStat count={authenticated ? compactCount(stats.posts) : "–"} label="posts" />
          <ProfileStat count={authenticated ? compactCount(stats.followers) : "–"} label="followers" />
          <ProfileStat count={authenticated ? compactCount(stats.following) : "–"} label="following" />
        </View>
        <AppButton
          title={authenticated ? "Edit your profile" : "Make it yours"}
          variant="outline"
          onPress={authenticated ? () => onNotice("Profile editing is coming soon.") : onSignIn}
        />
      </GlassSurface>

      <View style={styles.creatorHeader}>
        <SectionHeading title="Creator studio" action={authenticated ? "Refresh" : undefined} onAction={authenticated ? () => setReloadKey((value) => value + 1) : undefined} />
        <Text style={styles.analyticsCaption}>Live numbers from your account — never estimated or sampled.</Text>
      </View>

      {!authenticated ? (
        <GlassSurface intensity={14} style={styles.emptyCard}>
          <Ionicons name="lock-closed-outline" size={24} color={colors.violetLight} />
          <Text style={styles.emptyTitle}>Sign in to see your studio</Text>
          <Text style={styles.emptyCopy}>Your posts, followers, reactions, and saved items show up here once you sign in.</Text>
          <AppButton title="Sign in" onPress={onSignIn} style={{ marginTop: 8 }} />
        </GlassSurface>
      ) : loading && !loaded ? (
        <View style={styles.loadingRow}><ActivityIndicator color={colors.violetLight} /><Text style={styles.loadingText}>Loading your live stats…</Text></View>
      ) : loadError ? (
        <GlassSurface intensity={14} style={styles.emptyCard}>
          <Ionicons name="cloud-offline-outline" size={24} color={colors.violetLight} />
          <Text style={styles.emptyTitle}>Couldn’t load your studio</Text>
          <Text style={styles.emptyCopy}>{loadError}</Text>
          <AppButton title="Try again" variant="outline" onPress={() => setReloadKey((value) => value + 1)} style={{ marginTop: 8 }} />
        </GlassSurface>
      ) : (
        <>
          <View style={styles.metricGrid}>
            <MetricCard icon="heart-outline" label="Reactions received" value={compactCount(stats.reactionsReceived)} tone={colors.violetLight} />
            <MetricCard icon="chatbubble-ellipses-outline" label="Comments received" value={compactCount(stats.commentsReceived)} tone={colors.cyan} />
            <MetricCard icon="play-circle-outline" label="Reels published" value={compactCount(stats.reels)} tone={colors.green} />
            <MetricCard icon="create-outline" label="Comments written" value={compactCount(stats.commentsWritten)} tone={colors.amber} />
          </View>

          <View style={styles.savedHeader}>
            <SectionHeading title="Saved from the web" />
            <Text style={styles.analyticsCaption}>Bookmarks you saved inside Vyzu from PeerTube, Bluesky, and the open web.</Text>
          </View>
          {bookmarks.length === 0 ? (
            <GlassSurface intensity={14} style={styles.emptyCard}>
              <Ionicons name="bookmark-outline" size={24} color={colors.violetLight} />
              <Text style={styles.emptyTitle}>Nothing saved yet</Text>
              <Text style={styles.emptyCopy}>Bookmark a PeerTube video or Bluesky post and it will show up here.</Text>
            </GlassSurface>
          ) : (
            <View style={styles.savedList}>
              {bookmarks.map((bookmark) => (
                <GlassSurface key={`${bookmark.source}:${bookmark.externalId}`} intensity={14} style={styles.savedRow}>
                  <View style={styles.savedIcon}>
                    <Ionicons name={SOURCE_ICON[bookmark.source]} size={17} color={colors.violetLight} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text numberOfLines={1} style={styles.savedTitle}>{bookmark.title?.trim() || "Saved item"}</Text>
                    <Text numberOfLines={1} style={styles.savedMeta}>
                      {SOURCE_LABEL[bookmark.source]}{bookmark.createdAt ? ` · saved ${bookmarkDate(bookmark.createdAt)}` : ""}
                    </Text>
                  </View>
                  {bookmark.url ? (
                    <Pressable
                      onPress={() => openBookmarkSource(bookmark)}
                      style={styles.sourceLink}
                      hitSlop={6}
                      accessibilityRole="link"
                      accessibilityLabel="Source: open original item"
                    >
                      <Text style={styles.sourceLinkText}>Source</Text>
                      <Ionicons name="open-outline" size={10} color={colors.textQuiet} />
                    </Pressable>
                  ) : null}
                </GlassSurface>
              ))}
            </View>
          )}
        </>
      )}
      <View style={{ height: 24 }} />
    </ScrollView>
  );
}

function ProfileStat({ count, label }: { count: string; label: string }) {
  return (
    <View style={styles.profileStat}>
      <Text style={styles.profileStatCount}>{count}</Text>
      <Text style={styles.profileStatLabel}>{label}</Text>
    </View>
  );
}

function MetricCard({
  icon,
  label,
  value,
  tone
}: {
  icon: "heart-outline" | "chatbubble-ellipses-outline" | "play-circle-outline" | "create-outline";
  label: string;
  value: string;
  tone: string;
}) {
  const tint = tone === colors.cyan ? "rgba(6,182,212,0.12)" : tone === colors.green ? "rgba(52,211,153,0.12)" : tone === colors.amber ? "rgba(251,191,36,0.12)" : "rgba(124,58,237,0.12)";
  return (
    <View style={styles.metricCard}>
      <View style={[styles.metricIcon, { backgroundColor: tint }]}>
        <Ionicons name={icon} size={16} color={tone} />
      </View>
      <Text style={styles.metricLabel}>{label}</Text>
      <Text style={styles.metricValue}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "transparent" },
  content: { alignSelf: "center", width: "100%", padding: spacing.md, paddingTop: 16 },
  pageTitle: { color: colors.text, fontSize: 30, letterSpacing: -1.2, fontWeight: "800" },
  profileTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 15 },
  backButton: { width: 34, height: 34, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated },
  profileCard: { padding: 17, borderRadius: 20 },
  profileHero: { flexDirection: "row", alignItems: "center", gap: 12 },
  profileAvatarRing: { borderWidth: 2, borderColor: "rgba(124,58,237,0.72)", borderRadius: 45, padding: 3 },
  profileAvatarRingCompact: { borderRadius: 36 },
  profileName: { color: colors.text, fontSize: 15, fontWeight: "800" },
  profileHandle: { color: colors.textMuted, fontSize: 10, marginTop: 4 },
  profileBadge: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 4, borderRadius: 99, paddingHorizontal: 7, paddingVertical: 4, backgroundColor: "rgba(124,58,237,0.14)", marginTop: 7 },
  profileBadgeText: { color: colors.violetLight, fontSize: 8, fontWeight: "700" },
  numberBadgeRow: { marginTop: 7 },
  editIcon: { width: 34, height: 34, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated },
  profileBio: { color: "#D4D4D8", fontSize: 10, lineHeight: 15, marginTop: 14 },
  profileStats: { flexDirection: "row", justifyContent: "space-around", paddingVertical: 14, marginVertical: 14, borderTopWidth: 1, borderBottomWidth: 1, borderColor: colors.border },
  profileStat: { alignItems: "center", gap: 3 },
  profileStatCount: { color: colors.text, fontSize: 14, fontWeight: "800" },
  profileStatLabel: { color: colors.textQuiet, fontSize: 8 },
  creatorHeader: { marginTop: 21, marginBottom: 12 },
  analyticsCaption: { color: colors.textQuiet, fontSize: 9, marginTop: 2, lineHeight: 13 },
  loadingRow: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 26 },
  loadingText: { color: colors.textMuted, fontSize: 11 },
  emptyCard: { alignItems: "center", gap: 7, paddingVertical: 24, paddingHorizontal: 18, borderRadius: 18 },
  emptyTitle: { color: colors.text, fontSize: 13, fontWeight: "700", marginTop: 3 },
  emptyCopy: { color: colors.textMuted, fontSize: 10.5, textAlign: "center", lineHeight: 16 },
  metricGrid: { flexDirection: "row", flexWrap: "wrap", marginHorizontal: -4 },
  metricCard: { width: "50%", marginBottom: 8, padding: 12, borderRadius: 16, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  metricIcon: { width: 30, height: 30, borderRadius: 10, alignItems: "center", justifyContent: "center", marginBottom: 9 },
  metricLabel: { color: colors.textMuted, fontSize: 9 },
  metricValue: { color: colors.text, fontSize: 18, fontWeight: "800", marginTop: 3 },
  savedHeader: { marginTop: 16, marginBottom: 10 },
  savedList: { gap: 8 },
  savedRow: { flexDirection: "row", alignItems: "center", gap: 10, padding: 11, borderRadius: 15 },
  savedIcon: { width: 34, height: 34, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(124,58,237,0.14)" },
  savedTitle: { color: colors.text, fontSize: 11.5, fontWeight: "700" },
  savedMeta: { color: colors.textMuted, fontSize: 9, marginTop: 3 },
  sourceLink: { flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 6, paddingVertical: 4 },
  sourceLinkText: { color: colors.textQuiet, fontSize: 8.5, fontWeight: "700" }
});
