import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgresql://vyzu:vyzu@localhost:5432/vyzu";
process.env.JWT_ACCESS_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const comments = require("../src/external-comments.service") as typeof import("../src/external-comments.service");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const interactions = require("../src/external-interactions.service") as typeof import("../src/external-interactions.service");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sync = require("../src/external-sync.service") as typeof import("../src/external-sync.service");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const errors = require("../src/errors") as typeof import("../src/errors");

const INSTANCES = ["https://framatube.org"];
type SourceDb = import("../src/external-interactions.service").ExternalSourceDb;
type Store = import("../src/external-interactions.service").ExternalInteractionStore;

function peertubeVideo(overrides: Record<string, unknown> = {}) {
  return {
    uuid: "vid-123",
    shortUUID: "short123",
    name: "Exploring the night sky",
    description: "<p>A calm science walkthrough.</p>",
    nsfw: false,
    nsfwFlags: 0,
    category: { id: 13, label: "Education" },
    licence: { id: 1, label: "Attribution" },
    channel: { name: "star_lab", displayName: "Star Lab" },
    tags: ["science", "astronomy"],
    duration: 312,
    views: 42,
    thumbnailPath: "/lazy-static/thumbnails/cover.jpg",
    publishedAt: "2026-12-19T10:00:00.000Z",
    ...overrides
  };
}

function peertubeThreads() {
  return [
    {
      comment: {
        id: 101,
        text: "<p>Lovely <b>timelapse</b> &amp; great narration!</p><script>alert(1)</script>",
        createdAt: "2026-12-19T11:00:00.000Z",
        account: { name: "starfan", displayName: "Star Fan", host: "framatube.org" }
      },
      children: [
        {
          comment: {
            id: 102,
            text: "Agreed — the ending was beautiful.",
            createdAt: "2026-12-19T11:05:00.000Z",
            account: { name: "luna", displayName: "Luna", host: "framatube.org" }
          },
          children: []
        }
      ]
    },
    {
      comment: {
        id: 103,
        text: "Check out my porn collection",
        createdAt: "2026-12-19T11:10:00.000Z",
        account: { name: "spammer", displayName: "Spammer", host: "framatube.org" }
      },
      children: []
    }
  ];
}

function jsonResponse(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 404, json: async () => body } as unknown as Response;
}

async function expectHttpError(promise: Promise<unknown>, status: number, label: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof errors.HttpError, `${label}: expected HttpError`);
    assert.equal((error as InstanceType<typeof errors.HttpError>).status, status, label);
    return true;
  });
}

function bskyPost(overrides: Record<string, unknown> = {}) {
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
    labels: [],
    likeCount: 42,
    replyCount: 7,
    repostCount: 5,
    indexedAt: "2026-12-20T10:00:01.000Z",
    ...overrides
  };
}

function reply(uriSuffix: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    post: bskyPost({
      uri: `at://did:plc:reply${uriSuffix}/app.bsky.feed.post/3k${uriSuffix}`,
      author: {
        did: `did:plc:reply${uriSuffix}`,
        handle: `reply${uriSuffix}.bsky.social`,
        displayName: `Reply ${uriSuffix}`,
        avatar: "https://cdn.bsky.app/img/avatar/plain/did:plc:abc123/avatar@jpeg"
      },
      record: {
        $type: "app.bsky.feed.post",
        text,
        createdAt: "2026-12-20T10:05:00.000Z"
      },
      ...extra
    }),
    replies: []
  };
}

test("sanitizePlainText strips markup, scripts and entities into safe plain text", () => {
  const cleaned = comments.sanitizePlainText("<p>Hello <b>world</b></p><script>alert('x')</script><img src=x onerror=alert(1)> &amp; &lt;b&gt;friends&lt;/b&gt;");
  assert.equal(cleaned.includes("<"), false);
  assert.equal(cleaned.includes(">"), false);
  assert.equal(cleaned.includes("script"), false);
  assert.equal(cleaned.includes("alert"), false);
  assert.ok(cleaned.includes("Hello world"));
  assert.ok(cleaned.includes("&"));
  assert.ok(cleaned.includes("friends"));
  assert.equal(comments.sanitizePlainText("x".repeat(5000)).length, 1000);
  assert.equal(comments.sanitizePlainText(null), "");
});

