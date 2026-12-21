import assert from "node:assert/strict";
import test from "node:test";
import {
  applyRestoredVault,
  configureVaultStorage,
  createMemoryVaultAdapter,
  emptyVaultSnapshot,
  MAX_SAVED_POINTERS,
  MAX_WATCHED_POINTERS,
  readActiveVault,
  recordWatchedPointer,
  removeSavedPointer,
  sanitizeMediaPointers,
  upsertSavedPointer,
  type MediaPointer
} from "../src/services/local-vault";
import { recordTasteSignal, resetMyTaste, searchPointers, mergePointers, parsePeerTubePointer, peerTubeEmbedUrlForPointer } from "../src/services/taste-store";
import { readVaultTaste } from "../src/services/local-vault";
import { tasteItemFromPointer } from "../src/services/taste-store";

const POINTER_KEYS = ["authorHandle", "externalId", "id", "source", "tags", "thumbnailUrl", "title", "watchedAt"];

function pointer(patch: Partial<MediaPointer> & { id: string }): MediaPointer {
  return {
    source: "peertube",
    externalId: `peertube:video.example:${patch.id}`,
    title: "Tech gadget review",
    authorHandle: "maker",
    thumbnailUrl: "https://video.example/thumb.jpg",
    tags: ["tech", "gadget"],
    watchedAt: "2026-12-20T10:00:00.000Z",
    ...patch
  };
}

