import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgresql://vyzu:vyzu@localhost:5432/vyzu";
process.env.JWT_ACCESS_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const bluesky = require("../src/bluesky.service") as typeof import("../src/bluesky.service");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pixabay = require("../src/pixabay.service") as typeof import("../src/pixabay.service");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const peertube = require("../src/peertube.service") as typeof import("../src/peertube.service");

const TIERS = ["UNVERIFIED", "TEEN_13_17", "ADULT_18_PLUS"] as const;
const UNSAFE_LABELS = ["porn", "sexual", "nudity", "graphic-media", "nsfw", "adult", "!hide", "!warn", "gore"];

function image(index = 1, alt = "Stars over a quiet mountain ridge") {
  return {
    thumb: `https://cdn.bsky.app/img/feed_thumbnail/plain/did:plc:abc123/image${index}@jpeg`,
    fullsize: `https://cdn.bsky.app/img/feed_fullsize/plain/did:plc:abc123/image${index}@jpeg`,
    alt
  };
}

function embed(overrides: Record<string, unknown> = {}) {
  return {
    $type: "app.bsky.embed.images#view",
    images: [image()],
    ...overrides
  };
}

function post(overrides: Record<string, unknown> = {}) {
  return {
    uri: "at://did:plc:abc123/app.bsky.feed.post/3kabc123",
    cid: "bafyreib",
    author: {
      did: "did:plc:abc123",
      handle: "esa.int",
      displayName: "European Space Agency",
      avatar: "https://cdn.bsky.app/img/avatar/plain/did:plc:abc123/avatar@jpeg"
    },
    record: {
      $type: "app.bsky.feed.post",
      text: "A quiet view of the night sky from the observatory.",
      createdAt: "2026-12-20T10:00:00.000Z"
    },
    embed: embed(),
    labels: [],
    likeCount: 42,
    replyCount: 7,
    repostCount: 5,
    indexedAt: "2026-12-20T10:00:01.000Z",
    ...overrides
  };
}

test("Bluesky always rejects NSFW/sexual/graphic labels on posts and embeds for every tier including adults", () => {
  for (const tier of TIERS) {
    for (const label of UNSAFE_LABELS) {
      assert.equal(
        bluesky.normalizeBlueskyPost(post({ labels: [{ val: label, src: "did:plc:mod" }] }), tier),
        null,
        `${tier} post label ${label}`
      );
      assert.equal(
        bluesky.normalizeBlueskyPost(post({ embed: embed({ labels: [{ val: label }] }) }), tier),
        null,
        `${tier} embed label ${label}`
      );
      const selfLabeled = post();
      selfLabeled.record.labels = { $type: "com.atproto.label.defs#selfLabels", values: [{ val: label }] };
      assert.equal(bluesky.normalizeBlueskyPost(selfLabeled, tier), null, `${tier} self label ${label}`);
    }
    // Harmless labels are still allowed.
    const safe = bluesky.normalizeBlueskyPost(post({ labels: [{ val: "science" }] }), tier);
    assert.ok(safe, `${tier} harmless label should pass`);
    assert.equal(safe.source, "bluesky");
  }
});

test("Bluesky rejects shared blocked keywords in post text and image alt text for every tier", () => {
  for (const tier of TIERS) {
    const blockedText = post();
    blockedText.record.text = "New porn and explicit adult compilation";
    assert.equal(bluesky.normalizeBlueskyPost(blockedText, tier), null, `${tier} blocked text`);

    const blockedAlt = post({ embed: embed({ images: [image(1, "Sexual nudity behind the scenes")] }) });
    assert.equal(bluesky.normalizeBlueskyPost(blockedAlt, tier), null, `${tier} blocked alt`);

    const blockedQuoted = post({
      embed: {
        $type: "app.bsky.embed.record#view",
        record: { $type: "app.bsky.embed.record#viewRecord", value: { text: "OnlyFans link in bio" } }
      }
    });
    assert.equal(bluesky.normalizeBlueskyPost(blockedQuoted, tier), null, `${tier} blocked quoted text`);

    const innocent = post();
    innocent.record.text = "A calm walk through Sussex and a look at the night sky.";
    assert.ok(bluesky.normalizeBlueskyPost(innocent, tier), `${tier} innocent text`);
  }
  assert.equal(peertube.containsBlockedKeyword("A walk through Sussex"), false);
});