test("PeerTube comments reject unsafe hosts and invalid ids before any fetch", async () => {
  let fetchCalls = 0;
  const fetchImpl = (async () => {
    fetchCalls += 1;
    return jsonResponse({});
  }) as unknown as typeof fetch;

  for (const host of [
    "evil.example",
    "localhost",
    "127.0.0.1",
    "framatube.org@evil.example",
    "framatube.org:8443",
    "framatube.org/path",
    "http://framatube.org",
    "framatube.org.evil.example"
  ]) {
    await expectHttpError(
      comments.getPeerTubeComments({
        instance: host,
        videoId: "vid-123",
        ageTier: "ADULT_18_PLUS",
        fetchImpl,
        instances: INSTANCES,
        cache: false
      }),
      400,
      `host ${host}`
    );
  }
  for (const id of ["../etc/passwd", "bad id", "x".repeat(80), "vid/123", ""]) {
    await expectHttpError(
      comments.getPeerTubeComments({
        instance: "framatube.org",
        videoId: id,
        ageTier: "ADULT_18_PLUS",
        fetchImpl,
        instances: INSTANCES,
        cache: false
      }),
      400,
      `videoId ${id}`
    );
  }
  assert.equal(fetchCalls, 0);
});

test("PeerTube comments block UNDER_13, NSFW sources, and filter blocked-keyword comments", async () => {
  const requested: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    if (url.includes("/comment-threads")) return jsonResponse(peertubeThreads());
    return jsonResponse(peertubeVideo());
  }) as unknown as typeof fetch;

  const under13 = await comments.getPeerTubeComments({
    instance: "framatube.org",
    videoId: "vid-123",
    ageTier: "UNDER_13",
    fetchImpl,
    instances: INSTANCES,
    cache: false
  });
  assert.equal(under13.reason, "UNDER_13_RESTRICTED");
  assert.equal(under13.items.length, 0);
  assert.equal(requested.length, 0, "UNDER_13 must never trigger a network fetch");

  const nsfwFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/comment-threads")) return jsonResponse([]);
    return jsonResponse(peertubeVideo({ nsfw: true }));
  }) as unknown as typeof fetch;
  const unsafe = await comments.getPeerTubeComments({
    instance: "framatube.org",
    videoId: "vid-123",
    ageTier: "ADULT_18_PLUS",
    fetchImpl: nsfwFetch,
    instances: INSTANCES,
    cache: false
  });
  assert.equal(unsafe.reason, "UNSAFE_SOURCE");
  assert.equal(unsafe.items.length, 0);

  const result = await comments.getPeerTubeComments({
    instance: "framatube.org",
    videoId: "vid-123",
    ageTier: "TEEN_13_17",
    fetchImpl,
    instances: INSTANCES,
    cache: false
  });
  assert.equal(result.externalId, "peertube:framatube.org:vid-123");
  assert.equal(result.total, result.items.length);
  assert.equal(result.items.length, 2, "only sanitized safe comments remain");
  assert.ok(result.items.every((item) => item.origin === "origin"));
  assert.equal(result.items[0]?.body, "Lovely timelapse & great narration!");
  assert.equal(result.items[0]?.parentId, null);
  assert.equal(result.items[1]?.parentId, "peertube:framatube.org:101");
  assert.ok(result.items.every((item) => !item.body.includes("<")));
  assert.ok(result.items.every((item) => !item.body.toLowerCase().includes("porn")));
  assert.ok(requested.every((url) => url.startsWith("https://framatube.org/api/v1/videos/")));
});

