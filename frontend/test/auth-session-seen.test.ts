import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_SEEN_EXTERNAL_IDS,
  clearVaultAuthSession,
  configureVaultStorage,
  createMemoryVaultAdapter,
  createVyzuBackup,
  filterUnseenExternalIds,
  isVaultLoggedOut,
  markExternalIdsSeen,
  parseVyzuBackup,
  readActiveVault,
  readVaultAuthSession,
  sanitizeSeenExternalIds,
  saveVaultAuthSession,
  setVaultLoggedOut
} from "../src/services/local-vault";
import {
  atprotoItemToReel,
  getSafeAtprotoPlaylistUrl,
  makeFeedSeed,
  mergeUniqueById,
  shouldLoadNextCursor,
  splitSeenItems
} from "../src/services/external-feed";
import type { BlueskyFeedItem, UserProfile } from "../src/services/api";

const profile: UserProfile = {
  id: "user_alice",
  username: "alice_session",
  displayName: "Alice Session"
};

const ACCESS_TOKEN = "access.token.value-1234567890";
const REFRESH_TOKEN = "refresh.token.value-0987654321";

function atprotoItem(patch: Partial<BlueskyFeedItem> = {}): BlueskyFeedItem {
  return {
    id: "atproto_video:did:plc:alice:3kabc",
    source: "atproto_video",
    text: "Sunset timelapse #skylight",
    createdAt: "2026-12-20T10:00:00.000Z",
    url: "https://bsky.app/profile/alice.bsky.social/post/3kabc",
    externalUrl: "",
    originalUrl: "https://bsky.app/profile/alice.bsky.social/post/3kabc",
    images: [],
    thumbnailUrl: "https://video.bsky.app/watch/did%3Aplc%3Aalice/thumb.jpg",
    playlistUrl: "https://video.bsky.app/watch/did%3Aplc%3Aalice/bafy/manifest.m3u8",
    video: {
      playlistUrl: "https://video.bsky.app/watch/did%3Aplc%3Aalice/bafy/manifest.m3u8",
      thumbnailUrl: "https://video.bsky.app/watch/did%3Aplc%3Aalice/thumb.jpg",
      width: 720,
      height: 1280
    },
    likes: 12,
    replies: 3,
    reposts: 1,
    attribution: "@alice.bsky.social · via AT Protocol / Bluesky",
    uri: "at://did:plc:alice/app.bsky.feed.post/3kabc",
    rkey: "3kabc",
    author: {
      id: "did:plc:alice",
      handle: "alice.bsky.social",
      username: "alice.bsky.social",
      displayName: "Alice",
      avatarUrl: null,
      isVerified: false
    },
    ...patch
  };
}

test("seen ring buffer dedupes, drops junk and caps at 500 tiny IDs", () => {
  const many = Array.from({ length: 650 }, (_, index) => `peertube:vid:${index}`);
  const capped = sanitizeSeenExternalIds(many);
  assert.equal(capped.length, MAX_SEEN_EXTERNAL_IDS);
  assert.equal(capped[0], "peertube:vid:150");
  assert.equal(capped[capped.length - 1], "peertube:vid:649");

  // Duplicates keep their newest position; media URLs / objects / empty values are rejected.
  const dirty = [
    "atproto_video:did:plc:alice:3k1",
    "peertube:vid:1",
    "atproto_video:did:plc:alice:3k1",
    "https://video.example/very/long/path?with=query",
    "has spaces",
    "",
    "   ",
    null,
    { id: "blob" },
    "x".repeat(250),
    "peertube:vid:2"
  ];
  const clean = sanitizeSeenExternalIds(dirty);
  assert.deepEqual(clean, ["peertube:vid:1", "atproto_video:did:plc:alice:3k1", "peertube:vid:2"]);

  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const unseen = filterUnseenExternalIds(items, clean, (item) => `peertube:vid:${item.id === "a" ? 1 : item.id === "b" ? 2 : 3}`);
  assert.deepEqual(unseen, [{ id: "c" }]);
});

