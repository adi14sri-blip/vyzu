import { useMemo } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { WebView } from "react-native-webview";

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

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "\"": return "&quot;";
      default: return "&#39;";
    }
  });
}

/**
 * Native WebView surface for AT Protocol / Skylight HLS/MP4 playlists. Only
 * the vetted playlist URL and poster are embedded; navigation away is blocked.
 * Zero storage: the video streams directly from Bluesky's public CDN.
 */
export function AtprotoVideoSurface({
  playlistUrl,
  title,
  poster,
  active,
  muted = false,
  loop = true,
  style
}: AtprotoVideoSurfaceProps) {
  const html = useMemo(() => {
    const posterAttr = poster ? ` poster="${escapeHtml(poster)}"` : "";
    return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><style>html,body{margin:0;height:100%;background:#000;overflow:hidden}video{width:100%;height:100%;object-fit:cover;background:#000}</style></head><body><video id="v" src="${escapeHtml(playlistUrl)}"${posterAttr} playsinline ${muted ? "muted" : ""} ${loop ? "loop" : ""} ${active ? "autoplay" : ""} preload="${active ? "auto" : "metadata"}" controls="false"></video><script>(function(){var v=document.getElementById('v');v.muted=${muted ? "true" : "false"};v.loop=${loop ? "true" : "false"};function sync(){try{if(${active ? "true" : "false"}){var p=v.play();if(p&&p.catch)p.catch(function(){});}else{v.pause();}}catch(e){}}sync();v.addEventListener('error',function(){try{window.ReactNativeWebView.postMessage(JSON.stringify({type:'error'}));}catch(e){}});v.addEventListener('timeupdate',function(){try{if(v.duration>0){window.ReactNativeWebView.postMessage(JSON.stringify({type:'progress',fraction:v.currentTime/v.duration}));}}catch(e){}});})();</script></body></html>`;
  }, [playlistUrl, poster, muted, loop, active]);

  return (
    <View style={[styles.root, style]}>
      <WebView
        source={{ html, baseUrl: "https://video.bsky.app" }}
        style={styles.webview}
        originWhitelist={["about:blank", "https://video.bsky.app", "https://cdn.bsky.app"]}
        onShouldStartLoadWithRequest={(request) => request.url.startsWith("about:blank") || request.url.startsWith("https://video.bsky.app/") || request.url.startsWith("https://cdn.bsky.app/")}
        allowsInlineMediaPlayback
        allowsFullscreenVideo
        mediaPlaybackRequiresUserAction={false}
        javaScriptEnabled
        domStorageEnabled={false}
        accessibilityLabel={title || "AT Protocol video"}
        scrollEnabled={false}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, overflow: "hidden", backgroundColor: "#000000" },
  webview: { flex: 1, backgroundColor: "#000000" }
});
