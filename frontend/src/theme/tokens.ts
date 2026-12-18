import { Platform } from "react-native";

export type ThemeName = "obsidian" | "slate" | "light";

export interface ThemePalette {
  background: string;
  surface: string;
  surfaceElevated: string;
  surfaceGlass: string;
  border: string;
  borderStrong: string;
  text: string;
  textMuted: string;
  textQuiet: string;
  violet: string;
  violetLight: string;
  cyan: string;
  green: string;
  rose: string;
  amber: string;
}

export const palettes: Record<ThemeName, ThemePalette> = {
  obsidian: {
    background: "#09090B",
    surface: "#111116",
    surfaceElevated: "#19191F",
    surfaceGlass: "rgba(25, 25, 31, 0.86)",
    border: "rgba(255,255,255,0.08)",
    borderStrong: "rgba(255,255,255,0.14)",
    text: "#FAFAFC",
    textMuted: "#A1A1AA",
    textQuiet: "#71717A",
    violet: "#7C3AED",
    violetLight: "#A78BFA",
    cyan: "#06B6D4",
    green: "#34D399",
    rose: "#FB7185",
    amber: "#FBBF24"
  },
  slate: {
    background: "#0F141B",
    surface: "#161D27",
    surfaceElevated: "#1E2734",
    surfaceGlass: "rgba(22, 29, 39, 0.86)",
    border: "rgba(255,255,255,0.09)",
    borderStrong: "rgba(255,255,255,0.16)",
    text: "#F1F5F9",
    textMuted: "#A8B3C4",
    textQuiet: "#748196",
    violet: "#8B7CF6",
    violetLight: "#B4A9FF",
    cyan: "#22D3EE",
    green: "#34D399",
    rose: "#FB7185",
    amber: "#FBBF24"
  },
  light: {
    background: "#F6F5F2",
    surface: "#FFFFFF",
    surfaceElevated: "#EFEDE8",
    surfaceGlass: "rgba(255, 255, 255, 0.88)",
    border: "rgba(24,24,35,0.10)",
    borderStrong: "rgba(24,24,35,0.18)",
    text: "#1B1B22",
    textMuted: "#55556A",
    textQuiet: "#85859A",
    violet: "#6D4AE0",
    violetLight: "#5B3FD6",
    cyan: "#0891B2",
    green: "#059669",
    rose: "#E11D48",
    amber: "#D97706"
  }
};

export const themeMeta: Array<{ id: ThemeName; label: string; hint: string; swatch: [string, string, string] }> = [
  { id: "obsidian", label: "Obsidian Dark", hint: "The signature Vyzu night sky", swatch: ["#09090B", "#7C3AED", "#06B6D4"] },
  { id: "slate", label: "Soft Slate", hint: "Low-glare blue-grey evenings", swatch: ["#0F141B", "#8B7CF6", "#22D3EE"] },
  { id: "light", label: "Calm Light", hint: "Warm paper for bright rooms", swatch: ["#F6F5F2", "#6D4AE0", "#0891B2"] }
];

const CSS_VAR_NAMES: Record<keyof ThemePalette, string> = {
  background: "background",
  surface: "surface",
  surfaceElevated: "surface-elevated",
  surfaceGlass: "surface-glass",
  border: "border",
  borderStrong: "border-strong",
  text: "text",
  textMuted: "text-muted",
  textQuiet: "text-quiet",
  violet: "violet",
  violetLight: "violet-light",
  cyan: "cyan",
  green: "green",
  rose: "rose",
  amber: "amber"
};

const isWeb = Platform.OS === "web";

function token(key: keyof ThemePalette): string {
  // On web every token is a CSS variable so themes switch live without re-creating stylesheets.
  return isWeb ? `var(--vyzu-${CSS_VAR_NAMES[key]})` : palettes.obsidian[key];
}

export const colors: ThemePalette = {
  background: token("background"),
  surface: token("surface"),
  surfaceElevated: token("surfaceElevated"),
  surfaceGlass: token("surfaceGlass"),
  border: token("border"),
  borderStrong: token("borderStrong"),
  text: token("text"),
  textMuted: token("textMuted"),
  textQuiet: token("textQuiet"),
  violet: token("violet"),
  violetLight: token("violetLight"),
  cyan: token("cyan"),
  green: token("green"),
  rose: token("rose"),
  amber: token("amber")
};

/** Sets the CSS variables used by `colors` and keeps native/web backgrounds in sync. */
export function applyThemeToWeb(theme: ThemeName) {
  if (!isWeb || typeof document === "undefined") return;
  const palette = palettes[theme] ?? palettes.obsidian;
  const root = document.documentElement;
  (Object.keys(CSS_VAR_NAMES) as Array<keyof ThemePalette>).forEach((key) => {
    root.style.setProperty(`--vyzu-${CSS_VAR_NAMES[key]}`, palette[key]);
  });
  root.style.colorScheme = theme === "light" ? "light" : "dark";
  document.body.style.backgroundColor = palette.background;
  document.body.style.color = palette.text;
}

/** Explicit rgba helper so translucent tints never concatenate onto CSS variables. */
export function rgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  const value = Number.parseInt(full.slice(0, 6), 16);
  if (Number.isNaN(value)) return hex;
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

export const spacing = {
  xs: 6,
  sm: 10,
  md: 16,
  lg: 22,
  xl: 30,
  xxl: 42
} as const;

export const radius = {
  sm: 12,
  md: 18,
  lg: 26,
  pill: 999
} as const;
