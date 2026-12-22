import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import * as Haptics from "expo-haptics";
import Animated, { FadeIn, FadeOut, useSharedValue, withSpring } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AmbientBackground } from "../src/components/AmbientBackground";
import { AppButton, BrandHeader, GlassSurface } from "../src/components/Primitives";
import { NumberBadge } from "../src/components/NumberBadge";
import { MotionSystem } from "../src/motion/MotionSystem";
import { AuthScreen, SplashScreen } from "../src/features/AuthScreen";
import { HomeScreen } from "../src/features/HomeScreen";
import { ReelsScreen } from "../src/features/ReelsScreen";
import { CreateSheet } from "../src/features/CreateSheet";
import { HubScreen } from "../src/features/HubScreen";
import { InboxProfileScreen } from "../src/features/InboxProfileScreen";
import { SettingsScreen } from "../src/features/SettingsScreen";
import { ComingNextScreen, MORE_SECTIONS, type MoreSectionDefinition, type MoreSectionName } from "../src/features/ComingNextScreen";
import { usePreferences } from "../src/services/preferences";
import {
  ApiError,
  createComment,
  fetchFeed,
  fetchMe,
  fetchReelComments,
  getSessionUserId,
  isOfflineError,
  logoutSession,
  rememberSessionUserId,
  restoreTokens,
  storeTokens,
  syncIdentity,
  subscribeAuthExpired,
  subscribeSlowRequests,
  type FeedPost,
  type ReelComment,
  type UserProfile
} from "../src/services/api";
import { readActiveVault, readVaultAuthSession, type MediaPointer, type StoredIdentity } from "../src/services/local-vault";
import { colors, radius, spacing } from "../src/theme/tokens";
import { webShellStyle, webVerticalScrollStyle } from "../src/theme/web-scroll";

type CoreTab = "Home" | "Reels" | "Create" | "Hub" | "Inbox";
type Tab = CoreTab | MoreSectionName;
type CoreTabDefinition = { name: CoreTab; icon: "home-outline" | "play-circle-outline" | "add" | "compass-outline" | "chatbubbles-outline"; activeIcon: "home" | "play-circle" | "add" | "compass" | "chatbubbles" };
const tabs: CoreTabDefinition[] = [
  { name: "Home", icon: "home-outline", activeIcon: "home" },
  { name: "Reels", icon: "play-circle-outline", activeIcon: "play-circle" },
  { name: "Create", icon: "add", activeIcon: "add" },
  { name: "Hub", icon: "compass-outline", activeIcon: "compass" },
  { name: "Inbox", icon: "chatbubbles-outline", activeIcon: "chatbubbles" }
];
const moreSectionNames = new Set<Tab>(MORE_SECTIONS.map((section) => section.name));

function isMoreTab(value: Tab): value is MoreSectionName {
  return moreSectionNames.has(value);
}

/** Removes any auth material from the web URL hash after sign-out/expiry. */
function wipeWebAuthHash() {
  if (Platform.OS !== "web" || typeof window === "undefined") return;
  try {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  } catch {
    // History may be unavailable in embedded webviews; tokens are already wiped.
  }
}

/** Overlays the strictly-sanitized vault identity so PN/SN is visible before the server wakes. */
function withVaultIdentity(profile: UserProfile, identity: StoredIdentity | null): UserProfile {
  if (!identity) return profile;
  return {
    ...profile,
    email: profile.email ?? identity.email,
    permanentNumber: identity.permanentNumber,
    searchNumber: identity.searchNumber,
    numberStatus: identity.numberStatus,
    searchNumberExpiresAt: identity.searchNumberExpiresAt
  };
}

