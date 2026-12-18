import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { saveE2eePublicKey, type E2eePublicKeyJwk } from "./api";

/**
 * Client-side E2EE scaffolding for 1:1 Vyzu messages.
 *
 * - Identity: ECDH P-256 keypair generated in the browser (Web Crypto).
 *   The private JWK never leaves this device (AsyncStorage on web); only the
 *   public JWK is published to `/auth/me/e2ee-key`.
 * - Messages: ephemeral ECDH shared secret → HKDF-SHA256 → AES-GCM 256.
 *   Payload format: `e2ee:v1:<base64 iv>:<base64 ciphertext>` stored in the
 *   existing message `body`, so the server only ever sees ciphertext.
 */

const PRIVATE_KEY_PREFIX = "vyzu.e2ee.private-key.v1:";
export const E2EE_PREFIX = "e2ee:v1:";
const HKDF_SALT = "vyzu-e2ee-v1";
const HKDF_INFO = "vyzu-direct-message";

export function e2eeSupported(): boolean {
  return Platform.OS === "web" && typeof globalThis.crypto !== "undefined" && Boolean(globalThis.crypto.subtle);
}

export function isE2eePayload(body: string | null | undefined): boolean {
  return typeof body === "string" && body.startsWith(E2EE_PREFIX);
}

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function publicJwkOf(jwk: JsonWebKey): E2eePublicKeyJwk | null {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) return null;
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}

export function sameE2eeKey(a: E2eePublicKeyJwk | null | undefined, b: E2eePublicKeyJwk | null | undefined): boolean {
  return Boolean(a && b && a.x === b.x && a.y === b.y);
}

async function importPrivateKey(jwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
}

async function importPublicKey(jwk: E2eePublicKeyJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: "ECDH", namedCurve: "P-256" }, false, []);
}

async function deriveMessageKey(privateJwk: JsonWebKey, peerPublicJwk: E2eePublicKeyJwk): Promise<CryptoKey> {
  const [privateKey, peerPublicKey] = await Promise.all([importPrivateKey(privateJwk), importPublicKey(peerPublicJwk)]);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peerPublicKey }, privateKey, 256);
  const hkdfKey = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const encoder = new TextEncoder();
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode(HKDF_SALT), info: encoder.encode(HKDF_INFO) },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function loadPrivateJwk(userId: string): Promise<JsonWebKey | null> {
  try {
    const raw = await AsyncStorage.getItem(`${PRIVATE_KEY_PREFIX}${userId}`);
    if (!raw) return null;
    return JSON.parse(raw) as JsonWebKey;
  } catch {
    return null;
  }
}

/**
 * Loads (or creates) this device's E2EE identity for the signed-in user and
 * publishes the public half to the API when it changed. Returns the public JWK.
 */
export async function ensureE2eeIdentity(userId: string, published?: E2eePublicKeyJwk | null): Promise<E2eePublicKeyJwk | null> {
  if (!e2eeSupported()) return published ?? null;
  try {
    let privateJwk = await loadPrivateJwk(userId);
    let publicJwk: E2eePublicKeyJwk | null = privateJwk ? publicJwkOf(privateJwk) : null;
    if (publicJwk) {
      // Private JWK exported with `key_ops`/`ext` is fine to re-derive the public part from `x`/`y`.
      if (!sameE2eeKey(publicJwk, published)) await saveE2eePublicKey(publicJwk);
      return publicJwk;
    }
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const exportedPublic = await crypto.subtle.exportKey("jwk", pair.publicKey);
    publicJwk = publicJwkOf(exportedPublic);
    if (!publicJwk) return null;
    await AsyncStorage.setItem(`${PRIVATE_KEY_PREFIX}${userId}`, JSON.stringify(privateJwk));
    await saveE2eePublicKey(publicJwk);
    return publicJwk;
  } catch {
    return null;
  }
}

export async function encryptDirectMessage(userId: string, plaintext: string, recipientPublicJwk: E2eePublicKeyJwk): Promise<string | null> {
  if (!e2eeSupported()) return null;
  const privateJwk = await loadPrivateJwk(userId);
  if (!privateJwk) return null;
  try {
    const key = await deriveMessageKey(privateJwk, recipientPublicJwk);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
    return `${E2EE_PREFIX}${toBase64(iv)}:${toBase64(ciphertext)}`;
  } catch {
    return null;
  }
}

export async function decryptDirectMessage(userId: string, payload: string, senderPublicJwk: E2eePublicKeyJwk): Promise<string | null> {
  if (!e2eeSupported() || !isE2eePayload(payload)) return null;
  const privateJwk = await loadPrivateJwk(userId);
  if (!privateJwk) return null;
  try {
    const [ivPart, cipherPart] = payload.slice(E2EE_PREFIX.length).split(":");
    if (!ivPart || !cipherPart) return null;
    const key = await deriveMessageKey(privateJwk, senderPublicJwk);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(ivPart) },
      key,
      fromBase64(cipherPart)
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
}
