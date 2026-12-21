import assert from "node:assert/strict";
import test from "node:test";
import {
  TASTE_DISCOVERY_SHARE,
  TASTE_HALF_LIFE_DAYS,
  TASTE_MATCH_SHARE,
  TASTE_SIGNAL_WEIGHTS,
  applyTasteSignal,
  applyTasteUndo,
  blendTasteScore,
  containsNsfwSignal,
  decayTasteWeights,
  emptyTasteState,
  effectiveTasteWeights,
  isAgeAllowed,
  isTasteItemHidden,
  itemMatchesMood,
  rankTasteItems,
  resetTasteState,
  sanitizeTasteState,
  scoreTasteItem,
  topTasteTopics,
  type TasteItem,
  type TasteState
} from "../src/services/taste-engine";
import {
  configureVaultStorage,
  createMemoryVaultAdapter,
  readActiveVault,
  readVaultTaste
} from "../src/services/local-vault";
import { recordTasteSignal, resetMyTaste, tasteItemFromReel } from "../src/services/taste-store";
import { vyzuItemKey } from "../src/services/feed-hygiene";
import type { ReelItem } from "../src/services/api";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-21T12:00:00.000Z");

function item(patch: Partial<TasteItem> & { id: string }): TasteItem {
  return { source: "vyzu", ...patch };
}

function reel(patch: Partial<ReelItem> & { id: string }): ReelItem {
  return {
    id: patch.id,
    source: "vyzu",
    caption: "#tech gadget demo",
    tags: ["tech"],
    sound: "original",
    createdAt: new Date(NOW).toISOString(),
    shareUrl: null,
    author: {
      id: "author_1",
      username: "maker",
      displayName: "Maker",
      avatarUrl: null,
      isVerified: false,
      following: false,
      isSelf: false
    },
    video: { assetId: "asset_1", playbackUrl: null, previewUrl: null, width: null, height: null },
    likes: 0,
    comments: 0,
    views: 0,
    liked: false,
    saved: false,
    following: false,
    ...patch
  };
}

test("taste signal weights match the product spec: Like +3, Save/Open +2, Skip/Hide/Not interested -4, Report -10", () => {
  assert.equal(TASTE_SIGNAL_WEIGHTS.like, 3);
  assert.equal(TASTE_SIGNAL_WEIGHTS.save, 2);
  assert.equal(TASTE_SIGNAL_WEIGHTS.open, 2);
  assert.equal(TASTE_SIGNAL_WEIGHTS.skip, -4);
  assert.equal(TASTE_SIGNAL_WEIGHTS.hide, -4);
  assert.equal(TASTE_SIGNAL_WEIGHTS.not_interested, -4);
  assert.equal(TASTE_SIGNAL_WEIGHTS.report, -10);

  const tech = item({ id: "vyzu:r1", source: "vyzu", creator: "maker", tags: ["tech"], title: "Gadget" });
  let state: TasteState = emptyTasteState(NOW);

  state = applyTasteSignal(state, "like", tech, NOW);
  assert.equal(state.topics.tech, 3);
  assert.equal(state.creators.maker, 3);
  assert.equal(state.sources.vyzu, 3);
  assert.equal(state.signals, 1);

  state = applyTasteSignal(state, "save", tech, NOW);
  assert.equal(state.topics.tech, 5);
  assert.equal(state.signals, 2);

  state = applyTasteSignal(state, "open", tech, NOW);
  assert.equal(state.topics.tech, 7);
  assert.equal(state.signals, 3);

  // Un-like / un-save balance the toggle back out.
  state = applyTasteUndo(state, "like", tech, NOW);
  state = applyTasteUndo(state, "save", tech, NOW);
  assert.equal(state.topics.tech, 2);
  assert.equal(state.sources.vyzu, 2);

  state = applyTasteSignal(state, "not_interested", tech, NOW);
  assert.equal(state.topics.tech, -2);
  // Un-like/un-save balance weights but are not counted as new signals.
  assert.equal(state.signals, 4);

  state = applyTasteSignal(state, "skip", tech, NOW);
  assert.equal(state.topics.tech, -6);
  state = applyTasteSignal(state, "hide", tech, NOW);
  assert.equal(state.topics.tech, -10);

  // Report adds -10 AND permanently hides the item locally.
  state = applyTasteSignal(state, "report", tech, NOW);
  assert.equal(state.topics.tech, -20);
  assert.equal(state.signals, 7);
  assert.ok(isTasteItemHidden(state, "vyzu:r1"));
  assert.equal(topTasteTopics(state).length, 0);
});

