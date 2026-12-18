import { Platform } from "react-native";

/**
 * Browser speech-to-text via the Web Speech API. On Chrome/Edge/Safari with
 * on-device language packs, recognition can run locally; we label it honestly
 * as "browser-processed" because availability depends on the browser.
 * No audio is uploaded to Vyzu servers.
 */

export interface SpeechLang {
  id: string;
  label: string;
  short: string;
}

export const SPEECH_LANGS: SpeechLang[] = [
  { id: "en-IN", label: "Hinglish · English (India)", short: "Hinglish" },
  { id: "hi-IN", label: "हिंदी", short: "हिंदी" },
  { id: "en-US", label: "English (US)", short: "English" }
];

interface SpeechRecognitionAlternativeLike { transcript: string; confidence: number }
interface SpeechRecognitionResultLike { isFinal: boolean; length: number; [index: number]: SpeechRecognitionAlternativeLike }
interface SpeechRecognitionEventLike { resultIndex: number; results: { length: number; [index: number]: SpeechRecognitionResultLike } }
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechWindow = {
  SpeechRecognition?: new () => SpeechRecognitionLike;
  webkitSpeechRecognition?: new () => SpeechRecognitionLike;
};

function getRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (Platform.OS !== "web" || typeof window === "undefined") return null;
  const speechWindow = window as unknown as SpeechWindow;
  return speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition ?? null;
}

export function isSpeechSupported(): boolean {
  return Boolean(getRecognitionCtor());
}

export interface DictationHandlers {
  onInterim?: (text: string) => void;
  onFinal?: (text: string) => void;
  onEnd?: (error?: string) => void;
}

/** Starts dictation; returns a stop function, or null when unsupported. */
export function startDictation(lang: string, handlers: DictationHandlers): (() => void) | null {
  const Recognition = getRecognitionCtor();
  if (!Recognition) return null;
  const recognition = new Recognition();
  recognition.lang = lang;
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;
  let stopped = false;
  recognition.onresult = (event) => {
    let interim = "";
    let finalText = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      if (!result) continue;
      const transcript = result[0]?.transcript ?? "";
      if (result.isFinal) finalText += transcript;
      else interim += transcript;
    }
    if (interim.trim()) handlers.onInterim?.(interim.trim());
    if (finalText.trim()) handlers.onFinal?.(finalText.trim());
  };
  recognition.onerror = (event) => {
    if (stopped) return;
    stopped = true;
    const code = event.error ?? "unknown";
    handlers.onEnd?.(code === "not-allowed" || code === "service-not-allowed" ? "Microphone permission was blocked." : code === "no-speech" ? undefined : `Dictation stopped (${code}).`);
  };
  recognition.onend = () => {
    if (stopped) return;
    stopped = true;
    handlers.onEnd?.();
  };
  try {
    recognition.start();
  } catch {
    handlers.onEnd?.("Dictation could not start.");
    return null;
  }
  return () => {
    if (stopped) return;
    stopped = true;
    try {
      recognition.stop();
    } catch {
      // Already stopped.
    }
    handlers.onEnd?.();
  };
}
