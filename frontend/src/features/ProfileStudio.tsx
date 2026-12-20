import { Alert, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { AppButton, Avatar, GlassSurface, SectionHeading } from "../components/Primitives";
import { NumberBadge } from "../components/NumberBadge";
import { clearTokens, signOut as requestSignOut, type UserProfile } from "../services/api";
import { colors, spacing } from "../theme/tokens";

/** Profile + Creator studio view, preserved from the original Inbox/Profile screen. */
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

  const logout = () => {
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
  };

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
        <Text style={styles.profileBio}>{user?.bio ?? "Collecting little moments and making room for the good ones. ✨"}</Text>
        <View style={styles.profileStats}>
          <ProfileStat count="28" label="posts" />
          <ProfileStat count="1.2k" label="followers" />
          <ProfileStat count="384" label="following" />
        </View>
        <AppButton
          title={authenticated ? "Edit your profile" : "Make it yours"}
          variant="outline"
          onPress={authenticated ? () => onNotice("Profile editing is coming soon.") : onSignIn}
        />
      </GlassSurface>
      <View style={styles.creatorHeader}>
        <SectionHeading title="Creator studio" action="View insights" onAction={() => onNotice("Creator analytics values shown here are sample preview metrics.")} />
        <Text style={styles.analyticsCaption}>A little momentum, at a glance.</Text>
      </View>
      <View style={styles.metricGrid}>
        <MetricCard icon="eye-outline" label="Views" value="24.8k" trend="+18%" tone={colors.violetLight} />
        <MetricCard icon="time-outline" label="Avg. watch" value="12.4s" trend="+2.1s" tone={colors.cyan} />
        <MetricCard icon="play-skip-forward-outline" label="Completion" value="68%" trend="+6%" tone={colors.green} />
        <MetricCard icon="cash-outline" label="Qualified views" value="8.2k" trend="Preview" tone={colors.amber} />
      </View>
      <View style={styles.profileTabs}>
        {["Grid", "Reels", "Reposts", "Saved"].map((item, index) => (
          <Pressable onPress={() => onNotice(`${item} view is ready for your posts.`)} key={item} style={styles.profileTab}>
            <Ionicons name={["grid-outline", "play-circle-outline", "repeat-outline", "bookmark-outline"][index] as "grid-outline"} size={17} color={index === 0 ? colors.violetLight : colors.textMuted} />
            <Text style={[styles.profileTabText, index === 0 && { color: colors.violetLight }]}>{item}</Text>
          </Pressable>
        ))}
      </View>
      <View style={styles.tileGrid}>
        {["#4C1D95", "#0E7490", "#9A3412", "#065F46", "#831843", "#3730A3"].map((color, index) => (
          <Pressable key={index} onPress={() => onNotice("Your creator grid will fill up with your posts.")} style={[styles.profileTile, { backgroundColor: color }]}>
            <Ionicons name={["sparkles", "leaf", "sunny", "flower", "moon", "water"][index] as "sparkles"} size={23} color="rgba(255,255,255,0.85)" />
          </Pressable>
        ))}
      </View>
      <Text style={styles.previewFinePrint}>Insights are sample values until creator analytics are connected.</Text>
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

function MetricCard({ icon, label, value, trend, tone }: { icon: "eye-outline" | "time-outline" | "play-skip-forward-outline" | "cash-outline"; label: string; value: string; trend: string; tone: string }) {
  const tint = tone === colors.cyan ? "rgba(6,182,212,0.12)" : tone === colors.green ? "rgba(52,211,153,0.12)" : tone === colors.amber ? "rgba(251,191,36,0.12)" : "rgba(124,58,237,0.12)";
  return (
    <View style={styles.metricCard}>
      <View style={[styles.metricIcon, { backgroundColor: tint }]}>
        <Ionicons name={icon} size={16} color={tone} />
      </View>
      <Text style={styles.metricLabel}>{label}</Text>
      <Text style={styles.metricValue}>{value}</Text>
      <Text style={[styles.metricTrend, { color: tone }]}>{trend}</Text>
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
  analyticsCaption: { color: colors.textQuiet, fontSize: 9, marginTop: -7 },
  metricGrid: { flexDirection: "row", flexWrap: "wrap", marginHorizontal: -4 },
  metricCard: { width: "50%", marginBottom: 8, padding: 12, borderRadius: 16, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  metricIcon: { width: 30, height: 30, borderRadius: 10, alignItems: "center", justifyContent: "center", marginBottom: 9 },
  metricLabel: { color: colors.textMuted, fontSize: 9 },
  metricValue: { color: colors.text, fontSize: 18, fontWeight: "800", marginTop: 3 },
  metricTrend: { fontSize: 8, fontWeight: "700", marginTop: 4 },
  profileTabs: { flexDirection: "row", justifyContent: "space-around", paddingVertical: 13, marginTop: 12, borderBottomWidth: 1, borderColor: colors.border },
  profileTab: { alignItems: "center", gap: 5 },
  profileTabText: { color: colors.textMuted, fontSize: 8 },
  tileGrid: { flexDirection: "row", flexWrap: "wrap", gap: 4, marginTop: 8 },
  profileTile: { width: "32%", aspectRatio: 1, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  previewFinePrint: { color: colors.textQuiet, fontSize: 8, textAlign: "center", marginTop: 12 }
});