test("gentle time decay halves weights every 21 days and applies before the next signal", () => {
  assert.equal(TASTE_HALF_LIFE_DAYS, 21);
  const tech = item({ id: "vyzu:decay", creator: "maker", tags: ["tech"] });
  let state = emptyTasteState(NOW);
  state = applyTasteSignal(state, "like", tech, NOW);
  state = applyTasteSignal(state, "like", tech, NOW);
  state = applyTasteSignal(state, "like", tech, NOW);
  assert.equal(state.topics.tech, 9);

  // Half-life: after 21 days the weight is exactly half.
  const afterHalfLife = effectiveTasteWeights(state, NOW + TASTE_HALF_LIFE_DAYS * DAY);
  assert.ok(Math.abs((afterHalfLife.topics.tech ?? 0) - 4.5) < 0.001);

  // After 42 days it is a quarter.
  const afterTwoHalfLives = decayTasteWeights(state, NOW + TASTE_HALF_LIFE_DAYS * 2 * DAY);
  assert.ok(Math.abs((afterTwoHalfLives.topics.tech ?? 0) - 2.25) < 0.001);

  // A signal 21 days later decays the old weight first, then adds +3.
  const next = applyTasteSignal(state, "like", tech, NOW + TASTE_HALF_LIFE_DAYS * DAY);
  assert.ok(Math.abs((next.topics.tech ?? 0) - 7.5) < 0.001);
  assert.equal(next.updatedAt, new Date(NOW + TASTE_HALF_LIFE_DAYS * DAY).toISOString());

  // The clock never decays backwards.
  const same = decayTasteWeights(state, NOW - DAY);
  assert.equal(same.topics.tech, 9);
});

test("ranking blends 70% taste match + 30% fresh discovery (and decays older discovery)", () => {
  assert.equal(TASTE_MATCH_SHARE, 0.7);
  assert.equal(TASTE_DISCOVERY_SHARE, 0.3);
  assert.equal(blendTasteScore(1, 0), 0.7);
  assert.equal(blendTasteScore(0, 1), 0.3);
  assert.ok(Math.abs(blendTasteScore(0.8, 0.4) - (0.7 * 0.8 + 0.3 * 0.4)) < 1e-9);
  assert.equal(blendTasteScore(2, -1), 0.7);

  const fresh = item({ id: "vyzu:fresh", tags: ["tech"], createdAt: new Date(NOW).toISOString() });
  const old = item({ id: "vyzu:fresh", tags: ["tech"], createdAt: new Date(NOW - 30 * DAY).toISOString() });
  const freshScore = scoreTasteItem(fresh, emptyTasteState(NOW), NOW);
  const oldScore = scoreTasteItem(old, emptyTasteState(NOW), NOW);
  // Same id/taste match, but fresher content gets a higher discovery slice.
  assert.ok(freshScore.discovery > oldScore.discovery);
  assert.ok(freshScore.score > oldScore.score);
  assert.ok(Math.abs(freshScore.score - blendTasteScore(freshScore.match, freshScore.discovery)) < 1e-12);
});

test("For You re-ranks with taste + discovery while Latest keeps the original order", () => {
  const now = NOW;
  const tech = item({ id: "vyzu:tech", source: "vyzu", creator: "maker", tags: ["tech"], description: "#tech", createdAt: new Date(now).toISOString() });
  const other = item({ id: "vyzu:other", source: "vyzu", creator: "maker", tags: ["cooking"], description: "#cooking", createdAt: new Date(now).toISOString() });
  const third = item({ id: "vyzu:third", source: "vyzu", creator: "maker", tags: ["travel"], description: "#travel", createdAt: new Date(now).toISOString() });

  let state = emptyTasteState(now);
  for (let index = 0; index < 3; index += 1) state = applyTasteSignal(state, "like", tech, now);

  const forYou = rankTasteItems([other, third, tech], state, { now, mode: "forYou" });
  assert.equal(forYou[0]?.item.id, "vyzu:tech");
  assert.equal(forYou[0]?.score.reason, "Because you like #tech");
  assert.ok((forYou[0]?.score.score ?? 0) > (forYou[1]?.score.score ?? 0));
  // Unrelated items do not get a "Because you like" chip.
  assert.equal(forYou[1]?.score.reason, null);

  const latest = rankTasteItems([other, third, tech], state, { now, mode: "latest" });
  assert.deepEqual(latest.map((entry) => entry.item.id), ["vyzu:other", "vyzu:third", "vyzu:tech"]);
  // Taste reason chips are only produced for For You, not Latest.
  assert.equal(latest.every((entry) => entry.score.reason === null), true);

  // A repaired negative signal (Not interested -4) pushes a topic down.
  let downvoted = state;
  for (let index = 0; index < 4; index += 1) downvoted = applyTasteSignal(downvoted, "not_interested", tech, now);
  const afterNegative = rankTasteItems([other, tech], downvoted, { now, mode: "forYou" });
  assert.equal(afterNegative[0]?.item.id, "vyzu:other");
  assert.ok((afterNegative.find((entry) => entry.item.id === "vyzu:tech")?.score.match ?? 1) < 0.5);
});

