/**
 * Zero-cost, opt-in AI helpers.
 *
 * Everything here runs locally in the browser:
 *  - `extractiveSummary` is a tiny frequency-based summarizer (no network).
 *  - `summarizeWithLocalModel` optionally calls a model the user runs on their
 *    own machine (Ollama / llama.cpp / LM Studio OpenAI-compatible endpoint)
 *    and silently falls back to the local extractive summary.
 * No paid APIs, no tracking, no message contents leave the device by default.
 */

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "if", "then", "so", "of", "to", "in", "on", "at", "for", "with", "from",
  "by", "is", "are", "was", "were", "be", "been", "being", "am", "it", "its", "this", "that", "these", "those",
  "i", "you", "he", "she", "we", "they", "me", "him", "her", "us", "them", "my", "your", "his", "our", "their",
  "as", "not", "no", "do", "does", "did", "have", "has", "had", "will", "would", "can", "could", "just", "about",
  "up", "out", "too", "very", "really", "there", "here", "what", "when", "which", "who", "how", "why", "all", "any"
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s#@]/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length > 2 && !STOP_WORDS.has(word));
}

export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?।])\s+|(?:\s+[·•]\s+)/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 12);
}

export interface SummaryLine {
  text: string;
  score: number;
}

/** Purely local extractive summarizer — deterministic, synchronous, zero network. */
export function extractiveSummary(texts: string[], maxSentences = 4): SummaryLine[] {
  const sentences = texts.flatMap((text) => splitSentences(text));
  if (!sentences.length) return [];
  const frequency = new Map<string, number>();
  for (const sentence of sentences) {
    for (const word of tokenize(sentence)) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  }
  const scored = sentences.map((sentence, index) => {
    const words = tokenize(sentence);
    const unique = new Set(words);
    let score = 0;
    unique.forEach((word) => { score += frequency.get(word) ?? 0; });
    const normalized = words.length ? score / Math.sqrt(words.length) : 0;
    // Slight preference for earlier messages in the batch.
    const recencyBoost = 1 + Math.max(0, 0.25 - index * 0.01);
    return { text: sentence, score: normalized * recencyBoost, index };
  });
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, maxSentences)
    .sort((a, b) => a.index - b.index)
    .map(({ text, score }) => ({
      text: text.length > 180 ? `${text.slice(0, 177)}…` : text,
      score
    }));
}

/**
 * Optional hook for a user-hosted OpenAI-compatible model (e.g. Ollama at
 * http://localhost:11434/v1/chat/completions). Falls back to the local summary
 * on any failure so AI Helper never depends on an external service.
 */
export async function summarizeWithLocalModel(input: {
  texts: string[];
  localModelUrl?: string;
  maxSentences?: number;
}): Promise<{ lines: SummaryLine[]; engine: "local-model" | "on-device" }> {
  const fallback = extractiveSummary(input.texts, input.maxSentences ?? 4);
  const url = input.localModelUrl?.trim();
  if (!url || typeof fetch !== "function") return { lines: fallback, engine: "on-device" };
  try {
    const endpoint = /\/chat\/completions\/?$/.test(url) ? url : `${url.replace(/\/+$/, "")}/chat/completions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model: "local",
          temperature: 0.2,
          max_tokens: 180,
          messages: [
            { role: "system", content: "Summarize the unread chat messages as up to four short, neutral bullet points. Do not invent facts." },
            { role: "user", content: input.texts.join("\n") }
          ]
        })
      });
      if (!response.ok) return { lines: fallback, engine: "on-device" };
      const body = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
      const content = body.choices?.[0]?.message?.content?.trim();
      if (!content) return { lines: fallback, engine: "on-device" };
      const lines = content
        .split(/\n+/)
        .map((line) => line.replace(/^[-*•\d.)\s]+/, "").trim())
        .filter(Boolean)
        .slice(0, input.maxSentences ?? 4)
        .map((text) => ({ text, score: 1 }));
      return lines.length ? { lines, engine: "local-model" } : { lines: fallback, engine: "on-device" };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { lines: fallback, engine: "on-device" };
  }
}
