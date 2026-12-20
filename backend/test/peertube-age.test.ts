import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgresql://vyzu:vyzu@localhost:5432/vyzu";
process.env.JWT_ACCESS_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const peertube = require("../src/peertube.service") as typeof import("../src/peertube.service");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const age = require("../src/age.service") as typeof import("../src/age.service");

const ORIGIN = "https://peertube.example";
const ALLOWED = new Set([ORIGIN]);
const EMBED_QUERY = "title=0&warningTitle=0&peertubeLink=0&api=1";

function video(overrides: Record<string, unknown> = {}) {
  return {
    uuid: "abc-123",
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

test("PeerTube always rejects nsfw, non-zero nsfwFlags (1/2/3), and blocked keywords for every tier including adults", () => {
  const tiers = ["UNVERIFIED", "TEEN_13_17", "ADULT_18_PLUS"] as const;
  for (const tier of tiers) {
    assert.equal(peertube.isPeerTubeVideoAllowed(video({ nsfw: true }), tier), false, `${tier} nsfw:true`);
    for (const flags of [1, 2, 3]) {
      assert.equal(peertube.isPeerTubeVideoAllowed(video({ nsfwFlags: flags }), tier), false, `${tier} nsfwFlags:${flags}`);
    }
    assert.equal(peertube.isPeerTubeVideoAllowed(video({ name: "Porn compilation" }), tier), false);
    assert.equal(peertube.isPeerTubeVideoAllowed(video({ description: "Explicit adult content" }), tier), false);
    assert.equal(peertube.isPeerTubeVideoAllowed(video({ tags: ["education", "nsfw"] }), tier), false);
    assert.equal(peertube.isPeerTubeVideoAllowed(video({ name: "A calm science walkthrough" }), tier), true);
  }
  // Blocked terms must not false-positive on innocent substrings like "Sussex".
  assert.equal(peertube.containsBlockedKeyword("A walk through Sussex"), false);
});

test("UNDER_13 is blocked, UNVERIFIED defaults to strict safe categories, and TEEN filters non-safe categories", () => {
  assert.equal(peertube.isPeerTubeVideoAllowed(video(), "UNDER_13"), false);
  assert.equal(peertube.normalizePeerTubeVideo(video(), ORIGIN, "UNDER_13", { allowedOrigins: ALLOWED }), null);

  const safe = video({ category: { id: 13, label: "Education" } });
  const people = video({ category: { id: 8, label: "People" } });
  const entertainment = video({ category: { id: 10, label: "Entertainment" } });
  const lifestyle = video({ category: { label: "Lifestyle" } });

  assert.equal(peertube.isPeerTubeVideoAllowed(safe, "UNVERIFIED"), true);
  assert.equal(peertube.isPeerTubeVideoAllowed(people, "UNVERIFIED"), false);
  assert.equal(peertube.isPeerTubeVideoAllowed(entertainment, "UNVERIFIED"), false);
  assert.equal(peertube.isPeerTubeVideoAllowed(safe, "TEEN_13_17"), true);
  assert.equal(peertube.isPeerTubeVideoAllowed(lifestyle, "TEEN_13_17"), false);
  // Adults are not restricted by category, but are still covered by the global NSFW filters above.
  assert.equal(peertube.isPeerTubeVideoAllowed(people, "ADULT_18_PLUS"), true);
});

test("PeerTube items normalize into the Vyzu reel/feed shape with attribution and safe URLs", () => {
  const item = peertube.normalizePeerTubeVideo(video(), ORIGIN, "ADULT_18_PLUS", { allowedOrigins: ALLOWED });
  assert.ok(item);
  assert.equal(item.source, "peertube");
  assert.equal(item.title, "Exploring the night sky");
  assert.equal(item.descriptionSnippet, "A calm science walkthrough.");
  assert.equal(item.thumbnailUrl, `${ORIGIN}/lazy-static/thumbnails/cover.jpg`);
  assert.equal(item.watchUrl, `${ORIGIN}/w/abc-123`);
  assert.equal(item.embedUrl, `${ORIGIN}/videos/embed/abc-123?${EMBED_QUERY}`);
  assert.equal(item.shareUrl, item.watchUrl);
  assert.equal(item.duration, 312);
  assert.equal(item.channel.displayName, "Star Lab");
  assert.equal(item.instance, "peertube.example");
  assert.equal(item.licenseLabel, "Attribution");
  assert.equal(item.attribution, "@Star Lab · via PeerTube");
  assert.equal(item.author.displayName, "Star Lab");
  assert.equal(item.author.username, "star_lab");
  assert.equal(item.video.previewUrl, item.thumbnailUrl);

  // Third-party/unsafe thumbnail and watch hosts never leak into normalized URLs.
  const hostile = peertube.normalizePeerTubeVideo(
    video({ thumbnailPath: "http://127.0.0.1/secret.jpg" }),
    ORIGIN,
    "ADULT_18_PLUS",
    { allowedOrigins: ALLOWED }
  );
  assert.ok(hostile);
  assert.equal(hostile.thumbnailUrl, null);
  assert.equal(hostile.watchUrl.startsWith(ORIGIN), true);
  assert.equal(hostile.embedUrl, `${ORIGIN}/videos/embed/abc-123?${EMBED_QUERY}`);
});

test("PeerTube embedUrl is always an allowlisted HTTPS /videos/embed/ URL and rejects unsafe variants", () => {
  assert.equal(peertube.validatePeerTubeEmbedUrl(undefined, ALLOWED), null);
  assert.equal(peertube.validatePeerTubeEmbedUrl("", ALLOWED), null);

  // Generated URLs pass validation and satisfy every embed invariant.
  const safe = peertube.validatePeerTubeEmbedUrl(`${ORIGIN}/videos/embed/abc-123?${EMBED_QUERY}`, ALLOWED);
  assert.equal(safe, `${ORIGIN}/videos/embed/abc-123?${EMBED_QUERY}`);
  const parsed = new URL(safe!);
  assert.equal(parsed.protocol, "https:");
  assert.equal(parsed.origin, ORIGIN);
  assert.equal(parsed.pathname.startsWith("/videos/embed/"), true);
  assert.equal(parsed.searchParams.get("title"), "0");
  assert.equal(parsed.searchParams.get("warningTitle"), "0");
  assert.equal(parsed.searchParams.get("peertubeLink"), "0");
  assert.equal(parsed.searchParams.get("api"), "1");

  // Non-HTTPS, unlisted origins, wrong paths, non-canonical queries, hashes and credentials are rejected.
  const rejected = [
    `http://peertube.example/videos/embed/abc-123?${EMBED_QUERY}`,
    `https://evil.example/videos/embed/abc-123?${EMBED_QUERY}`,
    `https://peertube.example.evil.example/videos/embed/abc-123?${EMBED_QUERY}`,
    `https://user:pass@peertube.example/videos/embed/abc-123?${EMBED_QUERY}`,
    `https://127.0.0.1/videos/embed/abc-123?${EMBED_QUERY}`,
    `${ORIGIN}/videos/watch/abc-123?${EMBED_QUERY}`,
    `${ORIGIN}/videos/embed/abc-123`,
    `${ORIGIN}/videos/embed/abc-123?title=0&warningTitle=0&peertubeLink=0`,
    `${ORIGIN}/videos/embed/abc-123?${EMBED_QUERY}&autoplay=1`,
    `${ORIGIN}/videos/embed/abc-123?title=1&warningTitle=0&peertubeLink=0&api=1`,
    `${ORIGIN}/videos/embed/abc-123/extra?${EMBED_QUERY}`,
    `${ORIGIN}/videos/embed/abc-123?${EMBED_QUERY}#fragment`,
    `${ORIGIN}/videos/embed/..%2Fwatch?${EMBED_QUERY}`
  ];
  for (const candidate of rejected) {
    assert.equal(peertube.validatePeerTubeEmbedUrl(candidate, ALLOWED), null, candidate);
  }

  // The normalizer defaults to the curated allowlist, so an arbitrary instance never produces an embed.
  assert.equal(peertube.normalizePeerTubeVideo(video(), "https://unlisted.example", "ADULT_18_PLUS"), null);
  assert.equal(peertube.normalizePeerTubeVideo(video(), ORIGIN, "ADULT_18_PLUS"), null);
  assert.equal(peertube.buildPeerTubeEmbedUrl("https://unlisted.example", "abc-123", ALLOWED), null);
  assert.equal(peertube.buildPeerTubeEmbedUrl(ORIGIN, "../watch", ALLOWED), null);
  for (const curated of peertube.getPeerTubeInstances()) {
    const built = peertube.buildPeerTubeEmbedUrl(curated, "abc-123");
    assert.ok(built, curated);
    assert.equal(peertube.validatePeerTubeEmbedUrl(built, peertube.getPeerTubeInstances()), built);
  }
});

test("instance parsing only accepts clean public HTTPS origins and falls back to safe defaults", () => {
  assert.deepEqual(
    peertube.parsePeerTubeInstances("https://one.example/, https://two.example, http://insecure.example, https://127.0.0.1, https://localhost, https://three.example/path"),
    ["https://one.example", "https://two.example"]
  );
  assert.deepEqual(peertube.parsePeerTubeInstances("http://insecure.example"), [...peertube.DEFAULT_PEERTUBE_INSTANCES]);
  assert.deepEqual(peertube.parsePeerTubeInstances(undefined), [...peertube.DEFAULT_PEERTUBE_INSTANCES]);
});

test("PeerTube feed blocks UNDER_13 without fetching and filters/caches safe normalized items per tier", async () => {
  let fetchCalls = 0;
  const mockFetch = (async (input: RequestInfo | URL) => {
    fetchCalls += 1;
    const url = new URL(String(input));
    assert.equal(url.origin, ORIGIN);
    assert.equal(url.pathname, "/api/v1/videos");
    assert.equal(url.searchParams.get("nsfw"), "false");
    assert.equal(url.searchParams.get("sort"), "-publishedAt");
    assert.ok(Number(url.searchParams.get("count")) > 0);
    const base = video();
    return {
      ok: true,
      json: async () => ({
        data: [
          base,
          { ...base, uuid: "nsfw-video", nsfw: true },
          { ...base, uuid: "flag-video", nsfwFlags: 3 },
          { ...base, uuid: "keyword-video", name: "Sexual adult compilation" },
          { ...base, uuid: "category-video", category: { id: 10, label: "Entertainment" } }
        ]
      })
    } as Response;
  }) as typeof fetch;

  const under13 = await peertube.getPeerTubeFeed({ ageTier: "UNDER_13", fetchImpl: mockFetch, instances: [ORIGIN], cache: false });
  assert.deepEqual(under13.items, []);
  assert.equal(under13.reason, "UNDER_13_RESTRICTED");
  assert.equal(fetchCalls, 0);

  const strict = await peertube.getPeerTubeFeed({ ageTier: "UNVERIFIED", fetchImpl: mockFetch, instances: [ORIGIN], cache: false });
  assert.equal(fetchCalls, 1);
  assert.deepEqual(strict.items.map((item) => item.videoId), ["abc-123"]);
  assert.equal(strict.items[0]?.source, "peertube");
  assert.equal(strict.items[0]?.instance, "peertube.example");
  assert.equal(strict.items[0]?.embedUrl, `${ORIGIN}/videos/embed/abc-123?${EMBED_QUERY}`);
  for (const item of [...strict.items, ...(await peertube.getPeerTubeFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: mockFetch, instances: [ORIGIN], cache: false })).items]) {
    assert.ok(peertube.validatePeerTubeEmbedUrl(item.embedUrl, [ORIGIN]), item.id);
    const embed = new URL(item.embedUrl);
    assert.equal(embed.protocol, "https:");
    assert.equal(embed.origin, ORIGIN);
    assert.equal(embed.pathname.startsWith("/videos/embed/"), true);
  }

  const adult = await peertube.getPeerTubeFeed({ ageTier: "ADULT_18_PLUS", fetchImpl: mockFetch, instances: [ORIGIN], cache: false });
  assert.deepEqual(adult.items.map((item) => item.videoId).sort(), ["abc-123", "category-video"]);
});

