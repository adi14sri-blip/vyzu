import AsyncStorage from "@react-native-async-storage/async-storage";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { applyThemeToWeb, palettes, type ThemeName } from "../theme/tokens";
import "./vault-native";
import { readPreferences, subscribeVault, vaultCryptoAvailable, writePreferences } from "./local-vault";

export type Density = "compact" | "cozy" | "airy";
export type SendMode = "send" | "silent" | "schedule";
export type HiddenTab = "reels" | "notes" | "hub" | "ai";

export interface Preferences {
  theme: ThemeName;
  density: Density;
  fontSize: number;
  hiddenTabs: Record<HiddenTab, boolean>;
  sendMode: SendMode;
  reelsDailyLimit: number;
  reelsAutoScroll: boolean;
  sharePhone: boolean;
  aiEnabled: boolean;
  localModelUrl: string;
  /** Anonymous daily counter for the user-configurable Reels limit. */
  reelDayKey: string;
  reelDayIds: string[];
  reelDayCount: number;
  /** Defers heavy images/embeds until tapped; also pauses ambient motion. */
  dataSaver: boolean;
  /** Cursor-reactive ambient canvas on desktop web. */
  ambientMotion: boolean;
  /** "forYou" re-ranks on-device with private taste; "latest" bypasses taste re-ranking. */
  feedMode: FeedMode;
}

export type FeedMode = "forYou" | "latest";

export const DEFAULT_PREFERENCES: Preferences = {
  theme: "obsidian",
  density: "cozy",
  fontSize: 14,
  hiddenTabs: { reels: false, notes: false, hub: false, ai: false },
  sendMode: "send",
  reelsDailyLimit: 20,
  reelsAutoScroll: false,
  sharePhone: false,
  aiEnabled: false,
  localModelUrl: "",
  reelDayKey: "",
  reelDayIds: [],
  reelDayCount: 0,
  dataSaver: false,
  ambientMotion: true,
  feedMode: "forYou"
};

const STORAGE_KEY = "vyzu.preferences.v1";

export const densityGap: Record<Density, number> = { compact: 10, cozy: 16, airy: 22 };
export const densityPad: Record<Density, number> = { compact: 9, cozy: 13, airy: 18 };

interface PreferencesContextValue {
  prefs: Preferences;
  ready: boolean;
  update: (patch: Partial<Preferences>) => void;
  toggleHiddenTab: (tab: HiddenTab) => void;
  reset: () => void;
  recordReelView: (reelId: string) => void;
}

const PreferencesContext = createContext<PreferencesContextValue | null>(null);

