import { createElement } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

export interface PeerTubeEmbedSurfaceProps {
  embedUrl: string;
  title: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * Web iframe surface. Kept in a non-native file so the web bundle never pulls
 * in react-native-webview; Metro picks PeerTubeEmbedSurface.native.tsx for
 * iOS/Android builds.
 */
export function PeerTubeEmbedSurface({ embedUrl, title, style }: PeerTubeEmbedSurfaceProps) {
  return (
    <View style={[styles.root, style]}>
      {createElement("iframe", {
        src: embedUrl,
        title: title || "PeerTube video",
        allow: "autoplay; fullscreen; picture-in-picture",
        allowFullScreen: true,
        referrerPolicy: "no-referrer",
        sandbox: "allow-scripts allow-same-origin allow-presentation",
        style: {
          position: "absolute",
          top: 0,
          left: 0,
          width: "100%",
          height: "100%",
          border: 0,
          backgroundColor: "#000000"
        }
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, overflow: "hidden", backgroundColor: "#000000" }
});
