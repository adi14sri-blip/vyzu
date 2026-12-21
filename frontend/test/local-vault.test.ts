import assert from "node:assert/strict";
import test from "node:test";
import {
  bindVaultFirebaseUid,
  configureVaultStorage,
  createMemoryVaultAdapter,
  createVyzuBackup,
  decryptString,
  emptyVaultSnapshot,
  encryptString,
  exportVyzuBackup,
  mirrorBookmarks,
  mirrorConversations,
  mirrorDraft,
  mirrorMessages,
  mirrorMyNote,
  mirrorNotes,
  mirrorProfile,
  parseVyzuBackup,
  readActiveVault,
  readPreferences,
  removeVaultBookmark,
  restoreVyzuBackup,
  sanitizeBookmarks,
  upsertVaultBookmark,
  writePreferences,
  type VaultSnapshot
} from "../src/services/local-vault";
import type { ConversationSummary, ExternalBookmark, InboxMessage, InboxNote, UserProfile } from "../src/services/api";

const profile: UserProfile = {
  id: "user_alice",
  username: "alice_vault",
  displayName: "Alice Vault"
};

const conversation: ConversationSummary = {
  id: "conv_1",
  title: "Secret chat",
  kind: "DIRECT",
  members: [
    { userId: "user_alice", user: profile },
    { userId: "user_bob", user: { id: "user_bob", username: "bob", displayName: "Bob" } }
  ],
  messages: []
};

const message: InboxMessage = {
  id: "msg_1",
  conversationId: "conv_1",
  senderId: "user_alice",
  body: "private chat message that must never be readable on disk",
  createdAt: "2026-12-20T10:00:00.000Z",
  kind: "TEXT",
  source: "vyzu"
};

const note: InboxNote = {
  id: "note_1",
  body: "Saved Vault note body",
  createdAt: "2026-12-20T10:01:00.000Z",
  expiresAt: "2026-12-21T10:01:00.000Z",
  user: { id: "user_bob", username: "bob", displayName: "Bob" }
};

const preferences = {
  theme: "light",
  density: "cozy",
  localModelUrl: "http://localhost:11434/v1",
  aiEnabled: true
};

const PASSPHRASE = "correct horse battery staple";

async function seedVault() {
  await mirrorProfile(profile);
  await writePreferences(preferences);
  await mirrorConversations([conversation]);
  await mirrorMessages(conversation.id, [message]);
  await mirrorNotes([note]);
  await mirrorMyNote("A little saved note");
  await mirrorDraft(conversation.id, "half-written encrypted draft");
}

test("AES-GCM encrypt -> decrypt round-trip hides plaintext and rejects a wrong key", async () => {
  const key = await globalThis.crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const envelope = await encryptString(key, "sensitive plaintext payload");
  assert.equal(envelope.v, 1);
  assert.equal(envelope.alg, "AES-GCM-256");
  assert.ok(!JSON.stringify(envelope).includes("sensitive"));
  assert.equal(await decryptString(key, envelope), "sensitive plaintext payload");

  const otherKey = await globalThis.crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  await assert.rejects(() => decryptString(otherKey, envelope));
});

test("local vault mirrors profile, chats, messages, notes, drafts and preferences as encrypted records", async () => {
  const adapter = createMemoryVaultAdapter();
  configureVaultStorage(adapter);
  await seedVault();

  const snapshot = await readActiveVault();
  assert.ok(snapshot);
  assert.equal(snapshot.ownerId, profile.id);
  assert.equal(snapshot.profile?.username, profile.username);
  assert.deepEqual(snapshot.conversations, [conversation]);
  assert.deepEqual(snapshot.messages[conversation.id], [message]);
  assert.deepEqual(snapshot.notes, [note]);
  assert.equal(snapshot.myNote, "A little saved note");
  assert.equal(snapshot.drafts[conversation.id], "half-written encrypted draft");
  assert.deepEqual(snapshot.preferences, preferences);
  assert.deepEqual(await readPreferences(), preferences);

  // Raw local storage holds only AES-GCM envelopes, never readable payloads.
  const rawVault = adapter.peek("active");
  const rawPreferences = adapter.peek("preferences");
  assert.equal(typeof rawVault, "string");
  assert.equal(typeof rawPreferences, "string");
  for (const secret of ["private chat", "Saved Vault note", "alice_vault", "half-written", "localhost:11434", "light"]) {
    assert.ok(!String(rawVault).includes(secret), `vault record leaked ${secret}`);
  }
  assert.ok(!String(rawPreferences).includes("localhost:11434"));
  assert.ok(!String(rawPreferences).includes("light"));
});

