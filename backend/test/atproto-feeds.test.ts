import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgresql://vyzu:vyzu@localhost:5432/vyzu";
process.env.JWT_ACCESS_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const bluesky = require("../src/bluesky.service") as typeof import("../src/bluesky.service");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const peertube = require("../src/peertube.service") as typeof import("../src/peertube.service");

const TIERS = ["UNVERIFIED", "TEEN_13_17", "ADULT_18_PLUS"] as const;
const UNSAFE_LABELS = ["porn", "sexual", "nudity", "graphic-media", "nsfw"];
const PLAYLIST = "https://video.bsky.app/watch/did:plc:abc123/bafyvideo/playlist.m3u8";
const THUMB = "https://video.bsky.app/watch/did:plc:abc123/bafyvideo/thumbnail.jpg";
const FEED_URI = "at://did:plc:feedgen123/app.bsky.feed.generator/skylight-shorts";

function videoEmbed(overrides: Record<string, unknown> = {}) {
  return {
    $type: "app.bsky.embed.video#view",
    cid: "bafyvideo",
    playlist: PLAYLIST,
    thumbnail: THUMB,
    alt: "A calm timelapse of clouds over the ocean",
    aspectRatio: { width: 1080, height: 1920 },
    ...overrides
  };
}

function videoPost(rkey = "3kvid001", overrides: { post?: Record<string, unknown>; embed?: Record<string, unknown> } = {}) {
  return {
    uri: `at://did:plc:abc123/app.bsky.feed.post/${rkey}`,
    cid: "bafyreipost",
    author: {
      did: "did:plc:abc123",
      handle: "esa.int",
      displayName: "European Space Agency",
      avatar: "https://cdn.bsky.app/img/avatar/plain/did:plc:abc123/avatar@jpeg"
    },
    record: {
      $type: "app.bsky.feed.post",
      text: `Short space video ${rkey}`,
      createdAt: `2026-12-20T10:0${rkey.slice(-1)}:00.000Z`
    },
    embed: videoEmbed(),
    labels: [],
    likeCount: 12,
    replyCount: 3,
    repostCount: 4,
    indexedAt: "2026-12-20T10:00:01.000Z",
    ...overrides.post,
    ...(overrides.embed ? { embed: overrides.embed } : {})
  };
}

function textPost(rkey = "3kpost01", text = "A quiet view of the night sky from the observatory.") {
  return {
    uri: `at://did:plc:abc123/app.bsky.feed.post/${rkey}`,
    author: { did: "did:plc:abc123", handle: "esa.int", displayName: "European Space Agency" },
    record: { $type: "app.bsky.feed.post", text, createdAt: `2026-12-20T09:0${rkey.slice(-1)}:00.000Z` },
    embed: { $type: "app.bsky.embed.images#view", images: [] },
    labels: [],
    likeCount: 1,
    replyCount: 1,
    repostCount: 1
  };
}

test("AT Protocol video posts reject NSFW labels and blocked keywords globally and normalize with attribution + playlist", () => {
  for (const tier of TIERS) {
    for (const label of UNSAFE_LABELS) {
      assert.equal(bluesky.normalizeBlueskyVideoPost(videoPost("3kbad001", { post: { labels: [{ val: label }] } }), tier), null, `${tier} post label ${label}`);
      assert.equal(bluesky.normalizeBlueskyVideoPost(videoPost("3kbad002", { embed: videoEmbed({ labels: [{ val: label }] }) }), tier), null, `${tier} video label ${label}`);
    }
    // Blocked keywords in the post text or the video alt metadata are rejected too.
    assert.equal(bluesky.normalizeBlueskyVideoPost(videoPost("3kbad003", { post: { record: { text: "Explicit porn teaser", createdAt: "2026-12-20T10:00:00.000Z" } } }), tier), null, `${tier} text keyword`);
    assert.equal(bluesky.normalizeBlueskyVideoPost(videoPost("3kbad004", { embed: videoEmbed({ alt: "Sexual nudity backstage" }) }), tier), null, `${tier} alt keyword`);
  }

  // UNDER_13 is always rejected.
  assert.equal(bluesky.normalizeBlueskyVideoPost(videoPost(), "UNDER_13"), null);

  const safe = bluesky.normalizeBlueskyVideoPost(videoPost(), "ADULT_18_PLUS");
  assert.ok(safe);
  assert.equal(safe.source, "atproto_video");
  assert.equal(safe.id, "atproto_video:did:plc:abc123:3kvid001");
  assert.equal(safe.playlistUrl, PLAYLIST);
  assert.equal(safe.thumbnailUrl, THUMB);
  assert.equal(safe.originalUrl, "https://bsky.app/profile/esa.int/post/3kvid001");
  assert.equal(safe.url, safe.originalUrl);
  assert.equal(safe.attribution, "@esa.int · via AT Protocol / Bluesky");
  assert.equal(safe.video?.playlistUrl, PLAYLIST);
  assert.equal(safe.video?.width, 1080);
  assert.equal(safe.video?.height, 1920);

  // Hostile playlist/thumbnail hosts are never accepted.
  assert.equal(bluesky.normalizeBlueskyVideoPost(videoPost("3kbad005", { embed: videoEmbed({ playlist: "https://evil.example/playlist.m3u8" }) }), "ADULT_18_PLUS"), null);
  const hostileThumb = bluesky.normalizeBlueskyVideoPost(videoPost("3kvid006", { embed: videoEmbed({ thumbnail: "http://127.0.0.1/thumb.jpg" }) }), "ADULT_18_PLUS");
  assert.ok(hostileThumb);
  assert.equal(hostileThumb.thumbnailUrl, null);
});