test("Bluesky thread proxy validates URIs, blocks unsafe roots, and filters replies", async () => {
  let fetchCalls = 0;
  const fetchImpl = (async () => {
    fetchCalls += 1;
    return jsonResponse({});
  }) as unknown as typeof fetch;
  for (const uri of ["", "https://evil.example/post/1", "at://bad did/app.bsky.feed.post/abc", "at://did:plc:abc123/app.bsky.feed.like/abc"]) {
    await expectHttpError(comments.getBlueskyThread({ uri, ageTier: "ADULT_18_PLUS", fetchImpl, cache: false }), 400, uri);
  }
  assert.equal(fetchCalls, 0);

  const under13 = await comments.getBlueskyThread({
    uri: "at://did:plc:abc123/app.bsky.feed.post/3kabc123",
    ageTier: "UNDER_13",
    fetchImpl,
    cache: false
  });
  assert.equal(under13.reason, "UNDER_13_RESTRICTED");
  assert.equal(fetchCalls, 0);

  let requestedUrl = "";
  const threadFetch = (async (input: string | URL | Request) => {
    requestedUrl = String(input);
    const unsafeReplies = [
      reply("1", "<p>Beautiful shot &amp; great work</p>"),
      reply("2", "This is porn spam"),
      reply("3", "Safe text with an unsafe label", { labels: [{ val: "nudity", src: "did:plc:mod" }] })
    ];
    return jsonResponse({
      thread: {
        post: bskyPost(),
        replies: unsafeReplies
      }
    });
  }) as unknown as typeof fetch;

  const result = await comments.getBlueskyThread({
    uri: "at://did:plc:ABC123/app.bsky.feed.post/3kabc123",
    ageTier: "UNVERIFIED",
    fetchImpl: threadFetch,
    cache: false
  });
  assert.equal(result.externalId, "bluesky:did:plc:abc123:3kabc123");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.body, "Beautiful shot & great work");
  assert.equal(result.items[0]?.origin, "origin");
  assert.ok(requestedUrl.startsWith("https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?"));
  assert.ok(requestedUrl.includes("parentHeight=0"));

  const unsafeRootFetch = (async () => jsonResponse({
    thread: { post: bskyPost({ labels: [{ val: "porn", src: "did:plc:mod" }] }), replies: [reply("1", "Nice")] }
  })) as unknown as typeof fetch;
  const unsafeRoot = await comments.getBlueskyThread({
    uri: "at://did:plc:abc123/app.bsky.feed.post/3kabc123",
    ageTier: "ADULT_18_PLUS",
    fetchImpl: unsafeRootFetch,
    cache: false
  });
  assert.equal(unsafeRoot.reason, "UNSAFE_SOURCE");
  assert.equal(unsafeRoot.items.length, 0);
});

