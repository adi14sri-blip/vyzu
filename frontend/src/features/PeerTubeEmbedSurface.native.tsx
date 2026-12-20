import { ActivityIndicator, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { WebView } from "react-native-webview";

export interface PeerTubeEmbedSurfaceProps {
  embedUrl: string;
  title: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * Native WebView surface. Only the embed origin may load inside the player;
 * navigation away is blocked and the modal footer offers the attribution link.
 */
export function PeerTubeEmbedSurface({ embedUrl, title, style }: PeerTubeEmbedSurfaceProps) {
  const embedOrigin = embedUrl.match(/^https:\/\/[^/]+/)?.[0] ?? "";
  return (
    <View style={[styles.root, style]}>
      <WebView
        source={{ uri: embedUrl }}
        style={styles.webview}
        originWhitelist={[`${embedOrigin}/*`, `${embedOrigin}`]}
        onShouldStartLoadWithRequest={(request) => Boolean(embedOrigin) && (request.url.startsWith(`${embedOrigin}/`) || request.url === embedOrigin)}
        allowsInlineMediaPlayback
        allowsFullscreenVideo
        mediaPlaybackRequiresUserAction={false}
        javaScriptEnabled
        domStorageEnabled
        accessibilityLabel={title || "PeerTube video"}
        startInLoadingState
        renderLoading={() => (
          <View style={styles.loading}>
            <ActivityIndicator color="#FFFFFF" />
          </View>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, overflow: "hidden", backgroundColor: "#000000" },
  webview: { flex: 1, backgroundColor: "#000000" },
  loading: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center", backgroundColor: "#000000" }
});
