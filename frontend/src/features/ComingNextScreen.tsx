import type { ComponentProps } from "react";
import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import Animated, { FadeIn } from "react-native-reanimated";
import { AppButton, GlassSurface } from "../components/Primitives";
import { colors, radius, spacing } from "../theme/tokens";
import { webVerticalScrollStyle } from "../theme/web-scroll";

type IoniconName = ComponentProps<typeof Ionicons>["name"];

export type MoreSectionName = "Circles" | "Forums" | "Events";

export interface MoreSectionDefinition {
  name: MoreSectionName;
  icon: IoniconName;
  blurb: string;
  title: string;
  tagline: string;
  overline: string;
  accent: [string, string];
  bullets: Array<{ icon: IoniconName; title: string; copy: string }>;
  note: string;
}

/**
 * Single source of truth for secondary sections shown in the "More" drawer.
 * A section stays here until its dedicated screen is complete enough to earn
 * a permanent primary-tab slot.
 */
export const MORE_SECTIONS: MoreSectionDefinition[] = [
  {
    name: "Circles",
    icon: "people-circle-outline",
    blurb: "Invite-only rooms for family, friends and college.",
    title: "Circles",
    tagline: "Your favourite people, in one quiet room.",
    overline: "PRIVATE BY DESIGN",
    accent: ["#3B1B6E", "#0E4F5C"],
    bullets: [
      {
        icon: "lock-closed-outline",
        title: "Invite-only rooms",
        copy: "Family, Friends and College spaces that never appear in public discovery."
      },
      {
        icon: "mic-outline",
        title: "Shared timeline & voice notes",
        copy: "A calm stream of updates and push-to-talk notes, cached inside your encrypted vault."
      },
      {
        icon: "key-outline",
        title: "Keys stay with members",
        copy: "Room keys are wrapped per member and unlocked only on your device."
      }
    ],
    note: "Group previews currently live in Hub. Circles will get its own private home in a later build."
  },
  {
    name: "Forums",
    icon: "reader-outline",
    blurb: "Topic communities, useful links and calm threads.",
    title: "Forums",
    tagline: "Good threads, not hot takes.",
    overline: "TOPIC COMMUNITIES",
    accent: ["#172E63", "#0F5D57"],
    bullets: [
      {
        icon: "pricetags-outline",
        title: "Follow topics, not noise",
        copy: "Topic communities for sharing links or writing original posts without a shouting match."
      },
      {
        icon: "git-network-outline",
        title: "Clean nested replies",
        copy: "Upvote the helpful answer and fold deep threads instead of drowning in replies."
      },
      {
        icon: "shield-checkmark-outline",
        title: "Safe by default",
        copy: "Curated, keyless sources pass the same zero-NSFW filter as the rest of Vyzu."
      }
    ],
    note: "Curated feeds and native posts will meet here, with source attribution on every external thread."
  },
  {
    name: "Events",
    icon: "calendar-outline",
    blurb: "Create, RSVP and share real-world meetups.",
    title: "Events",
    tagline: "Show up for the good stuff.",
    overline: "MEETUPS & MOMENTS",
    accent: ["#4A1D4F", "#7A2E1D"],
    bullets: [
      {
        icon: "checkmark-done-outline",
        title: "Simple RSVPs",
        copy: "Interested, going or not going — change your answer in one tap."
      },
      {
        icon: "notifications-outline",
        title: "Gentle reminders",
        copy: "A nudge a day before and an hour before, only when you ask for it."
      },
      {
        icon: "link-outline",
        title: "Invite links that make sense",
        copy: "Share one clean link with the date, place and host already in the preview."
      }
    ],
    note: "The event models and routes already exist inside Hub. Events is the first section scheduled for a full dedicated build."
  }
];