test("vault persists auth tokens encrypted only, and logout flags wipe the session", async () => {
  const adapter = createMemoryVaultAdapter();
  configureVaultStorage(adapter);

  const saved = await saveVaultAuthSession({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, profile });
  assert.ok(saved);
  assert.equal(saved.accessToken, ACCESS_TOKEN);

  const restored = await readVaultAuthSession();
  assert.ok(restored);
  assert.equal(restored.accessToken, ACCESS_TOKEN);
  assert.equal(restored.refreshToken, REFRESH_TOKEN);
  assert.equal(restored.profile?.id, profile.id);

  // The raw encrypted record never contains plaintext tokens or profile fields.
  const rawVault = String(adapter.peek("active"));
  for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, "alice_session", "Alice Session"]) {
    assert.ok(!rawVault.includes(secret), `vault leaked ${secret}`);
  }

  // Log out: tokens gone, loggedOut flag set, read returns null.
  await clearVaultAuthSession({ loggedOut: true });
  assert.equal(await readVaultAuthSession(), null);
  assert.equal(await isVaultLoggedOut(), true);

  // A fresh sign-in clears loggedOut again.
  await saveVaultAuthSession({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, profile });
  assert.equal(await isVaultLoggedOut(), false);
  assert.equal((await readVaultAuthSession())?.accessToken, ACCESS_TOKEN);

  // Invalid/oversized token shapes are rejected instead of persisted.
  await setVaultLoggedOut(false);
  const bad = await saveVaultAuthSession({ accessToken: "short", refreshToken: REFRESH_TOKEN, profile });
  assert.equal(bad, null);
});

test("seen IDs persist in the encrypted vault ring buffer across restarts", async () => {
  const adapter = createMemoryVaultAdapter();
  configureVaultStorage(adapter);
  await saveVaultAuthSession({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, profile });

  const first = await markExternalIdsSeen(["atproto_video:did:plc:alice:3k1", "peertube:vid:9"]);
  assert.deepEqual(first, ["atproto_video:did:plc:alice:3k1", "peertube:vid:9"]);

  // Re-marking moves an ID to the newest end without duplicating it.
  const second = await markExternalIdsSeen(["peertube:vid:9", "atproto_video:did:plc:alice:3k2"]);
  assert.deepEqual(second, ["atproto_video:did:plc:alice:3k1", "peertube:vid:9", "atproto_video:did:plc:alice:3k2"]);

  const flood = Array.from({ length: 600 }, (_, index) => `peertube:vid:${index}`);
  const capped = await markExternalIdsSeen(flood);
  assert.equal(capped.length, MAX_SEEN_EXTERNAL_IDS);
  assert.equal(capped[capped.length - 1], "peertube:vid:599");

  // Simulate an app restart: a fresh snapshot read still has the seen IDs.
  const snapshot = await readActiveVault();
  assert.ok(snapshot);
  assert.equal(snapshot.seenExternalIds.length, MAX_SEEN_EXTERNAL_IDS);
  assert.ok(snapshot.seenExternalIds.includes("peertube:vid:599"));
  assert.ok(!String(adapter.peek("active")).includes("peertube:vid:599"));
});

test(".vyzu backups never export auth tokens or the loggedOut flag", async () => {
  const adapter = createMemoryVaultAdapter();
  configureVaultStorage(adapter);
  await saveVaultAuthSession({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, profile });
  await markExternalIdsSeen(["peertube:vid:1"]);
  const snapshot = await readActiveVault();
  assert.ok(snapshot);

  const backup = await createVyzuBackup(snapshot, "correct horse battery staple");
  assert.ok(!backup.includes(ACCESS_TOKEN));
  assert.ok(!backup.includes(REFRESH_TOKEN));

  const restored = await parseVyzuBackup(backup, "correct horse battery staple");
  assert.equal(restored.auth, null);
  assert.equal(restored.loggedOut, false);
});

