// 긴 메시지를 조각 패킷 여러 개로 나눠 보내고 받는 쪽에서 다시 잇는다.
// Python acoustic-modem/acomm/fragment.py와 같은 형식이다(자세한 설명은 그 파일 머리말).
//   한 패킷: 전송 본문(암호화하면 +28바이트)이 96바이트 이하 → 예전 패킷을 3번(반복 합치기 가능).
//   조각  : 메시지 블록을 62바이트 이하 조각으로 고르게 나눈다(최대 16개).
//           블록 = 평문 [종류]+본문+CRC-16 / 암호 nonce+AES-GCM([종류]+본문)+태그 (AAD 0xA0)
//           i번째 조각 패킷: 종류 = 보안 표시 | (0x20 + i), 본문 = [메시지 번호, 회차<<4 | 조각 수-1] + 섞은 조각
//           조각마다 3번 보내되 섞기 회차를 0, 1, 2로 바꾼다(잔향 오류가 3번 모두 같은 자리에 나지 않게).
//           빠진 조각을 다시 보낼 때는 회차 3, 4, 5 …
import {
  ENCRYPTED_FLAG, KIND_PART, KIND_TEXT, KIND_URL, KIND_WIFI, MAX_PARTS, SECURITY_MASK,
  build_packet, crc16_ccitt, frame_packet, is_part, messageBytes,
} from "./packet.js";
import { ENCRYPTION_OVERHEAD, PacketSecurityError, build_secure_packet, seal, unseal } from "./secure.js";

export const SINGLE_MAX_WIRE = 96;
export const PART_MAX_WIRE = 64;
const PART_HEADER = 2;
const PART_CHUNK = PART_MAX_WIRE - PART_HEADER;
const MAX_BLOCK = MAX_PARTS * PART_CHUNK;
const BLOCK_CRC = 2;
export const MAX_TEXT = MAX_BLOCK - 1 - BLOCK_CRC;                     // 989
export const MAX_SECRET = MAX_BLOCK - 1 - ENCRYPTION_OVERHEAD;         // 963
const BLOCK_AAD = Uint8Array.of(ENCRYPTED_FLAG | KIND_PART);
export const REPEATS = 3;
const ROUNDS = 16;

const validKind = (kind) => kind === KIND_TEXT || kind === KIND_URL || kind === KIND_WIFI;

/** (조각 번호, 회차)로 정한 16비트 LFSR 의사난수열과 XOR한다. 두 번 하면 원래대로. */
export function scramble(data, index, round) {
  let state = 0xace1 ^ ((round % ROUNDS) << 12) ^ (index << 8);
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    let byte = 0;
    for (let bit = 0; bit < 8; bit++) {
      const low = state & 1;
      state >>= 1;
      if (low) state ^= 0xb400;
      byte = (byte << 1) | low;
    }
    out[i] = data[i] ^ byte;
  }
  return out;
}

export const wireLength = (size, encrypted) => size + (encrypted ? ENCRYPTION_OVERHEAD : 0);

/** 조각 패킷마다의 전송 본문 길이. 한 패킷으로 보내면 [전송 길이]. */
export function partLengths(size, encrypted) {
  const wire = wireLength(size, encrypted);
  if (wire <= SINGLE_MAX_WIRE) return [wire];
  const block = 1 + size + (encrypted ? ENCRYPTION_OVERHEAD : BLOCK_CRC);
  const count = Math.ceil(block / PART_CHUNK);
  const chunk = Math.ceil(block / count);
  return Array.from({ length: count }, (_, i) => PART_HEADER + Math.min(chunk, block - i * chunk));
}

/**
 * 보낼 메시지를 준비한다. 암호화는 여기서 한 번만 한다(빠진 조각을 다시 보낼 때 같은 결과를 써야 이어진다).
 * 반환: { single: 한 패킷 비트 또는 null, encrypted, id, chunks: 조각 목록 }
 */
export async function prepare(kind, payload, { key = null } = {}) {
  if (!validKind(kind)) throw new RangeError("지원하지 않는 메시지 종류입니다.");
  const body = messageBytes(payload);
  const encrypted = key !== null;
  if (wireLength(body.length, encrypted) <= SINGLE_MAX_WIRE) {
    const single = encrypted ? await build_secure_packet(kind, body, { key }) : build_packet(kind, body);
    return { single, encrypted, id: null, chunks: [] };
  }
  const limit = encrypted ? MAX_SECRET : MAX_TEXT;
  if (body.length > limit) throw new RangeError(`본문은 최대 ${limit}바이트입니다.`);
  const inner = Uint8Array.of(kind, ...body);
  let block;
  if (encrypted) {
    block = await seal(key, inner, BLOCK_AAD);
  } else {
    const crc = crc16_ccitt(inner);
    block = Uint8Array.of(...inner, crc >> 8, crc & 0xff);
  }
  const count = Math.ceil(block.length / PART_CHUNK);
  const size = Math.ceil(block.length / count);
  const chunks = Array.from({ length: count }, (_, i) => block.slice(i * size, (i + 1) * size));
  return { single: null, encrypted, id: block.at(-2), chunks };
}

/** 조각 하나를 회차 round로 섞어 만든 패킷 비트. */
export function partPacket(message, index, round) {
  const { chunks } = message;
  const kind = (message.encrypted ? ENCRYPTED_FLAG : 0) | (KIND_PART + index);
  const head = [message.id, ((round % ROUNDS) << 4) | (chunks.length - 1)];
  return frame_packet(kind, Uint8Array.of(...head, ...scramble(chunks[index], index, round)));
}