test("age verification derives tier server-side, rejects invalid birth years, and ignores client tier fields", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  assert.equal(age.parseVerifyAgeInput({ birthYear: 2014 }, now).ageTier, "UNDER_13");
  assert.equal(age.parseVerifyAgeInput({ birthYear: 2013 }, now).ageTier, "TEEN_13_17");
  assert.equal(age.parseVerifyAgeInput({ birthYear: 2008 }, now).ageTier, "ADULT_18_PLUS");

  // Extra client-supplied claims are stripped; the server computes from birthYear alone.
  const spoofed = age.parseVerifyAgeInput({ birthYear: 2015, ageTier: "ADULT_18_PLUS", adult: true, isAdult: true }, now);
  assert.equal(spoofed.ageTier, "UNDER_13");
  assert.equal(age.parseVerifyAgeInput({ birthYear: 1999, ageTier: "UNDER_13" }, now).ageTier, "ADULT_18_PLUS");

  for (const invalid of [{}, { birthYear: 1899 }, { birthYear: 2027 }, { birthYear: "2010" }, { birthYear: 2010.5 }, null, []]) {
    assert.throws(() => age.parseVerifyAgeInput(invalid, now), undefined, JSON.stringify(invalid));
  }
});

test("restricted age tiers are locked against rapid downgrade/bypass loops", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  const under13Locked = age.decideAgeVerification({
    currentTier: "UNDER_13",
    ageVerifiedAt: new Date(now.getTime() - 60_000),
    birthYear: 2000,
    now
  });
  assert.equal(under13Locked.allowed, false);
  assert.equal(under13Locked.reason, "AGE_TIER_LOCKED");

  const teenLocked = age.decideAgeVerification({
    currentTier: "TEEN_13_17",
    ageVerifiedAt: new Date(now.getTime() - 60 * 60_000),
    birthYear: 2000,
    now
  });
  assert.equal(teenLocked.allowed, false);

  const sameTier = age.decideAgeVerification({
    currentTier: "TEEN_13_17",
    ageVerifiedAt: new Date(now.getTime() - 60_000),
    birthYear: 2012,
    now
  });
  assert.deepEqual(sameTier, { allowed: true, ageTier: "TEEN_13_17", changed: false });

  const afterCooldown = age.decideAgeVerification({
    currentTier: "TEEN_13_17",
    ageVerifiedAt: new Date(now.getTime() - age.AGE_TIER_CHANGE_COOLDOWN_MS - 1),
    birthYear: 2000,
    now
  });
  assert.deepEqual(afterCooldown, { allowed: true, ageTier: "ADULT_18_PLUS", changed: true });
});
