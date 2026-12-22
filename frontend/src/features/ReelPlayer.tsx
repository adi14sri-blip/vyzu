import { useEffect, useState } from "react";
import { ActivityIndicator, Image, StyleSheet, Text, View } from "react-native";
import { useEventListener } from "expo";
import { LinearGradient } from "expo-linear-gradient";
import { VideoView, useVideoPlayer } from "expo-video";
import { absoluteApiUrl, fetchMediaPlayback, type ReelItem } from "../services/api";

const FALLBACK_GRADIENTS: ReadonlyArray<readonly [string, string]> = [
  ["#35105B", "#9D174D"],
  ["#7C2D12", "#B45309"],
  ["#064E3B", "#0E7490"],
  ["#1E1B4B", "#4C1D95"],
  ["#3F1D2E", "#0F766E"]
];

function gradientFor(id: string): readonly [string, string] {
  let hash = 0;
  for (let position = 0; position < id.length; position += 1) {
    hash = (hash * 31 + id.charCodeAt(position)) >>> 0;
  }
  return FALLBACK_GRADIENTS[hash % FALLBACK_GRADIENTS.length]!;
}

export function ReelPlayer({
  reel,
  active,
  paused,
  speed,
  muted,
  onProgress
}: {
  reel: ReelItem;
  active: boolean;
  paused: boolean;
  speed: number;
  muted: boolean;
  onProgress: (fraction: number) => void;
}) {
  const [uri, setUri] = useState<string | null>(() =>
    reel.source === "atproto_video"
      ? reel.playlistUrl ?? reel.video.playbackUrl ?? null
      : reel.source === "pixelfed" && reel.video.playbackUrl
        ? absoluteApiUrl(reel.video.playbackUrl)
        : null
  );
  const [resolving, setResolving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    if (reel.source === "peertube") {
      setUri(null);
      setResolving(false);
      return () => { cancelled = true; };
    }
    if (reel.source === "atproto_video") {
      // Direct AT Protocol HLS/MP4 playlist URL (already validated by the backend).
      setUri(reel.playlistUrl ?? reel.video.playbackUrl ?? null);
      setResolving(false);
      return () => { cancelled = true; };
    }
    if (reel.source === "pixelfed" && reel.video.playbackUrl) {
      setUri(absoluteApiUrl(reel.video.playbackUrl));
      return () => { cancelled = true; };
    }
    if (!reel.video.assetId) {
      setUri(null);
      setFailed(true);
      return () => { cancelled = true; };
    }
    setUri(null);
    setResolving(true);
    void fetchMediaPlayback(reel.video.assetId)
      .then(({ url }) => {
        if (!cancelled) setUri(absoluteApiUrl(url));
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setResolving(false);
      });
    return () => { cancelled = true; };
  }, [reel.id, reel.source, reel.playlistUrl, reel.video.assetId, reel.video.playbackUrl]);

  const thumbnail = reel.thumbnailUrl ?? reel.video.previewUrl ?? null;
  if (reel.source === "peertube") {
    return (
      <View style={StyleSheet.absoluteFill}>
        {thumbnail ? (
          <Image source={{ uri: thumbnail }} resizeMode="cover" style={StyleSheet.absoluteFill} />
        ) : (
          <LinearGradient colors={[...gradientFor(reel.id)]} start={{ x: 0.1, y: 1 }} end={{ x: 0.9, y: 0 }} style={StyleSheet.absoluteFill} />
        )}
        <View style={styles.peerTubePreview} pointerEvents="none">
          <Text style={styles.peerTubeKicker}>PEERTUBE PREVIEW</Text>
          <Text numberOfLines={3} style={styles.peerTubeTitle}>{(reel.title ?? reel.caption) || "PeerTube video"}</Text>
        </View>
      </View>
    );
  }

  if (!uri || failed) {
    return (
      <View style={StyleSheet.absoluteFill}>
        <LinearGradient colors={[...gradientFor(reel.id)]} start={{ x: 0.1, y: 1 }} end={{ x: 0.9, y: 0 }} style={StyleSheet.absoluteFill} />
        <View style={styles.fallback}>
          {resolving ? <ActivityIndicator color="#FFFFFF" /> : null}
          <Text style={styles.fallbackKicker}>REEL PREVIEW</Text>
          <Text numberOfLines={3} style={styles.fallbackTitle}>{reel.caption || "A moment in motion"}</Text>
          {!resolving && failed ? <Text style={styles.fallbackHint}>Video is unavailable right now.</Text> : null}
        </View>
      </View>
    );
  }

  return (
    <PlayerView
      uri={uri}
      active={active}
      paused={paused}
      speed={speed}
      muted={muted}
      onProgress={onProgress}
      onFailure={() => setFailed(true)}
    />
  );
}

function PlayerView({
  uri,
  active,
  paused,
  speed,
  muted,
  onProgress,
  onFailure
}: {
  uri: string;
  active: boolean;
  paused: boolean;
  speed: number;
  muted: boolean;
  onProgress: (fraction: number) => void;
  onFailure: () => void;
}) {
  const player = useVideoPlayer(uri, (instance) => {
    instance.loop = true;
    instance.muted = muted;
    instance.timeUpdateEventInterval = 0.25;
    instance.play();
  });

  useEffect(() => {
    try {
      if (active && !paused) player.play();
      else player.pause();
    } catch {
      // Ignore playback races while the source is still loading.
    }
  }, [active, paused, player]);

  useEffect(() => {
    player.playbackRate = speed;
  }, [player, speed]);

  useEffect(() => {
    player.muted = muted;
  }, [muted, player]);

  useEventListener(player, "timeUpdate", ({ currentTime }) => {
    const duration = player.duration;
    if (duration > 0) onProgress(Math.min(1, Math.max(0, currentTime / duration)));
  });

  useEventListener(player, "statusChange", ({ status }) => {
    if (status === "error") onFailure();
  });

  return (
    <VideoView
      player={player}
      style={StyleSheet.absoluteFill}
      contentFit="cover"
      nativeControls={false}
      allowsPictureInPicture={false}
    />
  );
}

const styles = StyleSheet.create({
  fallback: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 34 },
  fallbackKicker: { color: "rgba(255,255,255,0.72)", letterSpacing: 2, fontSize: 9, fontWeight: "800", marginBottom: 12 },
  fallbackTitle: { color: "#FFFFFF", textAlign: "center", fontSize: 26, lineHeight: 31, fontWeight: "800", letterSpacing: -1 },
  fallbackHint: { color: "rgba(255,255,255,0.65)", fontSize: 10, marginTop: 14 },
  peerTubePreview: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center", paddingHorizontal: 34 },
  peerTubeKicker: { color: "rgba(255,255,255,0.82)", letterSpacing: 2, fontSize: 9, fontWeight: "800", marginBottom: 10, textShadowColor: "rgba(0,0,0,0.5)", textShadowRadius: 6 },
  peerTubeTitle: { color: "#FFFFFF", textAlign: "center", fontSize: 24, lineHeight: 29, fontWeight: "800", letterSpacing: -0.8, textShadowColor: "rgba(0,0,0,0.55)", textShadowRadius: 12 }
});