/**
 * 송신 순서대로 늘어놓은 패킷 비트 목록(반복 포함).
 * parts: 보낼 조각 번호(0부터), 없으면 전부. firstRound: 첫 회차(처음 0, 다시 보낼 때 3, 6, …).
 */
export function airing(message, { parts = null, firstRound = 0, repeats = REPEATS } = {}) {
  if (message.single) {
    if (parts) throw new RangeError("이 메시지는 조각으로 나뉘지 않습니다.");
    return Array(repeats).fill(message.single);
  }
  const indices = parts ?? message.chunks.map((_, i) => i);
  return indices.flatMap((i) => Array.from({ length: repeats }, (_, r) => partPacket(message, i, firstRound + r)));
}

/** CRC를 통과한 조각 패킷(parse_packet 결과)의 내용. 형식이 맞지 않으면 null. */
export function readPart(frame) {
  const { kind, payload } = frame;
  if (!is_part(kind) || payload.length <= PART_HEADER) return null;
  const index = (kind & ~SECURITY_MASK) - KIND_PART;
  const round = payload[1] >> 4;
  const count = (payload[1] & 0x0f) + 1;
  if (count < 2 || index >= count) return null;
  return {
    encrypted: (kind & SECURITY_MASK) === ENCRYPTED_FLAG, id: payload[0], count, index, round,
    chunk: scramble(payload.subarray(PART_HEADER), index, round),
  };
}

/** 이은 블록 → { kind, payload }. 키 없음·인증 실패는 PacketSecurityError, 평문 확인값 오류는 Error. */
export async function openBlock(block, encrypted, key = null) {
  let inner;
  if (encrypted) {
    if (!key) throw new PacketSecurityError("key_required", "암호화된 긴 메시지를 열려면 공유 키가 필요합니다.");
    inner = await unseal(key, block, BLOCK_AAD);
  } else {
    inner = block.subarray(0, -BLOCK_CRC);
    const expected = (block.at(-2) << 8) | block.at(-1);
    if (!inner.length || crc16_ccitt(inner) !== expected) throw new Error("이은 메시지의 확인값(CRC)이 맞지 않습니다.");
  }
  if (!inner.length || !validKind(inner[0])) throw new Error("이은 메시지의 종류가 올바르지 않습니다.");
  return { kind: inner[0], payload: inner.slice(1) };
}

/**
 * 받은 조각을 모아 잇는다. 수신 세션이 바뀌어도(녹음 파일을 여러 개 읽어도) 이어 붙일 수 있게 오래 둔다.
 * add()는 { state: "partial" | "complete" | "duplicate", group } 를 돌려준다.
 * complete이면 group.block에 이은 블록이 있다(열기는 openBlock).
 * 다 이은 메시지의 남은 반복분(같은 조각의 2·3번째)은 newSession() 전까지 "duplicate"로 넘긴다.
 */
export class Reassembler {
  constructor({ keepMs = 10 * 60 * 1000, maxGroups = 8 } = {}) {
    this.keepMs = keepMs;
    this.maxGroups = maxGroups;
    this.groups = new Map();
    this.completed = new Set();
  }

  /** 새 수신 세션: 덜 모인 조각은 남기고, 다 이은 메시지 기록만 지운다(같은 녹음을 다시 읽으면 다시 보이게). */
  newSession() {
    this.completed.clear();
  }

  static keyOf(part) {
    return `${part.encrypted ? 1 : 0}|${part.id}|${part.count}`;
  }

  /** 오래된 묶음을 버린다. */
  prune(now = Date.now()) {
    for (const [key, group] of this.groups) {
      if (now - group.updated > this.keepMs) this.groups.delete(key);
    }
  }

  add(part, info = {}, now = Date.now()) {
    this.prune(now);
    const key = Reassembler.keyOf(part);
    if (this.completed.has(key)) return { state: "duplicate", group: null };
    let group = this.groups.get(key);
    if (!group) {
      if (this.groups.size >= this.maxGroups) {
        const oldest = [...this.groups.entries()].sort((a, b) => a[1].updated - b[1].updated)[0];
        this.groups.delete(oldest[0]);
      }
      // first: 첫 조각을 받은 시각(수신 세션 기준 초). 다른 세션에서 채우면 앞 세션의 시각이 남는다.
      group = { key, encrypted: part.encrypted, id: part.id, count: part.count, chunks: new Map(), combined: false, first: info.time ?? 0 };
      this.groups.set(key, group);
    }
    group.updated = now;
    if (group.chunks.has(part.index)) return { state: "duplicate", group };
    group.chunks.set(part.index, part.chunk);
    group.combined ||= Boolean(info.combined);
    if (group.chunks.size < group.count) return { state: "partial", group };
    this.groups.delete(key);
    this.completed.add(key);
    const block = new Uint8Array([...Array(group.count).keys()].flatMap((i) => [...group.chunks.get(i)]));
    return { state: "complete", group: { ...group, block } };
  }

  /** 덜 모인 묶음 목록: { key, encrypted, id, count, have: [번호], missing: [번호] } (번호는 0부터). */
  pending(now = Date.now()) {
    this.prune(now);
    return [...this.groups.values()].map((g) => {
      const missing = [...Array(g.count).keys()].filter((i) => !g.chunks.has(i));
      return { key: g.key, encrypted: g.encrypted, id: g.id, count: g.count, have: g.count - missing.length, missing };
    });
  }

  forget(key) {
    this.groups.delete(key);
  }
}
