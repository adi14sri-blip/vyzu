import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";

const FRONTEND_ROOT = resolve(__dirname, "..");
const SOURCE_DIRECTORIES = [join(FRONTEND_ROOT, "src"), join(FRONTEND_ROOT, "app")];
const DIST_DIRECTORY = join(FRONTEND_ROOT, "dist");

/**
 * Strings that only ever existed in the demo/sample content layer. None of
 * these may ship in production source or in the exported web bundle.
 */
const FORBIDDEN_STRINGS = [
  "Maya Chen",
  "maya.creates",
  "Jordan Lee",
  "jordan.trails",
  "Sam Rivera",
  "sam.cooks",
  "Noah Park",
  "noah.films",
  "demo-data",
  "demoConversations",
  "demoPeople",
  "demoPosts",
  "demoReels",
  "demo-post-design",
  "demo-post-trail",
  "Look around with sample content",
  "Creative Corners",
  "Soft Life Outdoors",
  "The Sunday Table",
  "NOTES FROM MAYA",
  "making a little magic",
  "Insights are sample values"
];

const BUNDLE_EXTENSIONS = [".js", ".mjs", ".cjs", ".html", ".json", ".map"];

function walk(directory: string, extensions?: readonly string[]): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const fullPath = join(directory, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      files.push(...walk(fullPath, extensions));
      continue;
    }
    if (!extensions || extensions.some((extension) => entry.endsWith(extension))) {
      files.push(fullPath);
    }
  }
  return files;
}

function findForbidden(files: readonly string[]): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const needle of FORBIDDEN_STRINGS) {
      if (content.includes(needle)) {
        hits.push(`${relative(FRONTEND_ROOT, file)} contains "${needle}"`);
      }
    }
  }
  return hits;
}

test("production frontend source contains zero leftover mock/demo content", () => {
  const sourceFiles = SOURCE_DIRECTORIES.flatMap((directory) => walk(directory, [".ts", ".tsx", ".js", ".jsx"]))
    .filter((file) => !/\.(test|spec)\.[jt]sx?$/.test(file) && !file.includes(`${join("", "__tests__")}`));
  assert.ok(sourceFiles.length > 0, "expected to scan frontend source files");
  const hits = findForbidden(sourceFiles);
  assert.deepEqual(hits, [], `leftover demo content found:\n${hits.join("\n")}`);
});

test("exported frontend web bundle (when present) contains zero leftover mock/demo content", () => {
  if (!existsSync(DIST_DIRECTORY)) return;
  const bundleFiles = walk(DIST_DIRECTORY, BUNDLE_EXTENSIONS);
  assert.ok(bundleFiles.length > 0, "expected an exported web bundle in frontend/dist");
  const hits = findForbidden(bundleFiles);
  assert.deepEqual(hits, [], `leftover demo content found in exported bundle:\n${hits.join("\n")}`);
});
