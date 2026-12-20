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
import { usePreferences } from "../src/services/preferences";
import { firebaseAuth, reload as reloadFirebaseUser, signOut as signOutFirebaseUser } from "../src/services/firebase-auth";
import {
  ApiError,
  clearTokens,
  fetchFeed,
  fetchMe,
  isOfflineError,
  restoreTokens,
  storeTokens,
  createComment,
  syncIdentity,
  subscribeSlowRequests,
  type FeedPost,
  type UserProfile
} from "../src/services/api";
import { bindVaultFirebaseUid, readActiveVault, type StoredIdentity } from "../src/services/local-vault";
import { colors, radius, spacing } from "../src/theme/tokens";
import { webShellStyle, webVerticalScrollStyle } from "../src/theme/web-scroll";

type Tab = "Home" | "Reels" | "Create" | "Hub" | "Inbox";
const tabs: Array<{ name: Tab; icon: "home-outline" | "play-circle-outline" | "add" | "compass-outline" | "chatbubbles-outline"; activeIcon: "home" | "play-circle" | "add" | "compass" | "chatbubbles" }> = [
  { name: "Home", icon: "home-outline", activeIcon: "home" },
  { name: "Reels", icon: "play-circle-outline", activeIcon: "play-circle" },
  { name: "Create", icon: "add", activeIcon: "add" },
  { name: "Hub", icon: "compass-outline", activeIcon: "compass" },
  { name: "Inbox", icon: "chatbubbles-outline", activeIcon: "chatbubbles" }
];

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
  const [notice, setNotice] = useState("");
  const [celebrating, setCelebrating] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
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

  const visibleTabs = useMemo(
    () => tabs.filter((item) => !(item.name === "Reels" && prefs.hiddenTabs.reels) && !(item.name === "Hub" && prefs.hiddenTabs.hub)),
    [prefs.hiddenTabs.reels, prefs.hiddenTabs.hub]
  );

  // If a tab is hidden from Settings while active, gently return to Home.
  useEffect(() => {
    if ((tab === "Reels" && prefs.hiddenTabs.reels) || (tab === "Hub" && prefs.hiddenTabs.hub)) setTab("Home");
  }, [prefs.hiddenTabs.hub, prefs.hiddenTabs.reels, tab]);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      if (active) setPhase("auth");
    }, 1900);
    const finishWithSession = (currentUser: UserProfile, nextOffline: boolean) => {
      clearTimeout(timer);
      setUser(currentUser);
      setAuthenticated(true);
      setOffline(nextOffline);
      setTab(nextOffline ? "Inbox" : "Home");
      setPhase("app");
    };
    void (async () => {
      let firebaseUid: string | null = null;
      let firebaseVerified = false;
      try {
        await restoreTokens();
        await firebaseAuth.authStateReady();
        const firebaseUser = firebaseAuth.currentUser;
        if (!firebaseUser) {
          await clearTokens();
          return;
        }
        await reloadFirebaseUser(firebaseUser);
        if (!firebaseUser.emailVerified) {
          await clearTokens();
          await signOutFirebaseUser(firebaseAuth);
          return;
        }
        firebaseUid = firebaseUser.uid;
        firebaseVerified = true;

        // Show the encrypted local vault immediately while a sleeping free-tier
        // server wakes; online identity still comes from the server-validated API.
        const cached = await readActiveVault().catch(() => null);
        const cachedProfile = cached?.profile ? withVaultIdentity(cached.profile, cached.identity) : null;
        const canUseCache = Boolean(cachedProfile && cached?.firebaseUid && cached.firebaseUid === firebaseUid);
        const mePromise = fetchMe();
        if (canUseCache && cachedProfile) {
          const outcome = await Promise.race([
            mePromise.then((value) => ({ kind: "online" as const, value })),
            new Promise<{ kind: "cache" }>((resolve) => setTimeout(() => resolve({ kind: "cache" }), 2500))
          ]).catch((error: unknown) => ({ kind: "error" as const, error }));
          if (!active) return;
          if (outcome.kind === "online") {
            finishWithSession(outcome.value.user, false);
            await bindVaultFirebaseUid(firebaseUid).catch(() => undefined);
            return;
          }
          if (outcome.kind === "error") {
            if (isOfflineError(outcome.error)) {
              finishWithSession(cachedProfile, true);
              return;
            }
            throw outcome.error;
          }
          finishWithSession(cachedProfile, true);
          void mePromise
            .then(async ({ user: freshUser }) => {
              if (!active) return;
              setUser(freshUser);
              setOffline(false);
              await bindVaultFirebaseUid(firebaseUid).catch(() => undefined);
            })
            .catch(async (error: unknown) => {
              if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
                await clearTokens();
              }
            });
          return;
        }

        const { user: currentUser } = await mePromise;
        if (!active) return;
        finishWithSession(currentUser, false);
        await bindVaultFirebaseUid(firebaseUid).catch(() => undefined);
      } catch (error) {
        if (!active) return;
        if (firebaseVerified && isOfflineError(error)) {
          const cached = await readActiveVault().catch(() => null);
          const cachedProfile = cached?.profile ? withVaultIdentity(cached.profile, cached.identity) : null;
          if (cachedProfile && cached?.firebaseUid && cached.firebaseUid === firebaseUid) {
            finishWithSession(cachedProfile, true);
            return;
          }
        }
        await clearTokens();
      }
    })();
    return () => {
      active = false;
      clearTimeout(timer);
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
    await bindVaultFirebaseUid(firebaseAuth.currentUser?.uid ?? null).catch(() => undefined);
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
    await signOutFirebaseUser(firebaseAuth);
    await clearTokens();
    setAuthenticated(false);
    setUser(null);
    setOffline(false);
    setPosts([]);
    setTab("Home");
    setPhase("auth");
    setNotice("You’ve signed out. See you soon.");
  };

  const addComment = async () => {
    if (!commentPost || !commentDraft.trim()) return;
    if (!authenticated || commentPost.id.startsWith("demo-")) {
      setNotice("Sign in to leave a real comment.");
      return;
    }
    setCommentBusy(true);
    try {
      await createComment(commentPost.id, commentDraft.trim());
      setCommentDraft("");
      setCommentPost(null);
      setNotice("Your reply is in the conversation.");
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

  const selectTab = (next: Tab) => {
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

  return (
    <View style={[styles.shell, webShellStyle, { paddingTop: Math.max(insets.top, Platform.OS === "web" ? Math.min(16, height * 0.025) : 0) }]}>
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <LinearGradient colors={["rgba(124,58,237,0.16)", "rgba(124,58,237,0.025)", "transparent"]} style={[styles.ambientViolet, isCompactViewport && { width, height: width, left: 0 }]} />
        <LinearGradient colors={["rgba(6,182,212,0.12)", "rgba(6,182,212,0.02)", "transparent"]} style={[styles.ambientCyan, isCompactViewport && { width, height: width, right: 0 }]} />
      </View>
      <View style={styles.appFrame}>
        {isDesktop ? <SideNav tabs={visibleTabs} activeTab={tab} onSelect={selectTab} user={user} authenticated={authenticated} onSignIn={() => setPhase("auth")} onOpenSettings={() => setSettingsOpen(true)} /> : null}
        <View style={styles.mobileMain}>
          <View style={styles.screen}>
            {tab === "Home" ? <HomeScreen user={user} authenticated={authenticated} posts={posts} refreshing={feedLoading} onRefresh={refreshFeed} onComment={setCommentPost} onNotice={notify} onCreate={() => setCreateVisible(true)} onInbox={() => setTab("Inbox")} onOpenSettings={() => setSettingsOpen(true)} onSignIn={() => setPhase("auth")} onUserUpdate={setUser} /> : null}
            {tab === "Reels" ? <ReelsScreen onNotice={notify} authenticated={authenticated} user={user} onSignIn={() => setPhase("auth")} onCreateReel={() => { setCreateMode("Reel"); setCreateVisible(true); }} onReelsCountChange={setReelCount} onOpenSettings={() => setSettingsOpen(true)} onUserUpdate={setUser} /> : null}
            {tab === "Hub" ? <HubScreen onNotice={notify} /> : null}
            {tab === "Inbox" ? <InboxProfileScreen user={user} authenticated={authenticated} onNotice={notify} onSignOut={() => { void signOut(); }} onSignIn={() => setPhase("auth")} onOpenSettings={() => setSettingsOpen(true)} /> : null}
          </View>
          {!isDesktop ? <BottomNav tabs={visibleTabs} activeTab={tab} onSelect={selectTab} bottomInset={Math.max(insets.bottom, 4)} /> : null}
        </View>
      </View>
      <SlowServerNotice visible={slowApi || offline} offline={offline} />
      {notice ? <Animated.View entering={FadeIn.duration(180)} exiting={FadeOut.duration(180)} accessibilityRole="alert" style={[styles.toast, isDesktop && styles.toastDesktop]}><Ionicons name="sparkles" size={15} color={colors.cyan} /><Text style={styles.toastText}>{notice}</Text><Pressable onPress={() => setNotice("")} hitSlop={8}><Ionicons name="close" size={15} color={colors.textMuted} /></Pressable></Animated.View> : null}
      <SettingsScreen visible={settingsOpen} onClose={() => setSettingsOpen(false)} onNotice={notify} user={user} authenticated={authenticated} />
      <CreateSheet visible={createVisible} authenticated={authenticated} initialMode={createMode} reelCount={reelCount} onClose={() => setCreateVisible(false)} onNotice={notify} onPublished={(post) => { setPosts((current) => [post, ...current]); if (post.kind === "VIDEO") { setReelCount((count) => count + 1); setTab("Reels"); } else { setTab("Home"); } }} onSignIn={() => setPhase("auth")} />
      <Modal visible={Boolean(commentPost)} transparent animationType="slide" onRequestClose={() => setCommentPost(null)} statusBarTranslucent>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.modalOverlay}>
          <Pressable onPress={() => setCommentPost(null)} style={StyleSheet.absoluteFill} accessibilityLabel="Dismiss comments" />
          <GlassSurface intensity={40} style={styles.commentSheet}>
            <View style={styles.handle} />
            <View style={styles.commentHeading}><View><Text style={styles.commentTitle}>Join the conversation</Text><Text style={styles.commentSub}>A kind word goes a long way.</Text></View><Pressable accessibilityRole="button" accessibilityLabel="Close comments" onPress={() => setCommentPost(null)} style={styles.closeButton}><Ionicons name="close" size={18} color={colors.textMuted} /></Pressable></View>
            <ScrollView style={[styles.commentContext, webVerticalScrollStyle]} showsVerticalScrollIndicator><Text style={styles.commentPostCaption}>{commentPost?.caption ?? "Shared a moment with you."}</Text><Text style={styles.commentEmpty}>Be the first to leave a little love. ✨</Text></ScrollView>
            <View style={styles.commentComposer}><TextInput value={commentDraft} onChangeText={setCommentDraft} placeholder="Write a reply…" placeholderTextColor={colors.textQuiet} style={styles.commentInput} maxLength={5000} multiline /><AppButton title="" accessibilityLabel="Send reply" onPress={() => void addComment()} disabled={!commentDraft.trim() || commentBusy} loading={commentBusy} icon={<Ionicons name="arrow-up" size={17} color="#FFFFFF" />} style={styles.commentSend} /></View>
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

function BottomNav({ tabs, activeTab, onSelect, bottomInset }: { tabs: Array<{ name: Tab; icon: "home-outline" | "play-circle-outline" | "add" | "compass-outline" | "chatbubbles-outline"; activeIcon: "home" | "play-circle" | "add" | "compass" | "chatbubbles" }>; activeTab: Tab; onSelect: (tab: Tab) => void; bottomInset: number }) {
  const [pressed, setPressed] = useState<Tab | null>(null);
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
    </GlassSurface>
  );
}

function SideNav({ tabs, activeTab, onSelect, user, authenticated, onSignIn, onOpenSettings }: { tabs: Array<{ name: Tab; icon: "home-outline" | "play-circle-outline" | "add" | "compass-outline" | "chatbubbles-outline"; activeIcon: "home" | "play-circle" | "add" | "compass" | "chatbubbles" }>; activeTab: Tab; onSelect: (tab: Tab) => void; user: UserProfile | null; authenticated: boolean; onSignIn: () => void; onOpenSettings: () => void }) {
  return (
    <View style={styles.sideNav}>
      <BrandHeader subtitle="Your world, in motion." />
      <View style={styles.sideNavItems}>{tabs.map((item) => {
        const selected = activeTab === item.name;
        return <Pressable key={item.name} onPress={() => onSelect(item.name)} style={[styles.sideNavItem, selected && styles.sideNavItemActive]}><Ionicons name={selected ? item.activeIcon : item.icon} size={19} color={selected ? colors.violetLight : colors.textMuted} /><Text style={[styles.sideNavText, selected && { color: colors.text }]}>{item.name}</Text>{item.name === "Create" ? <View style={styles.sideNavPlus}><Ionicons name="add" size={14} color={colors.text} /></View> : null}</Pressable>;
      })}
        <Pressable onPress={onOpenSettings} style={styles.sideNavItem} accessibilityLabel="Open Settings"><Ionicons name="options-outline" size={19} color={colors.textMuted} /><Text style={styles.sideNavText}>Settings</Text></Pressable>
      </View>
      <View style={styles.sideNavBottom}><View style={styles.sidebarHint}><Ionicons name="sparkles-outline" size={16} color={colors.cyan} /><Text style={styles.sidebarHintText}>A kinder corner{`\n`}of the internet.</Text></View><Pressable onPress={authenticated ? () => onSelect("Inbox") : onSignIn} style={styles.sideProfile}><View style={styles.sideAvatar}><Text style={styles.sideAvatarText}>{user?.displayName.slice(0, 1) ?? "Y"}</Text></View><View style={{ flex: 1 }}><Text style={styles.sideUser}>{user?.displayName ?? "Explore Vyzu"}</Text><Text style={styles.sideHandle}>{authenticated ? `@${user?.username}` : "Preview mode"}</Text>{authenticated && user ? <View style={styles.sideNumber}><NumberBadge user={user} size="sm" /></View> : null}</View><Ionicons name="ellipsis-horizontal" size={17} color={colors.textMuted} /></Pressable></View>
    </View>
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
  ambientViolet: { position: "absolute", top: "4%", left: -180, width: 440, height: 440, borderRadius: 220 },
  ambientCyan: { position: "absolute", right: 0, bottom: "8%", width: 420, height: 420, borderRadius: 210 },
  mobileMain: { flex: 1, minHeight: 0, minWidth: 0, flexDirection: "column", maxWidth: 820, width: "100%", marginHorizontal: "auto", borderLeftWidth: Platform.OS === "web" ? 1 : 0, borderRightWidth: Platform.OS === "web" ? 1 : 0, borderColor: colors.border, backgroundColor: "transparent", overflow: "hidden" },
  screen: { flex: 1, minHeight: 0, overflow: "hidden" },
  bottomNav: { flexShrink: 0, height: 68, marginHorizontal: 8, marginBottom: 5, borderRadius: 22, flexDirection: "row", alignItems: "center", paddingHorizontal: 5, paddingTop: 6 },
  navItem: { flex: 1, minWidth: 0, height: 48, alignItems: "center", justifyContent: "center", gap: 3 },
  navLabel: { color: colors.textQuiet, fontSize: 8, fontWeight: "600" },
  navLabelActive: { color: colors.text, fontWeight: "700" },
  createTab: { width: 35, height: 31, borderRadius: 11, alignItems: "center", justifyContent: "center", marginTop: -4, shadowColor: colors.violet, shadowOpacity: 0.35, shadowRadius: 9, shadowOffset: { width: 0, height: 3 } },
  createTabPressed: { transform: [{ scale: 0.94 }] },
  navIndicatorDot: { position: "absolute", top: -7, width: 18, height: 2, borderRadius: 2, backgroundColor: colors.violetLight, opacity: 0 },
  navIndicatorActive: { opacity: 1 },
  sideNav: { width: 245, minHeight: 0, paddingHorizontal: 22, paddingVertical: 24, borderRightWidth: 1, borderColor: colors.border, ...(webVerticalScrollStyle ?? {}) },
  sideNavItems: { gap: 7, marginTop: 42 },
  sideNavItem: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 48, borderRadius: 15, paddingHorizontal: 13 },
  sideNavItemActive: { backgroundColor: "rgba(124,58,237,0.13)", borderWidth: 1, borderColor: "rgba(167,139,250,0.14)" },
  sideNavText: { color: colors.textMuted, fontSize: 13, fontWeight: "600" },
  sideNavPlus: { marginLeft: "auto", width: 25, height: 25, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: colors.violet },
  sideNavBottom: { marginTop: "auto" },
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
  commentComposer: { flexDirection: "row", alignItems: "center", gap: 9, paddingTop: 12, borderTopWidth: 1, borderColor: colors.border },
  commentInput: { flex: 1, minHeight: 42, maxHeight: 96, borderRadius: 14, backgroundColor: colors.surface, color: colors.text, paddingHorizontal: 12, paddingVertical: 10, fontSize: 11 },
  commentSend: { width: 45, paddingHorizontal: 0 },
  celebration: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(9,9,11,0.95)", zIndex: 20 },
  celebrationBadge: { width: 82, height: 82, borderRadius: 29, alignItems: "center", justifyContent: "center", shadowColor: colors.violet, shadowOpacity: 0.45, shadowRadius: 22 },
  celebrationTitle: { color: colors.text, fontSize: 27, fontWeight: "800", marginTop: 18, letterSpacing: -1 },
  celebrationCopy: { color: colors.textMuted, fontSize: 12, marginTop: 5 }
});
