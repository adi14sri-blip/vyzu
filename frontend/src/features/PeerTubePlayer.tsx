import { memo } from "react";
import {
  Image,
  Linking,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { SafeAreaView } from "react-native-safe-area-context";
import { PeerTubeEmbedSurface } from "./PeerTubeEmbedSurface";
import { colors } from "../theme/tokens";
import type { ReelItem } from "../services/api";

export type PeerTubePlayerVariant = "card" | "reel";

const EMBED_QUERY_KEYS = ["title", "warningTitle", "peertubeLink", "api"] as const;
const EMBED_QUERY_VALUES: Record<(typeof EMBED_QUERY_KEYS)[number], string> = {
  title: "0",
  warningTitle: "0",
  peertubeLink: "0",
  api: "1"
};

/**
 * Client-side defense in depth for the backend-validated embedUrl. The backend
 * owns the curated instance allowlist; here we still refuse anything that is
 * not HTTPS, not /videos/embed/<id>, or not the exact safe query shape.
 */
export function getSafePeerTubeEmbedUrl(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    if (!/^\/videos\/embed\/[A-Za-z0-9_-]{1,64}$/.test(url.pathname)) return null;
    const keys = [...url.searchParams.keys()];
    if (keys.length !== EMBED_QUERY_KEYS.length) return null;
    for (const key of EMBED_QUERY_KEYS) {
      if (url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key) !== EMBED_QUERY_VALUES[key]) return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function initialsFor(label: string): string {
  const cleaned = label.replace(/^@/, "").trim();
  return cleaned ? cleaned.slice(0, 1).toUpperCase() : "P";
}

const PeerTubePlayer = memo(function PeerTubePlayer({
  item,
  variant,
  playing,
  paused = false,
  dataSaver = false,
  onPlay,
  onStop
}: {
  item: ReelItem;
  variant: PeerTubePlayerVariant;
  /** Controlled: only the parent-selected item may mount an embed. */
  playing: boolean;
  /** External overlays (comments, live rooms, tuner) pause by unmounting the embed. */
  paused?: boolean;
  /** Data-Saver Media: skip the remote thumbnail; tapping Play still works and loads the embed on demand. */
  dataSaver?: boolean;
  onPlay: () => void;
  onStop?: () => void;
}) {
  const title = item.title ?? item.caption ?? "PeerTube video";
  const attribution = item.attribution ?? `@${item.author.displayName} · via PeerTube`;
  const thumbnail = item.thumbnailUrl ?? item.video.previewUrl ?? null;
  const safeEmbedUrl = getSafePeerTubeEmbedUrl(item.embedUrl);
  const isActive = playing && !paused;
  // Lazy-load: nothing but the thumbnail is mounted until Play is tapped. On
  // web the iframe lives inline; on native the embed opens in an in-app modal.
  const showWebEmbed = isActive && Platform.OS === "web";
  const showNativeModal = isActive && Platform.OS !== "web";
  const card = variant === "card";

  const openSource = () => {
    if (item.watchUrl) void Linking.openURL(item.watchUrl).catch(() => undefined);
  };

  return (
    <View style={[styles.root, card ? styles.cardRoot : StyleSheet.absoluteFill]}>
      {thumbnail && !dataSaver ? (
        <Image source={{ uri: thumbnail }} resizeMode="cover" style={StyleSheet.absoluteFill} />
      ) : (
        <LinearGradient colors={["#312E81", "#0E7490"]} start={{ x: 0.1, y: 1 }} end={{ x: 0.9, y: 0 }} style={StyleSheet.absoluteFill} />
      )}
      {thumbnail && dataSaver && card && !showWebEmbed ? (
        <View pointerEvents="none" style={styles.saverBadge}>
          <Ionicons name="cloud-offline-outline" size={10} color={colors.textMuted} />
          <Text style={styles.saverBadgeText}>Thumbnail paused · Data-Saver</Text>
        </View>
      ) : null}

      {showWebEmbed ? (
        safeEmbedUrl ? (
          <View style={styles.embedLayer}>
            <PeerTubeEmbedSurface embedUrl={safeEmbedUrl} title={title} />
          </View>
        ) : (
          <View style={[styles.embedLayer, styles.embedUnavailable]}>
            <Ionicons name="shield-outline" size={24} color="#FDE68A" />
            <Text style={styles.embedUnavailableText}>This video can’t be embedded safely.</Text>
          </View>
        )
      ) : null}

      {card ? (
        <LinearGradient
          colors={["rgba(4,5,10,0.08)", "rgba(4,5,10,0.58)", "rgba(4,5,10,0.96)"]}
          locations={[0, 0.5, 1]}
          style={[StyleSheet.absoluteFill, styles.scrim]}
          pointerEvents="none"
        />
      ) : null}

      {!showWebEmbed ? (
        <Pressable
          onPress={onPlay}
          style={[StyleSheet.absoluteFill, styles.previewLayer, card && styles.previewLayerCard]}
          accessibilityRole="button"
          accessibilityLabel={`Play ${title} in Vyzu`}
        >
          {!card ? (
            <View pointerEvents="none" style={styles.reelCopy}>
              <Text style={styles.reelKicker}>PEERTUBE · IN-APP</Text>
              <Text numberOfLines={3} style={styles.reelTitle}>{title}</Text>
            </View>
          ) : null}
          <View pointerEvents="none" style={[styles.playButton, !card && styles.playButtonReel]}>
            <Ionicons name="play" size={card ? 24 : 32} color="#FFFFFF" style={card ? styles.playIconCard : styles.playIconReel} />
          </View>
          {!card ? (
            <Text pointerEvents="none" style={styles.reelHint}>Tap to play in Vyzu</Text>
          ) : null}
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
            <Text numberOfLines={1} style={styles.cardMeta}>
              {item.instance}{item.licenseLabel ? ` · ${item.licenseLabel}` : ""}
            </Text>
          </View>
        </>
      ) : null}

      {showWebEmbed && card && onStop ? (
        <Pressable onPress={onStop} style={styles.cardClose} hitSlop={8} accessibilityRole="button" accessibilityLabel="Close video player">
          <Ionicons name="close" size={16} color="#FFFFFF" />
        </Pressable>
      ) : null}

      {showNativeModal ? (
        <Modal
          visible
          animationType="slide"
          presentationStyle="fullScreen"
          statusBarTranslucent
          onRequestClose={() => onStop?.()}
        >
          <SafeAreaView style={styles.modalRoot} edges={["top", "bottom"]}>
            <View style={styles.modalHeader}>
              <View style={styles.modalAvatar}><Text style={styles.modalAvatarText}>{initialsFor(item.channel?.displayName ?? item.author.displayName)}</Text></View>
              <View style={styles.modalHeading}>
                <Text style={styles.modalKicker}>PEERTUBE · IN-APP</Text>
                <Text numberOfLines={1} style={styles.modalTitle}>{title}</Text>
              </View>
              <Pressable onPress={() => onStop?.()} style={styles.modalClose} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close video player">
                <Ionicons name="close" size={21} color="#FFFFFF" />
              </Pressable>
            </View>
            <View style={styles.modalStage}>
              {safeEmbedUrl ? (
                <PeerTubeEmbedSurface embedUrl={safeEmbedUrl} title={title} />
              ) : (
                <View style={styles.embedUnavailable}>
                  <Ionicons name="shield-outline" size={28} color="#FDE68A" />
                  <Text style={styles.embedUnavailableText}>This video can’t be embedded safely in Vyzu.</Text>
                </View>
              )}
            </View>
            <View style={styles.modalFooter}>
              <View style={styles.modalBadge}>
                <Ionicons name="play-circle-outline" size={12} color="#FDE68A" />
                <Text numberOfLines={1} style={styles.badgeText}>{attribution}</Text>
              </View>
              <Text numberOfLines={2} style={styles.modalCaption}>{item.caption}</Text>
              <View style={styles.modalFooterRow}>
                <Text style={styles.modalLicense}>{item.licenseLabel ?? "PeerTube"}</Text>
                {item.watchUrl ? (
                  <Pressable onPress={openSource} style={styles.sourceButton} hitSlop={8} accessibilityRole="link" accessibilityLabel="Open PeerTube source for license attribution">
                    <Ionicons name="open-outline" size={12} color="#FDE68A" />
                    <Text style={styles.sourceButtonText}>Source</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          </SafeAreaView>
        </Modal>
      ) : null}
    </View>
  );
});

export { PeerTubePlayer };

const styles = StyleSheet.create({
  root: { overflow: "hidden", backgroundColor: "#120B20" },
  cardRoot: { flex: 1, width: "100%", height: "100%" },
  embedLayer: { ...StyleSheet.absoluteFill, zIndex: 1 },
  embedUnavailable: { alignItems: "center", justifyContent: "center", gap: 8, paddingHorizontal: 18, backgroundColor: "rgba(9,9,11,0.88)" },
  embedUnavailableText: { color: "#FFFFFF", fontSize: 11, lineHeight: 16, fontWeight: "700", textAlign: "center" },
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
  saverBadge: { position: "absolute", top: 9, left: 9, zIndex: 4, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 3, borderRadius: 7, backgroundColor: "rgba(9,9,11,0.72)", borderWidth: 1, borderColor: colors.border },
  saverBadgeText: { color: colors.textMuted, fontSize: 8, fontWeight: "700" },
  cardClose: { position: "absolute", top: 8, right: 8, zIndex: 5, width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(9,9,11,0.72)", borderWidth: 1, borderColor: "rgba(255,255,255,0.28)" },
  modalRoot: { flex: 1, backgroundColor: "#07070B" },
  modalHeader: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: 10 },
  modalAvatar: { width: 34, height: 34, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: "#7C3AED" },
  modalAvatarText: { color: "#FFFFFF", fontSize: 14, fontWeight: "800" },
  modalHeading: { flex: 1, minWidth: 0 },
  modalKicker: { color: "#FDE68A", fontSize: 8.5, fontWeight: "800", letterSpacing: 1.2 },
  modalTitle: { color: "#FFFFFF", fontSize: 13, fontWeight: "800", marginTop: 2 },
  modalClose: { width: 36, height: 36, borderRadius: 13, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(255,255,255,0.1)", borderWidth: 1, borderColor: "rgba(255,255,255,0.14)" },
  modalStage: { width: "100%", aspectRatio: 16 / 9, backgroundColor: "#000000" },
  modalFooter: { paddingHorizontal: 16, paddingTop: 14, gap: 9 },
  modalBadge: { alignSelf: "flex-start", maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8, backgroundColor: "rgba(9,9,11,0.72)", borderWidth: 1, borderColor: "rgba(253,230,138,0.48)" },
  modalCaption: { color: "rgba(255,255,255,0.84)", fontSize: 12.5, lineHeight: 18, fontWeight: "600" },
  modalFooterRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  modalLicense: { color: "rgba(255,255,255,0.52)", fontSize: 10, fontWeight: "600", flexShrink: 1 },
  sourceButton: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 9, backgroundColor: "rgba(253,230,138,0.1)", borderWidth: 1, borderColor: "rgba(253,230,138,0.24)" },
  sourceButtonText: { color: "#FDE68A", fontSize: 9.5, fontWeight: "800" }
});