test(".vyzu backup round-trips through a fresh device and rejects wrong passphrases", async () => {
  const deviceA = createMemoryVaultAdapter();
  configureVaultStorage(deviceA);
  await seedVault();
  await bindVaultFirebaseUid("firebase_uid_alice");

  const backupText = await exportVyzuBackup(PASSPHRASE);
  assert.match(backupText, /"format":"vyzu-backup"/);
  assert.ok(!backupText.includes("private chat"));
  assert.ok(!backupText.includes("Saved Vault note"));
  assert.ok(!backupText.includes("alice_vault"));
  assert.ok(!backupText.includes("localhost:11434"));

  const original = await readActiveVault();
  assert.ok(original);

  // Wrong passphrase is rejected and does not touch the existing vault.
  await assert.rejects(() => parseVyzuBackup(backupText, "definitely the wrong passphrase"), /Wrong passphrase or corrupted backup/);
  await assert.rejects(() => restoreVyzuBackup(backupText, "definitely the wrong passphrase"), /Wrong passphrase or corrupted backup/);
  assert.deepEqual(await readActiveVault(), original);

  // Restore onto a brand-new phone/fresh database.
  const deviceB = createMemoryVaultAdapter();
  configureVaultStorage(deviceB);
  assert.equal(await readActiveVault(), null);
  const restored = await restoreVyzuBackup(backupText, PASSPHRASE);
  assert.equal(restored.profile?.username, "alice_vault");
  assert.equal(restored.conversations.length, 1);
  assert.equal(restored.conversations[0]?.title, "Secret chat");
  assert.equal(restored.messages["conv_1"]?.[0]?.body, message.body);
  assert.equal(restored.notes[0]?.body, "Saved Vault note body");
  assert.equal(restored.myNote, "A little saved note");
  assert.equal(restored.drafts["conv_1"], "half-written encrypted draft");
  assert.deepEqual(restored.preferences, preferences);

  const onDisk = await readActiveVault();
  assert.deepEqual(onDisk?.conversations, [conversation]);
  assert.deepEqual(await readPreferences(), preferences);
  // Imported files cannot assert a Firebase identity binding by themselves.
  assert.equal(onDisk?.firebaseUid, null);
});

test(".vyzu backup validation rejects malformed files, short passphrases and tampering", async () => {
  const adapter = createMemoryVaultAdapter();
  configureVaultStorage(adapter);
  await seedVault();

  await assert.rejects(() => createVyzuBackup(emptyVaultSnapshot(), "short"), /at least 8 characters/);
  const backupText = await exportVyzuBackup(PASSPHRASE);

  await assert.rejects(() => parseVyzuBackup("not a backup", PASSPHRASE), /valid Vyzu backup/);
  await assert.rejects(() => parseVyzuBackup(JSON.stringify({ format: "other", version: 1 }), PASSPHRASE), /valid Vyzu backup/);

  const parsed = JSON.parse(backupText) as { ciphertext: string };
  parsed.ciphertext = `${parsed.ciphertext.slice(0, -4)}AAAA`;
  await assert.rejects(() => parseVyzuBackup(JSON.stringify(parsed), PASSPHRASE), /Wrong passphrase or corrupted backup/);
});

