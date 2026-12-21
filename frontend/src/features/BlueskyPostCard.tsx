import { memo, useMemo, useState } from "react";
import { Image, Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { GlassSurface } from "../components/Primitives";
import { TasteReasonChip } from "./FeedControls";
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

export interface BlueskyCardInteraction {
  vyzuLikesCount: number;
  likedByMe: boolean;
  bookmarkedByMe: boolean;
  /** Native Vyzu community comments written on this item. */
  vyzuCommentsCount: number;
}

export const BlueskyPostCard = memo(function BlueskyPostCard({
  item,
  index,
  fontSize,
  reporting,
  interaction,
  busy,
  dataSaver = false,
  reason = null,
  onToggleLike,
  onToggleSave,
  onOpenComments,
  onReport,
  onNotInterested,
  onMuteAuthor,
  onHide
}: {
  item: BlueskyFeedItem;
  index: number;
  fontSize: number;
  reporting: boolean;
  interaction?: BlueskyCardInteraction;
  busy?: boolean;
  /** Data-Saver Media: hold back remote images until the viewer taps to load them. */
  dataSaver?: boolean;
  /** Subtle on-device taste explanation, e.g. "Because you like #tech". */
  reason?: string | null;
  onToggleLike: (item: BlueskyFeedItem) => void;
  onToggleSave: (item: BlueskyFeedItem) => void;
  onOpenComments: (item: BlueskyFeedItem) => void;
  onReport: (item: BlueskyFeedItem) => void;
  onNotInterested?: (item: BlueskyFeedItem) => void;
  onMuteAuthor: (item: BlueskyFeedItem) => void;
  onHide: (item: BlueskyFeedItem) => void;
}) {
  const [mediaRevealed, setMediaRevealed] = useState(false);
  const time = useMemo(() => relativeTime(item.createdAt), [item.createdAt]);
  const avatarColors = index % 2 === 0
    ? ["#0284C7", "#1D4ED8"] as const
    : ["#7C3AED", "#0891B2"] as const;
  const images = item.images.slice(0, 4);
  const firstAlt = images.find((image) => image.alt)?.alt ?? "";
  const handleLabel = item.author.handle || item.author.username;
  const vyzuLikes = interaction?.vyzuLikesCount ?? 0;
  const liked = interaction?.likedByMe ?? false;
  const bookmarked = interaction?.bookmarkedByMe ?? false;
  const totalLikes = item.likes + vyzuLikes;
  const totalComments = item.replies + (interaction?.vyzuCommentsCount ?? 0);
  const holdImages = dataSaver && !mediaRevealed;
  const showAvatar = Boolean(item.author.avatarUrl) && !dataSaver;

  return (
    <View style={styles.cardWrap}>
      <GlassSurface intensity={16} style={styles.postCard}>
        <View style={styles.postHeader}>
          <View style={[styles.avatar, { backgroundColor: avatarColors[0] }]}>
            {showAvatar ? (
              <Image
                source={{ uri: item.author.avatarUrl ?? undefined }}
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
            {reason ? <View style={styles.reasonRow}><TasteReasonChip reason={reason} /></View> : null}
          </View>
          <Pressable
            onPress={() => { void Linking.openURL(item.url); }}
            style={styles.sourceMark}
            hitSlop={6}
            accessibilityRole="link"
            accessibilityLabel="Source: open original Bluesky post"
          >
            <Text style={styles.sourceMarkText}>Source</Text>
          </Pressable>
        </View>

        <Pressable
          onPress={() => onOpenComments(item)}
          accessibilityRole="button"
          accessibilityLabel={`Open comments on this Bluesky post by ${item.author.displayName}`}
          style={styles.openArea}
        >
          {item.text ? (
            <Text style={[styles.postText, { fontSize, lineHeight: Math.round(fontSize * 1.5) }]}>{item.text}</Text>
          ) : null}
          {images.length > 0 && holdImages ? (
            <Pressable
              onPress={() => setMediaRevealed(true)}
              accessibilityRole="button"
              accessibilityLabel={`Data-Saver paused ${images.length === 1 ? "an image" : `${images.length} images`}. Tap to load.`}
              style={[styles.imageSaver, images.length === 1 ? styles.imageSingle : styles.imageTile]}
            >
              <Ionicons name="cloud-offline-outline" size={18} color={colors.textMuted} />
              <Text style={styles.imageSaverText}>Data-Saver · tap to load {images.length === 1 ? "image" : `${images.length} images`}</Text>
            </Pressable>
          ) : images.length > 0 ? (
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
          <Pressable
            onPress={() => onToggleLike(item)}
            disabled={busy}
            style={styles.engagementButton}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={`${liked ? "Unlike" : "Like"} this post. ${totalLikes} likes, ${vyzuLikes} on Vyzu`}
          >
            <Ionicons name={liked ? "heart" : "heart-outline"} size={15} color={liked ? colors.rose : colors.textMuted} />
            <Text style={[styles.engagementText, liked && { color: colors.rose }]}>{totalLikes.toLocaleString()}</Text>
          </Pressable>
          <Pressable
            onPress={() => onOpenComments(item)}
            style={styles.engagementButton}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={`Comments. ${totalComments} total`}
          >
            <Ionicons name="chatbubble-outline" size={13} color={colors.textMuted} />
            <Text style={styles.engagementText}>{totalComments.toLocaleString()}</Text>
          </Pressable>
          <View style={styles.engagementItem}>
            <Ionicons name="repeat-outline" size={15} color={colors.textMuted} />
            <Text style={styles.engagementText}>{item.reposts.toLocaleString()}</Text>
          </View>
          <Pressable
            onPress={() => onToggleSave(item)}
            disabled={busy}
            style={styles.engagementButton}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={bookmarked ? "Remove bookmark" : "Bookmark this post"}
          >
            <Ionicons name={bookmarked ? "bookmark" : "bookmark-outline"} size={14} color={bookmarked ? colors.violetLight : colors.textMuted} />
          </Pressable>
        </View>
        <View style={styles.hygieneRow}>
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
          {onNotInterested ? (
            <Pressable
              onPress={() => onNotInterested(item)}
              style={styles.hygieneButton}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Not interested — show fewer posts like this"
            >
              <Ionicons name="remove-circle-outline" size={12} color={colors.textMuted} />
              <Text style={styles.reportText}>Not interested</Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => onMuteAuthor(item)}
            style={styles.hygieneButton}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={`Mute author @${handleLabel}`}
          >
            <Ionicons name="volume-mute-outline" size={12} color={colors.textMuted} />
            <Text style={styles.reportText}>Mute author</Text>
          </Pressable>
          <Pressable
            onPress={() => onHide(item)}
            style={styles.hygieneButton}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel="Hide this Bluesky post"
          >
            <Ionicons name="eye-off-outline" size={12} color={colors.textMuted} />
            <Text style={styles.reportText}>Hide</Text>
          </Pressable>
        </View>
        {vyzuLikes > 0 ? (
          <Text style={styles.vyzuNote}>
            {vyzuLikes} {vyzuLikes === 1 ? "like" : "likes"} from Vyzu · {item.likes.toLocaleString()} on Bluesky
          </Text>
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
  reasonRow: { marginTop: 5 },
  sourceMark: {
    paddingHorizontal: 7,
    paddingVertical: 5,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(6,182,212,0.06)",
    borderWidth: 1,
    borderColor: "rgba(6,182,212,0.14)"
  },
  sourceMarkText: { color: colors.textQuiet, fontSize: 8, fontWeight: "700", letterSpacing: 0.2 },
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
    gap: 13,
    borderTopWidth: 1,
    borderColor: colors.border,
    marginTop: 11,
    paddingTop: 9
  },
  engagementItem: { flexDirection: "row", alignItems: "center", gap: 4 },
  engagementButton: { flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 2 },
  engagementText: { color: colors.textMuted, fontSize: 10, fontWeight: "600" },
  hygieneRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 8
  },
  hygieneButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 7,
    borderRadius: 8,
    backgroundColor: "rgba(255,255,255,0.04)"
  },
  reportButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 7,
    borderRadius: 8,
    backgroundColor: "rgba(255,255,255,0.04)"
  },
  imageSaver: {
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: "rgba(18,11,32,0.9)",
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 12
  },
  imageSaverText: { color: colors.textMuted, fontSize: 9.5, fontWeight: "700", textAlign: "center" },
  reportText: { color: colors.textMuted, fontSize: 9, fontWeight: "700" },
  vyzuNote: { color: colors.textQuiet, fontSize: 8.5, marginTop: 6 }
});
