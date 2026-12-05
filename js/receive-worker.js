import { FskReceiver } from "./receiver.js";
import { PcmResampler } from "./pcm.js";
import { open_packet, PacketSecurityError } from "./secure.js";
import { is_part, parse_packet, payload_text } from "./packet.js";
import { readPart } from "./fragment.js";

// 수신 화면이 보낸 샘플을 별도 스레드에서 복원한다.
// 받는 메시지: start {sampleRate, key | null}, samples {samples}, end, log
// 보내는 메시지: progress(세기, 시도 수, 마지막 시도), packet, fragment, rejected, done, log, fatal
//   key가 있으면 그 키로 암호화한 패킷만, 없으면 암호화하지 않은 패킷만 내보낸다.
//   긴 메시지의 조각(fragment)은 여기서 열지 않고 화면 쪽(app.js)이 모아 잇는다.
//   수신을 멈췄다 다시 시작하거나 녹음 파일을 여러 개 읽어도 빠진 조각을 채울 수 있게 하려는 것이다.

const SAMPLE_RATE = 48000;
const PROGRESS_MS = 200;
let receiver;
let resampler;
let key;
let lastProgress = 0;
let queue = Promise.resolve();

function counts() {
  const c = { attempts: 0, header: 0, crc: 0, ok: 0, combined: 0 };
  for (const a of receiver.attempts) {
    if (a.stage !== "combined") c.attempts++;
    c[a.stage]++;
  }
  return c;
}

function progress(force = false) {
  const now = Date.now();
  if (!force && now - lastProgress < PROGRESS_MS) return;
  lastProgress = now;
  self.postMessage({
    type: "progress",
    seconds: (receiver.offset + receiver.used) / SAMPLE_RATE,
    level: receiver.level,
    counts: counts(),
    skipped: receiver.skipped,
    last: receiver.attempts.at(-1) ?? null,
  });
}

async function deliver(frames) {
  for (const frame of frames) {
    const time = frame.start / SAMPLE_RATE;
    const parsed = parse_packet(frame.bits);
    if (parsed && is_part(parsed.kind)) {
      const part = readPart(parsed);
      if (!part) continue;
      if (part.encrypted !== Boolean(key)) {
        const code = key ? "encryption_required" : "key_required";
        self.postMessage({ type: "rejected", time, start: frame.start, code, message: code });
        continue;
      }
      self.postMessage({ type: "fragment", time, start: frame.start, combined: Boolean(frame.combined), part });
      continue;
    }
    try {
      const packet = await open_packet(frame.bits, key ? { key, requireEncrypted: true } : {});
      if (!packet) continue;
      self.postMessage({
        type: "packet", time, start: frame.start, kind: packet.kind, text: payload_text(packet.payload),
        encrypted: packet.encrypted, cipher: packet.cipher, combined: Boolean(frame.combined),
      });
    } catch (error) {
      if (!(error instanceof PacketSecurityError)) throw error;
      self.postMessage({ type: "rejected", time, start: frame.start, code: error.code, message: error.message });
    }
  }
}

self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    if (data.type === "start") {
      receiver = new FskReceiver();
      resampler = new PcmResampler(data.sampleRate);
      key = data.key ?? null;
      lastProgress = 0;
      return;
    }
    if (data.type === "log") {
      self.postMessage({ type: "log", attempts: receiver?.attempts ?? [], skipped: receiver?.skipped ?? 0 });
      return;
    }
    if (data.type === "end") {
      await deliver(receiver.push(resampler.push(new Float32Array(0), true), true));
      progress(true);
      self.postMessage({ type: "done" });
      return;
    }
    await deliver(receiver.push(resampler.push(data.samples)));
    progress();
  }).catch((error) => self.postMessage({ type: "fatal", message: error.message }));
};