test("zero-NSFW safety and AgeTier always override positive taste weights", () => {
  const nsfwTagged = item({ id: "vyzu:nsfw-tag", tags: ["tech", "nsfw"], title: "Gadget review" });
  const nsfwTitled = item({ id: "vyzu:nsfw-title", tags: ["tech"], title: "Tech porn compilation" });
  const nsfwFlagged = item({ id: "vyzu:nsfw-flag", tags: ["tech"], isNsfw: true });
  const safeTech = item({ id: "vyzu:safe", tags: ["tech"], title: "Clean gadget review" });
  assert.equal(containsNsfwSignal(nsfwTagged), true);
  assert.equal(containsNsfwSignal(nsfwTitled), true);
  assert.equal(containsNsfwSignal(nsfwFlagged), true);
  assert.equal(containsNsfwSignal(safeTech), false);

  // Even after 30 Likes (+90) on the unsafe items' topic/creator/source, they stay blocked.
  let state = emptyTasteState(NOW);
  for (let index = 0; index < 30; index += 1) {
    state = applyTasteSignal(state, "like", { ...nsfwTagged, tags: ["tech", "nsfw"], title: "clean" }, NOW);
    state = applyTasteSignal(state, "like", { ...nsfwFlagged }, NOW);
  }
  const ranked = rankTasteItems([nsfwTagged, nsfwTitled, nsfwFlagged, safeTech], state, { now: NOW, mode: "forYou" });
  assert.deepEqual(ranked.map((entry) => entry.item.id), ["vyzu:safe"]);
  assert.equal(scoreTasteItem(nsfwTagged, state, NOW).allowed, false);
  assert.equal(scoreTasteItem(nsfwTitled, state, NOW).allowed, false);
  assert.equal(scoreTasteItem(nsfwFlagged, state, NOW).allowed, false);

  // AgeTier gate: explicit adult/teen ratings can never be unlocked by taste.
  const adult = item({ id: "vyzu:adult", tags: ["tech"], ageRating: "adult" });
  const teen = item({ id: "vyzu:teen", tags: ["tech"], ageRating: "teen" });
  const general = item({ id: "vyzu:general", tags: ["tech"], ageRating: "general" });
  assert.equal(isAgeAllowed(general, "UNVERIFIED"), true);
  assert.equal(isAgeAllowed(teen, "UNVERIFIED"), false);
  assert.equal(isAgeAllowed(adult, "UNVERIFIED"), false);
  assert.equal(isAgeAllowed(teen, "UNDER_13"), false);
  assert.equal(isAgeAllowed(adult, "UNDER_13"), false);
  assert.equal(isAgeAllowed(teen, "TEEN_13_17"), true);
  assert.equal(isAgeAllowed(adult, "TEEN_13_17"), false);
  assert.equal(isAgeAllowed(adult, "ADULT_18_PLUS"), true);

  assert.deepEqual(
    rankTasteItems([adult, teen, general], state, { now: NOW, viewerTier: "UNVERIFIED" }).map((entry) => entry.item.id),
    ["vyzu:general"]
  );
  assert.deepEqual(
    rankTasteItems([adult, teen, general], state, { now: NOW, viewerTier: "TEEN_13_17" }).map((entry) => entry.item.id).sort(),
    ["vyzu:general", "vyzu:teen"]
  );
  assert.equal(rankTasteItems([adult, teen, general], state, { now: NOW, viewerTier: "ADULT_18_PLUS" }).length, 3);
});

test("reported items are permanently hidden locally until taste is reset", () => {
  const reported = item({ id: "vyzu:reported", tags: ["tech"], title: "Reported item" });
  const fine = item({ id: "vyzu:fine", tags: ["tech"], title: "Fine item" });
  let state = emptyTasteState(NOW);
  state = applyTasteSignal(state, "like", reported, NOW);
  state = applyTasteSignal(state, "report", reported, NOW);
  assert.ok(isTasteItemHidden(state, "vyzu:reported"));
  assert.deepEqual(rankTasteItems([reported, fine], state, { now: NOW }).map((entry) => entry.item.id), ["vyzu:fine"]);

  const reset = resetTasteState(NOW);
  assert.equal(reset.signals, 0);
  assert.deepEqual(reset.topics, {});
  assert.deepEqual(reset.hiddenItems, []);
  assert.equal(isTasteItemHidden(reset, "vyzu:reported"), false);
  assert.equal(rankTasteItems([reported, fine], reset, { now: NOW }).length, 2);
});

