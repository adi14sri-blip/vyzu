import type { ConversationSummary, ExternalBookmark, InboxMessage, InboxNote, NumberStatus, UserProfile } from "./api";
import { emptyTasteState, sanitizeTasteState, type TasteState } from "./taste-engine";

/**
 * Local-first encrypted vault.
 *
 * - Web: IndexedDB (`vyzu-local-vault`, scoped to the Vyzu origin) stores
 *   AES-GCM-256 encrypted payloads and a non-exported device key record.
 * - Native: swap `configureVaultStorage()` to `createFileVaultAdapter()` with
 *   `expo-file-system` (`documentDirectory`) + `expo-secure-store`; the default
 *   native adapter in `vault-native.ts` already keeps the device key in
 *   SecureStore while the file adapter is ready for the file-system swap.
 * - `.vyzu` backups derive a separate key from the user's passphrase with
 *   PBKDF2-SHA256 (210,000 iterations) and encrypt the snapshot with AES-GCM.
 *
 * Security: this module only stores/restores local app data. Authentication
 * always remains server-validated by the API and Firebase; the vault never
 * authenticates a user or grants access to an account. Decrypted data and
 * passphrases are never logged.
 */

const ACTIVE_VAULT_KEY = "active";
const PREFERENCES_KEY = "preferences";
const DEVICE_KEY_RECORD = "__vyzu_device_key_v1__";

export const VYZU_BACKUP_FORMAT = "vyzu-backup";
export const VYZU_BACKUP_VERSION = 1;
export const PBKDF2_ITERATIONS = 210_000;
const MIN_PASSPHRASE_LENGTH = 8;
const VYZU_BACKUP_TYPE = "application/json";

export interface VaultCipherEnvelope {
  v: 1;
  alg: "AES-GCM-256";
  iv: string;
  ct: string;
}

/**
 * Strictly sanitized identity record mirrored into the encrypted vault.
 * Only safe public metadata is ever stored here — never OTP codes, hashes,
 * tokens, passwords or any other credentials.
 */
export interface StoredIdentity {
  name: string;
  username: string;
  email: string | null;
  permanentNumber: number | null;
  searchNumber: string | null;
  numberStatus: NumberStatus;
  searchNumberExpiresAt: string | null;
  verifiedAt: string | null;
}

/**
 * Compact (~200 byte) reference pointer for a watched or saved video/Reel.
 *
 * Zero-storage lifecycle: the vault only ever keeps this tiny metadata so the
 * user can search and re-open the item inside Vyzu. Video/audio bytes, stream
 * URLs, embed blobs, OTP codes and unknown keys are never accepted here — the
 * sanitizer whitelists exactly these fields.
 */
export interface MediaPointer {
  id: string;
  source: "vyzu" | "pixelfed" | "peertube" | "bluesky" | "openweb";
  externalId: string;
  title: string;
  authorHandle: string;
  thumbnailUrl: string | null;
  tags: string[];
  watchedAt: string;
}

export const MEDIA_POINTER_SOURCES: readonly MediaPointer["source"][] = ["vyzu", "pixelfed", "peertube", "bluesky", "openweb"];
export const MAX_WATCHED_POINTERS = 60;
export const MAX_SAVED_POINTERS = 100;

/**
 * Encrypted auth session persisted only inside the AES-GCM vault: tokens plus
 * the safe public profile fields. OTP codes and passwords are never accepted.
 */
export interface StoredAuthSession {
  accessToken: string;
  refreshToken: string;
  profile: UserProfile | null;
  updatedAt: string;
}

const AUTH_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{16,512}$/;

function sanitizeStoredAuthSession(raw: unknown): StoredAuthSession | null {
  if (!isRecord(raw)) return null;
  const accessToken = typeof raw.accessToken === "string" ? raw.accessToken.trim() : "";
  const refreshToken = typeof raw.refreshToken === "string" ? raw.refreshToken.trim() : "";
  if (!AUTH_TOKEN_PATTERN.test(accessToken) || !AUTH_TOKEN_PATTERN.test(refreshToken)) return null;
  const profile = sanitizeProfile(raw.profile);
  const updatedAtMs = typeof raw.updatedAt === "string" ? Date.parse(raw.updatedAt) : NaN;
  return {
    accessToken,
    refreshToken,
    profile,
    updatedAt: Number.isFinite(updatedAtMs) ? new Date(updatedAtMs).toISOString() : new Date().toISOString()
  };
}

// ---------------------------------------------------------------------------
// Seen external IDs ring buffer (tiny IDs only — never media blobs)
// ---------------------------------------------------------------------------

export const MAX_SEEN_EXTERNAL_IDS = 500;
const SEEN_EXTERNAL_ID_PATTERN = /^[A-Za-z0-9:._~@/+-]{1,200}$/;

/** Whitelists tiny seen IDs, dedupes and keeps the newest 500 (oldest dropped first). */
export function sanitizeSeenExternalIds(raw: unknown, limit = MAX_SEEN_EXTERNAL_IDS): string[] {
  if (!Array.isArray(raw)) return [];
  const output: string[] = [];
  const seen = new Set<string>();
  // Iterate from newest to oldest so duplicates keep their most recent position.
  for (let index = raw.length - 1; index >= 0; index -= 1) {
    const entry = raw[index];
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (!id || !SEEN_EXTERNAL_ID_PATTERN.test(id) || seen.has(id)) continue;
    seen.add(id);
    output.push(id);
    if (output.length >= limit) break;
  }
  return output.reverse();
}

/** Returns only the IDs that are not already in the seen ring buffer. */
export function filterUnseenExternalIds<T>(
  items: readonly T[],
  seenIds: Iterable<string>,
  getId: (item: T) => string | null | undefined
): T[] {
  const seen = seenIds instanceof Set ? seenIds : new Set(seenIds);
  return items.filter((item) => {
    const id = getId(item);
    return !id || !seen.has(id);
  });
}
const MEDIA_POINTER_ID_PATTERN = /^[A-Za-z0-9:._~@/+-]{1,200}$/;
const MEDIA_POINTER_TAG_PATTERN = /^[\p{L}\p{N}_-]{1,32}$/u;

