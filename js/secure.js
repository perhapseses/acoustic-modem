import {
  CIPHER_FLAGS, KIND_TEXT, KIND_URL, KIND_WIFI, MAX_PAYLOAD, SECURITY_MASK,
  frame_packet, messageBytes, parse_packet,
} from "./packet.js";
import { chacha20poly1305 } from "../vendor/noble-ciphers/chacha.js";

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const OVERHEAD = NONCE_BYTES + TAG_BYTES;
export const MAX_ENCRYPTED_PAYLOAD = MAX_PAYLOAD - OVERHEAD;
export const DEFAULT_CIPHER = "aes-gcm";

export class PacketSecurityError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "PacketSecurityError";
    this.code = code;
  }
}

function validateKey(key) {
  if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES) {
    throw new TypeError("암호화 키는 32바이트 Uint8Array여야 합니다.");
  }
}

function aesParameters(nonce, header) {
  return { name: "AES-GCM", iv: nonce, additionalData: header, tagLength: TAG_BYTES * 8 };
}

async function transform(operation, cipher, key, nonce, header, data) {
  if (cipher === "chacha20-poly1305") {
    return chacha20poly1305(key, nonce, header)[operation](data);
  }
  const { subtle } = globalThis.crypto;
  const imported = await subtle.importKey("raw", key, "AES-GCM", false, [operation]);
  const result = await subtle[operation](aesParameters(nonce, header), imported, data);
  return new Uint8Array(result);
}

/** 32-byte raw key, fresh random nonce, and the Python wire format. */
export async function build_secure_packet(kind, payload, { key, cipher = DEFAULT_CIPHER } = {}) {
  if (kind !== KIND_TEXT && kind !== KIND_URL && kind !== KIND_WIFI) {
    throw new RangeError("지원하지 않는 메시지 종류입니다.");
  }
  if (!Object.hasOwn(CIPHER_FLAGS, cipher)) throw new RangeError("지원하지 않는 암호화 방식입니다.");
  validateKey(key);
  const plaintext = messageBytes(payload);
  if (plaintext.length > MAX_ENCRYPTED_PAYLOAD) {
    throw new RangeError(`암호화할 본문은 최대 ${MAX_ENCRYPTED_PAYLOAD}바이트입니다.`);
  }
  const wireKind = kind | CIPHER_FLAGS[cipher];
  const header = Uint8Array.of(wireKind, plaintext.length + OVERHEAD);
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await transform("encrypt", cipher, key, nonce, header, plaintext.slice());
  return frame_packet(wireKind, Uint8Array.of(...nonce, ...sealed));
}

/** Returns plaintext and cipher metadata, or null for invalid framing/CRC.
 * With requireEncrypted, a valid plaintext frame is rejected as well.
 */
export async function open_packet(bits, { key, requireEncrypted = false } = {}) {
  const frame = parse_packet(bits);
  if (frame === null) return null;
  const flag = frame.kind & SECURITY_MASK;
  if (flag === 0) {
    if (requireEncrypted) throw new PacketSecurityError("encryption_required", "암호화된 패킷이 필요합니다.");
    return { ...frame, encrypted: false, cipher: null };
  }
  if (key === undefined || key === null) {
    throw new PacketSecurityError("key_required", "암호화 패킷을 열려면 공유 키가 필요합니다.");
  }
  validateKey(key);
  if (frame.payload.length < OVERHEAD) {
    throw new PacketSecurityError("auth_failed", "암호화 본문이 잘렸습니다.");
  }
  const cipher = flag === CIPHER_FLAGS[DEFAULT_CIPHER] ? DEFAULT_CIPHER : "chacha20-poly1305";
  const nonce = frame.payload.subarray(0, NONCE_BYTES);
  const sealed = frame.payload.subarray(NONCE_BYTES);
  const header = Uint8Array.of(frame.kind, frame.payload.length);
  try {
    const payload = await transform("decrypt", cipher, key, nonce, header, sealed);
    return { ...frame, kind: frame.kind & ~SECURITY_MASK, payload, encrypted: true, cipher };
  } catch (cause) {
    throw new PacketSecurityError("auth_failed", "키가 다르거나 암호화 패킷이 손상됐습니다.", { cause });
  }
}
