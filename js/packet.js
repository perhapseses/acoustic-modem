/** Python acoustic-modem 패킷과 같은 비트 순서로 인코딩한다. */

export const KIND_TEXT = 0;
export const KIND_URL = 1;
export const KIND_WIFI = 2;
// 종류 바이트의 위 2비트: 00 평문, 10 AES-256-GCM. 01과 11은 쓰지 않는다(받으면 헤더 오류).
export const SECURITY_MASK = 0xc0;
export const ENCRYPTED_FLAG = 0x80;
// 긴 메시지 조각: 종류 = KIND_PART + 조각 번호(0..15). fragment.js 참고.
export const KIND_PART = 0x20;
export const MAX_PARTS = 16;
export const MAX_PAYLOAD = 255;
export const HEADER_CODED_BITS = 28;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function messageBytes(payload) {
  if (typeof payload === "string") return encoder.encode(payload);
  if (payload instanceof Uint8Array) return payload;
  throw new TypeError("payload는 문자열 또는 Uint8Array여야 합니다.");
}

export function payload_text(payload) {
  return decoder.decode(payload);
}

function validKind(kind) {
  return kind === KIND_TEXT || kind === KIND_URL || kind === KIND_WIFI;
}

/** 긴 메시지의 조각 패킷인지 (보안 표시는 보지 않는다). */
export function is_part(kind) {
  const base = kind & ~SECURITY_MASK;
  return base >= KIND_PART && base < KIND_PART + MAX_PARTS;
}

function validWireKind(kind) {
  const flag = kind & SECURITY_MASK;
  return (validKind(kind & ~SECURITY_MASK) || is_part(kind)) && (flag === 0 || flag === ENCRYPTED_FLAG);
}

export function crc16_ccitt(data, init = 0xffff) {
  let crc = init;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
    }
  }
  return crc;
}

export function bytes_to_bits(data) {
  const bits = new Uint8Array(data.length * 8);
  for (let i = 0; i < bits.length; i++) {
    bits[i] = (data[i >> 3] >> (7 - (i & 7))) & 1;
  }
  return bits;
}

export function bits_to_bytes(bits) {
  const bytes = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) {
    bytes[i >> 3] |= bits[i] << (7 - (i & 7));
  }
  return bytes;
}

export function hamming74_encode(nibbles) {
  return nibbles.map(([a, b, c, d]) =>
    Uint8Array.of(a ^ b ^ d, a ^ c ^ d, a, b ^ c ^ d, b, c, d));
}

export function hamming74_decode(codewords) {
  let corrected_bits = 0;
  const nibbles = codewords.map((word) => {
    const [p1, p2, a, p3, b, c, d] = word;
    const position = (p1 ^ a ^ b ^ d) + 2 * (p2 ^ a ^ c ^ d) + 4 * (p3 ^ b ^ c ^ d);
    const corrected = Uint8Array.from(word);
    if (position) {
      corrected[position - 1] ^= 1;
      corrected_bits++;
    }
    return Uint8Array.of(corrected[2], corrected[4], corrected[5], corrected[6]);
  });
  return { nibbles, corrected_bits };
}

export function interleave(words) {
  const bits = new Uint8Array(words.length * 7);
  for (let col = 0; col < 7; col++) {
    for (let row = 0; row < words.length; row++) {
      bits[col * words.length + row] = words[row][col];
    }
  }
  return bits;
}

export function deinterleave(bits, count) {
  return Array.from({ length: count }, (_, row) =>
    Uint8Array.from({ length: 7 }, (_, col) => bits[col * count + row]));
}

export function encode_block(bytes) {
  const bits = bytes_to_bits(bytes);
  const nibbles = Array.from({ length: bytes.length * 2 }, (_, i) =>
    bits.subarray(i * 4, i * 4 + 4));
  return interleave(hamming74_encode(nibbles));
}

export function decode_block(bits, nbytes) {
  const { nibbles, corrected_bits } = hamming74_decode(deinterleave(bits, nbytes * 2));
  const flat = new Uint8Array(nbytes * 8);
  nibbles.forEach((nibble, i) => flat.set(nibble, i * 4));
  return { bytes: bits_to_bytes(flat), corrected_bits };
}

export function coded_total_bits(length) {
  return HEADER_CODED_BITS + (length + 2) * 14;
}

/** Frames an already prepared wire payload. Use build_packet for plaintext. */
export function frame_packet(kind, payload) {
  if (!Number.isInteger(kind) || kind < 0 || kind > 255 || !validWireKind(kind)) {
    throw new RangeError("지원하지 않는 전송 종류입니다.");
  }
  if (payload.length > MAX_PAYLOAD) throw new RangeError("본문은 최대 255바이트입니다.");
  const header = Uint8Array.of(kind, payload.length);
  const crc = crc16_ccitt(Uint8Array.of(...header, ...payload));
  const bits = new Uint8Array(coded_total_bits(payload.length));
  bits.set(encode_block(header));
  bits.set(encode_block(Uint8Array.of(...payload, crc >> 8, crc & 0xff)), HEADER_CODED_BITS);
  return bits;
}

export function build_packet(kind, payload) {
  if (!validKind(kind)) throw new RangeError("지원하지 않는 메시지 종류입니다.");
  return frame_packet(kind, messageBytes(payload));
}

export function read_header(bits) {
  if (bits.length < HEADER_CODED_BITS) return null;
  const { bytes: [kind, length] } = decode_block(bits, 2);
  return validWireKind(kind) ? { kind, length } : null;
}

/** Returns the wire payload after CRC validation. Use open_packet to authenticate it. */
export function parse_packet(bits) {
  const header = read_header(bits);
  if (!header || bits.length < coded_total_bits(header.length)) return null;
  const { kind, length } = header;
  const { corrected_bits: headerCorrections } = decode_block(bits, 2);
  const { bytes: body, corrected_bits: bodyCorrections } =
    decode_block(bits.slice(HEADER_CODED_BITS), length + 2);
  const payload = body.slice(0, length);
  const expected = (body[length] << 8) | body[length + 1];
  if (crc16_ccitt(Uint8Array.of(kind, length, ...payload)) !== expected) return null;
  return { kind, payload, corrected_bits: headerCorrections + bodyCorrections };
}

function escapeWifi(value) {
  return value.replace(/[\\;,:"]/g, (character) => "\\" + character);
}

export function make_wifi(ssid, password = "", auth = "WPA", hidden = false) {
  const fields = [`T:${auth}`, `S:${escapeWifi(ssid)}`];
  if (auth.toLowerCase() !== "nopass") fields.push(`P:${escapeWifi(password)}`);
  if (hidden) fields.push("H:true");
  return "WIFI:" + fields.join(";") + ";;";
}

export function parse_wifi(text) {
  if (!text.startsWith("WIFI:")) throw new TypeError("WIFI: 로 시작하지 않습니다.");
  const fields = new Map();
  let key = null;
  let value = "";
  let escaped = false;
  for (const character of text.slice(5)) {
    if (escaped) {
      value += character;
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (character === ":" && key === null) {
      key = value;
      value = "";
    } else if (character === ";") {
      if (key !== null) fields.set(key, value);
      key = null;
      value = "";
    } else {
      value += character;
    }
  }
  return Object.fromEntries(fields);
}
