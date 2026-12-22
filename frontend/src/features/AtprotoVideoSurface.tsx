import { createElement, useEffect, useRef } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

export interface AtprotoVideoSurfaceProps {
  playlistUrl: string;
  title: string;
  poster?: string | null;
  active: boolean;
  muted?: boolean;
  loop?: boolean;
  onProgress?: (fraction: number) => void;
  onFailure?: () => void;
  style?: StyleProp<ViewStyle>;
}

interface VideoElementLike {
  muted: boolean;
  paused: boolean;
  duration: number;
  currentTime: number;
  play: () => Promise<void> | void;
  pause: () => void;
}

/**
 * Web video surface for AT Protocol / Skylight HLS or MP4 playlists. The
 * stream is played directly by the browser; nothing is proxied or stored by
 * Vyzu. Kept in a non-native file so the web bundle never imports WebView;
 * Metro picks AtprotoVideoSurface.native.tsx for iOS/Android.
 */
export function AtprotoVideoSurface({
  playlistUrl,
  title,
  poster,
  active,
  muted = false,
  loop = true,
  onProgress,
  onFailure,
  style
}: AtprotoVideoSurfaceProps) {
  const videoRef = useRef<VideoElementLike | null>(null);

  useEffect(() => {
    const node = videoRef.current;
    if (!node) return;
    try {
      node.muted = muted;
      if (active) {
        const result = node.play();
        if (result && typeof (result as Promise<void>).catch === "function") {
          (result as Promise<void>).catch(() => undefined);
        }
      } else {
        node.pause();
      }
    } catch {
      // Autoplay / play() races are harmless; the user can tap Play again.
    }
  }, [active, muted]);

  return (
    <View style={[styles.root, style]}>
      {createElement("video", {
        ref: (node: VideoElementLike | null) => {
          videoRef.current = node;
        },
        src: playlistUrl,
        poster: poster ?? undefined,
        title: title || "AT Protocol video",
        playsInline: true,
        muted,
        loop,
        controls: false,
        preload: active ? "auto" : "metadata",
        crossOrigin: "anonymous",
        referrerPolicy: "no-referrer",
        onError: () => onFailure?.(),
        onTimeUpdate: (event: { currentTarget: VideoElementLike }) => {
          const node = event.currentTarget;
          if (onProgress && node.duration > 0) {
            onProgress(Math.min(1, Math.max(0, node.currentTime / node.duration)));
          }
        },
        style: {
          position: "absolute",
          top: 0,
          left: 0,
          width: "100%",
          height: "100%",
          border: 0,
          background: "#000000",
          objectFit: "cover"
        }
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, overflow: "hidden", backgroundColor: "#000000" }
});
