import { memo } from "react";
import { Image, Linking, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { AtprotoVideoSurface } from "./AtprotoVideoSurface";
import { getSafeAtprotoPlaylistUrl } from "../services/external-feed";
import { colors } from "../theme/tokens";
import type { ReelItem } from "../services/api";

export type AtprotoVideoPlayerVariant = "card" | "reel";

/**
 * Zero-storage in-app player for AT Protocol / Skylight short videos.
 * Lazy-loaded: nothing but the thumbnail is mounted until Play is tapped, and
 * the video surface unmounts as soon as the card scrolls away or stops.
 */
const AtprotoVideoPlayer = memo(function AtprotoVideoPlayer({
  item,
  variant,
  playing,
  paused = false,
  muted = false,
  dataSaver = false,
  onPlay,
  onStop,
  onProgress,
  onFailure
}: {
  item: ReelItem;
  variant: AtprotoVideoPlayerVariant;
  /** Controlled: only the parent-selected item may mount a video surface. */
  playing: boolean;
  /** External overlays (comments, sheets) pause by unmounting the surface. */
  paused?: boolean;
  muted?: boolean;
  dataSaver?: boolean;
  onPlay: () => void;
  onStop?: () => void;
  onProgress?: (fraction: number) => void;
  onFailure?: () => void;
}) {
  const title = item.title ?? item.caption ?? "AT Protocol video";
  const attribution = item.attribution ?? item.externalAttribution ?? `@${item.author.displayName} · via AT Protocol / Bluesky`;
  const thumbnail = item.thumbnailUrl ?? item.video.previewUrl ?? null;
  const playlistUrl = getSafeAtprotoPlaylistUrl(item.playlistUrl ?? item.video.playbackUrl ?? null);
  const isActive = playing && !paused && Boolean(playlistUrl);
  const card = variant === "card";

  const openSource = () => {
    const target = item.originalUrl ?? item.shareUrl;
    if (target) void Linking.openURL(target).catch(() => undefined);
  };

  return (
    <View style={[styles.root, card ? styles.cardRoot : StyleSheet.absoluteFill]}>
      {!isActive || !playlistUrl ? (
        thumbnail && !dataSaver ? (
          <Image source={{ uri: thumbnail }} resizeMode="cover" style={StyleSheet.absoluteFill} />
        ) : (
          <LinearGradient colors={["#1E1B4B", "#0E7490"]} start={{ x: 0.1, y: 1 }} end={{ x: 0.9, y: 0 }} style={StyleSheet.absoluteFill} />
        )
      ) : null}

      {isActive && playlistUrl ? (
        <View style={styles.videoLayer}>
          <AtprotoVideoSurface
            playlistUrl={playlistUrl}
            title={title}
            poster={thumbnail}
            active={!paused}
            muted={muted}
            loop
            onProgress={onProgress}
            onFailure={onFailure}
          />
        </View>
      ) : null}

      {card ? (
        <LinearGradient
          colors={["rgba(4,5,10,0.08)", "rgba(4,5,10,0.58)", "rgba(4,5,10,0.96)"]}
          locations={[0, 0.5, 1]}
          style={[StyleSheet.absoluteFill, styles.scrim]}
          pointerEvents="none"
        />
      ) : null}

      {!isActive ? (
        <Pressable
          onPress={onPlay}
          style={[StyleSheet.absoluteFill, styles.previewLayer, card && styles.previewLayerCard]}
          accessibilityRole="button"
          accessibilityLabel={`Play ${title} in Vyzu`}
        >
          {!card ? (
            <View pointerEvents="none" style={styles.reelCopy}>
              <Text style={styles.reelKicker}>AT PROTOCOL · IN-APP</Text>
              <Text numberOfLines={3} style={styles.reelTitle}>{title}</Text>
            </View>
          ) : null}
          <View pointerEvents="none" style={[styles.playButton, !card && styles.playButtonReel]}>
            <Ionicons name="play" size={card ? 24 : 32} color="#FFFFFF" style={card ? styles.playIconCard : styles.playIconReel} />
          </View>
          {!card ? <Text pointerEvents="none" style={styles.reelHint}>Tap to play in Vyzu · never stored</Text> : null}
        </Pressable>
      ) : null}

      {card ? (
        <>
          <View pointerEvents="none" style={styles.cardBadgeWrap}>
            <View style={styles.badge}>
              <Ionicons name="play-circle-outline" size={11} color="#FDE68A" />
              <Text numberOfLines={1} style={styles.badgeText}>{attribution}</Text>
            </View>
          </View>
          <View pointerEvents="none" style={styles.cardFooter}>
            <Text numberOfLines={2} style={styles.cardTitle}>{title}</Text>
            <Text numberOfLines={1} style={styles.cardMeta}>{item.channel?.name ? `@${item.channel.name}` : "AT Protocol"} · streamed in-app</Text>
          </View>
        </>
      ) : null}

      {isActive && card && onStop ? (
        <Pressable onPress={onStop} style={styles.cardClose} hitSlop={8} accessibilityRole="button" accessibilityLabel="Close video player">
          <Ionicons name="close" size={16} color="#FFFFFF" />
        </Pressable>
      ) : null}

      {isActive && !card && (item.originalUrl ?? item.shareUrl) ? (
        <Pressable onPress={openSource} style={styles.sourceChip} hitSlop={8} accessibilityRole="link" accessibilityLabel="Open original post on Bluesky">
          <Ionicons name="open-outline" size={11} color="#FDE68A" />
          <Text style={styles.sourceChipText}>Original</Text>
        </Pressable>
      ) : null}
    </View>
  );
});

export { AtprotoVideoPlayer };

const styles = StyleSheet.create({
  root: { overflow: "hidden", backgroundColor: "#120B20" },
  cardRoot: { flex: 1, width: "100%", height: "100%" },
  videoLayer: { ...StyleSheet.absoluteFill, zIndex: 1 },
  scrim: { zIndex: 2 },
  previewLayer: { zIndex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 34 },
  previewLayerCard: { zIndex: 3 },
  playButton: { width: 58, height: 58, borderRadius: 29, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(9,9,11,0.62)", borderWidth: 1.5, borderColor: "rgba(255,255,255,0.86)" },
  playButtonReel: { width: 76, height: 76, borderRadius: 38, backgroundColor: "rgba(9,9,11,0.5)", borderColor: "rgba(255,255,255,0.92)" },
  playIconCard: { marginLeft: 3 },
  playIconReel: { marginLeft: 4 },
  reelCopy: { position: "absolute", top: "22%", left: 28, right: 28, alignItems: "center" },
  reelKicker: { color: "rgba(255,255,255,0.82)", letterSpacing: 2, fontSize: 9, fontWeight: "800", marginBottom: 8, textShadowColor: "rgba(0,0,0,0.5)", textShadowRadius: 6 },
  reelTitle: { color: "#FFFFFF", textAlign: "center", fontSize: 23, lineHeight: 28, fontWeight: "800", letterSpacing: -0.8, textShadowColor: "rgba(0,0,0,0.55)", textShadowRadius: 12 },
  reelHint: { position: "absolute", bottom: 136, color: "rgba(255,255,255,0.78)", fontSize: 9.5, fontWeight: "700", letterSpacing: 0.3, textShadowColor: "rgba(0,0,0,0.5)", textShadowRadius: 6 },
  cardBadgeWrap: { position: "absolute", top: 9, left: 9, right: 44, zIndex: 4, alignItems: "flex-start" },
  badge: { maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 3, borderRadius: 7, backgroundColor: "rgba(9,9,11,0.68)", borderWidth: 1, borderColor: "rgba(253,230,138,0.48)" },
  badgeText: { flexShrink: 1, color: "#FDE68A", fontSize: 8.5, fontWeight: "800" },
  cardFooter: { position: "absolute", left: 10, right: 10, bottom: 9, zIndex: 4, gap: 2 },
  cardTitle: { color: "#FFFFFF", fontSize: 12.5, lineHeight: 16, fontWeight: "800", textShadowColor: "rgba(0,0,0,0.55)", textShadowRadius: 8 },
  cardMeta: { color: "rgba(255,255,255,0.72)", fontSize: 8.5, fontWeight: "600" },
  cardClose: { position: "absolute", top: 8, right: 8, zIndex: 5, width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(9,9,11,0.72)", borderWidth: 1, borderColor: "rgba(255,255,255,0.28)" },
  sourceChip: { position: "absolute", top: 14, right: 14, zIndex: 6, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 9, backgroundColor: "rgba(9,9,11,0.68)", borderWidth: 1, borderColor: "rgba(253,230,138,0.4)" },
  sourceChipText: { color: "#FDE68A", fontSize: 9, fontWeight: "800" }
});
