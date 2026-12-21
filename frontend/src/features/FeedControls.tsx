import { memo } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { FeedMode } from "../services/preferences";
import { MOOD_LABELS, MOOD_TOPICS, moodIcon, type MoodTopic } from "../services/taste-engine";
import { colors } from "../theme/tokens";

/**
 * Small, fixed-height controls shared by Home and Reels:
 *  - "For You" vs "Latest": Latest bypasses taste re-ranking completely.
 *  - Mood/Topic filter bar: instant client-side filtering with zero layout jump.
 *  - "Because you like #topic" chip shown only on taste-matched cards.
 */

export const FeedModeToggle = memo(function FeedModeToggle({
  mode,
  onChange
}: {
  mode: FeedMode;
  onChange: (mode: FeedMode) => void;
}) {
  const options: Array<{ id: FeedMode; label: string; icon: "sparkles-outline" | "time-outline" }> = [
    { id: "forYou", label: "For You", icon: "sparkles-outline" },
    { id: "latest", label: "Latest", icon: "time-outline" }
  ];
  return (
    <View style={styles.modeTrack} accessibilityRole="tablist" accessibilityLabel="Feed ranking">
      {options.map((option) => {
        const active = mode === option.id;
        return (
          <Pressable
            key={option.id}
            onPress={() => onChange(option.id)}
            style={[styles.modeOption, active && styles.modeOptionActive]}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={option.id === "forYou" ? "For You — re-ranked on this device" : "Latest — original order, no taste re-ranking"}
          >
            <Ionicons name={option.icon} size={11} color={active ? colors.violetLight : colors.textQuiet} />
            <Text style={[styles.modeText, active && styles.modeTextActive]}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
});

export const MoodFilterBar = memo(function MoodFilterBar({
  value,
  onChange,
  dark = false
}: {
  value: MoodTopic;
  onChange: (mood: MoodTopic) => void;
  /** Reels sits on video, so chips use a translucent dark treatment. */
  dark?: boolean;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.moodScroll}
      contentContainerStyle={styles.moodRow}
      accessibilityLabel="Mood and topic filters"
    >
      {MOOD_TOPICS.map((mood) => {
        const active = value === mood;
        return (
          <Pressable
            key={mood}
            onPress={() => onChange(mood)}
            style={[
              styles.moodChip,
              dark && styles.moodChipDark,
              active && (dark ? styles.moodChipActiveDark : styles.moodChipActive)
            ]}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={`${MOOD_LABELS[mood]} mood filter`}
          >
            <Ionicons
              name={moodIcon(mood) as keyof typeof Ionicons.glyphMap}
              size={11}
              color={active ? (dark ? "#FFFFFF" : colors.violetLight) : dark ? "rgba(255,255,255,0.7)" : colors.textMuted}
            />
            <Text style={[styles.moodText, dark && styles.moodTextDark, active && (dark ? styles.moodTextActiveDark : styles.moodTextActive)]}>
              {MOOD_LABELS[mood]}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
});

export const TasteReasonChip = memo(function TasteReasonChip({
  reason,
  dark = false
}: {
  reason: string | null | undefined;
  dark?: boolean;
}) {
  if (!reason) return null;
  return (
    <View style={[styles.reasonChip, dark && styles.reasonChipDark]} pointerEvents="none">
      <Ionicons name="sparkles" size={9} color={dark ? "#DDD6FE" : colors.violetLight} />
      <Text numberOfLines={1} style={[styles.reasonText, dark && { color: "#DDD6FE" }]}>{reason}</Text>
    </View>
  );
});

const styles = StyleSheet.create({
  modeTrack: {
    flexDirection: "row",
    alignItems: "center",
    height: 34,
    padding: 3,
    borderRadius: 99,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border
  },
  modeOption: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    height: 26,
    paddingHorizontal: 10,
    borderRadius: 99
  },
  modeOptionActive: { backgroundColor: "rgba(124,58,237,0.2)", borderWidth: 1, borderColor: "rgba(167,139,250,0.42)" },
  modeText: { color: colors.textQuiet, fontSize: 9.5, fontWeight: "800" },
  modeTextActive: { color: colors.text },
  moodScroll: { flexGrow: 0, height: 36 },
  moodRow: { alignItems: "center", gap: 6, paddingRight: 8 },
  moodChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 29,
    paddingHorizontal: 10,
    borderRadius: 99,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border
  },
  moodChipActive: { backgroundColor: "rgba(124,58,237,0.18)", borderColor: "rgba(167,139,250,0.45)" },
  moodChipDark: { backgroundColor: "rgba(9,9,11,0.46)", borderColor: "rgba(255,255,255,0.16)" },
  moodChipActiveDark: { backgroundColor: "rgba(124,58,237,0.82)", borderColor: "rgba(255,255,255,0.42)" },
  moodText: { color: colors.textMuted, fontSize: 9.5, fontWeight: "700" },
  moodTextActive: { color: colors.text },
  moodTextDark: { color: "rgba(255,255,255,0.72)" },
  moodTextActiveDark: { color: "#FFFFFF" },
  reasonChip: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 4,
    maxWidth: "100%",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 99,
    backgroundColor: "rgba(124,58,237,0.12)",
    borderWidth: 1,
    borderColor: "rgba(167,139,250,0.26)"
  },
  reasonChipDark: { backgroundColor: "rgba(9,9,11,0.5)", borderColor: "rgba(221,214,254,0.34)" },
  reasonText: { flexShrink: 1, color: colors.violetLight, fontSize: 8.5, fontWeight: "700" }
});