test("AT Protocol feed generator URIs are strictly parsed", () => {
  assert.deepEqual(bluesky.parseAtprotoVideoFeeds(` ${FEED_URI} , https://evil.example/feed, at://did:plc:abc/app.bsky.feed.post/123, ${FEED_URI} `), [FEED_URI]);
  assert.deepEqual(bluesky.parseAtprotoVideoFeeds(""), []);
  assert.deepEqual(bluesky.parseAtprotoVideoFeeds(undefined), []);
});

test("AT Protocol video feed: UNDER_13 restricted without fetching; pulls curated author feeds + feed generators, filters unsafe, returns cursor", async () => {
  let fetchCalls = 0;
  const requested: URL[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    fetchCalls += 1;
    const url = new URL(String(input));
    assert.equal(url.origin, "https://public.api.bsky.app");
    requested.push(url);
    if (url.pathname === "/xrpc/app.bsky.feed.getAuthorFeed") {
      assert.equal(url.searchParams.get("actor"), "esa.int");
      return {
        ok: true,
        json: async () => ({
          cursor: "author-next",
          feed: [
            { post: videoPost("3kvid001") },
            { post: videoPost("3kbad001", { post: { labels: [{ val: "porn" }] } }) },
            { post: videoPost("3kbad002", { embed: videoEmbed({ alt: "nudity explicit" }) }) },
            { post: textPost("3kpost01") },
            { post: videoPost("3kvid002"), reply: { parent: {} } }
          ]
        })
      } as Response;
    }
    assert.equal(url.pathname, "/xrpc/app.bsky.feed.getFeed");
    assert.equal(url.searchParams.get("feed"), FEED_URI);
    return {
      ok: true,
      json: async () => ({
        cursor: "feed-next",
        feed: [
          { post: videoPost("3kvid003") },
          { post: videoPost("3kbad003", { post: { record: { text: "Sexual adult content", createdAt: "2026-12-20T10:00:00.000Z" } } }) }
        ]
      })
    } as Response;
  }) as typeof fetch;

  const under13 = await bluesky.getAtprotoVideoFeed({ ageTier: "UNDER_13", fetchImpl: mockFetch, handles: ["esa.int"], feeds: [FEED_URI], cache: false });
  assert.deepEqual(under13.items, []);
  assert.equal(under13.reason, "UNDER_13_RESTRICTED");
  assert.equal(under13.source, "atproto_video");
  assert.equal(fetchCalls, 0);

  const feed = await bluesky.getAtprotoVideoFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: mockFetch, handles: ["esa.int"], feeds: [FEED_URI], cache: false });
  assert.equal(feed.source, "atproto_video");
  assert.equal(feed.cursor, "feed-next");
  assert.deepEqual(feed.items.map((item) => item.id).sort(), [
    "atproto_video:did:plc:abc123:3kvid001",
    "atproto_video:did:plc:abc123:3kvid003"
  ]);
  for (const item of feed.items) {
    assert.equal(item.source, "atproto_video");
    assert.ok(item.playlistUrl?.startsWith("https://video.bsky.app/"));
    assert.ok(item.thumbnailUrl);
    assert.match(item.attribution, /^@esa\.int · via AT Protocol \/ Bluesky$/);
  }

  // A cursor is forwarded to both getAuthorFeed and getFeed so deeper pages are fetched.
  requested.length = 0;
  await bluesky.getAtprotoVideoFeed({ ageTier: "UNVERIFIED", fetchImpl: mockFetch, handles: ["esa.int"], feeds: [FEED_URI], cursor: "feed-next", cache: false });
  assert.ok(requested.length >= 2);
  for (const url of requested) assert.equal(url.searchParams.get("cursor"), "feed-next");
});