/** Only tiny, whitelisted video/Reel pointer metadata can enter the vault. */
export function sanitizeMediaPointers(raw: unknown, limit = MAX_WATCHED_POINTERS): MediaPointer[] {
  if (!Array.isArray(raw)) return [];
  const output: MediaPointer[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const externalId = typeof entry.externalId === "string" ? entry.externalId.trim() : "";
    const source = typeof entry.source === "string" ? entry.source : "";
    if (!MEDIA_POINTER_ID_PATTERN.test(id) || !MEDIA_POINTER_ID_PATTERN.test(externalId)) continue;
    if (!(MEDIA_POINTER_SOURCES as readonly string[]).includes(source)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const tags: string[] = [];
    if (Array.isArray(entry.tags)) {
      for (const tag of entry.tags) {
        if (typeof tag !== "string") continue;
        const normalized = tag.trim().replace(/^#+/, "").toLocaleLowerCase();
        if (!normalized || !MEDIA_POINTER_TAG_PATTERN.test(normalized) || tags.includes(normalized)) continue;
        tags.push(normalized);
        if (tags.length >= 8) break;
      }
    }
    const watchedMs = typeof entry.watchedAt === "string" ? Date.parse(entry.watchedAt) : Number.NaN;
    output.push({
      id,
      source: source as MediaPointer["source"],
      externalId,
      title: typeof entry.title === "string" ? entry.title.replace(/\s+/g, " ").trim().slice(0, 140) || "Untitled" : "Untitled",
      authorHandle:
        typeof entry.authorHandle === "string"
          ? entry.authorHandle.trim().replace(/^@+/, "").slice(0, 64)
          : "",
      thumbnailUrl: sanitizeHttpsUrl(entry.thumbnailUrl, 500),
      tags,
      watchedAt: Number.isFinite(watchedMs) ? new Date(watchedMs).toISOString() : new Date().toISOString()
    });
    if (output.length >= limit) break;
  }
  return output;
}

export interface VaultSnapshot {
  version: 1;
  updatedAt: string;
  ownerId: string | null;
  firebaseUid: string | null;
  profile: UserProfile | null;
  identity: StoredIdentity | null;
  preferences: unknown | null;
  conversations: ConversationSummary[];
  messages: Record<string, InboxMessage[]>;
  notes: InboxNote[];
  drafts: Record<string, string>;
  myNote: string | null;
  /** Saved external (PeerTube/Bluesky/Open Web) bookmarks, mirrored encrypted. */
  bookmarks: ExternalBookmark[];
  /** On-device taste weights (encrypted, never uploaded for tracking). */
  taste: TasteState;
  /** Recent / Watched video pointers — tiny metadata only, never media bytes. */
  watchedPointers: MediaPointer[];
  /** Saved video pointers — tiny metadata only, never media bytes. */
  savedPointers: MediaPointer[];
  /** Compact ring buffer (max 500) of external item IDs already shown/opened. */
  seenExternalIds: string[];
  /** Encrypted auth session (access + refresh tokens + safe profile). Never OTPs/passwords. */
  auth: StoredAuthSession | null;
  /** True only after an explicit Log Out or a genuine double-401 session expiry. */
  loggedOut: boolean;
}

export interface VyzuBackupFile {
  format: typeof VYZU_BACKUP_FORMAT;
  version: typeof VYZU_BACKUP_VERSION;
  createdAt: string;
  kdf: {
    name: "PBKDF2";
    hash: "SHA-256";
    iterations: number;
    salt: string;
  };
  cipher: {
    name: "AES-GCM";
    iv: string;
  };
  ciphertext: string;
}

export interface VaultStorageAdapter {
  readonly name: string;
  getRecord(key: string): Promise<string | undefined>;
  setRecord(key: string, value: string): Promise<void>;
  removeRecord(key: string): Promise<void>;
  loadDeviceKey(): Promise<CryptoKey | null>;
  saveDeviceKey(key: CryptoKey): Promise<void>;
}

export interface MemoryVaultAdapter extends VaultStorageAdapter {
  /** Raw stored value (test/debug helper); ciphertext stays unreadable. */
  peek(key: string): unknown;
}

export interface SecureKeyStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync?(key: string): Promise<void>;
}

export interface VaultFileSystem {
  readFile(uri: string): Promise<string | null>;
  writeFile(uri: string, contents: string): Promise<void>;
  deleteFile?(uri: string): Promise<void>;
}

export interface VaultEvent {
  type: "changed" | "restored";
  snapshot: VaultSnapshot;
}

// ---------------------------------------------------------------------------
// Base64 + Web Crypto helpers
// ---------------------------------------------------------------------------

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Encrypted local storage is not supported in this environment.");
  return subtle;
}

export function vaultCryptoAvailable(): boolean {
  return typeof globalThis.crypto !== "undefined" && Boolean(globalThis.crypto.subtle);
}

function bytesToBase64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(length));
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

export async function deriveBackupKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations = PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const material = await subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptString(key: CryptoKey, plaintext: string): Promise<VaultCipherEnvelope> {
  const subtle = getSubtle();
  const iv = randomBytes(12);
  const ciphertext = await subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  return { v: 1, alg: "AES-GCM-256", iv: bytesToBase64(iv), ct: bytesToBase64(ciphertext) };
}

export async function decryptString(key: CryptoKey, envelope: VaultCipherEnvelope): Promise<string> {
  if (
    !envelope ||
    envelope.v !== 1 ||
    envelope.alg !== "AES-GCM-256" ||
    typeof envelope.iv !== "string" ||
    typeof envelope.ct !== "string"
  ) {
    throw new Error("Invalid encrypted payload.");
  }
  const subtle = getSubtle();
  const plaintext = await subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(envelope.iv) },
    key,
    base64ToBytes(envelope.ct)
  );
  return new TextDecoder().decode(plaintext);
}