test("restoring a backup preserves the locally verified Firebase binding only for the same owner", async () => {
  const deviceA = createMemoryVaultAdapter();
  configureVaultStorage(deviceA);
  await seedVault();
  await bindVaultFirebaseUid("fb_alice_a");
  const backupText = await exportVyzuBackup(PASSPHRASE);

  // Same signed-in account on a fresh device keeps its own verified binding.
  const deviceB = createMemoryVaultAdapter();
  configureVaultStorage(deviceB);
  await mirrorProfile(profile);
  await bindVaultFirebaseUid("fb_alice_b");
  const restoredSame = await restoreVyzuBackup(backupText, PASSPHRASE);
  assert.equal(restoredSame.firebaseUid, "fb_alice_b");

  // A different owner never inherits the backup's Firebase binding.
  const deviceC = createMemoryVaultAdapter();
  configureVaultStorage(deviceC);
  await mirrorProfile({ id: "user_other", username: "other_person", displayName: "Other" });
  await bindVaultFirebaseUid("fb_other");
  const restoredOther = await restoreVyzuBackup(backupText, PASSPHRASE);
  assert.equal(restoredOther.firebaseUid, null);
});

test("vault identity stores only whitelisted metadata and never OTP codes or secrets", async () => {
  const adapter = createMemoryVaultAdapter();
  configureVaultStorage(adapter);
  const expiring = new Date("2026-12-21T12:00:00.000Z").toISOString();
  await mirrorProfile({
    id: "user_numbers",
    username: "number_user",
    displayName: "Number User",
    email: "numbers@example.com",
    permanentNumber: null,
    searchNumber: "417",
    numberStatus: "PENDING_SN",
    searchNumberExpiresAt: expiring,
    ageVerifiedAt: "2026-12-20T11:00:00.000Z",
    // Untrusted extras must be dropped before any encrypted write.
    otpCode: "123456",
    otp: "654321",
    passwordHash: "hash",
    accessToken: "token"
  } as unknown as UserProfile);

  const snapshot = await readActiveVault();
  assert.ok(snapshot?.identity);
  assert.deepEqual(Object.keys(snapshot.identity).sort(), [
    "email",
    "name",
    "numberStatus",
    "permanentNumber",
    "searchNumber",
    "searchNumberExpiresAt",
    "username",
    "verifiedAt"
  ]);
  assert.deepEqual(snapshot.identity, {
    name: "Number User",
    username: "number_user",
    email: "numbers@example.com",
    permanentNumber: null,
    searchNumber: "417",
    numberStatus: "PENDING_SN",
    searchNumberExpiresAt: expiring,
    verifiedAt: "2026-12-20T11:00:00.000Z"
  });
  const serializedIdentity = JSON.stringify(snapshot.identity);
  for (const forbidden of ["123456", "654321", "passwordHash", "accessToken", "otp"]) {
    assert.equal(serializedIdentity.includes(forbidden), false);
  }
  assert.equal("otpCode" in (snapshot.profile ?? {}), false);
  assert.equal("otp" in (snapshot.profile ?? {}), false);

  // Promotion refresh replaces the SN with the verified permanent number.
  await mirrorProfile({
    id: "user_numbers",
    username: "number_user",
    displayName: "Number User",
    permanentNumber: 23,
    searchNumber: null,
    numberStatus: "PERMANENT_PN",
    searchNumberExpiresAt: null
  });
  const promoted = await readActiveVault();
  assert.equal(promoted?.identity?.permanentNumber, 23);
  assert.equal(promoted?.identity?.numberStatus, "PERMANENT_PN");
  assert.equal(promoted?.identity?.searchNumber, null);
  // Existing profile fields survive the identity refresh.
  assert.equal(promoted?.profile?.email, "numbers@example.com");
});