function sanitize(raw: unknown): Preferences {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<Preferences>;
  const theme: ThemeName = input.theme === "slate" || input.theme === "light" || input.theme === "obsidian" ? input.theme : DEFAULT_PREFERENCES.theme;
  const density: Density = input.density === "compact" || input.density === "airy" || input.density === "cozy" ? input.density : DEFAULT_PREFERENCES.density;
  const fontSize = typeof input.fontSize === "number" && Number.isFinite(input.fontSize) ? Math.min(18, Math.max(13, Math.round(input.fontSize))) : DEFAULT_PREFERENCES.fontSize;
  const sendMode: SendMode = input.sendMode === "silent" || input.sendMode === "schedule" || input.sendMode === "send" ? input.sendMode : DEFAULT_PREFERENCES.sendMode;
  const reelsDailyLimit = typeof input.reelsDailyLimit === "number" && Number.isFinite(input.reelsDailyLimit) ? Math.min(200, Math.max(5, Math.round(input.reelsDailyLimit))) : DEFAULT_PREFERENCES.reelsDailyLimit;
  return {
    theme,
    density,
    fontSize,
    hiddenTabs: {
      reels: Boolean(input.hiddenTabs?.reels),
      notes: Boolean(input.hiddenTabs?.notes),
      hub: Boolean(input.hiddenTabs?.hub),
      ai: Boolean(input.hiddenTabs?.ai)
    },
    sendMode,
    reelsDailyLimit,
    reelsAutoScroll: Boolean(input.reelsAutoScroll),
    sharePhone: Boolean(input.sharePhone),
    aiEnabled: Boolean(input.aiEnabled),
    localModelUrl: typeof input.localModelUrl === "string" ? input.localModelUrl.trim().slice(0, 300) : "",
    reelDayKey: typeof input.reelDayKey === "string" ? input.reelDayKey : "",
    reelDayIds: Array.isArray(input.reelDayIds) ? input.reelDayIds.filter((id): id is string => typeof id === "string").slice(0, 500) : [],
    reelDayCount: typeof input.reelDayCount === "number" && Number.isFinite(input.reelDayCount) ? Math.max(0, Math.round(input.reelDayCount)) : 0,
    dataSaver: typeof input.dataSaver === "boolean" ? input.dataSaver : DEFAULT_PREFERENCES.dataSaver,
    ambientMotion: typeof input.ambientMotion === "boolean" ? input.ambientMotion : DEFAULT_PREFERENCES.ambientMotion,
    feedMode: input.feedMode === "latest" ? "latest" : "forYou"
  };
}

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefs] = useState<Preferences>(DEFAULT_PREFERENCES);
  const [ready, setReady] = useState(false);
  const writeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  const persist = useCallback((next: Preferences) => {
    if (writeTimer.current) clearTimeout(writeTimer.current);
    writeTimer.current = setTimeout(() => {
      // Sensitive cached preferences are encrypted (AES-GCM) before local writes.
      void writePreferences(next)
        .then(() => AsyncStorage.removeItem(STORAGE_KEY).catch(() => undefined))
        .catch(() => {
          // Only fall back to plaintext when encrypted local storage is unsupported.
          if (!vaultCryptoAvailable()) {
            void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next)).catch(() => undefined);
          }
        });
    }, 180);
  }, []);

  const update = useCallback((patch: Partial<Preferences>) => {
    setPrefs((current) => {
      const next = sanitize({ ...current, ...patch, hiddenTabs: patch.hiddenTabs ? { ...current.hiddenTabs, ...patch.hiddenTabs } : current.hiddenTabs });
      prefsRef.current = next;
      persist(next);
      return next;
    });
  }, [persist]);

  const toggleHiddenTab = useCallback((tab: HiddenTab) => {
    setPrefs((current) => {
      const next = sanitize({ ...current, hiddenTabs: { ...current.hiddenTabs, [tab]: !current.hiddenTabs[tab] } });
      prefsRef.current = next;
      persist(next);
      return next;
    });
  }, [persist]);

  const reset = useCallback(() => {
    setPrefs(DEFAULT_PREFERENCES);
    prefsRef.current = DEFAULT_PREFERENCES;
    persist(DEFAULT_PREFERENCES);
  }, [persist]);

  const recordReelView = useCallback((reelId: string) => {
    const current = prefsRef.current;
    const today = new Date().toISOString().slice(0, 10);
    const sameDay = current.reelDayKey === today;
    const ids = sameDay ? current.reelDayIds : [];
    if (ids.includes(reelId)) return;
    const next = sanitize({
      ...current,
      reelDayKey: today,
      reelDayIds: [...ids, reelId],
      reelDayCount: (sameDay ? current.reelDayCount : 0) + 1
    });
    prefsRef.current = next;
    setPrefs(next);
    persist(next);
  }, [persist]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        let next: Preferences | null = null;
        if (vaultCryptoAvailable()) {
          const encrypted = await readPreferences();
          if (encrypted) next = sanitize(encrypted);
        }
        if (!next) {
          const stored = await AsyncStorage.getItem(STORAGE_KEY);
          if (stored) {
            next = sanitize(JSON.parse(stored));
            // Migrate legacy plaintext preferences into the encrypted vault.
            if (vaultCryptoAvailable()) {
              try {
                await writePreferences(next);
                await AsyncStorage.removeItem(STORAGE_KEY);
              } catch {
                // Keep plaintext if migration fails; the app still works.
              }
            }
          }
        }
        if (active && next) {
          prefsRef.current = next;
          setPrefs(next);
        }
      } catch {
        // Ignore unreadable preferences and keep defaults.
      } finally {
        if (active) setReady(true);
      }
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => subscribeVault((event) => {
    if (event.type !== "restored" || event.snapshot.preferences === null || event.snapshot.preferences === undefined) return;
    const next = sanitize(event.snapshot.preferences);
    prefsRef.current = next;
    setPrefs(next);
  }), []);

  useEffect(() => {
    applyThemeToWeb(prefs.theme);
    if (typeof document !== "undefined") {
      const palette = palettes[prefs.theme] ?? palettes.obsidian;
      document.body.style.backgroundColor = palette.background;
    }
  }, [prefs.theme]);

  useEffect(() => () => { if (writeTimer.current) clearTimeout(writeTimer.current); }, []);

  const value = useMemo<PreferencesContextValue>(() => ({
    prefs,
    ready,
    update,
    toggleHiddenTab,
    reset,
    recordReelView
  }), [prefs, ready, update, toggleHiddenTab, reset, recordReelView]);

  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function usePreferences(): PreferencesContextValue {
  const context = useContext(PreferencesContext);
  if (!context) {
    throw new Error("usePreferences must be used inside PreferencesProvider");
  }
  return context;
}

/** Safe variant for components that may render outside the provider. */
export function useOptionalPreferences(): PreferencesContextValue | null {
  return useContext(PreferencesContext);
}
