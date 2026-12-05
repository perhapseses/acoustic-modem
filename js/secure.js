import {
  ENCRYPTED_FLAG, KIND_TEXT, KIND_URL, KIND_WIFI, MAX_PAYLOAD, SECURITY_MASK,
  frame_packet, messageBytes, parse_packet,
} from "./packet.js";

// 본문 암호화: AES-256-GCM (브라우저 기본 WebCrypto). Python secure/aes_gcm.py와 같은 형식.
// 전송 본문 = nonce 12바이트 + 암호문 + 인증 태그 16바이트, 헤더 2바이트(종류·길이)를 추가 인증 데이터로 쓴다.
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const OVERHEAD = NONCE_BYTES + TAG_BYTES;
export const MAX_ENCRYPTED_PAYLOAD = MAX_PAYLOAD - OVERHEAD;
export const CIPHER = "aes-gcm";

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

async function transform(operation, key, nonce, header, data) {
  const { subtle } = globalThis.crypto;
  const imported = await subtle.importKey("raw", key, "AES-GCM", false, [operation]);
  const parameters = { name: "AES-GCM", iv: nonce, additionalData: header, tagLength: TAG_BYTES * 8 };
  return new Uint8Array(await subtle[operation](parameters, imported, data));
}

/** nonce 12 + 암호문 + 태그 16 (Python secure/_aead.encrypt와 같은 형식). aad: 추가 인증 데이터. */
export async function seal(key, plaintext, aad) {
  validateKey(key);
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await transform("encrypt", key, nonce, aad, plaintext.slice());
  return Uint8Array.of(...nonce, ...sealed);
}

/** seal()의 반대. 키가 다르거나 손상됐으면 PacketSecurityError("auth_failed"). */
export async function unseal(key, payload, aad) {
  validateKey(key);
  if (payload.length < OVERHEAD) throw new PacketSecurityError("auth_failed", "암호화 본문이 잘렸습니다.");
  try {
    return await transform("decrypt", key, payload.subarray(0, NONCE_BYTES), aad, payload.subarray(NONCE_BYTES));
  } catch (cause) {
    throw new PacketSecurityError("auth_failed", "키가 다르거나 암호화 메시지가 손상됐습니다.", { cause });
  }
}

export const ENCRYPTION_OVERHEAD = OVERHEAD;

/** 32바이트 키로 AES-256-GCM 암호화 패킷을 만든다. nonce는 매번 새로 뽑는다. */
export async function build_secure_packet(kind, payload, { key } = {}) {
  if (kind !== KIND_TEXT && kind !== KIND_URL && kind !== KIND_WIFI) {
    throw new RangeError("지원하지 않는 메시지 종류입니다.");
  }
  validateKey(key);
  const plaintext = messageBytes(payload);
  if (plaintext.length > MAX_ENCRYPTED_PAYLOAD) {
    throw new RangeError(`암호화할 본문은 최대 ${MAX_ENCRYPTED_PAYLOAD}바이트입니다.`);
  }
  const wireKind = kind | ENCRYPTED_FLAG;
  const header = Uint8Array.of(wireKind, plaintext.length + OVERHEAD);
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await transform("encrypt", key, nonce, header, plaintext.slice());
  return frame_packet(wireKind, Uint8Array.of(...nonce, ...sealed));
}

/** 원문과 암호화 정보를 돌려준다. 틀/CRC가 맞지 않으면 null.
 * requireEncrypted이면 평문 패킷도 거절한다.
 */
export async function open_packet(bits, { key, requireEncrypted = false } = {}) {
  const frame = parse_packet(bits);
  if (frame === null) return null;
  if ((frame.kind & SECURITY_MASK) === 0) {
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
  const nonce = frame.payload.subarray(0, NONCE_BYTES);
  const sealed = frame.payload.subarray(NONCE_BYTES);
  const header = Uint8Array.of(frame.kind, frame.payload.length);
  try {
    const payload = await transform("decrypt", key, nonce, header, sealed);
    return { ...frame, kind: frame.kind & ~SECURITY_MASK, payload, encrypted: true, cipher: CIPHER };
  } catch (cause) {
    throw new PacketSecurityError("auth_failed", "키가 다르거나 암호화 패킷이 손상됐습니다.", { cause });
  }
}