test("Rotating seed returns distinct batches for ATProto video, Bluesky text, and PeerTube feeds; cursor pages are distinct", async () => {
  // ATProto video: six safe videos in one author feed → seed rotation changes the batch order.
  const videoPosts = ["3kvid101", "3kvid102", "3kvid103", "3kvid104", "3kvid105", "3kvid106"].map((rkey) => videoPost(rkey));
  const videoFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const cursor = url.searchParams.get("cursor");
    if (cursor === "page-2") {
      return { ok: true, json: async () => ({ cursor: null, feed: [{ post: videoPost("3kvid201") }] }) } as Response;
    }
    return { ok: true, json: async () => ({ cursor: "page-2", feed: videoPosts.map((post) => ({ post })) }) } as Response;
  }) as typeof fetch;

  const first = await bluesky.getAtprotoVideoFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: videoFetch, handles: ["esa.int"], feeds: [], limit: 3, seed: 1, cache: false });
  const second = await bluesky.getAtprotoVideoFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: videoFetch, handles: ["esa.int"], feeds: [], limit: 3, seed: 4, cache: false });
  assert.equal(first.items.length, 3);
  assert.equal(second.items.length, 3);
  assert.notDeepEqual(first.items.map((item) => item.id), second.items.map((item) => item.id));
  assert.equal(first.cursor, "page-2");
  const page2 = await bluesky.getAtprotoVideoFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: videoFetch, handles: ["esa.int"], feeds: [], limit: 3, cursor: "page-2", cache: false });
  assert.deepEqual(page2.items.map((item) => item.id), ["atproto_video:did:plc:abc123:3kvid201"]);
  assert.equal(page2.cursor, null);

  // Bluesky text feed: rotating seed returns a different first page and forwards cursor.
  const textPosts = ["3kpost11", "3kpost12", "3kpost13", "3kpost14", "3kpost15", "3kpost16"].map((rkey) => textPost(rkey));
  const seenCursors: Array<string | null> = [];
  const textFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const cursor = url.searchParams.get("cursor");
    seenCursors.push(cursor);
    if (cursor === "text-page-2") {
      return { ok: true, json: async () => ({ cursor: null, feed: [{ post: textPost("3kpost21") }] }) } as Response;
    }
    return { ok: true, json: async () => ({ cursor: "text-page-2", feed: textPosts.map((post) => ({ post })) }) } as Response;
  }) as typeof fetch;

  const textA = await bluesky.getBlueskyFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: textFetch, handles: ["esa.int"], limit: 3, seed: 2, cache: false });
  const textB = await bluesky.getBlueskyFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: textFetch, handles: ["esa.int"], limit: 3, seed: 5, cache: false });
  assert.notDeepEqual(textA.items.map((item) => item.id), textB.items.map((item) => item.id));
  assert.equal(textA.cursor, "text-page-2");
  const textPage2 = await bluesky.getBlueskyFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: textFetch, handles: ["esa.int"], limit: 3, cursor: "text-page-2", cache: false });
  assert.deepEqual(textPage2.items.map((item) => item.id), ["bluesky:did:plc:abc123:3kpost21"]);
  assert.ok(seenCursors.includes("text-page-2"));

  // PeerTube: seed rotates a 6-video pool and cursor walks the `start` offset.
  const ORIGIN = "https://peertube.example";
  const seenStarts: Array<string | null> = [];
  const peerFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const start = url.searchParams.get("start");
    seenStarts.push(start);
    const base = {
      nsfw: false,
      nsfwFlags: 0,
      category: { id: 13, label: "Education" },
      licence: { id: 1, label: "Attribution" },
      channel: { name: "star_lab", displayName: "Star Lab" },
      tags: ["science"],
      duration: 100,
      views: 1,
      thumbnailPath: "/lazy-static/thumbnails/cover.jpg"
    };
    const ids = start === "12" ? ["pt-page-two"] : ["pt-1", "pt-2", "pt-3", "pt-4", "pt-5", "pt-6"];
    return {
      ok: true,
      json: async () => ({
        data: ids.map((uuid, index) => ({
          ...base,
          uuid,
          shortUUID: uuid,
          name: `Science clip ${uuid}`,
          description: "A calm science walkthrough.",
          publishedAt: `2026-12-${10 + index}T10:00:00.000Z`
        }))
      })
    } as Response;
  }) as typeof fetch;

  const peerA = await peertube.getPeerTubeFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: peerFetch, instances: [ORIGIN], limit: 3, seed: 1, cache: false });
  const peerB = await peertube.getPeerTubeFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: peerFetch, instances: [ORIGIN], limit: 3, seed: 4, cache: false });
  assert.equal(peerA.items.length, 3);
  assert.notDeepEqual(peerA.items.map((item) => item.videoId), peerB.items.map((item) => item.videoId));
  assert.equal(peerA.cursor, "12");
  const peerPage2 = await peertube.getPeerTubeFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: peerFetch, instances: [ORIGIN], limit: 3, cursor: peerA.cursor, cache: false });
  assert.deepEqual(peerPage2.items.map((item) => item.videoId), ["pt-page-two"]);
  assert.ok(seenStarts.includes("12"));
});
