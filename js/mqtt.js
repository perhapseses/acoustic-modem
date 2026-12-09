// 공개 MQTT 중계 서버에 WebSocket으로 붙는 아주 작은 MQTT 3.1.1 클라이언트.
// 결과 통계 모드(room.js)만 쓴다. 토픽 하나를 구독하고 그 토픽에 QoS 0으로 내보내는 것만 한다.
//   연결: CONNECT(유언 메시지 포함) → CONNACK → SUBSCRIBE → SUBACK → 준비 완료
//   유언: DISCONNECT 없이 연결이 끊기면 중계 서버가 대신 내보내 주는 메시지(나갔다는 알림에 쓴다).
//   끊기면 1, 2, 4, 8, 10초 간격으로 다시 붙는다.
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const KEEP_ALIVE = 60;            // 초. 이 시간의 1.5배 동안 아무것도 안 보내면 서버가 끊는다
const PING_MS = 20000;
const SILENT_MS = 50000;          // 이만큼 서버에서 아무것도 안 오면 끊긴 것으로 보고 다시 붙는다

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const sized = (bytes) => concat(Uint8Array.of(bytes.length >> 8, bytes.length & 0xff), bytes);
const text = (value) => sized(encoder.encode(value));

/** 고정 헤더(종류 바이트 + 가변 길이)와 본문을 붙인 MQTT 패킷. */
function packet(type, ...parts) {
  const body = concat(...parts);
  const head = [type];
  let rest = body.length;
  do {
    let digit = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest) digit |= 0x80;
    head.push(digit);
  } while (rest);
  return concat(Uint8Array.from(head), body);
}

export class MqttLink {
  /**
   * url: wss:// 주소. topic: 구독하고 내보낼 토픽. will: 유언 메시지 바이트(없으면 null).
   * onMessage(bytes): 토픽에 온 메시지. onState(): 준비 상태(ready)가 바뀜.
   */
  constructor(url, { topic, will = null, onMessage, onState }) {
    this.url = url;
    this.topic = topic;
    this.will = will;
    this.onMessage = onMessage;
    this.onState = onState;
    this.ready = false;
    this.closed = false;
    this.failures = 0;
  }

  open() {
    if (this.closed) return;
    let socket;
    try {
      socket = new WebSocket(this.url, "mqtt");
    } catch {
      this.retry();
      return;
    }
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.buffer = new Uint8Array(0);
    this.heard = performance.now();
    socket.onopen = () => {
      const id = `am-${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
      const flags = this.will ? 0x06 : 0x02;          // 새 세션 + (유언 있음, QoS 0, 보관 안 함)
      socket.send(packet(0x10, text("MQTT"), Uint8Array.of(4, flags, KEEP_ALIVE >> 8, KEEP_ALIVE & 0xff), text(id),
        ...(this.will ? [text(this.topic), sized(this.will)] : [])));
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this.socket) return;
      this.heard = performance.now();
      this.buffer = concat(this.buffer, new Uint8Array(data));
      this.parse();
    };
    socket.onclose = () => {
      if (socket !== this.socket) return;
      this.socket = null;
      clearInterval(this.pinger);
      if (this.ready) {
        this.ready = false;
        this.onState();
      }
      this.retry();
    };
    socket.onerror = () => {};                          // 바로 뒤에 close가 온다
    clearInterval(this.pinger);
    this.pinger = setInterval(() => {
      if (socket !== this.socket) return;
      if (performance.now() - this.heard > SILENT_MS) socket.close();
      else if (socket.readyState === WebSocket.OPEN) socket.send(Uint8Array.of(0xc0, 0));
    }, PING_MS);
  }

  retry() {
    if (this.closed) return;
    const wait = Math.min(10000, 1000 * 2 ** Math.min(this.failures++, 4));
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.open(), wait);
  }

  /** 받은 바이트에서 완성된 MQTT 패킷을 하나씩 꺼낸다(WebSocket 프레임과 패킷 경계는 맞지 않을 수 있다). */
  parse() {
    for (;;) {
      const data = this.buffer;
      let length = 0;
      let shift = 0;
      let at = 1;
      let digit;
      do {
        if (at >= data.length) return;
        if (at > 4) {
          this.socket?.close();
          return;
        }
        digit = data[at++];
        length += (digit & 0x7f) << shift;
        shift += 7;
      } while (digit & 0x80);
      if (data.length < at + length) return;
      this.buffer = data.slice(at + length);
      this.handle(data[0], data.subarray(at, at + length));
      if (!this.socket) return;
    }
  }

  handle(head, body) {
    const type = head >> 4;
    if (type === 2) {                                   // CONNACK
      if (body[1] !== 0) {
        this.socket.close();
        return;
      }
      this.socket.send(packet(0x82, Uint8Array.of(0, 1), text(this.topic), Uint8Array.of(0)));
    } else if (type === 9) {                            // SUBACK
      if (body[2] === 0x80) {
        this.socket.close();
        return;
      }
      this.failures = 0;
      this.ready = true;
      this.onState();
    } else if (type === 3) {                            // PUBLISH
      const size = (body[0] << 8) | body[1];
      const qos = (head >> 1) & 3;
      const start = 2 + size + (qos ? 2 : 0);
      if (start <= body.length && decoder.decode(body.subarray(2, 2 + size)) === this.topic) {
        this.onMessage(body.slice(start));
      }
    }
  }

  /** 토픽에 내보낸다. 준비가 안 됐으면 버리고 false. */
  publish(payload) {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(packet(0x30, text(this.topic), payload));
    return true;
  }

  /** 연결을 닫는다. DISCONNECT를 보내지 않으므로 중계 서버가 유언 메시지를 내보낸다. */
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.pinger);
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    try {
      socket?.close();
    } catch {
      // 이미 닫힌 연결
    }
  }
}