test("Bluesky UNDER_13 is always restricted without fetching; safe posts normalize with attribution, images and direct link", async () => {
  let fetchCalls = 0;
  const fetchImpl = (async () => {
    fetchCalls += 1;
    return { ok: true, json: async () => ({ feed: [] }) } as Response;
  }) as typeof fetch;

  const under13 = await bluesky.getBlueskyFeed({ ageTier: "UNDER_13", fetchImpl, cache: false });
  assert.deepEqual(under13.items, []);
  assert.equal(under13.total, 0);
  assert.equal(under13.source, "bluesky");
  assert.equal(under13.reason, "UNDER_13_RESTRICTED");
  assert.equal(fetchCalls, 0);
  assert.equal(bluesky.normalizeBlueskyPost(post(), "UNDER_13"), null);

  const fiveImages = [image(1, "First"), image(2, "Second"), image(3, "Third"), image(4, "Fourth"), image(5, "Fifth")];
  const normalized = bluesky.normalizeBlueskyPost(post({ embed: embed({ images: fiveImages }) }), "ADULT_18_PLUS");
  assert.ok(normalized);
  assert.equal(normalized.source, "bluesky");
  assert.equal(normalized.id, "bluesky:did:plc:abc123:3kabc123");
  assert.equal(normalized.text, "A quiet view of the night sky from the observatory.");
  assert.equal(normalized.author.displayName, "European Space Agency");
  assert.equal(normalized.author.handle, "esa.int");
  assert.equal(normalized.author.username, "esa.int");
  assert.equal(normalized.author.avatarUrl, "https://cdn.bsky.app/img/avatar/plain/did:plc:abc123/avatar@jpeg");
  assert.equal(normalized.images.length, 4);
  assert.deepEqual(normalized.images[0], {
    url: "https://cdn.bsky.app/img/feed_thumbnail/plain/did:plc:abc123/image1@jpeg",
    alt: "First"
  });
  assert.equal(normalized.thumbnailUrl, normalized.images[0]?.url);
  assert.equal(normalized.createdAt, "2026-12-20T10:00:00.000Z");
  assert.equal(normalized.likes, 42);
  assert.equal(normalized.replies, 7);
  assert.equal(normalized.reposts, 5);
  assert.equal(normalized.url, "https://bsky.app/profile/esa.int/post/3kabc123");
  assert.equal(normalized.attribution, "@esa.int · via Bluesky");

  // Unsafe media/avatar hosts never leak into normalized URLs.
  const hostile = post({
    author: { did: "did:plc:abc123", handle: "esa.int", displayName: "ESA", avatar: "http://127.0.0.1/avatar.jpg" },
    embed: embed({ images: [image(1, "ok"), { thumb: "https://evil.example/x.jpg", alt: "bad host" }] })
  });
  const hostileItem = bluesky.normalizeBlueskyPost(hostile, "ADULT_18_PLUS");
  assert.ok(hostileItem);
  assert.equal(hostileItem.author.avatarUrl, null);
  assert.equal(hostileItem.images.length, 1);

  // Invalid URI/handle are rejected; handle parsing falls back to safe defaults.
  assert.equal(bluesky.normalizeBlueskyPost(post({ uri: "https://evil.example/post" }), "ADULT_18_PLUS"), null);
  assert.equal(bluesky.normalizeBlueskyPost(post({ author: { handle: "bad handle", displayName: "Bad" } }), "ADULT_18_PLUS"), null);
  assert.deepEqual(
    bluesky.parseBlueskyHandles("@ESA.int, https://evil.example, esa.int, bad handle, github.com"),
    ["esa.int", "github.com"]
  );
  assert.deepEqual(bluesky.parseBlueskyHandles(undefined), [...bluesky.DEFAULT_BLUESKY_SAFE_HANDLES]);
  assert.deepEqual(bluesky.parseBlueskyHandles("not a handle"), [...bluesky.DEFAULT_BLUESKY_SAFE_HANDLES]);
});

