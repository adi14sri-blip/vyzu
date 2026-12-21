import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_FEED_HYGIENE,
  blueskyAuthorKey,
  blueskyItemKey,
  filterFeedHygiene,
  isCandidateHidden,
  isCandidateMuted,
  peerTubeAuthorKey,
  peerTubeItemKey,
  sanitizeFeedHygiene,
  toggleHygieneList,
  withHiddenItem,
  withMutedAuthor,
  withUnhiddenItem,
  withUnmutedAuthor,
  vyzuAuthorKey,
  vyzuItemKey
} from "../src/services/feed-hygiene";

test("feed hygiene keys normalize external and community authors/items", () => {
  assert.equal(blueskyAuthorKey("@NightOwl.bsky.social"), "bsky:nightowl.bsky.social");
  assert.equal(blueskyAuthorKey("  "), null);
  assert.equal(blueskyItemKey("at://did:plc:abc/app.bsky.feed.post/3k"), "bsky:item:at://did:plc:abc/app.bsky.feed.post/3k");
  assert.equal(peerTubeAuthorKey("https://FramaTube.org/", "Night Channel"), "pt:framatube.org:night channel");
  assert.equal(peerTubeAuthorKey(null, "Night Channel", "@fallback"), "pt:@fallback");
  assert.equal(peerTubeItemKey("peertube:framatube.org:vid-1", "row-1"), "pt:item:peertube:framatube.org:vid-1");
  assert.equal(peerTubeItemKey(null, "row-1"), "pt:item:row-1");
  assert.equal(vyzuAuthorKey("user_1", "Person"), "vyzu:user_1");
  assert.equal(vyzuAuthorKey(null, "Person"), "vyzu:person");
  assert.equal(vyzuItemKey("post_1"), "vyzu:item:post_1");
  assert.equal(vyzuItemKey("bad key with spaces"), null);
});

test("mute author hides every card from that author, hide removes only that card", () => {
  const a1 = { authorKeys: [blueskyAuthorKey("a.test")], itemKeys: [blueskyItemKey("post-1")] };
  const a2 = { authorKeys: [blueskyAuthorKey("a.test")], itemKeys: [blueskyItemKey("post-2")] };
  const b1 = { authorKeys: [blueskyAuthorKey("b.test")], itemKeys: [blueskyItemKey("post-3")] };

  let state = withMutedAuthor(EMPTY_FEED_HYGIENE, blueskyAuthorKey("a.test")!);
  assert.equal(isCandidateMuted(state, a1), true);
  assert.equal(isCandidateMuted(state, a2), true);
  assert.equal(isCandidateMuted(state, b1), false);
  assert.equal(isCandidateHidden(state, b1), false);

  state = withHiddenItem(state, blueskyItemKey("post-3")!);
  assert.equal(isCandidateHidden(state, b1), true);
  assert.equal(isCandidateMuted(state, b1), false);

  const feed = [a1, a2, b1];
  assert.deepEqual(
    filterFeedHygiene(feed, state, (item) => item),
    []
  );

  // Unmuting the author does not unhide the separately hidden card.
  state = withUnmutedAuthor(state, "bsky:a.test");
  assert.deepEqual(filterFeedHygiene(feed, state, (item) => item), [a1, a2]);
  state = withUnhiddenItem(state, "bsky:item:post-3");
  assert.deepEqual(filterFeedHygiene(feed, state, (item) => item), [a1, a2, b1]);
});

test("feed hygiene filtering works across mixed peers and persists deduplicated sanitized lists", () => {
  const cards = [
    { id: "vyzu-1", author: vyzuAuthorKey("user_1", "person"), item: vyzuItemKey("post_1") },
    { id: "vyzu-2", author: vyzuAuthorKey("user_2", "other"), item: vyzuItemKey("post_2") },
    { id: "pt-1", author: peerTubeAuthorKey("framatube.org", "night"), item: peerTubeItemKey("peertube:framatube.org:vid-1", "row-1") },
    { id: "pt-2", author: peerTubeAuthorKey("framatube.org", "night"), item: peerTubeItemKey("peertube:framatube.org:vid-2", "row-2") },
    { id: "bsky-1", author: blueskyAuthorKey("a.test"), item: blueskyItemKey("post-1") }
  ].map((card) => ({ id: card.id, authorKeys: [card.author], itemKeys: [card.item] }));

  let state = withMutedAuthor(EMPTY_FEED_HYGIENE, peerTubeAuthorKey("framatube.org", "night")!);
  state = withHiddenItem(state, vyzuItemKey("post_2")!);
  state = withMutedAuthor(state, blueskyAuthorKey("a.test")!);
  assert.deepEqual(filterFeedHygiene(cards, state, (card) => card).map((card) => card.id), ["vyzu-1"]);

  // Duplicate muting/hiding is idempotent and sanitization drops junk.
  assert.equal(withMutedAuthor(state, "pt:framatube.org:night"), state);
  assert.equal(withHiddenItem(state, "vyzu:item:post_2"), state);
  const clean = sanitizeFeedHygiene({
    mutedAuthors: ["bsky:a.test", "bsky:a.test", 42, "", "has spaces", null],
    hiddenItems: ["vyzu:item:post_2", "VYZU:ITEM:POST_2", "bad\nkey"]
  });
  assert.deepEqual(clean, { mutedAuthors: ["bsky:a.test"], hiddenItems: ["vyzu:item:post_2"] });

  // Toggle adds then removes the same key.
  assert.deepEqual(toggleHygieneList(["a:1"], "b:2"), ["a:1", "b:2"]);
  assert.deepEqual(toggleHygieneList(["a:1", "b:2"], "a:1"), ["b:2"]);
  // Empty state is a pass-through (same items, new array).
  const passThrough = filterFeedHygiene(cards, EMPTY_FEED_HYGIENE, (card) => card);
  assert.deepEqual(passThrough.map((card) => card.id), cards.map((card) => card.id));
});
