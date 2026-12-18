import { chmod, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

/** Absolute path of the monorepo `.env` file (works from both `src/` and `dist/`). */
export function envFilePath() {
  return resolve(__dirname, "../../.env");
}

function formatEnvValue(value: string) {
  if (/^[A-Za-z0-9_@%+=:,./+~-]*$/.test(value)) return value;
  return JSON.stringify(value);
}

/**
 * Updates (or appends) the given keys in the root `.env` file without touching
 * any other line. Returns the path that was written.
 */
export async function updateEnvFile(updates: Record<string, string>) {
  const path = envFilePath();
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch {
    // .env does not exist yet — it will be created with the new keys.
  }
  const pending = new Map(Object.entries(updates).map(([key, value]) => [key, formatEnvValue(value)] as const));
  const written = new Set<string>();
  const lines = text.length ? text.split(/\r?\n/) : [];
  const next = lines.map((line) => {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (!match) return line;
    const key = match[1]!;
    if (!pending.has(key)) return line;
    written.add(key);
    return `${key}=${pending.get(key)}`;
  });
  for (const [key, value] of pending) {
    if (!written.has(key)) next.push(`${key}=${value}`);
  }
  const output = `${next.join("\n").replace(/\n+$/, "")}\n`;
  await writeFile(path, output, { encoding: "utf8", mode: 0o600 });
  // `mode` only applies when the file is created; enforce owner-only access on existing files too.
  await chmod(path, 0o600);
  return path;
}