export function ComingNextScreen({ section, onBack }: { section: MoreSectionDefinition; onBack: () => void }) {
  const { width } = useWindowDimensions();
  const compact = width < 380;
  const maxWidth = width > 800 ? 720 : 620;

  return (
    <ScrollView
      style={[styles.root, webVerticalScrollStyle]}
      contentContainerStyle={[styles.content, { maxWidth, paddingHorizontal: Math.max(12, Math.min(spacing.md, width * 0.05)) }]}
      showsVerticalScrollIndicator
    >
      <Animated.View entering={FadeIn.duration(220)}>
        <GlassSurface intensity={18} style={styles.heroCard}>
          <LinearGradient colors={section.accent} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.heroWash}>
            <View pointerEvents="none" style={styles.heroOrbLarge} />
            <View pointerEvents="none" style={styles.heroOrbSmall} />
            <View style={styles.heroTop}>
              <Text style={styles.overline}>{section.overline}</Text>
              <View style={styles.soonPill}>
                <Ionicons name="hourglass-outline" size={11} color="#FDE68A" />
                <Text style={styles.soonPillText}>Coming next</Text>
              </View>
            </View>
            <View style={[styles.heroIcon, compact && styles.heroIconCompact]}>
              <Ionicons name={section.icon} size={compact ? 26 : 30} color="#FFFFFF" />
            </View>
            <Text style={[styles.title, compact && { fontSize: 28 }]}>{section.title}</Text>
            <Text style={styles.tagline}>{section.tagline}</Text>
          </LinearGradient>
        </GlassSurface>
      </Animated.View>

      <View style={styles.introBlock}>
        <Text style={styles.introTitle}>What this space will hold</Text>
        <Text style={styles.introCopy}>No placeholder buttons. Just the shape of what is next.</Text>
      </View>

      {section.bullets.map((bullet, index) => (
        <Animated.View key={bullet.title} entering={FadeIn.delay(70 + index * 55).duration(220)}>
          <GlassSurface intensity={13} style={styles.bulletCard}>
            <View style={styles.bulletIcon}>
              <Ionicons name={bullet.icon} size={19} color={colors.violetLight} />
            </View>
            <View style={styles.bulletCopy}>
              <Text style={styles.bulletTitle}>{bullet.title}</Text>
              <Text style={styles.bulletText}>{bullet.copy}</Text>
            </View>
          </GlassSurface>
        </Animated.View>
      ))}

      <View style={styles.noteCard}>
        <View style={styles.noteIcon}>
          <Ionicons name="git-branch-outline" size={17} color={colors.cyan} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.noteLabel}>HOW IT CONNECTS</Text>
          <Text style={styles.noteText}>{section.note}</Text>
        </View>
      </View>

      <AppButton
        title="Back to Home"
        variant="outline"
        onPress={onBack}
        icon={<Ionicons name="arrow-back-outline" size={16} color={colors.text} />}
        style={styles.backButton}
      />
      <Text style={styles.footnote}>Sections become live in More one at a time, once each is built in full. The main bar stays at five core tabs.</Text>
      <View style={{ height: 24 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0, backgroundColor: "transparent" },
  content: { alignSelf: "center", width: "100%", paddingTop: 18, gap: 11 },
  heroCard: { overflow: "hidden", borderRadius: radius.lg, borderWidth: 1, borderColor: "rgba(255,255,255,0.10)" },
  heroWash: { minHeight: 218, padding: 17, overflow: "hidden", justifyContent: "flex-end" },
  heroOrbLarge: { position: "absolute", width: 220, height: 220, borderRadius: 110, right: -64, top: -86, backgroundColor: "rgba(255,255,255,0.09)" },
  heroOrbSmall: { position: "absolute", width: 110, height: 110, borderRadius: 55, left: -34, bottom: -42, backgroundColor: "rgba(6,182,212,0.14)" },
  heroTop: { position: "absolute", top: 15, left: 17, right: 15, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  overline: { color: "rgba(255,255,255,0.72)", fontSize: 8, letterSpacing: 1.6, fontWeight: "800", flexShrink: 1 },
  soonPill: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 9, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: "rgba(9,9,11,0.34)", borderWidth: 1, borderColor: "rgba(253,230,138,0.28)" },
  soonPillText: { color: "#FDE68A", fontSize: 8, fontWeight: "800", letterSpacing: 0.3 },
  heroIcon: { width: 54, height: 54, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(9,9,11,0.26)", borderWidth: 1, borderColor: "rgba(255,255,255,0.14)", marginBottom: 12 },
  heroIconCompact: { width: 48, height: 48, borderRadius: 16, marginBottom: 10 },
  title: { color: "#FFFFFF", fontSize: 33, fontWeight: "800", letterSpacing: -1.3, lineHeight: 38 },
  tagline: { color: "rgba(255,255,255,0.78)", fontSize: 12, lineHeight: 18, marginTop: 6, maxWidth: 360 },
  introBlock: { marginTop: 8, paddingHorizontal: 2, gap: 4 },
  introTitle: { color: colors.text, fontSize: 14, fontWeight: "800", letterSpacing: -0.2 },
  introCopy: { color: colors.textMuted, fontSize: 10, lineHeight: 15 },
  bulletCard: { flexDirection: "row", alignItems: "flex-start", gap: 11, padding: 12, borderRadius: radius.md },
  bulletIcon: { width: 38, height: 38, borderRadius: 13, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(124,58,237,0.14)", borderWidth: 1, borderColor: "rgba(167,139,250,0.16)" },
  bulletCopy: { flex: 1, minWidth: 0, paddingTop: 1 },
  bulletTitle: { color: colors.text, fontSize: 11, fontWeight: "800" },
  bulletText: { color: colors.textMuted, fontSize: 10, lineHeight: 15, marginTop: 4 },
  noteCard: { flexDirection: "row", alignItems: "flex-start", gap: 10, padding: 12, borderRadius: radius.md, backgroundColor: "rgba(6,182,212,0.07)", borderWidth: 1, borderColor: "rgba(6,182,212,0.18)", marginTop: 2 },
  noteIcon: { width: 32, height: 32, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(6,182,212,0.11)" },
  noteLabel: { color: colors.cyan, fontSize: 7.5, fontWeight: "800", letterSpacing: 1.2, marginBottom: 4 },
  noteText: { color: colors.textMuted, fontSize: 10, lineHeight: 15 },
  backButton: { marginTop: 6, alignSelf: "flex-start", minWidth: 156 },
  footnote: { color: colors.textQuiet, fontSize: 9, lineHeight: 14, textAlign: "center", paddingHorizontal: 10, marginTop: 1 }
});