test("Bluesky feed only calls public getAuthorFeed for curated handles, filters unsafe posts, and tolerates one failing handle", async () => {
  const requestedActors: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://public.api.bsky.app");
    assert.equal(url.pathname, "/xrpc/app.bsky.feed.getAuthorFeed");
    const actor = url.searchParams.get("actor") ?? "";
    requestedActors.push(actor);
    if (actor === "github.com") throw new Error("simulated outage");
    const safe = post();
    const unsafeLabel = post({ uri: "at://did:plc:abc123/app.bsky.feed.post/3kbad1", labels: [{ val: "porn" }] });
    const unsafeKeyword = post({ uri: "at://did:plc:abc123/app.bsky.feed.post/3kbad2" });
    unsafeKeyword.record.text = "Sexual adult content";
    const reply = { post: post({ uri: "at://did:plc:abc123/app.bsky.feed.post/3kreply" }), reply: { parent: {} } };
    return {
      ok: true,
      json: async () => ({ feed: [{ post: safe }, { post: unsafeLabel }, { post: unsafeKeyword }, reply] })
    } as Response;
  }) as typeof fetch;

  const feed = await bluesky.getBlueskyFeed({
    ageTier: "ADULT_18_PLUS",
    fetchImpl: mockFetch,
    handles: ["esa.int", "github.com"],
    cache: false
  });
  assert.deepEqual([...requestedActors].sort(), ["esa.int", "github.com"]);
  assert.equal(feed.source, "bluesky");
  assert.equal(feed.ageTier, "ADULT_18_PLUS");
  assert.deepEqual(feed.items.map((item) => item.id), ["bluesky:did:plc:abc123:3kabc123"]);
  assert.equal(feed.items[0]?.attribution, "@esa.int · via Bluesky");
  assert.equal(feed.items[0]?.url, "https://bsky.app/profile/esa.int/post/3kabc123");
});

test("Pixabay gracefully returns unconfigured without fetching when the API key is absent", async () => {
  let fetchCalls = 0;
  const fetchImpl = (async () => {
    fetchCalls += 1;
    throw new Error("Pixabay should not be called when unconfigured");
  }) as typeof fetch;

  const unconfigured = await pixabay.getPixabayFeed({ apiKey: null, fetchImpl, ageTier: "ADULT_18_PLUS" });
  assert.deepEqual(unconfigured, {
    configured: false,
    items: [],
    total: 0,
    source: "pixabay",
    ageTier: "ADULT_18_PLUS"
  });

  const blank = await pixabay.getPixabayFeed({ apiKey: "   ", fetchImpl });
  assert.equal(blank.configured, false);
  assert.equal(blank.items.length, 0);
  assert.equal(blank.total, 0);
  assert.equal(fetchCalls, 0);
});

test("Pixabay when configured requests safesearch=true and normalizes full contributor attribution", async () => {
  const seenUrls: URL[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    seenUrls.push(url);
    assert.equal(url.origin, "https://pixabay.com");
    assert.equal(url.searchParams.get("key"), "test-key");
    assert.equal(url.searchParams.get("safesearch"), "true");
    if (url.pathname === "/api/videos/") return { ok: true, json: async () => ({ hits: [] }) } as Response;
    assert.equal(url.pathname, "/api/");
    return {
      ok: true,
      json: async () => ({
        hits: [{
          id: 12345,
          pageURL: "https://pixabay.com/photos/mountain-lake-12345/",
          previewURL: "https://cdn.pixabay.com/photo/2026/01/01/12/00/mountain-12345_640.jpg",
          tags: "mountain, lake, nature",
          user: "SafeContributor",
          user_id: 777,
          imageWidth: 1920,
          imageHeight: 1080,
          likes: 10,
          views: 200,
          downloads: 30
        }]
      })
    } as Response;
  }) as typeof fetch;

  const feed = await pixabay.getPixabayFeed({
    apiKey: "test-key",
    fetchImpl: mockFetch,
    ageTier: "UNVERIFIED",
    cache: false
  });
  assert.equal(feed.configured, true);
  assert.equal(feed.items.length, 1);
  assert.ok(seenUrls.some((url) => url.pathname === "/api/"));
  assert.ok(seenUrls.some((url) => url.pathname === "/api/videos/"));
  const item = feed.items[0]!;
  assert.equal(item.source, "pixabay");
  assert.equal(item.attribution, "Photo by SafeContributor on Pixabay");
  assert.deepEqual(item.contributor, {
    username: "SafeContributor",
    name: "SafeContributor",
    url: "https://pixabay.com/users/SafeContributor-777/"
  });
  assert.equal(item.pageUrl, "https://pixabay.com/photos/mountain-lake-12345/");
  assert.equal(item.license, "Pixabay Content License");
  assert.equal(item.licenseUrl, "https://pixabay.com/service/license-summary/");

  let under13Calls = 0;
  const under13 = await pixabay.getPixabayFeed({
    apiKey: "test-key",
    ageTier: "UNDER_13",
    cache: false,
    fetchImpl: (async () => {
      under13Calls += 1;
      return { ok: true, json: async () => ({ hits: [] }) } as Response;
    }) as typeof fetch
  });
  assert.deepEqual(under13.items, []);
  assert.equal(under13.reason, "UNDER_13_RESTRICTED");
  assert.equal(under13Calls, 0);
});
