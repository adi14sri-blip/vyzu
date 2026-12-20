import { memo, useMemo } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { GlassSurface } from "../components/Primitives";
import type { BlueskyFeedItem } from "../services/api";
import { colors, radius } from "../theme/tokens";

function initialsFor(name: string): string {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return initials || "B";
}

function relativeTime(createdAt: string): string {
  const timestamp = Date.parse(createdAt);
  if (!Number.isFinite(timestamp)) return "";
  const minutes = Math.max(1, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export const BlueskyPostCard = memo(function BlueskyPostCard({
  item,
  index,
  fontSize,
  canOpenExternal,
  reporting,
  onOpen,
  onReport
}: {
  item: BlueskyFeedItem;
  index: number;
  fontSize: number;
  canOpenExternal: boolean;
  reporting: boolean;
  onOpen: (item: BlueskyFeedItem) => void;
  onReport: (item: BlueskyFeedItem) => void;
}) {
  const time = useMemo(() => relativeTime(item.createdAt), [item.createdAt]);
  const avatarColors = index % 2 === 0
    ? ["#0284C7", "#1D4ED8"] as const
    : ["#7C3AED", "#0891B2"] as const;
  const images = item.images.slice(0, 4);
  const firstAlt = images.find((image) => image.alt)?.alt ?? "";
  const handleLabel = item.author.handle || item.author.username;

  return (
    <View style={styles.cardWrap}>
      <GlassSurface intensity={16} style={styles.postCard}>
        <View style={styles.postHeader}>
          <View style={[styles.avatar, { backgroundColor: avatarColors[0] }]}>
            {item.author.avatarUrl ? (
              <Image
                source={{ uri: item.author.avatarUrl }}
                style={styles.avatarImage}
                accessibilityLabel={`${item.author.displayName} avatar`}
              />
            ) : (
              <Text style={styles.avatarInitials}>{initialsFor(item.author.displayName)}</Text>
            )}
          </View>
          <View style={styles.postAuthor}>
            <Text numberOfLines={1} style={styles.authorName}>{item.author.displayName}</Text>
            <View style={styles.metaRow}>
              <View style={styles.blueskyBadge} accessibilityLabel={`${handleLabel} via Bluesky`}>
                <Ionicons name="cloud-outline" size={10} color={colors.cyan} />
                <Text numberOfLines={1} style={styles.blueskyBadgeText}>@{handleLabel} · via Bluesky</Text>
              </View>
              {time ? <Text style={styles.postMeta}>{time}</Text> : null}
            </View>
          </View>
          <View style={styles.sourceMark} accessibilityLabel="Bluesky post">
            <Ionicons name="planet-outline" size={16} color={colors.cyan} />
          </View>
        </View>

        <Pressable
          onPress={() => onOpen(item)}
          accessibilityRole="link"
          accessibilityLabel={`Open original Bluesky post by ${item.author.displayName}`}
          style={styles.openArea}
        >
          {item.text ? (
            <Text style={[styles.postText, { fontSize, lineHeight: Math.round(fontSize * 1.5) }]}>{item.text}</Text>
          ) : null}
          {images.length > 0 ? (
            <View style={[styles.imageGrid, images.length === 1 && styles.imageGridSingle]}>
              {images.map((image, imageIndex) => (
                <Image
                  key={`${item.id}:image:${imageIndex}`}
                  source={{ uri: image.url }}
                  resizeMode="cover"
                  accessibilityLabel={image.alt || `Bluesky image ${imageIndex + 1}`}
                  style={images.length === 1 ? styles.imageSingle : styles.imageTile}
                />
              ))}
            </View>
          ) : null}
          {firstAlt ? (
            <Text numberOfLines={2} style={styles.altCaption}>Alt: {firstAlt}</Text>
          ) : null}
        </Pressable>

        <View style={styles.engagementRow}>
          <View style={styles.engagementItem}>
            <Ionicons name="heart-outline" size={14} color={colors.textMuted} />
            <Text style={styles.engagementText}>{item.likes.toLocaleString()}</Text>
          </View>
          <View style={styles.engagementItem}>
            <Ionicons name="chatbubble-outline" size={13} color={colors.textMuted} />
            <Text style={styles.engagementText}>{item.replies.toLocaleString()}</Text>
          </View>
          <View style={styles.engagementItem}>
            <Ionicons name="repeat-outline" size={15} color={colors.textMuted} />
            <Text style={styles.engagementText}>{item.reposts.toLocaleString()}</Text>
          </View>
          <Pressable
            onPress={() => onReport(item)}
            disabled={reporting}
            style={styles.reportButton}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel="Report Bluesky post"
          >
            <Ionicons name="flag-outline" size={12} color={colors.textMuted} />
            <Text style={styles.reportText}>{reporting ? "Reporting…" : "Report"}</Text>
          </Pressable>
          <Pressable
            onPress={() => onOpen(item)}
            style={styles.openButton}
            hitSlop={6}
            accessibilityRole="link"
            accessibilityLabel="Open original Bluesky post"
          >
            <Text style={styles.openButtonText}>Open</Text>
            <Ionicons name="open-outline" size={12} color={colors.violetLight} />
          </Pressable>
        </View>
        {!canOpenExternal ? (
          <Text style={styles.safePreviewHint}>Safe preview · verify age to open on Bluesky</Text>
        ) : null}
      </GlassSurface>
    </View>
  );
});

const styles = StyleSheet.create({
  cardWrap: { marginBottom: 11 },
  postCard: { padding: 13, borderRadius: radius.lg },
  postHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  avatar: { width: 42, height: 42, borderRadius: 21, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  avatarImage: { width: 42, height: 42, borderRadius: 21 },
  avatarInitials: { color: "#FFFFFF", fontSize: 13, fontWeight: "800" },
  postAuthor: { flex: 1, minWidth: 0 },
  authorName: { color: colors.text, fontWeight: "700", fontSize: 12 },
  metaRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 4, flexWrap: "wrap" },
  blueskyBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2.5,
    borderRadius: 99,
    backgroundColor: "rgba(6,182,212,0.10)",
    borderWidth: 1,
    borderColor: "rgba(6,182,212,0.24)",
    maxWidth: "100%"
  },
  blueskyBadgeText: { color: colors.cyan, fontSize: 9, fontWeight: "700", letterSpacing: 0.1, flexShrink: 1 },
  postMeta: { color: colors.textQuiet, fontSize: 10 },
  sourceMark: {
    width: 30,
    height: 30,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(6,182,212,0.08)",
    borderWidth: 1,
    borderColor: "rgba(6,182,212,0.16)"
  },
  openArea: { marginTop: 9 },
  postText: { color: colors.text, opacity: 0.92, marginBottom: 10 },
  imageGrid: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  imageGridSingle: { gap: 0 },
  imageSingle: { width: "100%", height: 190, borderRadius: 14, backgroundColor: "#120B20" },
  imageTile: { width: "49%", aspectRatio: 1, borderRadius: 12, backgroundColor: "#120B20" },
  altCaption: { color: colors.textQuiet, fontSize: 9.5, lineHeight: 13, marginTop: 6, fontStyle: "italic" },
  engagementRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderTopWidth: 1,
    borderColor: colors.border,
    marginTop: 11,
    paddingTop: 9
  },
  engagementItem: { flexDirection: "row", alignItems: "center", gap: 4 },
  engagementText: { color: colors.textMuted, fontSize: 10, fontWeight: "600" },
  reportButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginLeft: "auto",
    paddingVertical: 4,
    paddingHorizontal: 7,
    borderRadius: 8,
    backgroundColor: "rgba(255,255,255,0.04)"
  },
  reportText: { color: colors.textMuted, fontSize: 9, fontWeight: "700" },
  openButton: { flexDirection: "row", alignItems: "center", gap: 3, paddingVertical: 4, paddingHorizontal: 4 },
  openButtonText: { color: colors.violetLight, fontSize: 9.5, fontWeight: "700" },
  safePreviewHint: { color: colors.textQuiet, fontSize: 9, marginTop: 7 }
});
