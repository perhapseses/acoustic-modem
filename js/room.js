// 결과 통계 모드의 "방": 같은 방 이름을 넣은 기기끼리 인터넷으로 짧은 메시지를 주고받는다.
// 이 웹앱은 서버가 없는 정적 사이트라서, 계정 없이 쓸 수 있는 공개 MQTT 중계 서버를 빌려 쓴다.
//   - 중계 서버 여러 곳에 동시에 붙고 같은 메시지를 모두에 내보낸다. 받은 쪽은 (보낸 기기, 일련번호)로 중복을 버린다.
//     한 곳이 죽거나 막혀도 나머지로 이어진다.
//   - 토픽 이름과 암호 키는 방 이름의 SHA-256에서 만든다. 메시지는 AES-256-GCM으로 암호화해서
//     중계 서버에는 방 이름도 내용도 보이지 않는다(방 이름을 아는 기기만 읽고 쓸 수 있다).
//   - 소리로 보내는 메시지 본문은 여기로 지나가지 않는다. 지나가는 것은 참가 알림, 준비·시작·끝 신호, 수신 통계뿐이다.
// 참가자 목록: 기기마다 5초에 한 번 자기 상태("p")를 내보내고, 16초 동안 소식이 없으면 목록에서 뺀다.
//   들어올 때 "hi"를 보내면 모두가 바로 자기 상태를 다시 내보낸다. 나갈 때는 "bye"(연결이 끊기면 유언 메시지).
// 송신자 정하기: 먼저 들어온 기기 하나가 송신자, 나머지는 수신자.
//   - 들어온 뒤 2.5초 동안 목록을 모은다. 송신자가 이미 있으면 수신자가 된다.
//   - 송신자가 없으면(처음이거나 송신자가 나간 뒤 6초) 가장 먼저 들어온 수신자가 송신자가 된다.
//   - 송신자가 둘이면 임기(term)가 높은 쪽, 같으면 먼저 들어온 쪽이 남는다.
//     "이 기기를 송신자로"는 임기를 하나 올려 송신자를 넘겨받는다.
import { MqttLink } from "./mqtt.js";