test("watched/saved pointers only accept the tiny whitelist — video blobs, OTPs and unknown keys are dropped", () => {
  const dirty = {
    id: "reel_1",
    source: "peertube",
    externalId: "peertube:video.example:abc123",
    title: "  My   Video  ",
    authorHandle: "@Maker",
    thumbnailUrl: "https://video.example/thumb.jpg",
    tags: ["Tech", "#demo", "bad tag!", "tech"],
    watchedAt: "2026-12-20T10:00:00.000Z",
    // The following must never enter the vault.
    videoBlob: "data:video/mp4;base64,AAAAAAAAAAAAAAAAAAAAAAAA",
    buffer: "raw-video-bytes",
    streamUrl: "https://video.example/stream.mp4",
    embedUrl: "<iframe src=...></iframe>",
    otp: "123456",
    otpCode: "654321",
    accessCode: "999888",
    unknownKey: { nested: "nope" }
  };
  const [clean] = sanitizeMediaPointers([dirty]);
  assert.ok(clean);
  assert.deepEqual(Object.keys(clean).sort(), POINTER_KEYS);
  assert.equal(clean.id, "reel_1");
  assert.equal(clean.source, "peertube");
  assert.equal(clean.externalId, "peertube:video.example:abc123");
  assert.equal(clean.title, "My Video");
  assert.equal(clean.authorHandle, "Maker");
  assert.equal(clean.thumbnailUrl, "https://video.example/thumb.jpg");
  assert.deepEqual(clean.tags, ["tech", "demo"]);
  assert.equal(clean.watchedAt, "2026-12-20T10:00:00.000Z");

  const serialized = JSON.stringify(clean);
  for (const secret of ["videoBlob", "base64", "AAAAAAAA", "raw-video", "streamUrl", "embedUrl", "iframe", "otp", "123456", "654321", "999888", "accessCode", "unknownKey", "nope"]) {
    assert.ok(!serialized.includes(secret), `pointer leaked ${secret}`);
  }
  assert.ok(Buffer.byteLength(serialized, "utf8") < 350, `pointer should stay tiny, got ${Buffer.byteLength(serialized, "utf8")} bytes`);

  // Non-https thumbnails, non-whitelisted sources, bad ids and junk entries are rejected.
  assert.equal(sanitizeMediaPointers([{ ...dirty, thumbnailUrl: "http://video.example/thumb.jpg" }])[0]?.thumbnailUrl, null);
  assert.equal(sanitizeMediaPointers([{ ...dirty, thumbnailUrl: "javascript:alert(1)" }])[0]?.thumbnailUrl, null);
  assert.deepEqual(sanitizeMediaPointers([{ ...dirty, source: "youtube" }]), []);
  assert.deepEqual(sanitizeMediaPointers([{ ...dirty, id: "bad id!" }]), []);
  assert.deepEqual(sanitizeMediaPointers([{ ...dirty, externalId: "bad id!" }]), []);
  assert.deepEqual(sanitizeMediaPointers([null, "string", 42, [], { id: "reel_2" }]), []);
  assert.deepEqual(sanitizeMediaPointers("not-an-array"), []);
  assert.deepEqual(sanitizeMediaPointers([{ ...dirty, tags: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"] }])[0]?.tags.length, 8);
  assert.deepEqual(sanitizeMediaPointers([{ ...dirty, title: "   " }])[0]?.title, "Untitled");
});

test("watched pointers are stored only as tiny metadata inside the AES-GCM encrypted vault", async () => {
  const adapter = createMemoryVaultAdapter();
  configureVaultStorage(adapter);

  const saved = await recordWatchedPointer({
    ...pointer({ id: "reel_secret_watch", source: "peertube", title: "Secret Tech Video" }),
    // Extra runtime fields are stripped before encryption.
    ...({ videoBlob: "data:video/mp4;base64,VIDEOBYTES", otp: "123456", streamUrl: "https://video.example/stream.mp4" } as object)
  } as MediaPointer);
  assert.ok(saved);
  assert.deepEqual(Object.keys(saved).sort(), POINTER_KEYS);

  // The raw local storage record is an encrypted envelope, never readable metadata or media.
  const rawVault = String(adapter.peek("active") ?? "");
  assert.equal(typeof adapter.peek("active"), "string");
  for (const secret of ["Secret Tech Video", "reel_secret_watch", "peertube:video.example", "maker", "VIDEOBYTES", "base64", "123456", "stream.mp4"]) {
    assert.ok(!rawVault.includes(secret), `encrypted vault leaked ${secret}`);
  }

  const snapshot = await readActiveVault();
  assert.ok(snapshot);
  assert.equal(snapshot.watchedPointers.length, 1);
  assert.deepEqual(snapshot.savedPointers, []);
  const stored = snapshot.watchedPointers[0];
  assert.ok(stored);
  assert.deepEqual(Object.keys(stored).sort(), POINTER_KEYS);
  const storedBytes = Buffer.byteLength(JSON.stringify(stored), "utf8");
  assert.ok(storedBytes < 350, `stored pointer should be tiny, got ${storedBytes} bytes`);
  for (const forbidden of ["videoBlob", "VIDEOBYTES", "base64", "otp", "123456", "streamUrl", "stream.mp4"]) {
    assert.ok(!JSON.stringify(stored).includes(forbidden));
  }
  assert.equal(snapshot.taste.signals, 0);
  assert.deepEqual(snapshot.taste.topics, {});

  // Invalid pointers never touch the vault.
  assert.equal(await recordWatchedPointer({ ...pointer({ id: "bad id!" }) }), null);
  assert.equal((await readActiveVault())?.watchedPointers.length, 1);
});

test("watched and saved pointers dedupe on id, cap their lists and keep Recent after un-saving", async () => {
  configureVaultStorage(createMemoryVaultAdapter());
  const first = pointer({ id: "reel_a", title: "First title" });
  const second = pointer({ id: "reel_b", title: "Second" });

  await recordWatchedPointer(first);
  await recordWatchedPointer(second);
  let snapshot = await readActiveVault();
  assert.deepEqual(snapshot?.watchedPointers.map((entry) => entry.id), ["reel_b", "reel_a"]);

  // Re-watching moves the pointer to the front and updates its metadata (no duplicate).
  await recordWatchedPointer({ ...first, title: "First title updated", watchedAt: "2026-12-21T09:00:00.000Z" });
  snapshot = await readActiveVault();
  assert.deepEqual(snapshot?.watchedPointers.map((entry) => entry.id), ["reel_a", "reel_b"]);
  assert.equal(snapshot?.watchedPointers[0]?.title, "First title updated");

  // Saving adds to Saved AND refreshes the single Watched entry (no duplicate).
  await upsertSavedPointer(second);
  snapshot = await readActiveVault();
  assert.deepEqual(snapshot?.savedPointers.map((entry) => entry.id), ["reel_b"]);
  assert.deepEqual(snapshot?.watchedPointers.map((entry) => entry.id), ["reel_b", "reel_a"]);
  assert.equal(snapshot?.watchedPointers.length, 2);

  // Un-saving removes only from Saved; the item stays in Recent / Watched.
  await removeSavedPointer("reel_b");
  snapshot = await readActiveVault();
  assert.deepEqual(snapshot?.savedPointers, []);
  assert.deepEqual(snapshot?.watchedPointers.map((entry) => entry.id), ["reel_b", "reel_a"]);

  // Recent / Watched is capped; newest first.
  for (let index = 0; index < MAX_WATCHED_POINTERS + 8; index += 1) {
    await recordWatchedPointer(pointer({ id: `reel_cap_${index}`, externalId: `peertube:video.example:cap_${index}` }));
  }
  snapshot = await readActiveVault();
  assert.equal(snapshot?.watchedPointers.length, MAX_WATCHED_POINTERS);
  assert.equal(snapshot?.watchedPointers[0]?.id, `reel_cap_${MAX_WATCHED_POINTERS + 7}`);
  assert.ok(MAX_SAVED_POINTERS >= MAX_WATCHED_POINTERS);

  // Saving is capped independently.
  for (let index = 0; index < MAX_SAVED_POINTERS + 5; index += 1) {
    await upsertSavedPointer(pointer({ id: `reel_saved_${index}`, externalId: `peertube:video.example:saved_${index}` }));
  }
  snapshot = await readActiveVault();
  assert.equal(snapshot?.savedPointers.length, MAX_SAVED_POINTERS);
  assert.equal(snapshot?.savedPointers[0]?.id, `reel_saved_${MAX_SAVED_POINTERS + 4}`);
});

test("restoring a tampered snapshot strips video blobs/OTPs and keeps only whitelisted pointer fields", async () => {
  configureVaultStorage(createMemoryVaultAdapter());
  const tampered = emptyVaultSnapshot({
    watchedPointers: [
      {
        ...pointer({ id: "reel_restore" }),
        videoBlob: "data:video/mp4;base64,BLOB",
        otp: "123456"
      } as unknown as MediaPointer,
      { id: "bad id!", source: "vyzu", externalId: "x", title: "x", authorHandle: "", thumbnailUrl: null, tags: [], watchedAt: "2026-12-20T10:00:00.000Z" }
    ],
    savedPointers: [{ ...pointer({ id: "reel_restore_saved" }), otpCode: "654321" } as unknown as MediaPointer]
  });
  const restored = await applyRestoredVault(tampered);
  assert.equal(restored.watchedPointers.length, 1);
  assert.equal(restored.watchedPointers[0]?.id, "reel_restore");
  assert.deepEqual(Object.keys(restored.watchedPointers[0] ?? {}).sort(), POINTER_KEYS);
  assert.deepEqual(Object.keys(restored.savedPointers[0] ?? {}).sort(), POINTER_KEYS);
  const serialized = JSON.stringify(restored);
  for (const secret of ["BLOB", "base64", "123456", "654321", "otp", "videoBlob"]) {
    assert.ok(!serialized.includes(secret), `restored vault leaked ${secret}`);
  }
});

test("Search Vyzu finds local Watched/Saved pointers by title, author and #tag", () => {
  const tech = pointer({ id: "reel_tech", title: "Tech Gadget Review", authorHandle: "maker", tags: ["tech", "gadget"], watchedAt: "2026-12-20T10:00:00.000Z" });
  const pasta = pointer({ id: "reel_pasta", title: "Pasta Night", authorHandle: "chef", tags: ["food"], watchedAt: "2026-12-19T10:00:00.000Z" });

  assert.deepEqual(searchPointers([pasta, tech], "tech").map((entry) => entry.id), ["reel_tech"]);
  assert.deepEqual(searchPointers([pasta, tech], "#gadget").map((entry) => entry.id), ["reel_tech"]);
  assert.deepEqual(searchPointers([pasta, tech], "@maker").map((entry) => entry.id), ["reel_tech"]);
  assert.deepEqual(searchPointers([pasta, tech], "PASTA").map((entry) => entry.id), ["reel_pasta"]);
  assert.deepEqual(searchPointers([pasta, tech], "tech review").map((entry) => entry.id), ["reel_tech"]);
  assert.deepEqual(searchPointers([pasta, tech], "tech pasta"), []);
  assert.deepEqual(searchPointers([pasta, tech], "   "), []);
  assert.deepEqual(searchPointers([pasta, tech], "zzzz"), []);
  assert.equal(searchPointers([pasta, tech], "e", 1).length, 1);

  // Saved wins over Watched for duplicate ids; order is Saved first then unique Watched.
  const techSaved = { ...tech, title: "Tech Gadget Review (saved)" };
  const merged = mergePointers([pasta, tech], [techSaved]);
  assert.deepEqual(merged.map((entry) => entry.id), ["reel_tech", "reel_pasta"]);
  assert.equal(merged[0]?.title, "Tech Gadget Review (saved)");

  // Pointers convert to taste items and PeerTube embed URLs without any stored stream blob.
  const tasteItem = tasteItemFromPointer(tech);
  assert.equal(tasteItem.id, "reel_tech");
  assert.equal(tasteItem.source, "peertube");
  assert.equal(tasteItem.creator, "maker");
  assert.deepEqual(tasteItem.tags, ["tech", "gadget"]);

  const parsed = parsePeerTubePointer(tech);
  assert.deepEqual(parsed, { instance: "video.example", videoId: "reel_tech" });
  assert.equal(
    peerTubeEmbedUrlForPointer(tech),
    "https://video.example/videos/embed/reel_tech?title=0&warningTitle=0&peertubeLink=0&api=1"
  );
  assert.deepEqual(parsePeerTubePointer({ ...tech, source: "vyzu" }), null);
  assert.deepEqual(parsePeerTubePointer({ ...tech, externalId: "peertube:bad instance!:abc" }), null);
  assert.deepEqual(parsePeerTubePointer({ ...tech, externalId: "peertube:video.example" }), null);
  assert.equal(peerTubeEmbedUrlForPointer({ ...tech, externalId: "https://evil.example/watch" }), null);
});

test("Reset My Taste wipes taste weights/hidden items but keeps tiny Watched pointers in the vault", async () => {
  configureVaultStorage(createMemoryVaultAdapter());
  const watched = pointer({ id: "reel_keep", title: "Still in Recent" });
  await recordWatchedPointer(watched);
  await recordTasteSignal("like", tasteItemFromPointer(watched));
  await recordTasteSignal("report", tasteItemFromPointer(pointer({ id: "reel_reported", externalId: "peertube:video.example:reported", tags: ["food"] })));

  let taste = await readVaultTaste();
  assert.ok((taste.topics.tech ?? 0) > 0);
  assert.equal(taste.hiddenItems.length, 1);

  await resetMyTaste();
  taste = await readVaultTaste();
  assert.deepEqual(taste.topics, {});
  assert.deepEqual(taste.hiddenItems, []);
  assert.equal(taste.signals, 0);

  const snapshot = await readActiveVault();
  assert.deepEqual(snapshot?.watchedPointers.map((entry) => entry.id), ["reel_keep"]);
  assert.equal(snapshot?.watchedPointers[0]?.title, "Still in Recent");
});