test("rotating seed changes per call; seen split pushes seen items to the bottom", () => {
  const first = makeFeedSeed(1_700_000_000_000, () => 0.1);
  const second = makeFeedSeed(1_700_000_000_000, () => 0.8);
  const third = makeFeedSeed(1_700_000_001_000, () => 0.1);
  assert.notEqual(first, second);
  assert.notEqual(first, third);

  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const split = splitSeenItems(items, ["a", "c"], (item) => item.id);
  assert.deepEqual(split.unseen, [{ id: "b" }]);
  assert.deepEqual(split.seen, [{ id: "a" }, { id: "c" }]);
  assert.equal(split.allSeen, false);

  const allSeen = splitSeenItems(items, new Set(["a", "b", "c"]), (item) => item.id);
  assert.equal(allSeen.allSeen, true);
  assert.equal(allSeen.unseen.length, 0);

  // Auto-page to the next cursor only when the whole batch was seen and a cursor exists.
  assert.equal(shouldLoadNextCursor({ batchSize: 20, unseenCount: 0, cursor: "c1", pagesFetched: 1 }), true);
  assert.equal(shouldLoadNextCursor({ batchSize: 20, unseenCount: 3, cursor: "c1", pagesFetched: 1 }), false);
  assert.equal(shouldLoadNextCursor({ batchSize: 20, unseenCount: 0, cursor: null, pagesFetched: 1 }), false);
  assert.equal(shouldLoadNextCursor({ batchSize: 20, unseenCount: 0, cursor: "c1", pagesFetched: 3 }), false);
  assert.equal(shouldLoadNextCursor({ batchSize: 0, unseenCount: 0, cursor: "c1", pagesFetched: 1 }), false);

  const merged = mergeUniqueById([{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "c" }], (item) => item.id);
  assert.deepEqual(merged.map((item) => item.id), ["a", "b", "c"]);
});

test("AT Protocol video mapping accepts only safe Bluesky media hosts and preserves attribution", () => {
  assert.equal(getSafeAtprotoPlaylistUrl("https://video.bsky.app/watch/x/manifest.m3u8"), "https://video.bsky.app/watch/x/manifest.m3u8");
  assert.equal(getSafeAtprotoPlaylistUrl("https://cdn.bsky.app/img/x.jpg"), "https://cdn.bsky.app/img/x.jpg");
  for (const unsafe of [
    "http://video.bsky.app/watch/x.m3u8",
    "https://evil.example/watch/x.m3u8",
    "https://video.bsky.app.evil.example/x.m3u8",
    "https://user:pass@video.bsky.app/x.m3u8",
    "https://video.bsky.app/x.m3u8#frag",
    "",
    null
  ]) {
    assert.equal(getSafeAtprotoPlaylistUrl(unsafe), null, `expected ${String(unsafe)} to be rejected`);
  }

  const reel = atprotoItemToReel(atprotoItem());
  assert.ok(reel);
  assert.equal(reel.source, "atproto_video");
  assert.equal(reel.id, "atproto_video:did:plc:alice:3kabc");
  assert.equal(reel.instance, "atproto");
  assert.equal(reel.attribution, "@alice.bsky.social · via AT Protocol / Bluesky");
  assert.equal(reel.playlistUrl, "https://video.bsky.app/watch/did%3Aplc%3Aalice/bafy/manifest.m3u8");
  assert.equal(reel.originalUrl, "https://bsky.app/profile/alice.bsky.social/post/3kabc");
  assert.equal(reel.uri, "at://did:plc:alice/app.bsky.feed.post/3kabc");
  assert.equal(reel.author.username, "alice.bsky.social");
  assert.equal(reel.channel?.name, "alice.bsky.social");
  assert.deepEqual(reel.tags, ["skylight"]);

  // Unsafe playlist URLs are rejected instead of rendered.
  assert.equal(atprotoItemToReel(atprotoItem({ playlistUrl: "https://evil.example/x.m3u8", video: null })), null);
  // Text Bluesky posts are not reels.
  assert.equal(atprotoItemToReel(atprotoItem({ source: "bluesky" })), null);
});