export const BROKERS = [
  "wss://broker.emqx.io:8084/mqtt",
  "wss://broker.hivemq.com:8884/mqtt",
  "wss://test.mosquitto.org:8081/",
];
const HEARTBEAT_MS = 5000;
const TIMEOUT_MS = 16000;
const SETTLE_MS = 2500;
const VACANT_MS = 6000;
const MAX_PEERS = 80;
export const NAME_LENGTH = 16;
/** 통계 모드의 판 번호. 화면이나 신호에 새 내용이 생기면 올린다. 참가 알림에 실려, 예전 판으로 열린 기기를 알아본다. */
export const VERSION = 2;
const JOINED_NAME = "acoustic-modem:stats-joined";
const REJOIN_MS = 60000;          // 새로고침으로 다시 들어오면 이 시간 안에는 들어온 순서를 그대로 둔다
const ROLES = new Set(["new", "receiver", "sender"]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
export const normalizeRoom = (name) => String(name ?? "").trim().normalize("NFKC").toLowerCase();

async function roomSecrets(name) {
  const digest = async (label) => new Uint8Array(await crypto.subtle.digest("SHA-256",
    encoder.encode(`acoustic-modem/stats/${label}/${normalizeRoom(name)}`)));
  const topic = `acoustic-modem/stats/1/${hex((await digest("topic")).subarray(0, 12))}`;
  const key = await crypto.subtle.importKey("raw", await digest("key"), "AES-GCM", false, ["encrypt", "decrypt"]);
  return { topic, key };
}

function session() {
  try {
    return globalThis.sessionStorage;
  } catch {
    return null;
  }
}

/** 들어온 시각. 같은 탭에서 방금 새로고침한 것이면 예전 시각을 다시 쓴다(송신자가 새로고침해도 자리를 지키게). */
function joinedTime(room) {
  const now = Date.now();
  let joined = now;
  try {
    const saved = JSON.parse(session()?.getItem(JOINED_NAME) ?? "null");
    if (saved?.room === room && Number.isFinite(saved.joined) && saved.joined <= now && now - saved.at < REJOIN_MS) {
      joined = saved.joined;
    }
  } catch {
    // 저장된 값이 없거나 깨졌으면 지금 시각
  }
  return joined;
}

const byOrder = (a, b) => a.joined - b.joined || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * 이벤트(detail):
 *   "peers"   참가자 목록이나 누군가의 상태가 바뀜
 *   "role"    이 기기의 역할이 바뀜 ("new" → "receiver" | "sender")
 *   "link"    { up, total } 붙어 있는 중계 서버 수
 *   "message" { type, from, body } 다른 기기(또는 send()로 이 기기)가 보낸 메시지
 */
export class Room extends EventTarget {
  constructor({ room, name, mic }) {
    super();
    this.name = normalizeRoom(room);
    this.me = {
      id: hex(crypto.getRandomValues(new Uint8Array(8))), name: String(name).slice(0, NAME_LENGTH),
      joined: joinedTime(this.name), role: "new", term: 0, mic: Boolean(mic), v: VERSION,
    };
    this.peers = new Map([[this.me.id, this.me]]);
    this.links = [];
    this.seq = 0;
    this.seen = new Set();
    this.seenOrder = [];
    this.maxTerm = 0;
    this.outbox = Promise.resolve();
    this.inbox = Promise.resolve();
    this.linkedAt = null;
    this.vacantSince = null;
    this.lastAnnounce = 0;
    this.left = false;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  get up() {
    return this.links.filter((link) => link.ready).length;
  }

  async join() {
    const { topic, key } = await roomSecrets(this.name);
    this.key = key;
    this.remember();
    const will = await this.seal({ t: "bye", f: this.me.id, q: -1 });
    this.links = BROKERS.map((url) => new MqttLink(url, {
      topic, will, onMessage: (payload) => this.receive(payload), onState: () => this.linkChanged(),
    }));
    for (const link of this.links) link.open();
    this.timer = setInterval(() => this.tick(), 1000);
  }

  remember() {
    try {
      session()?.setItem(JOINED_NAME, JSON.stringify({ room: this.name, joined: this.me.joined, at: Date.now() }));
    } catch {
      // 저장이 막힌 브라우저: 새로고침하면 새로 들어온 것으로 친다
    }
  }

  /** 방을 나간다. forget이면 들어온 순서도 잊는다(다시 들어오면 맨 뒤). */
  leave({ forget = false } = {}) {
    if (this.left) return;
    this.left = true;
    clearInterval(this.timer);
    if (forget) {
      try {
        session()?.removeItem(JOINED_NAME);
      } catch {
        // 무시
      }
    } else {
      this.remember();
    }
    this.post("bye", {});
    const links = this.links;
    // 나간다는 알림이 나간 뒤에 닫는다. 페이지가 먼저 닫혀도 중계 서버가 유언 메시지를 내보낸다.
    this.outbox.then(() => setTimeout(() => links.forEach((link) => link.close()), 150));
  }

  async seal(message) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.key,
      encoder.encode(JSON.stringify(message))));
    const out = new Uint8Array(iv.length + sealed.length);
    out.set(iv);
    out.set(sealed, iv.length);
    return out;
  }

  /** 방의 다른 기기에 내보낸다(보낸 순서대로). */
  post(type, body) {
    const message = { ...body, t: type, f: this.me.id, q: ++this.seq };
    this.outbox = this.outbox.then(async () => {
      const payload = await this.seal(message);
      for (const link of this.links) link.publish(payload);
    }).catch(() => {});
  }

  /** 방 전체에 알린다. 이 기기도 같은 "message" 이벤트로 받는다(모든 기기가 같은 순서로 같은 처리를 하게). */
  send(type, body = {}) {
    this.post(type, body);
    this.emit("message", { type, from: this.me.id, body });
  }

  receive(payload) {
    this.inbox = this.inbox.then(async () => {
      if (this.left || payload.length <= 12) return;
      let message;
      try {
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: payload.subarray(0, 12) }, this.key,
          payload.subarray(12));
        message = JSON.parse(decoder.decode(plain));
      } catch {
        return;                                          // 다른 방이거나 손상된 메시지
      }
      if (!message || typeof message.t !== "string" || typeof message.f !== "string" || message.f.length > 32) return;
      if (message.f === this.me.id) return;
      const mark = `${message.f}:${message.q}`;
      if (this.seen.has(mark)) return;                   // 다른 중계 서버로 이미 받은 것
      this.seen.add(mark);
      this.seenOrder.push(mark);
      if (this.seenOrder.length > 4000) this.seen.delete(this.seenOrder.shift());
      this.handle(message);
    }).catch(() => {});
  }

  handle(message) {
    const { t: type, f: from } = message;
    if (type === "hi") {
      setTimeout(() => this.announce(), Math.random() * 400);
      return;
    }
    if (type === "bye") {
      if (this.peers.delete(from)) this.changed();
      return;
    }
    if (type === "p") {
      this.updatePeer(from, message);
      return;
    }
    const peer = this.peers.get(from);
    if (peer) peer.seen = performance.now();
    this.emit("message", { type, from, body: message });
  }

  updatePeer(id, message) {
    const known = this.peers.get(id);
    if (!known && this.peers.size >= MAX_PEERS) return;
    if (known && Number.isFinite(message.q) && message.q < known.q) return;   // 늦게 온 예전 상태
    const joined = Number(message.joined);
    const term = Number(message.term);
    if (!Number.isFinite(joined) || !Number.isInteger(term) || term < 0 || !ROLES.has(message.role)) return;
    const next = {
      id, name: String(message.name ?? "").slice(0, NAME_LENGTH) || "이름 없음", joined, role: message.role, term,
      mic: Boolean(message.mic), seen: performance.now(), q: Number.isFinite(message.q) ? message.q : 0,
      v: Number.isInteger(message.v) && message.v > 0 ? message.v : 1,   // 판 번호를 보내지 않는 기기는 첫 판
    };
    this.maxTerm = Math.max(this.maxTerm, term);
    const same = known && ["name", "joined", "role", "term", "mic", "v"].every((field) => known[field] === next[field]);
    this.peers.set(id, next);
    if (!same) this.changed();
  }

  changed() {
    this.elect(performance.now());
    this.emit("peers");
  }

  linkChanged() {
    if (this.left) return;
    if (this.up) {
      this.linkedAt ??= performance.now();
      this.post("hi", {});
      this.announce();
    }
    this.emit("link", { up: this.up, total: this.links.length });
  }

  announce() {
    if (this.left) return;
    this.lastAnnounce = performance.now();
    const { name, joined, role, term, mic, v } = this.me;
    this.post("p", { name, joined, role, term, mic, v });
  }

  tick() {
    const now = performance.now();
    if (now - this.lastAnnounce >= HEARTBEAT_MS) this.announce();
    let removed = false;
    for (const [id, peer] of this.peers) {
      if (peer !== this.me && now - peer.seen > TIMEOUT_MS) {
        this.peers.delete(id);
        removed = true;
      }
    }
    if (removed) this.changed();
    else this.elect(now);
  }

  elect(now) {
    if (this.left || this.linkedAt === null) return;
    const first = this.me.role === "new";
    if (first) {
      if (now - this.linkedAt < SETTLE_MS) return;
      this.me.role = "receiver";                       // 바로 송신자가 될 수도 있어 아직 알리지 않는다
    }
    this.decide(now, first);
    if (first && this.me.role === "receiver") {
      this.announce();
      this.emit("role", "receiver");
      this.emit("peers");
    }
  }

  decide(now, first) {
    const all = [...this.peers.values()];
    const senders = all.filter((peer) => peer.role === "sender");
    if (senders.length) {
      this.vacantSince = null;
      senders.sort((a, b) => b.term - a.term || byOrder(a, b));
      if (this.me.role === "sender" && senders[0] !== this.me) this.setRole("receiver");
      return;
    }
    // 처음 들어왔을 때 송신자가 없으면 기다리지 않는다. 송신자가 나간 것이면 잠깐 기다린다(새로고침일 수 있다).
    this.vacantSince ??= first ? now - VACANT_MS : now;
    if (now - this.vacantSince < VACANT_MS) return;
    const candidates = all.filter((peer) => peer.role === "receiver").sort(byOrder);
    if (candidates[0] === this.me) this.claimSender();
  }

  /** 이 기기가 송신자가 된다. 임기를 올리므로 지금 송신자는 수신자로 물러난다. */
  claimSender() {
    if (this.left) return;
    this.maxTerm += 1;
    this.me.term = this.maxTerm;
    this.vacantSince = null;
    this.setRole("sender");
  }

  setRole(role) {
    if (this.me.role === role) return;
    this.me.role = role;
    this.announce();
    this.emit("role", role);
    this.emit("peers");
  }

  setMic(mic) {
    if (this.me.mic === Boolean(mic)) return;
    this.me.mic = Boolean(mic);
    this.announce();
    this.emit("peers");
  }

  /** 들어온 순서대로 늘어놓은 참가자 목록. */
  list() {
    return [...this.peers.values()].sort(byOrder);
  }
}