export default function AppIndex() {
  const [phase, setPhase] = useState<"boot" | "auth" | "app">("boot");
  const [tab, setTab] = useState<Tab>("Home");
  /** Local Watched/Saved pointer being re-opened inside the Reels tab. */
  const [reelFocusId, setReelFocusId] = useState<string | null>(null);
  const openReelFromPointer = useCallback((pointer: MediaPointer) => {
    setReelFocusId(pointer.id);
    setTab("Reels");
  }, []);
  const clearReelFocus = useCallback(() => setReelFocusId(null), []);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [authenticated, setAuthenticated] = useState(false);
  const [posts, setPosts] = useState<FeedPost[]>([]);
  const [feedLoading, setFeedLoading] = useState(false);
  const [createVisible, setCreateVisible] = useState(false);
  const [createMode, setCreateMode] = useState<"Post" | "Reel">("Post");
  const [reelCount, setReelCount] = useState(0);
  const [commentPost, setCommentPost] = useState<FeedPost | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const [commentItems, setCommentItems] = useState<ReelComment[]>([]);
  const [commentsLoading, setCommentsLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [celebrating, setCelebrating] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [moreExpanded, setMoreExpanded] = useState(false);
  const [moreDrawerOpen, setMoreDrawerOpen] = useState(false);
  const [slowApi, setSlowApi] = useState(false);
  const [offline, setOffline] = useState(false);
  const { prefs } = usePreferences();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const isDesktop = width >= 980;
  const isCompactViewport = width < 700;
  const notify = useCallback((message: string) => {
    setNotice(message);
  }, []);

  useEffect(() => subscribeSlowRequests(setSlowApi), []);

  // The mobile overflow drawer is for compact viewports only. If the window
  // grows into the desktop layout, the sidebar's inline "More" list takes over.
  useEffect(() => {
    if (isDesktop) setMoreDrawerOpen(false);
  }, [isDesktop]);

  const visibleTabs = useMemo(
    () => tabs.filter((item) => !(item.name === "Reels" && prefs.hiddenTabs.reels) && !(item.name === "Hub" && prefs.hiddenTabs.hub)),
    [prefs.hiddenTabs.reels, prefs.hiddenTabs.hub]
  );

  // If a tab is hidden from Settings while active, gently return to Home.
  useEffect(() => {
    if ((tab === "Reels" && prefs.hiddenTabs.reels) || (tab === "Hub" && prefs.hiddenTabs.hub)) setTab("Home");
  }, [prefs.hiddenTabs.hub, prefs.hiddenTabs.reels, tab]);

  // Fired only by api.ts after a genuine 401 from BOTH /auth/me and /auth/refresh.
  useEffect(() => subscribeAuthExpired(() => {
    wipeWebAuthHash();
    setAuthenticated(false);
    setUser(null);
    setOffline(false);
    setPosts([]);
    setMoreDrawerOpen(false);
    setPhase("auth");
    setNotice("Your session expired. Please sign in again.");
  }), []);

  useEffect(() => {
    let active = true;
    let splashTimer: ReturnType<typeof setTimeout> | null = null;
    const startedAt = Date.now();
    // Neutral splash for first-time visitors; never flashes Sign In before the
    // encrypted vault has been read.
    const showAuthAfterSplash = () => {
      if (!active || splashTimer) return;
      const remaining = Math.max(0, 1900 - (Date.now() - startedAt));
      splashTimer = setTimeout(() => {
        if (active) setPhase("auth");
      }, remaining);
    };
    const enterApp = (currentUser: UserProfile, nextOffline: boolean) => {
      if (!active) return;
      if (splashTimer) {
        clearTimeout(splashTimer);
        splashTimer = null;
      }
      setUser(currentUser);
      setAuthenticated(true);
      setOffline(nextOffline);
      setTab(nextOffline ? "Inbox" : "Home");
      setPhase("app");
    };
    const ownsCachedVault = (cachedOwnerId: string | null | undefined) => {
      const currentUserId = getSessionUserId();
      return Boolean(cachedOwnerId && (!currentUserId || cachedOwnerId === currentUserId));
    };
    void (async () => {
      try {
        // Restore the Vyzu API session from the encrypted vault. `loggedOut`
        // sessions (explicit Log Out or double-401) return false here.
        const hasTokens = await restoreTokens();
        if (!active) return;
        if (!hasTokens) {
          showAuthAfterSplash();
          return;
        }
        const cached = await readActiveVault().catch(() => null);
        const cachedProfile = cached?.profile && ownsCachedVault(cached.ownerId)
          ? withVaultIdentity(cached.profile, cached.identity)
          : null;
        if (!active) return;
        // Enter the app immediately with the cached encrypted profile while a
        // sleeping free-tier server wakes; validation happens in the background.
        if (cachedProfile) enterApp(cachedProfile, true);
        let freshUser: UserProfile | null = null;
        try {
          const result = await fetchMe();
          freshUser = result.user;
        } catch (error) {
          if (!active) return;
          if (error instanceof ApiError && error.status === 401) {
            // A genuine double-401 already cleared the vault and fired
            // subscribeAuthExpired. If the vault session survived (for example
            // a refreshed token that /auth/me still rejects), keep the user
            // signed in with the cached profile rather than logging them out.
            const stillStored = await readVaultAuthSession().catch(() => null);
            if (!stillStored) return;
          }
          // Network error, timeout, CORS glitch or 502/503/504: never log out.
          if (cachedProfile) {
            if (active) setOffline(true);
            return;
          }
          enterApp(
            { id: getSessionUserId() ?? "pending", username: "", displayName: "" },
            true
          );
          return;
        }
        if (!active || !freshUser) return;
        const currentUser = freshUser;
        if (cachedProfile) {
          setUser(currentUser);
          setOffline(false);
          setTab((current) => (current === "Inbox" ? "Home" : current));
        } else {
          enterApp(currentUser, false);
        }
        await rememberSessionUserId(currentUser.id);
      } catch {
        // Vault read failures must never sign the user out; fall back to the
        // neutral auth splash.
        if (active) showAuthAfterSplash();
      }
    })();
    return () => {
      active = false;
      if (splashTimer) clearTimeout(splashTimer);
    };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 3200);
    return () => clearTimeout(timer);
  }, [notice]);

  const refreshFeed = useCallback(() => {
    if (!authenticated) return;
    setFeedLoading(true);
    void fetchFeed()
      .then(({ items }) => {
        setPosts(items);
        setOffline(false);
      })
      .catch((error: unknown) => {
        if (isOfflineError(error)) {
          setOffline(true);
          return;
        }
        notify(error instanceof Error ? error.message : "Could not load your feed.");
      })
      .finally(() => setFeedLoading(false));
  }, [authenticated, notify]);

  useEffect(() => {
    if (phase === "app" && authenticated) refreshFeed();
  }, [phase, authenticated, refreshFeed]);

  // Once online, verify the identity (promoting an expired SN) and refresh the
  // encrypted vault. The vault already showed the cached PN/SN during boot.
  useEffect(() => {
    if (phase !== "app" || !authenticated || offline) return;
    let active = true;
    void syncIdentity()
      .then((identity) => {
        if (!active) return;
        setUser((current) => (current && current.id === identity.id ? { ...current, ...identity } : current));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [phase, authenticated, offline]);

  const handleAuthenticated = async (result: { user: UserProfile; accessToken: string; refreshToken: string }) => {
    await storeTokens(result);
    setUser(result.user);
    setAuthenticated(true);
    setOffline(false);
    setTab("Home");
    setCelebrating(true);
    setTimeout(() => {
      setCelebrating(false);
      setPhase("app");
    }, 850);
  };

  const signOut = async () => {
    // Explicit Log Out: best-effort server revoke, then wipe tokens, vault
    // session and any auth material in the web URL hash. Sets `loggedOut` so
    // the next boot shows Sign In.
    await logoutSession();
    wipeWebAuthHash();
    setAuthenticated(false);
    setUser(null);
    setOffline(false);
    setPosts([]);
    setTab("Home");
    setMoreDrawerOpen(false);
    setPhase("auth");
    setNotice("You’ve signed out. See you soon.");
  };

  const openPostComments = useCallback((post: FeedPost) => {
    setCommentPost(post);
    setCommentDraft("");
    setCommentItems([]);
    setCommentsLoading(true);
    void fetchReelComments(post.id)
      .then(({ items }) => setCommentItems(items))
      .catch((error: unknown) => {
        setCommentItems([]);
        setNotice(error instanceof Error ? error.message : "Could not load comments.");
      })
      .finally(() => setCommentsLoading(false));
  }, []);

  const addComment = async () => {
    const target = commentPost;
    const body = commentDraft.trim();
    if (!target || !body) return;
    if (!authenticated) {
      setNotice("Sign in to leave a comment.");
      return;
    }
    setCommentBusy(true);
    try {
      const result = await createComment(target.id, body) as { comment?: ReelComment };
      const created = result.comment;
      if (created) {
        setCommentItems((current) => (current.some((item) => item.id === created.id) ? current : [...current, created]));
      } else {
        const refreshed = await fetchReelComments(target.id).catch(() => null);
        if (refreshed) setCommentItems(refreshed.items);
      }
      setCommentDraft("");
      setNotice("Your reply is in the conversation.");
      setPosts((current) => current.map((post) => post.id === target.id
        ? { ...post, _count: { reactions: post._count?.reactions ?? 0, comments: (post._count?.comments ?? 0) + 1, reposts: post._count?.reposts ?? 0 } }
        : post));
      refreshFeed();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not send your comment.");
    } finally {
      setCommentBusy(false);
    }
  };

  if (phase === "boot") return <SplashScreen />;
  if (phase === "auth") {
    return (
      <>
        <AuthScreen onPreview={() => { setAuthenticated(false); setUser(null); setPhase("app"); }} onAuthenticated={handleAuthenticated} />
        {celebrating ? <Celebration /> : null}
        <SlowServerNotice visible={slowApi} offline={false} />
      </>
    );
  }

  const selectTab = (next: CoreTab) => {
    if ((next === "Reels" && prefs.hiddenTabs.reels) || (next === "Hub" && prefs.hiddenTabs.hub)) {
      setNotice("That tab is hidden. Turn it back on in Settings → Comfort & Privacy Lab.");
      return;
    }
    if (next === "Create") {
      if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setCreateMode("Post");
      setCreateVisible(true);
      return;
    }
    setTab(next);
  };

  const selectMoreTab = (next: MoreSectionName, fromDrawer: boolean) => {
    setTab(next);
    if (fromDrawer) setMoreDrawerOpen(false);
  };

  const openSettingsFromDrawer = () => {
    setMoreDrawerOpen(false);
    setSettingsOpen(true);
  };

  return (
    <View style={[styles.shell, webShellStyle, { paddingTop: Math.max(insets.top, Platform.OS === "web" ? Math.min(16, height * 0.025) : 0) }]}>
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <LinearGradient colors={["rgba(124,58,237,0.16)", "rgba(124,58,237,0.025)", "transparent"]} style={[styles.ambientViolet, isCompactViewport && { width, height: width, left: 0 }]} />
        <LinearGradient colors={["rgba(6,182,212,0.12)", "rgba(6,182,212,0.02)", "transparent"]} style={[styles.ambientCyan, isCompactViewport && { width, height: width, right: 0 }]} />
      </View>
      <AmbientBackground />
      <View style={[styles.appFrame, styles.appFrameAboveAmbient]}>
        {isDesktop ? (
          <SideNav
            tabs={visibleTabs}
            activeTab={tab}
            onSelect={selectTab}
            moreSections={MORE_SECTIONS}
            moreExpanded={moreExpanded}
            onToggleMore={() => setMoreExpanded((open) => !open)}
            onSelectMore={(next) => selectMoreTab(next, false)}
            user={user}
            authenticated={authenticated}
            onSignIn={() => setPhase("auth")}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        ) : null}
        <View style={styles.mobileMain}>
          <View style={styles.screen}>
            {tab === "Home" ? <HomeScreen user={user} authenticated={authenticated} posts={posts} refreshing={feedLoading} onRefresh={refreshFeed} onComment={openPostComments} onNotice={notify} onCreate={() => setCreateVisible(true)} onInbox={() => setTab("Inbox")} onOpenSettings={() => setSettingsOpen(true)} onSignIn={() => setPhase("auth")} onUserUpdate={setUser} onOpenReel={openReelFromPointer} /> : null}
            {tab === "Reels" ? <ReelsScreen onNotice={notify} authenticated={authenticated} user={user} onSignIn={() => setPhase("auth")} onCreateReel={() => { setCreateMode("Reel"); setCreateVisible(true); }} onReelsCountChange={setReelCount} onOpenSettings={() => setSettingsOpen(true)} onUserUpdate={setUser} focusReelId={reelFocusId} onFocusHandled={clearReelFocus} /> : null}
            {tab === "Hub" ? <HubScreen authenticated={authenticated} onSignIn={() => setPhase("auth")} onNotice={notify} /> : null}
            {tab === "Inbox" ? <InboxProfileScreen user={user} authenticated={authenticated} onNotice={notify} onSignOut={() => { void signOut(); }} onSignIn={() => setPhase("auth")} onOpenSettings={() => setSettingsOpen(true)} /> : null}
            {isMoreTab(tab) ? <ComingNextScreen section={MORE_SECTIONS.find((section) => section.name === tab) ?? MORE_SECTIONS[0]!} onBack={() => setTab("Home")} /> : null}
          </View>
          {!isDesktop ? <BottomNav tabs={visibleTabs} activeTab={tab} moreActive={isMoreTab(tab)} onSelect={selectTab} onMore={() => setMoreDrawerOpen(true)} bottomInset={Math.max(insets.bottom, 4)} /> : null}
        </View>
      </View>
      <SlowServerNotice visible={slowApi || offline} offline={offline} />
      {notice ? <Animated.View entering={FadeIn.duration(180)} exiting={FadeOut.duration(180)} accessibilityRole="alert" style={[styles.toast, isDesktop && styles.toastDesktop]}><Ionicons name="sparkles" size={15} color={colors.cyan} /><Text style={styles.toastText}>{notice}</Text><Pressable onPress={() => setNotice("")} hitSlop={8}><Ionicons name="close" size={15} color={colors.textMuted} /></Pressable></Animated.View> : null}
      <SettingsScreen visible={settingsOpen} onClose={() => setSettingsOpen(false)} onNotice={notify} user={user} authenticated={authenticated} />
      <MoreDrawer
        visible={!isDesktop && moreDrawerOpen}
        activeTab={tab}
        sections={MORE_SECTIONS}
        bottomInset={insets.bottom}
        onSelect={(next) => selectMoreTab(next, true)}
        onOpenSettings={openSettingsFromDrawer}
        onClose={() => setMoreDrawerOpen(false)}
      />
      <CreateSheet visible={createVisible} authenticated={authenticated} initialMode={createMode} reelCount={reelCount} onClose={() => setCreateVisible(false)} onNotice={notify} onPublished={(post) => { setPosts((current) => [post, ...current]); if (post.kind === "VIDEO") { setReelCount((count) => count + 1); setTab("Reels"); } else { setTab("Home"); } }} onSignIn={() => setPhase("auth")} />
      <Modal visible={Boolean(commentPost)} transparent animationType="slide" onRequestClose={() => setCommentPost(null)} statusBarTranslucent>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.modalOverlay}>
          <Pressable onPress={() => setCommentPost(null)} style={StyleSheet.absoluteFill} accessibilityLabel="Dismiss comments" />
          <GlassSurface intensity={40} style={styles.commentSheet}>
            <View style={styles.handle} />
            <View style={styles.commentHeading}><View><Text style={styles.commentTitle}>Join the conversation</Text><Text style={styles.commentSub}>A kind word goes a long way.</Text></View><Pressable accessibilityRole="button" accessibilityLabel="Close comments" onPress={() => setCommentPost(null)} style={styles.closeButton}><Ionicons name="close" size={18} color={colors.textMuted} /></Pressable></View>
            <ScrollView style={[styles.commentContext, webVerticalScrollStyle]} showsVerticalScrollIndicator>
              <Text style={styles.commentPostCaption}>{commentPost?.caption ?? "Shared a moment with you."}</Text>
              {commentsLoading ? <ActivityIndicator color={colors.violetLight} style={{ paddingVertical: 30 }} /> : null}
              {!commentsLoading && commentItems.length === 0 ? (
                <Text style={styles.commentEmpty}>No comments yet — be the first to reply.</Text>
              ) : null}
              {commentItems.map((comment) => (
                <View key={comment.id} style={styles.commentRow}>
                  <View style={styles.commentRowMeta}>
                    <Text style={styles.commentRowAuthor}>{comment.author.displayName}</Text>
                    <Text style={styles.commentRowHandle}>@{comment.author.username}</Text>
                  </View>
                  <Text style={styles.commentRowBody}>{comment.body}</Text>
                </View>
              ))}
            </ScrollView>
            {authenticated ? (
              <View style={styles.commentComposer}><TextInput value={commentDraft} onChangeText={setCommentDraft} placeholder="Write a reply…" placeholderTextColor={colors.textQuiet} style={styles.commentInput} maxLength={5000} multiline /><AppButton title="" accessibilityLabel="Send reply" onPress={() => void addComment()} disabled={!commentDraft.trim() || commentBusy} loading={commentBusy} icon={<Ionicons name="arrow-up" size={17} color="#FFFFFF" />} style={styles.commentSend} /></View>
            ) : (
              <Pressable onPress={() => { setCommentPost(null); setPhase("auth"); }} style={styles.commentSignIn} accessibilityRole="button" accessibilityLabel="Sign in to comment">
                <Ionicons name="lock-closed-outline" size={15} color={colors.violetLight} />
                <Text style={styles.commentSignInText}>Sign in to like, comment, and save</Text>
              </Pressable>
            )}
          </GlassSurface>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

function SlowServerNotice({ visible, offline }: { visible: boolean; offline: boolean }) {
  if (!visible) return null;
  return (
    <Animated.View entering={FadeIn.duration(240)} exiting={FadeOut.duration(240)} pointerEvents="none" accessibilityRole="alert" style={styles.wakingPill}>
      <ActivityIndicator size="small" color={offline ? colors.amber : colors.cyan} />
      <Text style={styles.wakingText}>{offline ? "Offline / Waking server…" : "Waking up server…"}</Text>
    </Animated.View>
  );
}

function BottomNav({
  tabs,
  activeTab,
  moreActive,
  onSelect,
  onMore,
  bottomInset
}: {
  tabs: CoreTabDefinition[];
  activeTab: Tab;
  moreActive: boolean;
  onSelect: (tab: CoreTab) => void;
  onMore: () => void;
  bottomInset: number;
}) {
  const [pressed, setPressed] = useState<CoreTab | null>(null);
  return (
    <GlassSurface intensity={36} style={StyleSheet.flatten([styles.bottomNav, { height: 68 + bottomInset, paddingBottom: bottomInset }])}>
      {tabs.map((item) => {
        const active = activeTab === item.name;
        const isCreate = item.name === "Create";
        return (
          <Pressable key={item.name} onPress={() => onSelect(item.name)} onPressIn={() => setPressed(item.name)} onPressOut={() => setPressed(null)} style={styles.navItem} accessibilityRole="tab" accessibilityState={{ selected: active }} accessibilityLabel={item.name}>
            <View pointerEvents="none" style={[styles.navIndicatorDot, active && styles.navIndicatorActive]} />
            {isCreate ? <LinearGradient colors={[colors.violet, colors.cyan]} style={[styles.createTab, pressed === item.name && styles.createTabPressed]}><Ionicons name="add" size={26} color="#FFFFFF" /></LinearGradient> : <Ionicons name={active ? item.activeIcon : item.icon} size={21} color={active ? colors.violetLight : colors.textQuiet} />}
            <Text style={[styles.navLabel, active && !isCreate && styles.navLabelActive]}>{item.name}</Text>
          </Pressable>
        );
      })}
      <Pressable
        key="More"
        onPress={onMore}
        style={({ pressed: isPressed }) => [styles.navItem, isPressed && { opacity: 0.78 }]}
        accessibilityRole="button"
        accessibilityLabel="More sections"
      >
        <View pointerEvents="none" style={[styles.navIndicatorDot, moreActive && styles.navIndicatorActive]} />
        <Ionicons name={moreActive ? "ellipsis-horizontal-circle" : "ellipsis-horizontal-circle-outline"} size={22} color={moreActive ? colors.violetLight : colors.textQuiet} />
        <Text style={[styles.navLabel, moreActive && styles.navLabelActive]}>More</Text>
      </Pressable>
    </GlassSurface>
  );
}

function SideNav({
  tabs,
  activeTab,
  onSelect,
  moreSections,
  moreExpanded,
  onToggleMore,
  onSelectMore,
  onOpenSettings,
  user,
  authenticated,
  onSignIn
}: {
  tabs: CoreTabDefinition[];
  activeTab: Tab;
  onSelect: (tab: CoreTab) => void;
  moreSections: MoreSectionDefinition[];
  moreExpanded: boolean;
  onToggleMore: () => void;
  onSelectMore: (tab: MoreSectionName) => void;
  onOpenSettings: () => void;
  user: UserProfile | null;
  authenticated: boolean;
  onSignIn: () => void;
}) {
  const moreActive = isMoreTab(activeTab);
  return (
    <View style={styles.sideNav}>
      <BrandHeader subtitle="Your world, in motion." />
      <View style={styles.sideNavItems}>
        {tabs.map((item) => {
          const selected = activeTab === item.name;
          return <Pressable key={item.name} onPress={() => onSelect(item.name)} style={[styles.sideNavItem, selected && styles.sideNavItemActive]} accessibilityRole="button" accessibilityState={{ selected }} accessibilityLabel={item.name}><Ionicons name={selected ? item.activeIcon : item.icon} size={19} color={selected ? colors.violetLight : colors.textMuted} /><Text style={[styles.sideNavText, selected && { color: colors.text }]}>{item.name}</Text>{item.name === "Create" ? <View style={styles.sideNavPlus}><Ionicons name="add" size={14} color={colors.text} /></View> : null}</Pressable>;
        })}
        <Pressable
          onPress={onToggleMore}
          style={[styles.sideNavItem, moreActive && !moreExpanded && styles.sideNavItemActive]}
          accessibilityRole="button"
          accessibilityLabel="More sections"
          accessibilityState={{ expanded: moreExpanded }}
        >
          <Ionicons name={moreActive ? "ellipsis-horizontal-circle" : "ellipsis-horizontal-circle-outline"} size={19} color={moreActive ? colors.violetLight : colors.textMuted} />
          <Text style={[styles.sideNavText, moreActive && { color: colors.text }]}>More</Text>
          <Ionicons name={moreExpanded ? "chevron-up" : "chevron-down"} size={15} color={colors.textQuiet} style={{ marginLeft: "auto" }} />
        </Pressable>
        {moreExpanded ? (
          <View style={styles.sideMoreList}>
            {moreSections.map((item) => {
              const selected = activeTab === item.name;
              return (
                <Pressable
                  key={item.name}
                  onPress={() => onSelectMore(item.name)}
                  style={[styles.sideMoreItem, selected && styles.sideNavItemActive]}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${item.name}, coming next`}
                >
                  <Ionicons name={item.icon} size={17} color={selected ? colors.violetLight : colors.textMuted} />
                  <Text style={[styles.sideMoreText, selected && { color: colors.text }]}>{item.name}</Text>
                  <View style={styles.sideSoonPill}><Text style={styles.sideSoonText}>Soon</Text></View>
                </Pressable>
              );
            })}
            <View style={styles.sideMoreDivider} />
            <Pressable onPress={onOpenSettings} style={styles.sideMoreItem} accessibilityRole="button" accessibilityLabel="Open Settings">
              <Ionicons name="options-outline" size={17} color={colors.textMuted} />
              <Text style={styles.sideMoreText}>Settings</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
      <View style={styles.sideNavBottom}><View style={styles.sidebarHint}><Ionicons name="sparkles-outline" size={16} color={colors.cyan} /><Text style={styles.sidebarHintText}>A kinder corner{`\n`}of the internet.</Text></View><Pressable onPress={authenticated ? () => onSelect("Inbox") : onSignIn} style={styles.sideProfile}><View style={styles.sideAvatar}><Text style={styles.sideAvatarText}>{user?.displayName.slice(0, 1) ?? "Y"}</Text></View><View style={{ flex: 1 }}><Text style={styles.sideUser}>{user?.displayName ?? "Explore Vyzu"}</Text><Text style={styles.sideHandle}>{authenticated ? `@${user?.username}` : "Preview mode"}</Text>{authenticated && user ? <View style={styles.sideNumber}><NumberBadge user={user} size="sm" /></View> : null}</View><Ionicons name="ellipsis-horizontal" size={17} color={colors.textMuted} /></Pressable></View>
    </View>
  );
}

function MoreDrawer({
  visible,
  activeTab,
  sections,
  bottomInset,
  onSelect,
  onOpenSettings,
  onClose
}: {
  visible: boolean;
  activeTab: Tab;
  sections: MoreSectionDefinition[];
  bottomInset: number;
  onSelect: (tab: MoreSectionName) => void;
  onOpenSettings: () => void;
  onClose: () => void;
}) {
  const { height } = useWindowDimensions();
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.moreOverlay}>
        <Pressable onPress={onClose} style={StyleSheet.absoluteFill} accessibilityLabel="Dismiss more sections" />
        <GlassSurface intensity={38} style={[styles.moreSheet, { maxHeight: Math.min(height * 0.8, 640), paddingBottom: Math.max(bottomInset, 10) + 12 }]}>
          <View style={styles.handle} />
          <View style={styles.moreHeader}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.moreOverline}>MORE ON VYZU</Text>
              <Text style={styles.moreTitle}>More to explore</Text>
              <Text style={styles.moreSubtitle}>Private rooms, thoughtful threads and real-world plans.</Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Close more sections" onPress={onClose} style={styles.closeButton}>
              <Ionicons name="close" size={19} color={colors.textMuted} />
            </Pressable>
          </View>
          <ScrollView style={[styles.moreScroll, webVerticalScrollStyle]} showsVerticalScrollIndicator={false} contentContainerStyle={styles.moreList}>
            {sections.map((item) => {
              const selected = activeTab === item.name;
              return (
                <Pressable
                  key={item.name}
                  onPress={() => onSelect(item.name)}
                  style={[styles.moreRow, selected && styles.moreRowActive]}
                  accessibilityRole="button"
                  accessibilityLabel={`${item.name}, coming next`}
                >
                  <View style={styles.moreRowIcon}><Ionicons name={item.icon} size={20} color={colors.violetLight} /></View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <View style={styles.moreRowTitleLine}>
                      <Text style={styles.moreRowTitle}>{item.name}</Text>
                      <View style={styles.soonBadge}><Text style={styles.soonBadgeText}>Coming next</Text></View>
                    </View>
                    <Text style={styles.moreRowBlurb}>{item.blurb}</Text>
                  </View>
                  <Ionicons name={selected ? "checkmark-circle" : "chevron-forward"} size={17} color={selected ? colors.violetLight : colors.textQuiet} />
                </Pressable>
              );
            })}
            <View style={styles.moreSeparator} />
            <Pressable onPress={onOpenSettings} style={styles.moreRow} accessibilityRole="button" accessibilityLabel="Open Settings">
              <View style={[styles.moreRowIcon, styles.moreRowIconCyan]}><Ionicons name="options-outline" size={20} color={colors.cyan} /></View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.moreRowTitle}>Settings</Text>
                <Text style={styles.moreRowBlurb}>Age Gate, Data-Saver, Privacy Lab and .vyzu backup.</Text>
              </View>
              <Ionicons name="chevron-forward" size={17} color={colors.textQuiet} />
            </Pressable>
            <Text style={styles.moreFootnote}>Core tabs stay one tap away. New sections become live here one at a time, after they are built in full.</Text>
          </ScrollView>
        </GlassSurface>
      </View>
    </Modal>
  );
}

function Celebration() {
  const scale = useSharedValue(0.35);
  useEffect(() => { scale.value = withSpring(1, MotionSystem.spring.bouncy); }, [scale]);
  return (
    <Animated.View entering={FadeIn.duration(160)} exiting={FadeOut.duration(300)} style={styles.celebration}>
      <Animated.View style={{ transform: [{ scale }] }}><LinearGradient colors={[colors.violet, colors.cyan]} style={styles.celebrationBadge}><Ionicons name="checkmark" size={37} color="#FFFFFF" /></LinearGradient></Animated.View>
      <Text style={styles.celebrationTitle}>You’re in.</Text><Text style={styles.celebrationCopy}>Good to have you here ✨</Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  shell: { flex: 1, minHeight: 0, backgroundColor: colors.background },
  appFrame: { flex: 1, minHeight: 0, flexDirection: "row", alignSelf: "center", width: "100%", maxWidth: 1440, backgroundColor: "transparent", overflow: "hidden" },
  appFrameAboveAmbient: { zIndex: 1 },
  ambientViolet: { position: "absolute", top: "4%", left: -180, width: 440, height: 440, borderRadius: 220 },
  ambientCyan: { position: "absolute", right: 0, bottom: "8%", width: 420, height: 420, borderRadius: 210 },
  mobileMain: { flex: 1, minHeight: 0, minWidth: 0, flexDirection: "column", maxWidth: 820, width: "100%", marginHorizontal: "auto", borderLeftWidth: Platform.OS === "web" ? 1 : 0, borderRightWidth: Platform.OS === "web" ? 1 : 0, borderColor: colors.border, backgroundColor: "transparent", overflow: "hidden" },
  screen: { flex: 1, minHeight: 0, overflow: "hidden" },
  bottomNav: { flexShrink: 0, height: 68, marginHorizontal: 8, marginBottom: 5, borderRadius: 22, flexDirection: "row", alignItems: "center", paddingHorizontal: 4, paddingTop: 6 },
  navItem: { flex: 1, minWidth: 0, height: 48, alignItems: "center", justifyContent: "center", gap: 2 },
  navLabel: { color: colors.textQuiet, fontSize: 8, fontWeight: "600" },
  navLabelActive: { color: colors.text, fontWeight: "700" },
  createTab: { width: 35, height: 31, borderRadius: 11, alignItems: "center", justifyContent: "center", marginTop: -4, shadowColor: colors.violet, shadowOpacity: 0.35, shadowRadius: 9, shadowOffset: { width: 0, height: 3 } },
  createTabPressed: { transform: [{ scale: 0.94 }] },
  navIndicatorDot: { position: "absolute", top: -7, width: 18, height: 2, borderRadius: 2, backgroundColor: colors.violetLight, opacity: 0 },
  navIndicatorActive: { opacity: 1 },
  sideNav: { width: 245, minHeight: 0, paddingHorizontal: 22, paddingVertical: 24, borderRightWidth: 1, borderColor: colors.border, ...(webVerticalScrollStyle ?? {}) },
  sideNavItems: { gap: 6, marginTop: 34 },
  sideNavItem: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 46, borderRadius: 15, paddingHorizontal: 13 },
  sideNavItemActive: { backgroundColor: "rgba(124,58,237,0.13)", borderWidth: 1, borderColor: "rgba(167,139,250,0.14)" },
  sideNavText: { color: colors.textMuted, fontSize: 13, fontWeight: "600" },
  sideNavPlus: { marginLeft: "auto", width: 25, height: 25, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: colors.violet },
  sideMoreList: { gap: 2, marginTop: 2, marginLeft: 13, paddingLeft: 13, borderLeftWidth: 1, borderColor: colors.border },
  sideMoreItem: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 39, borderRadius: 12, paddingHorizontal: 10 },
  sideMoreText: { color: colors.textMuted, fontSize: 12, fontWeight: "600" },
  sideSoonPill: { marginLeft: "auto", paddingHorizontal: 6, paddingVertical: 3, borderRadius: radius.pill, backgroundColor: "rgba(251,191,36,0.09)", borderWidth: 1, borderColor: "rgba(251,191,36,0.18)" },
  sideSoonText: { color: colors.amber, fontSize: 7.5, fontWeight: "800", letterSpacing: 0.2 },
  sideMoreDivider: { height: 1, backgroundColor: colors.border, marginVertical: 4, marginRight: 8 },
  sideNavBottom: { marginTop: "auto", paddingTop: 14 },
  sidebarHint: { minHeight: 83, borderRadius: 17, padding: 14, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, flexDirection: "row", gap: 10, alignItems: "flex-start" },
  sidebarHintText: { color: colors.textMuted, fontSize: 11, lineHeight: 17 },
  sideProfile: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 16 },
  sideAvatar: { width: 38, height: 38, borderRadius: 14, backgroundColor: colors.violet, alignItems: "center", justifyContent: "center" },
  sideAvatarText: { color: "#FFFFFF", fontSize: 15, fontWeight: "800" },
  sideUser: { color: colors.text, fontSize: 11, fontWeight: "700" },
  sideHandle: { color: colors.textQuiet, fontSize: 9, marginTop: 3 },
  sideNumber: { marginTop: 5 },
  wakingPill: { position: "absolute", top: Platform.OS === "web" ? 14 : 48, alignSelf: "center", zIndex: 40, flexDirection: "row", alignItems: "center", gap: 7, height: 30, paddingHorizontal: 12, borderRadius: 99, backgroundColor: "rgba(17,17,22,0.82)", borderWidth: 1, borderColor: colors.border, shadowColor: "#000000", shadowOpacity: 0.25, shadowRadius: 8, shadowOffset: { width: 0, height: 2 } },
  wakingText: { color: colors.textMuted, fontSize: 10, fontWeight: "600", letterSpacing: 0.2 },
  moreOverlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.72)", justifyContent: "flex-end", alignItems: "center" },
  moreSheet: { width: "100%", maxWidth: 620, borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingHorizontal: 16, alignSelf: "center", backgroundColor: "rgba(17,17,22,0.90)" },
  moreHeader: { flexDirection: "row", alignItems: "flex-start", gap: 10, marginBottom: 4 },
  moreOverline: { color: colors.textQuiet, fontSize: 7.5, letterSpacing: 1.4, fontWeight: "800", marginBottom: 3 },
  moreTitle: { color: colors.text, fontSize: 20, fontWeight: "800", letterSpacing: -0.4 },
  moreSubtitle: { color: colors.textMuted, fontSize: 10, lineHeight: 15, marginTop: 4 },
  moreScroll: { flexGrow: 0, minHeight: 0 },
  moreList: { gap: 7, paddingTop: 8, paddingBottom: 2 },
  moreRow: { flexDirection: "row", alignItems: "center", gap: 11, padding: 10, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  moreRowActive: { borderColor: "rgba(167,139,250,0.36)", backgroundColor: "rgba(124,58,237,0.10)" },
  moreRowIcon: { width: 40, height: 40, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(124,58,237,0.14)", borderWidth: 1, borderColor: "rgba(167,139,250,0.14)" },
  moreRowIconCyan: { backgroundColor: "rgba(6,182,212,0.10)", borderColor: "rgba(6,182,212,0.16)" },
  moreRowTitleLine: { flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "wrap" },
  moreRowTitle: { color: colors.text, fontSize: 12, fontWeight: "800" },
  moreRowBlurb: { color: colors.textMuted, fontSize: 9.5, lineHeight: 14, marginTop: 3 },
  soonBadge: { paddingHorizontal: 6, paddingVertical: 3, borderRadius: radius.pill, backgroundColor: "rgba(251,191,36,0.10)", borderWidth: 1, borderColor: "rgba(251,191,36,0.22)" },
  soonBadgeText: { color: colors.amber, fontSize: 7.5, fontWeight: "800", letterSpacing: 0.2 },
  moreSeparator: { height: 1, backgroundColor: colors.border, marginVertical: 2, marginHorizontal: 4 },
  moreFootnote: { color: colors.textQuiet, fontSize: 9, lineHeight: 14, textAlign: "center", marginTop: 4, paddingHorizontal: 8 },
  toast: { position: "absolute", bottom: Platform.OS === "web" ? 78 : 81, left: 15, right: 15, alignSelf: "center", maxWidth: 520, minHeight: 46, borderRadius: 15, paddingHorizontal: 13, flexDirection: "row", alignItems: "center", gap: 9, backgroundColor: "#202027", borderWidth: 1, borderColor: colors.borderStrong, shadowColor: "#000000", shadowOpacity: 0.28, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 8 },
  toastDesktop: { bottom: 28 },
  toastText: { color: colors.text, fontSize: 10, flex: 1, lineHeight: 15 },
  modalOverlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.7)", justifyContent: "flex-end", alignItems: "center" },
  commentSheet: { width: "100%", maxWidth: 620, minHeight: 305, maxHeight: "70%", backgroundColor: "rgba(17,17,22,0.76)", borderTopLeftRadius: 27, borderTopRightRadius: 27, paddingHorizontal: 18, paddingBottom: 20 },
  handle: { width: 38, height: 4, borderRadius: 3, backgroundColor: "#484852", alignSelf: "center", marginTop: 9, marginBottom: 16 },
  commentHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  commentTitle: { color: colors.text, fontSize: 16, fontWeight: "700" },
  commentSub: { color: colors.textMuted, fontSize: 10, marginTop: 4 },
  closeButton: { width: 33, height: 33, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated },
  commentContext: { flexGrow: 1, marginTop: 15 },
  commentPostCaption: { color: colors.textMuted, fontSize: 11, lineHeight: 17 },
  commentEmpty: { color: colors.textQuiet, fontSize: 10, textAlign: "center", marginTop: 45 },
  commentRow: { marginTop: 12, padding: 11, borderRadius: 14, backgroundColor: "rgba(255,255,255,0.045)" },
  commentRowMeta: { flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 4 },
  commentRowAuthor: { color: colors.text, fontSize: 11, fontWeight: "700" },
  commentRowHandle: { color: colors.textMuted, fontSize: 9 },
  commentRowBody: { color: colors.text, fontSize: 12, lineHeight: 18 },
  commentSignIn: { flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 12, borderTopWidth: 1, borderColor: colors.border },
  commentSignInText: { color: colors.violetLight, fontSize: 12, fontWeight: "700" },
  commentComposer: { flexDirection: "row", alignItems: "center", gap: 9, paddingTop: 12, borderTopWidth: 1, borderColor: colors.border },
  commentInput: { flex: 1, minHeight: 42, maxHeight: 96, borderRadius: 14, backgroundColor: colors.surface, color: colors.text, paddingHorizontal: 12, paddingVertical: 10, fontSize: 11 },
  commentSend: { width: 45, paddingHorizontal: 0 },
  celebration: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(9,9,11,0.95)", zIndex: 20 },
  celebrationBadge: { width: 82, height: 82, borderRadius: 29, alignItems: "center", justifyContent: "center", shadowColor: colors.violet, shadowOpacity: 0.45, shadowRadius: 22 },
  celebrationTitle: { color: colors.text, fontSize: 27, fontWeight: "800", marginTop: 18, letterSpacing: -1 },
  celebrationCopy: { color: colors.textMuted, fontSize: 12, marginTop: 5 }
});
