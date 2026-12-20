import { Platform, type ViewStyle } from "react-native";

/**
 * Safari needs a real, constrained scroll container (and every flex ancestor
 * above it needs minHeight: 0) to calculate scroll height correctly. These
 * helpers keep the web-only CSS out of the native styles.
 */
export const webShellStyle = Platform.OS === "web"
  ? ({
      height: "100dvh",
      maxHeight: "100dvh",
      overflow: "hidden",
      overscrollBehavior: "none"
    } as unknown as ViewStyle)
  : null;

export const webVerticalScrollStyle = Platform.OS === "web"
  ? ({
      overflowY: "auto",
      overflowX: "hidden",
      WebkitOverflowScrolling: "touch",
      overscrollBehavior: "contain",
      touchAction: "pan-y",
      scrollbarWidth: "thin",
      scrollbarColor: "rgba(167,139,250,0.45) rgba(255,255,255,0.03)"
    } as unknown as ViewStyle)
  : null;

export const webStickyStyle = Platform.OS === "web"
  ? ({
      position: "sticky",
      top: 0,
      zIndex: 1
    } as unknown as ViewStyle)
  : null;

export const webSnapContainerStyle = Platform.OS === "web"
  ? ({
      // Proximity keeps momentum natural: Safari only nudges when the scroll
      // settles near a slide instead of snapping aggressively after every tick.
      scrollSnapType: "y proximity",
      overscrollBehavior: "contain",
      touchAction: "pan-y"
    } as unknown as ViewStyle)
  : null;

export const webSnapSlideStyle = Platform.OS === "web"
  ? ({
      scrollSnapAlign: "start",
      scrollSnapStop: "normal"
    } as unknown as ViewStyle)
  : null;