/** Encrypts a JSON-serializable value into a storage-ready string envelope. */
export async function encryptJson(key: CryptoKey, value: unknown): Promise<string> {
  return JSON.stringify(await encryptString(key, JSON.stringify(value)));
}

/** Decrypts a storage string envelope back into a JSON value. */
export async function decryptJson<T = unknown>(key: CryptoKey, raw: string): Promise<T> {
  const envelope = JSON.parse(raw) as VaultCipherEnvelope;
  const text = await decryptString(key, envelope);
  return JSON.parse(text) as T;
}

// ---------------------------------------------------------------------------
// Storage adapters
// ---------------------------------------------------------------------------

function isCryptoKeyLike(value: unknown): value is CryptoKey {
  return Boolean(value && typeof value === "object" && "algorithm" in value && "type" in value && "extractable" in value);
}

export function createMemoryVaultAdapter(): MemoryVaultAdapter {
  const records = new Map<string, unknown>();
  return {
    name: "memory",
    async getRecord(key) {
      const value = records.get(key);
      return typeof value === "string" ? value : undefined;
    },
    async setRecord(key, value) {
      records.set(key, value);
    },
    async removeRecord(key) {
      records.delete(key);
    },
    async loadDeviceKey() {
      const value = records.get(DEVICE_KEY_RECORD);
      return isCryptoKeyLike(value) ? value : null;
    },
    async saveDeviceKey(key) {
      records.set(DEVICE_KEY_RECORD, key);
    },
    peek(key) {
      return records.get(key);
    }
  };
}

export function createIndexedDbVaultAdapter(
  dbName = "vyzu-local-vault",
  storeName = "records"
): VaultStorageAdapter {
  let dbPromise: Promise<IDBDatabase> | null = null;

  const openDb = () => {
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        if (typeof indexedDB === "undefined") {
          reject(new Error("IndexedDB is unavailable."));
          return;
        }
        const request = indexedDB.open(dbName, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("Could not open local vault."));
        request.onblocked = () => reject(new Error("Local vault is blocked by another tab."));
      }).catch((error) => {
        dbPromise = null;
        throw error;
      });
    }
    return dbPromise;
  };

  const run = async <T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await openDb();
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const store = transaction.objectStore(storeName);
      const request = operation(store);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("Local vault operation failed."));
      transaction.onabort = () => reject(transaction.error ?? new Error("Local vault transaction aborted."));
    });
  };

  return {
    name: "indexeddb",
    async getRecord(key) {
      const value = await run<unknown>("readonly", (store) => store.get(key));
      return typeof value === "string" ? value : undefined;
    },
    async setRecord(key, value) {
      await run("readwrite", (store) => store.put(value, key));
    },
    async removeRecord(key) {
      await run("readwrite", (store) => store.delete(key));
    },
    async loadDeviceKey() {
      const value = await run<unknown>("readonly", (store) => store.get(DEVICE_KEY_RECORD));
      return isCryptoKeyLike(value) ? value : null;
    },
    async saveDeviceKey(key) {
      await run("readwrite", (store) => store.put(key, DEVICE_KEY_RECORD));
    }
  };
}

interface KeyedAdapterOptions {
  name?: string;
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  secureStore: SecureKeyStore;
  deviceKeyName?: string;
  recordPrefix?: string;
}

