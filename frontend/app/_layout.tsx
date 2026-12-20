import "react-native-reanimated";
import { useEffect } from "react";
import { Platform } from "react-native";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { PreferencesProvider } from "../src/services/preferences";
import { colors } from "../src/theme/tokens";

const WEB_SCROLL_CSS = `
html, body, #root { height: 100%; overflow: hidden; overscroll-behavior: none; }
body { margin: 0; background: ${colors.background}; }
#root ::-webkit-scrollbar { width: 8px; height: 8px; }
#root ::-webkit-scrollbar-track { background: rgba(255,255,255,0.03); border-radius: 99px; }
#root ::-webkit-scrollbar-thumb {
  background: rgba(167,139,250,0.42);
  border-radius: 99px;
  border: 2px solid transparent;
  background-clip: content-box;
}
#root ::-webkit-scrollbar-thumb:hover { background-color: rgba(167,139,250,0.68); }
`;

export default function RootLayout() {
  useEffect(() => {
    if (Platform.OS !== "web") return;
    if (document.getElementById("vyzu-web-scroll-css")) return;
    const style = document.createElement("style");
    style.id = "vyzu-web-scroll-css";
    style.textContent = WEB_SCROLL_CSS;
    document.head.appendChild(style);
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1, minHeight: 0, backgroundColor: colors.background }}>
      <SafeAreaProvider>
        <PreferencesProvider>
          <StatusBar style="light" />
          <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background } }}>
            <Stack.Screen name="index" />
          </Stack>
        </PreferencesProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