function createMemoryStore(): Store {
  const reactions = new Set<string>();
  const bookmarks = new Map<string, import("../src/external-interactions.service").ExternalBookmarkRecord>();
  const comments = new Map<string, import("../src/external-interactions.service").VyzuExternalComment>();
  const users: Record<string, { username: string; displayName: string }> = {
    u1: { username: "ada", displayName: "Ada" },
    u2: { username: "lin", displayName: "Lin" }
  };
  let seq = 0;
  const k = (source: SourceDb, externalId: string) => `${source}:${externalId}`;
  return {
    persistent: true,
    async like(source, externalId, userId) { reactions.add(`${k(source, externalId)}|${userId}`); },
    async unlike(source, externalId, userId) { reactions.delete(`${k(source, externalId)}|${userId}`); },
    async hasLiked(source, externalId, userId) { return reactions.has(`${k(source, externalId)}|${userId}`); },
    async countLikes(source, externalId) {
      let count = 0;
      for (const key of reactions) if (key.startsWith(`${k(source, externalId)}|`)) count += 1;
      return count;
    },
    async countLikesFor(items) {
      const map = new Map<string, number>();
      for (const item of items) map.set(k(item.source, item.externalId), await this.countLikes(item.source, item.externalId));
      return map;
    },
    async likedAmong(items, userId) {
      const set = new Set<string>();
      for (const item of items) if (reactions.has(`${k(item.source, item.externalId)}|${userId}`)) set.add(k(item.source, item.externalId));
      return set;
    },
    async bookmark(source, externalId, userId, meta) {
      const key = `${k(source, externalId)}|${userId}`;
      const existing = bookmarks.get(key);
      bookmarks.set(key, {
        source,
        externalId,
        title: meta?.title !== undefined && meta?.title !== null ? meta.title : existing?.title ?? null,
        url: meta?.url !== undefined && meta?.url !== null ? meta.url : existing?.url ?? null,
        thumbnailUrl: meta?.thumbnailUrl !== undefined && meta?.thumbnailUrl !== null ? meta.thumbnailUrl : existing?.thumbnailUrl ?? null,
        createdAt: existing?.createdAt ?? new Date().toISOString()
      });
    },
    async unbookmark(source, externalId, userId) { bookmarks.delete(`${k(source, externalId)}|${userId}`); },
    async hasBookmarked(source, externalId, userId) { return bookmarks.has(`${k(source, externalId)}|${userId}`); },
    async bookmarkedAmong(items, userId) {
      const set = new Set<string>();
      for (const item of items) if (bookmarks.has(`${k(item.source, item.externalId)}|${userId}`)) set.add(k(item.source, item.externalId));
      return set;
    },
    async listBookmarks(userId, limit) {
      return [...bookmarks.entries()]
        .filter(([key]) => key.endsWith(`|${userId}`))
        .map(([, value]) => value)
        .slice(0, limit);
    },
    async createComment(input) {
      if (input.parentId) {
        const parent = comments.get(input.parentId);
        if (!parent || parent.source !== input.source || parent.externalId !== input.externalId) return null;
      }
      seq += 1;
      const author = users[input.authorId] ?? { username: "user", displayName: "User" };
      const created: import("../src/external-interactions.service").VyzuExternalComment = {
        id: `cmt${seq}`,
        source: input.source,
        externalId: input.externalId,
        parentId: input.parentId,
        body: input.body,
        createdAt: new Date().toISOString(),
        author: { id: input.authorId, username: author.username, displayName: author.displayName, avatarUrl: null }
      };
      comments.set(created.id, created);
      return created;
    },
    async listComments(source, externalId) {
      return [...comments.values()]
        .filter((comment) => comment.source === source && comment.externalId === externalId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async countComments(source, externalId) {
      return [...comments.values()].filter((comment) => comment.source === source && comment.externalId === externalId).length;
    },
    async findComment(source, externalId, commentId) {
      const found = comments.get(commentId);
      if (!found || found.source !== source || found.externalId !== externalId) return null;
      return { id: found.id, parentId: found.parentId };
    },
    async softDeleteComment(commentId, authorId) {
      const found = comments.get(commentId);
      if (!found || found.author.id !== authorId) return false;
      comments.delete(commentId);
      return true;
    }
  };
}

test("source and externalId parsing rejects unsupported or malformed values", () => {
  assert.equal(interactions.parseExternalSource("PeerTube").db, "PEERTUBE");
  assert.equal(interactions.parseExternalSource("bluesky").db, "BLUESKY");
  assert.equal(interactions.parseExternalSource("open-web").db, "OPEN_WEB");
  assert.throws(() => interactions.parseExternalSource("mastodon"), errors.HttpError);
  assert.equal(interactions.parseExternalId("bluesky:did:plc:abc:rkey"), "bluesky:did:plc:abc:rkey");
  for (const bad of ["", "ab", "has space", "semi;colon", "<script>", "x".repeat(201)]) {
    assert.throws(() => interactions.parseExternalId(bad), errors.HttpError, bad);
  }
});

test("native likes, bookmarks and batch summaries persist per (source, externalId) with accurate counts", async () => {
  const store = createMemoryStore();
  const like1 = await interactions.likeExternalItem(store, { source: "PEERTUBE", externalId: "peertube:framatube.org:vid-123", userId: "u1" });
  assert.equal(like1.likedByMe, true);
  assert.equal(like1.vyzuLikesCount, 1);
  assert.deepEqual(like1.originSync, { synced: false, provider: "PEERTUBE", reason: "NOT_CONNECTED" });

  // Idempotent repeat like does not inflate the count.
  const again = await interactions.likeExternalItem(store, { source: "PEERTUBE", externalId: "peertube:framatube.org:vid-123", userId: "u1" });
  assert.equal(again.vyzuLikesCount, 1);
  const other = await interactions.likeExternalItem(store, { source: "PEERTUBE", externalId: "peertube:framatube.org:vid-123", userId: "u2" });
  assert.equal(other.vyzuLikesCount, 2);

  // Same id under a different source is a distinct item.
  const blue = await interactions.likeExternalItem(store, { source: "BLUESKY", externalId: "peertube:framatube.org:vid-123", userId: "u1" });
  assert.equal(blue.vyzuLikesCount, 1);

  const summary = await interactions.getExternalInteractionSummary(store, {
    source: "PEERTUBE",
    externalId: "peertube:framatube.org:vid-123",
    userId: "u1"
  });
  assert.deepEqual(
    { count: summary.vyzuLikesCount, liked: summary.likedByMe, bookmarked: summary.bookmarkedByMe, comments: summary.commentsCount },
    { count: 2, liked: true, bookmarked: false, comments: 0 }
  );

  const unlike = await interactions.unlikeExternalItem(store, { source: "PEERTUBE", externalId: "peertube:framatube.org:vid-123", userId: "u1" });
  assert.equal(unlike.likedByMe, false);
  assert.equal(unlike.vyzuLikesCount, 1);
  const unlikeAgain = await interactions.unlikeExternalItem(store, { source: "PEERTUBE", externalId: "peertube:framatube.org:vid-123", userId: "u1" });
  assert.equal(unlikeAgain.vyzuLikesCount, 1);

  const saved = await interactions.bookmarkExternalItem(store, {
    source: "BLUESKY",
    externalId: "bluesky:did:plc:abc123:3kabc123",
    userId: "u1",
    title: "<b>Night sky</b>",
    url: "https://bsky.app/profile/esa.int/post/3kabc123",
    thumbnailUrl: "javascript:alert(1)"
  });
  assert.equal(saved.bookmarkedByMe, true);
  assert.deepEqual(saved.originSync, { synced: false, provider: "BLUESKY", reason: "NOT_CONNECTED" });
  const bookmarks = await interactions.getExternalBookmarks(store, "u1");
  assert.equal(bookmarks.items.length, 1);
  assert.equal(bookmarks.items[0]?.title, "Night sky");
  assert.equal(bookmarks.items[0]?.thumbnailUrl, null, "non-https thumbnail urls are rejected");

  const batch = await interactions.getBatchInteractionSummaries(store, {
    userId: "u2",
    items: [
      { source: "peertube", externalId: "peertube:framatube.org:vid-123" },
      { source: "peertube", externalId: "peertube:framatube.org:vid-123" },
      { source: "bluesky", externalId: "bluesky:did:plc:abc123:3kabc123" },
      { source: "open-web", externalId: "openweb:item-1" }
    ]
  });
  assert.equal(batch.length, 3, "duplicates collapse to one summary");
  const peerSummary = batch.find((item) => item.source === "PEERTUBE");
  assert.equal(peerSummary?.vyzuLikesCount, 1);
  assert.equal(peerSummary?.likedByMe, true);
  const blueSummary = batch.find((item) => item.source === "BLUESKY");
  assert.equal(blueSummary?.bookmarkedByMe, false, "bookmarks are per user");
  assert.equal(blueSummary?.vyzuLikesCount, 0);

  const removed = await interactions.unbookmarkExternalItem(store, {
    source: "BLUESKY",
    externalId: "bluesky:did:plc:abc123:3kabc123",
    userId: "u1"
  });
  assert.equal(removed.bookmarkedByMe, false);
  assert.equal((await interactions.getExternalBookmarks(store, "u1")).items.length, 0);
});

test("Vyzu community comments sanitize input, enforce keyword rules, persist replies, and never claim origin sync", async () => {
  const store = createMemoryStore();
  const externalId = "peertube:framatube.org:vid-123";

  await expectHttpError(
    interactions.createVyzuExternalComment(store, { source: "PEERTUBE", externalId, userId: "u1", body: "   " }),
    400,
    "blank comment"
  );
  await expectHttpError(
    interactions.createVyzuExternalComment(store, { source: "PEERTUBE", externalId, userId: "u1", body: "buy my porn now" }),
    400,
    "blocked keyword"
  );
  await expectHttpError(
    interactions.createVyzuExternalComment(store, { source: "PEERTUBE", externalId, userId: "u1", body: "Reply", parentId: "missing-parent" }),
    404,
    "missing parent"
  );

  const first = await interactions.createVyzuExternalComment(store, {
    source: "PEERTUBE",
    externalId,
    userId: "u1",
    body: "<p>Great in-app comment &amp; thanks!</p><script>alert(1)</script>"
  });
  assert.equal(first.comment.body, "Great in-app comment & thanks!");
  assert.equal(first.commentsCount, 1);
  assert.equal(first.originSync.synced, false);
  assert.equal(first.originSync.reason, "NOT_CONNECTED");

  const replyResult = await interactions.createVyzuExternalComment(store, {
    source: "PEERTUBE",
    externalId,
    userId: "u2",
    body: "Replying inside Vyzu",
    parentId: first.comment.id
  });
  assert.equal(replyResult.comment.parentId, first.comment.id);
  assert.equal(replyResult.commentsCount, 2);

  const listed = await interactions.listExternalComments(store, { source: "PEERTUBE", externalId });
  assert.equal(listed.total, 2);
  assert.equal(listed.items.length, 2);
  assert.equal(listed.items.some((item) => item.author.displayName === "Lin"), true);

  // Another source or item never sees these comments.
  const otherItem = await interactions.listExternalComments(store, { source: "BLUESKY", externalId });
  assert.equal(otherItem.total, 0);

  const wrongUserDelete = await interactions.deleteVyzuExternalComment(store, {
    source: "PEERTUBE",
    externalId,
    commentId: first.comment.id,
    userId: "u2"
  }).catch((error: unknown) => error);
  assert.ok(wrongUserDelete instanceof errors.HttpError);
  assert.equal((wrongUserDelete as InstanceType<typeof errors.HttpError>).status, 403);

  const removed = await interactions.deleteVyzuExternalComment(store, {
    source: "PEERTUBE",
    externalId,
    commentId: first.comment.id,
    userId: "u1"
  });
  assert.equal(removed.deleted, true);
  assert.equal(removed.commentsCount, 1);
});

test("syncToOrigin stub always reports not synced and never performs a write", async () => {
  const notConnected = await sync.syncToOrigin({ provider: "BLUESKY", action: "like", externalId: "bluesky:did:plc:abc:rkey" });
  assert.deepEqual(notConnected, { synced: false, provider: "BLUESKY", reason: "NOT_CONNECTED" });
  const notImplemented = await sync.syncToOrigin({
    provider: "PEERTUBE",
    action: "comment",
    externalId: "peertube:framatube.org:vid-123",
    connectedAccountId: "acct_123",
    body: "hello"
  });
  assert.deepEqual(notImplemented, { synced: false, provider: "PEERTUBE", reason: "NOT_IMPLEMENTED" });
});
