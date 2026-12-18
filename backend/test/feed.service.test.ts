import assert from "node:assert/strict";
import test from "node:test";
import { rankFeed } from "../src/feed.service";

test("feed ranking prioritizes engagement and followed creators, then freshness", () => {
  const now = Date.now();
  const posts = [
    { id: "fresh", authorId: "stranger", publishedAt: new Date(now), _count: { reactions: 0, comments: 0, reposts: 0 } },
    { id: "followed", authorId: "friend", publishedAt: new Date(now - 60 * 60_000), _count: { reactions: 3, comments: 2, reposts: 1 } },
    { id: "old", authorId: "stranger", publishedAt: new Date(now - 48 * 60 * 60_000), _count: { reactions: 1, comments: 0, reposts: 0 } }
  ];
  assert.deepEqual(rankFeed(posts, new Set(["friend"]), now).map((post) => post.id), ["followed", "fresh", "old"]);
});

test("feed ranking is deterministic for equal scores and timestamps", () => {
  const createdAt = new Date("2026-01-01T00:00:00Z");
  const posts = ["vyzu-b", "vyzu-a"].map((id) => ({
    id,
    authorId: "creator",
    publishedAt: createdAt,
    _count: { reactions: 0, comments: 0, reposts: 0 }
  }));
  assert.deepEqual(rankFeed(posts, new Set()).map((post) => post.id), ["vyzu-a", "vyzu-b"]);
});