test("external bookmarks mirror into the encrypted vault with https-only sanitization", async () => {
  const adapter = createMemoryVaultAdapter();
  configureVaultStorage(adapter);
  const at = "2026-12-20T12:00:00.000Z";
  const bookmark: ExternalBookmark = {
    source: "PEERTUBE",
    externalId: "peertube:framatube.org:vid-123",
    title: "Night sky walkthrough",
    url: "https://framatube.org/w/vid-123",
    thumbnailUrl: "https://framatube.org/thumb.jpg",
    createdAt: at
  };
  await upsertVaultBookmark(bookmark);
  await upsertVaultBookmark({
    source: "BLUESKY",
    externalId: "bluesky:did:plc:abc:rkey",
    title: "Unsafe link",
    url: "javascript:alert(1)",
    thumbnailUrl: "http://insecure.example/thumb.jpg",
    createdAt: at
  });
  let snapshot = await readActiveVault();
  assert.equal(snapshot?.bookmarks.length, 2);
  const peertube = snapshot?.bookmarks.find((item) => item.source === "PEERTUBE");
  assert.equal(peertube?.title, "Night sky walkthrough");
  assert.equal(peertube?.url, "https://framatube.org/w/vid-123");
  const unsafe = snapshot?.bookmarks.find((item) => item.source === "BLUESKY");
  assert.equal(unsafe?.url, null, "non-https urls must never enter the vault");
  assert.equal(unsafe?.thumbnailUrl, null, "insecure thumbnails must never enter the vault");

  // A full server mirror replaces bookmarks and deduplicates by (source, externalId).
  await mirrorBookmarks([
    bookmark,
    { ...bookmark, title: "Duplicate should collapse" },
    { ...bookmark, source: "OPEN_WEB", externalId: "openweb:item-1", url: "not a url" }
  ]);
  snapshot = await readActiveVault();
  assert.equal(snapshot?.bookmarks.length, 2);
  assert.equal(snapshot?.bookmarks.every((item) => item.source === "PEERTUBE" || item.source === "OPEN_WEB"), true);
  assert.equal(snapshot?.bookmarks.find((item) => item.source === "OPEN_WEB")?.url, null);
  assert.equal(sanitizeBookmarks([{ source: "MASTODON", externalId: "abc", url: "https://x.test" }]).length, 0);

  await removeVaultBookmark("PEERTUBE", bookmark.externalId);
  snapshot = await readActiveVault();
  assert.equal(snapshot?.bookmarks.some((item) => item.externalId === bookmark.externalId), false);
});

// Keep TypeScript aware that snapshot shape remains serializable for future tests.
void (null as unknown as VaultSnapshot);

test("PN sign-in mirrors only safe identity metadata and never the verification code", async () => {
  const adapter = createMemoryVaultAdapter();
  configureVaultStorage(adapter);
  const code = "482913";
  // This is the shape returned by verifyPnOtp -> mirrorProfile, with hostile extras.
  await mirrorProfile({
    id: "user_pn",
    username: "pn_user",
    displayName: "PN User",
    email: "pn@example.com",
    permanentNumber: 23,
    searchNumber: null,
    numberStatus: "PERMANENT_PN",
    ageTier: "ADULT_18_PLUS",
    ageVerifiedAt: "2026-12-20T11:00:00.000Z",
    token: code,
    otpCode: code,
    otp: code,
    verificationCode: code
  } as unknown as UserProfile);

  const snapshot = await readActiveVault();
  assert.ok(snapshot?.identity);
  assert.equal(snapshot.identity.permanentNumber, 23);
  assert.equal(snapshot.identity.numberStatus, "PERMANENT_PN");
  assert.equal(snapshot.identity.email, "pn@example.com");
  assert.deepEqual(Object.keys(snapshot.identity).sort(), [
    "email",
    "name",
    "numberStatus",
    "permanentNumber",
    "searchNumber",
    "searchNumberExpiresAt",
    "username",
    "verifiedAt"
  ]);
  assert.equal(JSON.stringify(snapshot.identity).includes(code), false);
  assert.equal(JSON.stringify(snapshot.profile).includes(code), false);
  // Raw stored vault record is ciphertext and never contains the code.
  assert.ok(!String(adapter.peek("active")).includes(code));
});