test("sanitizeTasteState drops unknown keys, invalid ids, NaN weights and reports", () => {
  const dirty = sanitizeTasteState({
    version: 1,
    updatedAt: "not-a-date",
    topics: { tech: 4, "bad topic!": 10, nope: Number.NaN },
    sources: { vyzu: 2, "open-web": 1, unknown: 99 },
    creators: { "@Maker": 3, "bad creator": 4 },
    hiddenItems: ["vyzu:ok", "vyzu:ok", "bad id!", 42],
    signals: -5,
    uploadedProfile: { adId: "never" },
    otp: "123456"
  } as unknown);
  assert.equal(dirty.topics.tech, 4);
  assert.equal(dirty.topics["bad topic!"], undefined);
  assert.equal(dirty.topics.nope, undefined);
  assert.deepEqual(dirty.sources, { vyzu: 2, openweb: 1 });
  assert.equal(dirty.creators.maker, 3);
  assert.equal(dirty.creators["bad creator"], undefined);
  assert.deepEqual(dirty.hiddenItems, ["vyzu:ok"]);
  assert.equal(dirty.signals, 0);
  assert.equal((dirty as unknown as Record<string, unknown>).uploadedProfile, undefined);
  assert.equal((dirty as unknown as Record<string, unknown>).otp, undefined);

  // A future/unknown version resets rather than guessing at its shape.
  const future = sanitizeTasteState({ version: 99, topics: { tech: 9 }, hiddenItems: ["vyzu:x"] } as unknown, NOW);
  assert.deepEqual(future.topics, {});
  assert.deepEqual(future.hiddenItems, []);
});

test("mood/topic filter matches tags, hashtags and keywords and combines with For You ranking", () => {
  assert.equal(itemMatchesMood(item({ id: "a", tags: ["tech"] }), "tech"), true);
  assert.equal(itemMatchesMood(item({ id: "b", title: "A calm sunset by the ocean" }), "calm"), true);
  assert.equal(itemMatchesMood(item({ id: "c", description: "Learn #math fast" }), "learning"), true);
  assert.equal(itemMatchesMood(item({ id: "d", tags: ["cooking"] }), "music"), false);
  assert.equal(itemMatchesMood(item({ id: "d", tags: ["cooking"] }), "all"), true);
  assert.equal(itemMatchesMood(item({ id: "e", tags: ["learncoding"] }), "learning"), true);

  const tech = item({ id: "vyzu:m-tech", tags: ["tech"], title: "#tech" });
  const music = item({ id: "vyzu:m-music", tags: ["music"], title: "#music" });
  const calm = item({ id: "vyzu:m-calm", tags: ["calm"], title: "#calm" });
  let state = emptyTasteState(NOW);
  for (let index = 0; index < 3; index += 1) state = applyTasteSignal(state, "like", tech, NOW);

  assert.deepEqual(
    rankTasteItems([tech, music, calm], state, { now: NOW, mood: "music", mode: "forYou" }).map((entry) => entry.item.id),
    ["vyzu:m-music"]
  );
  // Mood "all" keeps every safe item, ranked with tech first.
  assert.equal(rankTasteItems([tech, music, calm], state, { now: NOW, mood: "all", mode: "forYou" })[0]?.item.id, "vyzu:m-tech");
});

test("taste signals, hidden items and Reset My Taste persist only in the encrypted local vault", async () => {
  const adapter = createMemoryVaultAdapter();
  configureVaultStorage(adapter);

  const first = reel({ id: "reel_tech_1", caption: "#tech new gadget", tags: ["tech"], title: "Tech gadget" });
  const second = reel({ id: "reel_food_1", caption: "#food pasta", tags: ["food"], title: "Pasta" });
  const mapped = tasteItemFromReel(first);
  assert.equal(mapped.id, vyzuItemKey(first.id));
  assert.ok(mapped.tags?.includes("tech"));

  await recordTasteSignal("like", mapped, NOW);
  await recordTasteSignal("report", tasteItemFromReel(second), NOW);
  let taste = await readVaultTaste();
  assert.equal(taste.topics.tech, 3);
  assert.equal(taste.signals, 2);
  assert.ok(taste.hiddenItems.length === 1);

  // Raw storage is an AES-GCM envelope: no readable topic, id or title.
  const rawVault = String(adapter.peek("active") ?? "");
  for (const secret of ["tech", "reel_tech_1", "Pasta", "food"]) {
    assert.ok(!rawVault.includes(secret), `encrypted vault leaked ${secret}`);
  }

  // Reset My Taste wipes every weight + hidden item in the encrypted vault.
  await resetMyTaste(NOW + 1000);
  taste = await readVaultTaste();
  assert.deepEqual(taste.topics, {});
  assert.deepEqual(taste.creators, {});
  assert.deepEqual(taste.sources, {});
  assert.deepEqual(taste.hiddenItems, []);
  assert.equal(taste.signals, 0);
  const snapshot = await readActiveVault();
  assert.ok(snapshot);
  assert.deepEqual(snapshot.taste.topics, {});
  assert.deepEqual(snapshot.taste.hiddenItems, []);
});