async function loadKeyFromSecureStore(secureStore: SecureKeyStore, deviceKeyName: string): Promise<CryptoKey | null> {
  const stored = await secureStore.getItemAsync(deviceKeyName);
  if (!stored) return null;
  try {
    return await getSubtle().importKey("raw", base64ToBytes(stored), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  } catch {
    return null;
  }
}

async function saveKeyToSecureStore(secureStore: SecureKeyStore, deviceKeyName: string, key: CryptoKey): Promise<void> {
  const raw = await getSubtle().exportKey("raw", key);
  await secureStore.setItemAsync(deviceKeyName, bytesToBase64(raw));
}

/**
 * Stores encrypted vault records in any async string key-value store while the
 * AES device key lives in SecureStore (`expo-secure-store` on native).
 */
export function createKeyedVaultAdapter(options: KeyedAdapterOptions): VaultStorageAdapter {
  const prefix = options.recordPrefix ?? "vyzu.vault.enc.";
  const deviceKeyName = options.deviceKeyName ?? "vyzu.vault.device-key.v1";
  return {
    name: options.name ?? "keyed",
    async getRecord(key) {
      const value = await options.getItem(`${prefix}${key}`);
      return value ?? undefined;
    },
    async setRecord(key, value) {
      await options.setItem(`${prefix}${key}`, value);
    },
    async removeRecord(key) {
      await options.removeItem(`${prefix}${key}`);
    },
    async loadDeviceKey() {
      return loadKeyFromSecureStore(options.secureStore, deviceKeyName);
    },
    async saveDeviceKey(key) {
      await saveKeyToSecureStore(options.secureStore, deviceKeyName, key);
    }
  };
}

/**
 * File-based adapter for mobile: plug `expo-file-system` (`documentDirectory`)
 * methods in as `fileSystem` and `expo-secure-store` as `secureStore`. Records
 * are AES-GCM ciphertext envelopes, so the files are unreadable raw text.
 */
export function createFileVaultAdapter(options: {
  directory: string;
  fileSystem: VaultFileSystem;
  secureStore: SecureKeyStore;
  deviceKeyName?: string;
  filePrefix?: string;
}): VaultStorageAdapter {
  const directory = options.directory.replace(/\/+$/, "");
  const prefix = options.filePrefix ?? "vyzu-vault-";
  const deviceKeyName = options.deviceKeyName ?? "vyzu.vault.device-key.v1";
  const fileFor = (key: string) => `${directory}/${prefix}${encodeURIComponent(key)}.json`;

  return {
    name: "file+secure-store",
    async getRecord(key) {
      const value = await options.fileSystem.readFile(fileFor(key));
      return value ?? undefined;
    },
    async setRecord(key, value) {
      await options.fileSystem.writeFile(fileFor(key), value);
    },
    async removeRecord(key) {
      if (options.fileSystem.deleteFile) await options.fileSystem.deleteFile(fileFor(key));
      else await options.fileSystem.writeFile(fileFor(key), "");
    },
    async loadDeviceKey() {
      return loadKeyFromSecureStore(options.secureStore, deviceKeyName);
    },
    async saveDeviceKey(key) {
      await saveKeyToSecureStore(options.secureStore, deviceKeyName, key);
    }
  };
}

// ---------------------------------------------------------------------------
// Runtime storage + device key
// ---------------------------------------------------------------------------

let storageAdapter: VaultStorageAdapter | null = null;
let explicitAdapter = false;
let deviceKeyPromise: Promise<CryptoKey> | null = null;
let snapshotCache: VaultSnapshot | null | undefined = undefined;
let vaultQueue: Promise<unknown> = Promise.resolve();
const vaultListeners = new Set<(event: VaultEvent) => void>();

function getAdapter(): VaultStorageAdapter {
  if (storageAdapter) return storageAdapter;
  if (typeof indexedDB !== "undefined") {
    storageAdapter = createIndexedDbVaultAdapter();
  } else {
    storageAdapter = createMemoryVaultAdapter();
  }
  return storageAdapter;
}

/** Configures the storage adapter (web IndexedDB by default, injectable for native/tests). */
export function configureVaultStorage(adapter: VaultStorageAdapter | null): void {
  storageAdapter = adapter;
  explicitAdapter = adapter !== null;
  deviceKeyPromise = null;
  snapshotCache = undefined;
  vaultQueue = Promise.resolve();
}

export function getConfiguredVaultAdapterName(): string {
  return explicitAdapter || storageAdapter ? getAdapter().name : "auto";
}

async function getDeviceKey(): Promise<CryptoKey> {
  if (!deviceKeyPromise) {
    deviceKeyPromise = (async () => {
      const adapter = getAdapter();
      const existing = await adapter.loadDeviceKey();
      if (existing) return existing;
      const generated = await getSubtle().generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
      const key = generated as CryptoKey;
      await adapter.saveDeviceKey(key);
      return key;
    })().catch((error: unknown) => {
      deviceKeyPromise = null;
      throw error;
    });
  }
  return deviceKeyPromise;
}

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const run = vaultQueue.then(operation, operation);
  vaultQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function emitVault(type: VaultEvent["type"], snapshot: VaultSnapshot): void {
  vaultListeners.forEach((listener) => {
    try {
      listener({ type, snapshot });
    } catch {
      // Listener failures never affect vault writes.
    }
  });
}

export function subscribeVault(listener: (event: VaultEvent) => void): () => void {
  vaultListeners.add(listener);
  return () => {
    vaultListeners.delete(listener);
  };
}

// ---------------------------------------------------------------------------
// Snapshot parsing/sanitizing
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

const AGE_TIERS: readonly string[] = ["UNVERIFIED", "UNDER_13", "TEEN_13_17", "ADULT_18_PLUS"];

function sanitizeE2eeKey(raw: unknown): UserProfile["e2eePublicKey"] {
  if (!isRecord(raw)) return undefined;
  if (raw.kty !== "EC" || raw.crv !== "P-256" || typeof raw.x !== "string" || typeof raw.y !== "string") return undefined;
  return { kty: "EC", crv: "P-256", x: raw.x, y: raw.y };
}

/**
 * Whitelists profile fields before they can ever enter the encrypted vault.
 * Unknown keys (for example an OTP code or token) are dropped, never stored.
 */
function sanitizeProfile(raw: unknown): UserProfile | null {
  if (!isRecord(raw)) return null;
  const { id, username, displayName } = raw;
  if (typeof id !== "string" || typeof username !== "string" || typeof displayName !== "string") return null;
  const profile: UserProfile = { id, username, displayName };
  if (typeof raw.email === "string" || raw.email === null) profile.email = raw.email;
  if (typeof raw.bio === "string" || raw.bio === null) profile.bio = raw.bio;
  const key = sanitizeE2eeKey(raw.e2eePublicKey);
  if (key) profile.e2eePublicKey = key;
  if (typeof raw.ageTier === "string" && AGE_TIERS.includes(raw.ageTier)) {
    profile.ageTier = raw.ageTier as UserProfile["ageTier"];
  }
  if (typeof raw.ageVerifiedAt === "string" || raw.ageVerifiedAt === null) profile.ageVerifiedAt = raw.ageVerifiedAt;
  if (typeof raw.permanentNumber === "number" && Number.isInteger(raw.permanentNumber) && raw.permanentNumber > 0) {
    profile.permanentNumber = raw.permanentNumber;
  } else if (raw.permanentNumber === null) {
    profile.permanentNumber = null;
  }
  if (typeof raw.searchNumber === "string" && /^\d{3,4}$/.test(raw.searchNumber)) {
    profile.searchNumber = raw.searchNumber;
  } else if (raw.searchNumber === null) {
    profile.searchNumber = null;
  }
  if (raw.numberStatus === "PENDING_SN" || raw.numberStatus === "PERMANENT_PN") {
    profile.numberStatus = raw.numberStatus;
  }
  if (typeof raw.searchNumberExpiresAt === "string" && Number.isFinite(Date.parse(raw.searchNumberExpiresAt))) {
    profile.searchNumberExpiresAt = new Date(raw.searchNumberExpiresAt).toISOString();
  } else if (raw.searchNumberExpiresAt === null) {
    profile.searchNumberExpiresAt = null;
  }
  return profile;
}

function sanitizeIdentity(raw: unknown): StoredIdentity | null {
  if (!isRecord(raw)) return null;
  const name = typeof raw.name === "string" ? raw.name.slice(0, 80) : null;
  const username = typeof raw.username === "string" ? raw.username.slice(0, 30) : null;
  if (!name || !username) return null;
  const permanentNumber =
    typeof raw.permanentNumber === "number" && Number.isInteger(raw.permanentNumber) && raw.permanentNumber > 0
      ? raw.permanentNumber
      : null;
  const searchNumber =
    typeof raw.searchNumber === "string" && /^\d{3,4}$/.test(raw.searchNumber) ? raw.searchNumber : null;
  const numberStatus: NumberStatus = raw.numberStatus === "PERMANENT_PN" || permanentNumber !== null ? "PERMANENT_PN" : "PENDING_SN";
  const searchNumberExpiresAt =
    typeof raw.searchNumberExpiresAt === "string" && Number.isFinite(Date.parse(raw.searchNumberExpiresAt))
      ? new Date(raw.searchNumberExpiresAt).toISOString()
      : null;
  const verifiedAt =
    typeof raw.verifiedAt === "string" && Number.isFinite(Date.parse(raw.verifiedAt))
      ? new Date(raw.verifiedAt).toISOString()
      : null;
  return {
    name,
    username,
    email: typeof raw.email === "string" ? raw.email.slice(0, 320) : null,
    permanentNumber,
    searchNumber,
    numberStatus,
    searchNumberExpiresAt,
    verifiedAt
  };
}

function identityFromProfile(profile: UserProfile): StoredIdentity | null {
  const hasNumber = typeof profile.permanentNumber === "number" || typeof profile.searchNumber === "string";
  if (!hasNumber) return null;
  return sanitizeIdentity({
    name: profile.displayName,
    username: profile.username,
    email: profile.email ?? null,
    permanentNumber: profile.permanentNumber ?? null,
    searchNumber: profile.searchNumber ?? null,
    numberStatus: profile.numberStatus ?? (typeof profile.permanentNumber === "number" ? "PERMANENT_PN" : "PENDING_SN"),
    searchNumberExpiresAt: profile.searchNumberExpiresAt ?? null,
    verifiedAt: profile.ageVerifiedAt ?? null
  });
}

function sanitizeHttpsUrl(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

const BOOKMARK_SOURCES: readonly string[] = ["PEERTUBE", "BLUESKY", "OPEN_WEB"];

/** Only well-formed, https-only bookmark metadata can enter the vault. */
export function sanitizeBookmarks(raw: unknown): ExternalBookmark[] {
  if (!Array.isArray(raw)) return [];
  const output: ExternalBookmark[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const source = typeof entry.source === "string" ? entry.source : "";
    const externalId = typeof entry.externalId === "string" ? entry.externalId.trim() : "";
    if (!BOOKMARK_SOURCES.includes(source) || !/^[A-Za-z0-9:._~-]{3,200}$/.test(externalId)) continue;
    const key = `${source}:${externalId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({
      source: source as ExternalBookmark["source"],
      externalId,
      title: typeof entry.title === "string" ? entry.title.trim().slice(0, 300) || null : null,
      url: sanitizeHttpsUrl(entry.url, 600),
      thumbnailUrl: sanitizeHttpsUrl(entry.thumbnailUrl, 600),
      createdAt: typeof entry.createdAt === "string" ? entry.createdAt.slice(0, 40) : new Date().toISOString()
    });
    if (output.length >= 200) break;
  }
  return output;
}

function sanitizeSnapshot(raw: unknown): VaultSnapshot | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== undefined && raw.version !== 1) return null;
  const messages: Record<string, InboxMessage[]> = {};
  if (isRecord(raw.messages)) {
    for (const [conversationId, items] of Object.entries(raw.messages)) {
      if (Array.isArray(items)) messages[conversationId] = items.filter(isRecord) as unknown as InboxMessage[];
    }
  }
  const drafts: Record<string, string> = {};
  if (isRecord(raw.drafts)) {
    for (const [conversationId, draft] of Object.entries(raw.drafts)) {
      if (typeof draft === "string" && draft.length > 0) drafts[conversationId] = draft.slice(0, 20_000);
    }
  }
  const profile = sanitizeProfile(raw.profile);
  const bookmarks = sanitizeBookmarks(raw.bookmarks);
  return {
    version: 1,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    ownerId: typeof raw.ownerId === "string" ? raw.ownerId : profile?.id ?? null,
    firebaseUid: typeof raw.firebaseUid === "string" ? raw.firebaseUid : null,
    profile,
    identity: sanitizeIdentity(raw.identity) ?? (profile ? identityFromProfile(profile) : null),
    preferences: raw.preferences ?? null,
    conversations: Array.isArray(raw.conversations)
      ? (raw.conversations.filter(isRecord) as unknown as ConversationSummary[])
      : [],
    messages,
    notes: Array.isArray(raw.notes) ? (raw.notes.filter(isRecord) as unknown as InboxNote[]) : [],
    drafts,
    myNote: typeof raw.myNote === "string" ? raw.myNote : null,
    bookmarks,
    taste: sanitizeTasteState(raw.taste),
    watchedPointers: sanitizeMediaPointers(raw.watchedPointers, MAX_WATCHED_POINTERS),
    savedPointers: sanitizeMediaPointers(raw.savedPointers, MAX_SAVED_POINTERS),
    seenExternalIds: sanitizeSeenExternalIds(raw.seenExternalIds),
    auth: sanitizeStoredAuthSession(raw.auth),
    loggedOut: raw.loggedOut === true
  };
}

export function emptyVaultSnapshot(patch: Partial<VaultSnapshot> = {}): VaultSnapshot {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    ownerId: null,
    firebaseUid: null,
    profile: null,
    identity: null,
    preferences: null,
    conversations: [],
    messages: {},
    notes: [],
    drafts: {},
    myNote: null,
    bookmarks: [],
    taste: emptyTasteState(),
    watchedPointers: [],
    savedPointers: [],
    seenExternalIds: [],
    auth: null,
    loggedOut: false,
    ...patch
  };
}

async function persistSnapshot(snapshot: VaultSnapshot): Promise<void> {
  const key = await getDeviceKey();
  const raw = await encryptJson(key, snapshot);
  await getAdapter().setRecord(ACTIVE_VAULT_KEY, raw);
}

async function persistPreferencesRecord(preferences: unknown): Promise<void> {
  const key = await getDeviceKey();
  const raw = await encryptJson(key, preferences);
  await getAdapter().setRecord(PREFERENCES_KEY, raw);
}

async function loadSnapshotUnlocked(): Promise<VaultSnapshot | null> {
  if (snapshotCache !== undefined) return snapshotCache;
  try {
    const raw = await getAdapter().getRecord(ACTIVE_VAULT_KEY);
    if (!raw) {
      snapshotCache = null;
      return null;
    }
    const key = await getDeviceKey();
    const data = await decryptJson(key, raw);
    const snapshot = sanitizeSnapshot(data);
    snapshotCache = snapshot;
    return snapshot;
  } catch {
    snapshotCache = null;
    return null;
  }
}

async function mutateSnapshot(
  mutator: (current: VaultSnapshot | null) => VaultSnapshot | Promise<VaultSnapshot>
): Promise<VaultSnapshot> {
  return enqueue(async () => {
    const current = await loadSnapshotUnlocked();
    const mutated = await mutator(current);
    const next = sanitizeSnapshot(mutated) ?? emptyVaultSnapshot();
    next.updatedAt = new Date().toISOString();
    await persistSnapshot(next);
    snapshotCache = next;
    emitVault("changed", next);
    return next;
  });
}

// ---------------------------------------------------------------------------
// Public vault reads/writes + automatic mirroring APIs
// ---------------------------------------------------------------------------

/** Reads and decrypts the local vault snapshot (returns null if none/unreadable). */
export async function readActiveVault(): Promise<VaultSnapshot | null> {
  return loadSnapshotUnlocked();
}

/** Encrypted device preferences record. */
export async function readPreferences(): Promise<unknown | null> {
  try {
    const raw = await getAdapter().getRecord(PREFERENCES_KEY);
    if (!raw) {
      const snapshot = await loadSnapshotUnlocked();
      return snapshot?.preferences ?? null;
    }
    const key = await getDeviceKey();
    return await decryptJson(key, raw);
  } catch {
    return null;
  }
}

/** Encrypts and stores preferences locally (also mirrors into the active snapshot). */
export async function writePreferences(preferences: unknown): Promise<void> {
  await persistPreferencesRecord(preferences);
  await enqueue(async () => {
    const current = await loadSnapshotUnlocked();
    if (!current) return;
    const next: VaultSnapshot = { ...current, preferences, updatedAt: new Date().toISOString() };
    await persistSnapshot(next);
    snapshotCache = next;
    emitVault("changed", next);
  });
}

/** Mirrors the server-validated `@username` profile snapshot into the vault. */
export async function mirrorProfile(profile: UserProfile): Promise<void> {
  await mutateSnapshot(async (current) => {
    const sameOwner = current?.ownerId === profile.id;
    const prefs = current?.preferences ?? (await readPreferences());
    const base = sameOwner && current ? current : emptyVaultSnapshot({ preferences: prefs });
    const mergedProfile: UserProfile = sameOwner && current?.profile
      ? { ...current.profile, ...profile }
      : profile;
    const identity = identityFromProfile(mergedProfile) ?? (sameOwner ? current?.identity ?? null : null);
    return {
      ...base,
      ownerId: profile.id,
      firebaseUid: sameOwner && current ? current.firebaseUid : base.firebaseUid,
      profile: mergedProfile,
      identity,
      auth: base.auth ? { ...base.auth, profile: mergedProfile } : base.auth
    };
  });
}

// ---------------------------------------------------------------------------
// Encrypted auth session + seen ring buffer
// ---------------------------------------------------------------------------

/** Reads the encrypted auth session from the vault (null if absent/logged out). */
export async function readVaultAuthSession(): Promise<StoredAuthSession | null> {
  const snapshot = await readActiveVault();
  if (!snapshot || snapshot.loggedOut) return null;
  return snapshot.auth;
}

/** Persists the encrypted auth session + safe profile inside the vault. */
export async function saveVaultAuthSession(input: {
  accessToken: string;
  refreshToken: string;
  profile?: UserProfile | null;
}): Promise<StoredAuthSession | null> {
  let saved: StoredAuthSession | null = null;
  await mutateSnapshot(async (current) => {
    const incoming = sanitizeProfile(input.profile ?? null);
    const existingProfile = current?.auth?.profile ?? current?.profile ?? null;
    const sameOwner = Boolean(incoming?.id && current?.ownerId && incoming.id === current.ownerId);
    const profile = incoming ?? (sameOwner ? existingProfile : null);
    const candidate = sanitizeStoredAuthSession({
      accessToken: input.accessToken,
      refreshToken: input.refreshToken,
      profile,
      updatedAt: new Date().toISOString()
    });
    if (!candidate) {
      return current ?? emptyVaultSnapshot();
    }
    saved = candidate;
    const base = current ?? emptyVaultSnapshot();
    const mergedProfile = profile ?? (sameOwner ? base.profile : null);
    const identity = mergedProfile ? identityFromProfile(mergedProfile) ?? (sameOwner ? base.identity : null) : base.identity;
    return {
      ...base,
      ownerId: mergedProfile?.id ?? base.ownerId,
      profile: mergedProfile,
      identity,
      auth: { ...candidate, profile: mergedProfile },
      loggedOut: false
    };
  });
  return saved;
}

/** Clears tokens from the encrypted vault and sets the loggedOut flag. */
export async function clearVaultAuthSession(options: { loggedOut?: boolean } = {}): Promise<void> {
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    return {
      ...base,
      auth: null,
      loggedOut: options.loggedOut !== false
    };
  });
}

/** Marks a new sign-in as active so boot no longer treats the user as logged out. */
export async function setVaultLoggedOut(loggedOut: boolean): Promise<void> {
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    return { ...base, loggedOut };
  });
}

export async function isVaultLoggedOut(): Promise<boolean> {
  const snapshot = await readActiveVault();
  return snapshot?.loggedOut === true;
}

/** Records external item IDs as seen (ring buffer capped at 500 tiny strings). */
export async function markExternalIdsSeen(ids: readonly string[]): Promise<string[]> {
  const clean = sanitizeSeenExternalIds(ids);
  if (clean.length === 0) {
    const snapshot = await readActiveVault();
    return snapshot?.seenExternalIds ?? [];
  }
  let nextSeen: string[] = [];
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    const incoming = new Set(clean);
    // Drop older occurrences of the incoming IDs, then append them at the
    // newest end; sanitize dedupes and caps the ring buffer at 500 entries.
    const withoutIncoming = base.seenExternalIds.filter((id) => !incoming.has(id));
    nextSeen = sanitizeSeenExternalIds([...withoutIncoming, ...clean]);
    return { ...base, seenExternalIds: nextSeen };
  });
  return nextSeen;
}

/** Associates the vault with the Firebase-verified local account (offline gate only). */
export async function bindVaultFirebaseUid(firebaseUid: string | null): Promise<void> {
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    return { ...base, firebaseUid };
  });
}

export async function mirrorConversations(items: ConversationSummary[]): Promise<void> {
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    return { ...base, conversations: items };
  });
}

export async function mirrorMessages(conversationId: string, items: InboxMessage[]): Promise<void> {
  if (!conversationId) return;
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    return { ...base, messages: { ...base.messages, [conversationId]: items } };
  });
}

export async function appendMirroredMessage(message: InboxMessage): Promise<void> {
  const conversationId = message.conversationId;
  if (!conversationId || !message.id) return;
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    const existing = base.messages[conversationId] ?? [];
    const messages = existing.some((item) => item.id === message.id) ? existing : [...existing, message];
    const conversations = base.conversations.map((conversation) =>
      conversation.id === conversationId
        ? { ...conversation, messages: [message], updatedAt: message.createdAt }
        : conversation
    );
    return { ...base, conversations, messages: { ...base.messages, [conversationId]: messages } };
  });
}

export async function mirrorNotes(items: InboxNote[]): Promise<void> {
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    return { ...base, notes: items };
  });
}

export async function mirrorMyNote(myNote: string | null): Promise<void> {
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    return { ...base, myNote: myNote?.trim() ? myNote.trim().slice(0, 60) : null };
  });
}

/** Mirrors the server's saved external items list into the encrypted vault. */
export async function mirrorBookmarks(items: ExternalBookmark[]): Promise<void> {
  const safe = sanitizeBookmarks(items);
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    return { ...base, bookmarks: safe };
  });
}

/** Adds (or updates) one bookmark locally so offline reads stay truthful. */
export async function upsertVaultBookmark(bookmark: ExternalBookmark): Promise<void> {
  const [safe] = sanitizeBookmarks([bookmark]);
  if (!safe) return;
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    const key = `${safe.source}:${safe.externalId}`;
    const rest = base.bookmarks.filter((item) => `${item.source}:${item.externalId}` !== key);
    return { ...base, bookmarks: [safe, ...rest].slice(0, 200) };
  });
}

/** Removes one bookmark locally after an un-bookmark. */
export async function removeVaultBookmark(source: ExternalBookmark["source"], externalId: string): Promise<void> {
  const key = `${source}:${externalId}`;
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    return { ...base, bookmarks: base.bookmarks.filter((item) => `${item.source}:${item.externalId}` !== key) };
  });
}

// ---------------------------------------------------------------------------
// On-device taste + tiny watched/saved pointers (encrypted local only)
// ---------------------------------------------------------------------------

/** Reads the on-device taste state from the encrypted vault (never uploaded). */
export async function readVaultTaste(): Promise<TasteState> {
  const snapshot = await loadSnapshotUnlocked();
  return sanitizeTasteState(snapshot?.taste);
}

/**
 * Serialized read-modify-write for the encrypted taste state. Signals arriving
 * back-to-back are queued so none of them clobber each other.
 */
export async function updateVaultTaste(mutator: (current: TasteState) => TasteState): Promise<TasteState> {
  let result: TasteState = emptyTasteState();
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    const nextTaste = sanitizeTasteState(mutator(sanitizeTasteState(base.taste)));
    result = nextTaste;
    return { ...base, taste: nextTaste };
  });
  return result;
}

/** Wipes every local taste weight and locally reported item in one step. */
export async function resetVaultTaste(now: number = Date.now()): Promise<TasteState> {
  return updateVaultTaste(() => emptyTasteState(now));
}

/** Recent / Watched pointer: upserted to the front, capped and sanitized. */
export async function recordWatchedPointer(pointer: MediaPointer): Promise<MediaPointer | null> {
  const [safe] = sanitizeMediaPointers([pointer], 1);
  if (!safe) return null;
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    const rest = base.watchedPointers.filter((item) => item.id !== safe.id);
    return { ...base, watchedPointers: [safe, ...rest].slice(0, MAX_WATCHED_POINTERS) };
  });
  return safe;
}

/** Saved pointer: upserted to the front of Saved (and refreshed in Watched). */
export async function upsertSavedPointer(pointer: MediaPointer): Promise<MediaPointer | null> {
  const [safe] = sanitizeMediaPointers([pointer], 1);
  if (!safe) return null;
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    const savedRest = base.savedPointers.filter((item) => item.id !== safe.id);
    const watchedRest = base.watchedPointers.filter((item) => item.id !== safe.id);
    return {
      ...base,
      savedPointers: [safe, ...savedRest].slice(0, MAX_SAVED_POINTERS),
      watchedPointers: [safe, ...watchedRest].slice(0, MAX_WATCHED_POINTERS)
    };
  });
  return safe;
}

/**
 * Removes one Saved pointer. The item stays in Recent / Watched so the user
 * can still find and re-open anything they already watched.
 */
export async function removeSavedPointer(id: string): Promise<void> {
  await mutateSnapshot((current) => {
    if (!current) return emptyVaultSnapshot();
    return { ...current, savedPointers: current.savedPointers.filter((item) => item.id !== id) };
  });
}

export async function mirrorDraft(conversationId: string, draft: string): Promise<void> {
  if (!conversationId) return;
  await mutateSnapshot((current) => {
    const base = current ?? emptyVaultSnapshot();
    const drafts = { ...base.drafts };
    if (draft.length > 0) drafts[conversationId] = draft.slice(0, 20_000);
    else delete drafts[conversationId];
    return { ...base, drafts };
  });
}

// ---------------------------------------------------------------------------
// Encrypted .vyzu backup export / restore
// ---------------------------------------------------------------------------

function validateExportPassphrase(passphrase: string): void {
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
  if (passphrase.length > 1024) throw new Error("Passphrase is too long.");
}

/** Encrypts a snapshot with a PBKDF2-derived key and returns the `.vyzu` file text. */
export async function createVyzuBackup(snapshot: VaultSnapshot, passphrase: string): Promise<string> {
  validateExportPassphrase(passphrase);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveBackupKey(passphrase, salt);
  // Auth tokens and the loggedOut flag are device-local and never exported.
  const exportable: VaultSnapshot = { ...snapshot, auth: null, loggedOut: false };
  const plaintext = new TextEncoder().encode(JSON.stringify(exportable));
  const ciphertext = await getSubtle().encrypt({ name: "AES-GCM", iv }, key, plaintext);
  const backup: VyzuBackupFile = {
    format: VYZU_BACKUP_FORMAT,
    version: VYZU_BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations: PBKDF2_ITERATIONS, salt: bytesToBase64(salt) },
    cipher: { name: "AES-GCM", iv: bytesToBase64(iv) },
    ciphertext: bytesToBase64(ciphertext)
  };
  return JSON.stringify(backup);
}

/** Decrypts and validates a `.vyzu` backup without applying it yet. */
export async function parseVyzuBackup(text: string, passphrase: string): Promise<VaultSnapshot> {
  if (typeof text !== "string" || !text.trim()) throw new Error("This file isn’t a valid Vyzu backup.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("This file isn’t a valid Vyzu backup.");
  }
  if (!isRecord(parsed) || parsed.format !== VYZU_BACKUP_FORMAT || parsed.version !== VYZU_BACKUP_VERSION) {
    throw new Error("This file isn’t a valid Vyzu backup.");
  }
  const kdf = parsed.kdf;
  const cipher = parsed.cipher;
  if (
    !isRecord(kdf) ||
    kdf.name !== "PBKDF2" ||
    kdf.hash !== "SHA-256" ||
    typeof kdf.iterations !== "number" ||
    !Number.isInteger(kdf.iterations) ||
    kdf.iterations < 10_000 ||
    kdf.iterations > 2_000_000 ||
    typeof kdf.salt !== "string" ||
    !isRecord(cipher) ||
    cipher.name !== "AES-GCM" ||
    typeof cipher.iv !== "string" ||
    typeof parsed.ciphertext !== "string"
  ) {
    throw new Error("This file isn’t a valid Vyzu backup.");
  }
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new Error("Enter the backup passphrase.");
  }

  let plaintext: string;
  try {
    const salt = base64ToBytes(kdf.salt);
    const iv = base64ToBytes(cipher.iv);
    const key = await deriveBackupKey(passphrase, salt, kdf.iterations);
    const decrypted = await getSubtle().decrypt(
      { name: "AES-GCM", iv },
      key,
      base64ToBytes(parsed.ciphertext)
    );
    plaintext = new TextDecoder().decode(decrypted);
  } catch {
    throw new Error("Wrong passphrase or corrupted backup.");
  }

  let data: unknown;
  try {
    data = JSON.parse(plaintext) as unknown;
  } catch {
    throw new Error("Wrong passphrase or corrupted backup.");
  }
  const snapshot = sanitizeSnapshot(data);
  if (!snapshot) throw new Error("Wrong passphrase or corrupted backup.");
  return snapshot;
}

/**
 * Applies a decrypted backup to the local encrypted vault. This only restores
 * local app data — it never verifies identity or grants account access.
 */
export async function applyRestoredVault(snapshot: VaultSnapshot): Promise<VaultSnapshot> {
  const sanitized = sanitizeSnapshot(snapshot);
  if (!sanitized) throw new Error("This file isn’t a valid Vyzu backup.");
  return enqueue(async () => {
    const current = await loadSnapshotUnlocked();
    const restored: VaultSnapshot = {
      ...sanitized,
      updatedAt: new Date().toISOString(),
      // Imported files never carry or restore device auth tokens.
      auth: null,
      loggedOut: false,
      // Imported files cannot assert a Firebase identity; keep only the
      // already-verified local binding when it belongs to the same owner.
      firebaseUid: current && current.ownerId === sanitized.ownerId ? current.firebaseUid : null
    };
    await persistSnapshot(restored);
    if (restored.preferences !== null && restored.preferences !== undefined) {
      await persistPreferencesRecord(restored.preferences);
    }
    snapshotCache = restored;
    emitVault("restored", restored);
    return restored;
  });
}

/** Full restore helper: decrypt, validate, and apply a `.vyzu` backup. */
export async function restoreVyzuBackup(text: string, passphrase: string): Promise<VaultSnapshot> {
  const snapshot = await parseVyzuBackup(text, passphrase);
  return applyRestoredVault(snapshot);
}

/** Exports the current local vault (plus encrypted preferences) as `.vyzu` text. */
export async function exportVyzuBackup(passphrase: string): Promise<string> {
  validateExportPassphrase(passphrase);
  const stored = await loadSnapshotUnlocked();
  const preferences = stored?.preferences ?? (await readPreferences());
  const snapshot: VaultSnapshot = stored
    ? { ...stored, preferences }
    : emptyVaultSnapshot({ preferences });
  return createVyzuBackup(snapshot, passphrase);
}

export function vyzuBackupFilename(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `vyzu-backup-${stamp}.vyzu`;
}

export const VYZU_BACKUP_MIME = VYZU_BACKUP_TYPE;
