import { SAMPLE_RATE, transmission, transmissionSeconds } from "./fsk.js";
import {
  KIND_TEXT, KIND_URL, KIND_WIFI, MAX_PAYLOAD,
  build_packet, coded_total_bits, make_wifi, messageBytes, parse_wifi,
} from "./packet.js";
import { build_secure_packet, MAX_ENCRYPTED_PAYLOAD } from "./secure.js";
import { decodeWav, encodeWav } from "./pcm.js";

const byId = (id) => document.getElementById(id);
const sendButton = byId("transmit");
const receiveButton = byId("listen");
const stopSendButton = byId("stop-send");
const stopReceiveButton = byId("stop-receive");
const message = byId("message");
const CHUNK = 4096;
const GROUP_SECONDS = 60;      // 같은 메시지를 이 시간 안에 다시 받으면 한 줄로 묶어 횟수만 늘린다
const ENCRYPTION_OVERHEAD = MAX_PAYLOAD - MAX_ENCRYPTED_PAYLOAD;   // 논스 12 + 인증 태그 16바이트
const RELIABLE_WIRE = 96;      // 마무리_작업기록.md 2.3: 전송 96바이트까지 강의실에서 약 95% 수신
const KIND_NAMES = { [KIND_TEXT]: "텍스트", [KIND_URL]: "URL", [KIND_WIFI]: "Wi-Fi" };
const CIPHER_LABELS = { "aes-gcm": "AES-256-GCM", "chacha20-poly1305": "ChaCha20-Poly1305" };
const STAGE_LABELS = { header: "헤더 실패", crc: "CRC 실패", ok: "받음", combined: "합쳐서 받음" };
const REJECT_TEXT = {
  key_required: "암호화된 메시지를 받았지만 키가 없어 열지 않았습니다. 같은 키 파일을 고르고 다시 시작하세요.",
  auth_failed: "다른 키로 암호화됐거나 손상된 메시지라 열지 않았습니다.",
  encryption_required: "키를 고른 상태라 암호화하지 않은 메시지는 받지 않았습니다.",
};
let sending;
let receiving;
let lastReceive;

function status(mode, text, error = false) {
  const element = byId(`${mode}-status`);
  element.textContent = text;
  element.toggleAttribute("data-error", error);
}

/** 32바이트 키 파일을 읽는다. 고르지 않았으면 required일 때만 오류, 아니면 null. */
async function readKey(input, required) {
  const file = input.files[0];
  if (!file) {
    if (required) throw new Error("32바이트 공유 키 파일을 선택하세요.");
    return null;
  }
  if (file.size !== 32) throw new Error("공유 키 파일은 정확히 32바이트여야 합니다.");
  return new Uint8Array(await file.arrayBuffer());
}

function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function kindName(kind) {
  return KIND_NAMES[kind & 0x3f] ?? `종류 ${kind}`;
}

/** 현지 시각 YYYYMMDD_HHMM (파일 이름용). */
function timestamp() {
  const now = new Date();
  const two = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}_${two(now.getHours())}${two(now.getMinutes())}`;
}

function saveBlob(blob, name) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// ───────────────────────── 화면 전환 ─────────────────────────
for (const button of document.querySelectorAll("[data-view]")) {
  button.addEventListener("click", () => {
    const view = button.dataset.view;
    if (view === "home") {
      finishSending(sending, "");
      finishReceiving(receiving, "");
    }
    for (const mode of ["home", "send", "receive"]) byId(mode).hidden = mode !== view;
    if (view === "home") document.querySelector('[data-view="send"]').focus();
    else byId(`${view}-title`).focus();
  });
}

// ───────────────────────── 송신 ─────────────────────────
function finishSending(session, text, error = false) {
  if (!session || sending !== session) return;
  sending = null;
  if (session.source) {
    session.source.onended = null;
    if (!session.ended) session.source.stop();
    session.source.disconnect();
  }
  session.context.close().catch(() => {});
  sendButton.disabled = false;
  stopSendButton.hidden = true;
  status("send", text, error);
}

const selectedKind = () => document.querySelector('input[name="kind"]:checked').value;

/** 입력란에서 보낼 종류와 문자열을 만든다. strict이면 빈 칸·형식 오류를 Error로 알린다. */
function composePayload(strict) {
  const kind = selectedKind();
  if (kind === "url") {
    const text = byId("url").value.trim();
    if (strict) {
      let url = null;
      try {
        url = new URL(text);
      } catch {
        // 아래에서 안내한다.
      }
      if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
        throw new Error("https:// 또는 http://로 시작하는 주소를 입력하세요.");
      }
    }
    return { kind: KIND_URL, name: "URL", text };
  }
  if (kind === "wifi") {
    const ssid = byId("ssid").value;
    const auth = byId("wifi-auth").value;
    const password = auth === "nopass" ? "" : byId("wifi-password").value;
    if (strict && !ssid) throw new Error("네트워크 이름을 입력하세요.");
    if (strict && auth !== "nopass" && !password) {
      throw new Error("비밀번호를 입력하세요. 비밀번호가 없는 네트워크면 보안을 '없음'으로 고르세요.");
    }
    return { kind: KIND_WIFI, name: "WiFi", text: make_wifi(ssid, password, auth, byId("wifi-hidden").checked) };
  }
  if (strict && !message.value) throw new Error("메시지를 입력하세요.");
  return { kind: KIND_TEXT, name: "텍스트", text: message.value };
}

/** 송신·저장 전에 입력을 검사한다(동기). 키 파일 읽기와 암호화는 encodePacket에서. */
function prepareSend() {
  const request = composePayload(true);
  request.cipher = byId("cipher").value;
  const size = messageBytes(request.text).length;
  const max = request.cipher === "none" ? MAX_PAYLOAD : MAX_ENCRYPTED_PAYLOAD;
  if (size > max) throw new Error(`본문이 ${size}바이트입니다. ${request.cipher === "none" ? "" : "암호화하면 "}최대 ${max}바이트까지 보낼 수 있습니다.`);
  if (request.cipher !== "none" && !globalThis.crypto?.subtle) throw new Error("암호화하려면 HTTPS 또는 localhost에서 앱을 열어주세요.");
  if (request.cipher !== "none" && !byId("send-key").files[0]) {
    throw new Error("암호화하려면 32바이트 공유 키 파일을 고르세요. 키 없이 보내려면 '암호화 안 함'을 고르세요.");
  }
  return request;
}

async function encodePacket(request) {
  if (request.cipher === "none") return build_packet(request.kind, request.text);
  const key = await readKey(byId("send-key"), true);
  return build_secure_packet(request.kind, request.text, { key, cipher: request.cipher });
}

/** 입력이 바뀔 때마다 입력란을 바꾸고 본문·전송 길이와 예상 송신 시간을 보여 준다. */
function updateSendInfo() {
  const kind = selectedKind();
  for (const name of ["text", "url", "wifi"]) byId(`${name}-fields`).hidden = name !== kind;
  byId("wifi-password").disabled = byId("wifi-auth").value === "nopass";
  const encrypted = byId("cipher").value !== "none";
  byId("key-fields").hidden = !encrypted;
  const size = messageBytes(composePayload(false).text).length;
  const max = encrypted ? MAX_ENCRYPTED_PAYLOAD : MAX_PAYLOAD;
  const wire = size + (encrypted ? ENCRYPTION_OVERHEAD : 0);
  const seconds = transmissionSeconds(coded_total_bits(Math.min(wire, MAX_PAYLOAD)));
  byId("size").textContent =
    `본문 ${size} / ${max}바이트 · 전송 ${wire}바이트 · 송신 약 ${Math.ceil(seconds)}초 (3번 반복)`;
  const warning = byId("size-warning");
  if (size > max) {
    warning.textContent = `본문이 ${size - max}바이트 넘칩니다. 줄여야 보낼 수 있습니다.`;
  } else if (wire > RELIABLE_WIRE) {
    warning.textContent =
      `전송 ${wire}바이트: 강의실 시험에서 전송 96바이트까지는 약 95%, 128바이트부터는 70% 안팎만 받았습니다. ` +
      "가능하면 짧게 나눠 보내세요.";
  }
  warning.hidden = size <= max && wire <= RELIABLE_WIRE;
  warning.toggleAttribute("data-error", size > max);
}

byId("send-form").addEventListener("input", updateSendInfo);
byId("send-form").addEventListener("change", updateSendInfo);
updateSendInfo();

byId("save-wav").addEventListener("click", async () => {
  if (sending) return;
  try {
    const request = prepareSend();
    status("send", "WAV 파일을 만드는 중…");
    const samples = transmission(await encodePacket(request));
    const cipher = request.cipher === "none" ? "평문" : request.cipher;
    saveBlob(new Blob([encodeWav(samples)], { type: "audio/wav" }), `송신_${request.name}_${cipher}_${timestamp()}.wav`);
    status("send", `WAV 파일을 저장했습니다 · ${Math.ceil(samples.length / SAMPLE_RATE)}초, 48 kHz 16비트`);
  } catch (error) {
    status("send", error.message, true);
  }
});

byId("send-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (sending) return;
  let session;
  try {
    const request = prepareSend();
    session = { context: new AudioContext() };
    sending = session;
    sendButton.disabled = true;
    stopSendButton.hidden = false;
    status("send", request.cipher === "none" ? "소리를 만드는 중…" : "암호화하고 소리를 만드는 중…");
    const [, bits] = await Promise.all([session.context.resume(), encodePacket(request)]);
    if (sending !== session) return;
    const samples = transmission(bits);
    const audio = session.context.createBuffer(1, samples.length, SAMPLE_RATE);
    audio.copyToChannel(samples, 0);
    const source = session.context.createBufferSource();
    source.buffer = audio;
    source.connect(session.context.destination);
    source.start();
    session.source = source;
    source.onended = () => {
      session.ended = true;
      finishSending(session, "송신 완료");
    };
    status("send", `송신 중 · 약 ${Math.ceil(audio.duration)}초`);
  } catch (error) {
    if (session) finishSending(session, error.message, true);
    else status("send", error.message, true);
  }
});

stopSendButton.addEventListener("click", () => finishSending(sending, "송신을 중지했습니다."));

// ───────────────────────── 수신 ─────────────────────────
function resetReceiveView() {
  byId("received-list").replaceChildren();
  byId("result").hidden = true;
  byId("monitor").hidden = false;
  byId("save-log").hidden = true;
  byId("last-event").textContent = "";
  byId("mic-settings").textContent = "";
  for (const id of ["attempts", "header", "crc", "ok", "combined"]) byId(`count-${id}`).textContent = "0";
  byId("band-bar").style.width = "0";
  byId("band-db").textContent = "–";
  receiveButton.disabled = true;
  stopReceiveButton.hidden = false;
}

function requestLog(session) {
  if (!session.worker) return Promise.resolve(session.log ?? null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(session.log ?? null), 1500);
    session.onLog = (log) => {
      clearTimeout(timer);
      resolve(log);
    };
    session.worker.postMessage({ type: "log" });
  });
}

function finishReceiving(session, text, error = false) {
  if (!session || receiving !== session) return;
  receiving = null;
  lastReceive = session;
  session.stream?.getTracks().forEach((track) => track.stop());
  if (session.capture) {
    session.capture.port.onmessage = null;
    session.capture.port.close();
    session.capture.disconnect();
  }
  session.source?.disconnect();
  session.context?.close().catch(() => {});
  if (session.worker) {
    const { worker } = session;
    requestLog(session).then(() => {
      worker.terminate();
      session.worker = null;
    });
    byId("save-log").hidden = false;
  }
  receiveButton.disabled = false;
  stopReceiveButton.hidden = true;
  status("receive", text, error);
}

function startWorker(session, sampleRate, key) {
  const worker = new Worker(new URL("./receive-worker.js", import.meta.url), { type: "module" });
  session.worker = worker;
  worker.onmessage = ({ data }) => onWorkerMessage(session, data);
  worker.onerror = () => finishReceiving(session, "수신기를 실행할 수 없습니다.", true);
  worker.postMessage({ type: "start", sampleRate, key }, key ? [key.buffer] : []);
  return worker;
}

function onWorkerMessage(session, data) {
  if (data.type === "log") {
    session.log = data;
    session.onLog?.(data);
    return;
  }
  if (receiving !== session) return;
  if (data.type === "progress") {
    updateMonitor(session, data);
  } else if (data.type === "packet") {
    addPacket(session, data);
  } else if (data.type === "rejected") {
    // 같은 시도의 진행 표시가 이 안내를 덮지 않도록 표시한 시도로 기록한다.
    session.lastShown = data.start;
    session.rejected = (session.rejected ?? 0) + 1;
    byId("last-event").textContent = `${clock(data.time)} ${REJECT_TEXT[data.code] ?? data.message}`;
  } else if (data.type === "done") {
    const n = session.received ?? 0;
    const refused = session.rejected ? ` 키 설정 때문에 열지 않은 메시지 ${session.rejected}번.` : "";
    finishReceiving(session, (n ? `파일에서 메시지 ${n}번을 받았습니다.` : "파일에서 메시지를 찾지 못했습니다.") + refused);
  } else if (data.type === "fatal") {
    finishReceiving(session, data.message, true);
  }
}

function updateMonitor(session, progress) {
  const db = 20 * Math.log10(Math.max(progress.level.band, 1e-9));
  byId("band-bar").style.width = `${Math.round(100 * Math.min(1, Math.max(0, (db + 90) / 80)))}%`;
  byId("band-db").textContent = `${db.toFixed(0)} dBFS`;
  for (const [id, value] of Object.entries(progress.counts)) {
    const cell = byId(`count-${id}`);
    if (cell) cell.textContent = String(value);
  }
  const last = progress.last;
  if (last && last.start !== session.lastShown) {
    session.lastShown = last.start;
    const detail = last.length === null ? "" :
      ` (${kindName(last.kind)}, ${last.length}바이트${last.ppm ? `, 속도 보정 ${last.ppm} ppm` : ""}${last.count > 1 ? `, ${last.count}번 합침` : ""})`;
    byId("last-event").textContent = `${clock(last.time)} 마지막 시도: ${STAGE_LABELS[last.stage]}${detail}`;
  }
  if (session.mode === "mic") status("receive", `듣는 중 · ${clock(progress.seconds)}`);
  else status("receive", `파일 읽는 중 · ${clock(progress.seconds)} / ${clock(session.duration)}`);
}

function copyButton(label, value) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary small";
  button.textContent = label;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(value);
      button.textContent = "복사됨";
    } catch {
      button.textContent = "복사 실패";
    }
    setTimeout(() => (button.textContent = label), 1500);
  });
  return button;
}

function field(list, name, value) {
  const dt = document.createElement("dt");
  dt.textContent = name;
  const dd = document.createElement("dd");
  dd.textContent = value;
  list.append(dt, dd);
}

function packetBody(packet) {
  const body = document.createElement("div");
  body.className = "packet-body";
  const actions = document.createElement("div");
  actions.className = "packet-actions";
  const text = document.createElement("p");
  text.className = "packet-text";
  text.dir = "auto";
  text.textContent = packet.text;
  if (packet.kind === KIND_WIFI) {
    let wifi = null;
    try {
      wifi = parse_wifi(packet.text);
    } catch {
      // 형식이 맞지 않으면 글자 그대로 보여 준다.
    }
    if (wifi?.S !== undefined) {
      const list = document.createElement("dl");
      list.className = "wifi";
      field(list, "네트워크 이름", wifi.S);
      field(list, "비밀번호", wifi.P ? wifi.P : "없음");
      field(list, "보안", wifi.T ?? "알 수 없음");
      if (wifi.H === "true") field(list, "숨긴 네트워크", "예");
      body.append(list);
      actions.append(copyButton("이름 복사", wifi.S));
      if (wifi.P) actions.append(copyButton("비밀번호 복사", wifi.P));
      body.append(actions);
      return body;
    }
  }
  body.append(text);
  if (packet.kind === KIND_URL) {
    let url = null;
    try {
      url = new URL(packet.text);
    } catch {
      // 주소 형식이 아니면 열기 단추를 만들지 않는다.
    }
    if (url && (url.protocol === "https:" || url.protocol === "http:")) {
      const open = document.createElement("a");
      open.className = "button-link";
      open.href = url.href;
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      open.textContent = `${url.hostname} 열기`;
      actions.append(open);
    }
  }
  actions.append(copyButton("복사", packet.text));
  body.append(actions);
  return body;
}

function addPacket(session, packet) {
  session.received = (session.received ?? 0) + 1;
  const identity = `${packet.kind}|${packet.cipher}|${packet.text}`;
  const known = session.groups.get(identity);
  if (known && packet.time - known.lastTime <= GROUP_SECONDS) {
    known.count++;
    known.lastTime = packet.time;
    known.combined ||= packet.combined;
    known.meta.textContent = describe(known);
    return;
  }
  const entry = { count: 1, firstTime: packet.time, lastTime: packet.time, combined: packet.combined };
  const item = document.createElement("li");
  item.className = "packet";
  const head = document.createElement("div");
  head.className = "packet-head";
  const kind = document.createElement("span");
  kind.className = "badge";
  kind.textContent = kindName(packet.kind);
  const lock = document.createElement("span");
  lock.className = packet.encrypted ? "badge lock" : "badge open";
  lock.textContent = packet.encrypted ? `${CIPHER_LABELS[packet.cipher]} 인증됨` : "암호화 안 됨";
  entry.meta = document.createElement("span");
  entry.meta.className = "meta";
  entry.meta.textContent = describe(entry);
  head.append(kind, lock, entry.meta);
  item.append(head, packetBody(packet));
  byId("received-list").prepend(item);
  byId("result").hidden = false;
  session.groups.set(identity, entry);
  if (session.mode === "mic") status("receive", "메시지를 받았습니다 · 계속 듣는 중");
}

function describe(entry) {
  return `${clock(entry.firstTime)} · ${entry.count}번 받음${entry.combined ? " (합쳐서 받은 것 포함)" : ""}`;
}

byId("receive-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (receiving) return;
  let session;
  try {
    if (!navigator.mediaDevices?.getUserMedia || !globalThis.crypto?.subtle) {
      throw new Error("마이크를 사용하려면 HTTPS 또는 localhost에서 앱을 열어주세요.");
    }
    const keyPromise = readKey(byId("receive-key"), false);
    session = { mode: "mic", context: new AudioContext(), groups: new Map() };
    receiving = session;
    resetReceiveView();
    status("receive", "마이크를 여는 중…");
    const streamPromise = navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    }).then((stream) => {
      if (receiving !== session) stream.getTracks().forEach((track) => track.stop());
      else session.stream = stream;
      return stream;
    });
    const [, key, stream] = await Promise.all([session.context.resume(), keyPromise, streamPromise]);
    if (receiving !== session) return;
    await session.context.audioWorklet.addModule(new URL("./microphone-worklet.js", import.meta.url));
    if (receiving !== session) return;
    startWorker(session, session.context.sampleRate, key);
    const source = session.context.createMediaStreamSource(stream);
    const capture = new AudioWorkletNode(session.context, "microphone-capture", { numberOfOutputs: 0 });
    session.source = source;
    session.capture = capture;
    capture.port.onmessage = ({ data }) => session.worker.postMessage({ type: "samples", samples: data }, [data.buffer]);
    capture.onprocessorerror = () => finishReceiving(session, "마이크 샘플을 처리할 수 없습니다.", true);
    const track = stream.getAudioTracks()[0];
    track.onended = () => finishReceiving(session, "마이크 연결이 종료됐습니다.", true);
    source.connect(capture);
    const s = track.getSettings?.() ?? {};
    const onOff = (value) => (value === undefined ? "알 수 없음" : value ? "켜짐" : "꺼짐");
    byId("mic-settings").textContent =
      `마이크: ${session.context.sampleRate} Hz · 에코 제거 ${onOff(s.echoCancellation)} · ` +
      `잡음 억제 ${onOff(s.noiseSuppression)} · 자동 음량 ${onOff(s.autoGainControl)} · ` +
      (key ? "암호화한 메시지만 받음" : "암호화하지 않은 메시지만 받음");
    status("receive", "수신 대기 중 · 상대 기기에서 송신하세요.");
  } catch (error) {
    const text = error.name === "NotAllowedError" ? "브라우저에서 마이크 권한을 허용해주세요." : error.message;
    if (session) finishReceiving(session, text, true);
    else status("receive", text, true);
  }
});

/** 녹음 파일을 읽는다. 16비트 PCM WAV는 그대로, 그 밖의 형식은 브라우저가 48 kHz로 풀어 준다. */
async function readRecording(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    return decodeWav(bytes);
  } catch {
    const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
    const buffer = await context.decodeAudioData(bytes.buffer.slice(0));
    const samples = new Float32Array(buffer.length);
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < samples.length; i++) samples[i] += data[i] / buffer.numberOfChannels;
    }
    return { samples, sampleRate: buffer.sampleRate };
  }
}

byId("receive-file").addEventListener("change", async (event) => {
  const input = event.target;
  const file = input.files[0];
  if (!file) return;
  finishReceiving(receiving, "");
  const session = { mode: "file", groups: new Map() };
  receiving = session;
  resetReceiveView();
  status("receive", `${file.name} 여는 중…`);
  try {
    const key = await readKey(byId("receive-key"), false);
    const { samples, sampleRate } = await readRecording(file);
    if (receiving !== session) return;
    session.duration = samples.length / sampleRate;
    byId("mic-settings").textContent =
      `파일: ${file.name} · ${sampleRate} Hz · ${clock(session.duration)} · ` +
      (key ? "암호화한 메시지만 받음" : "암호화하지 않은 메시지만 받음");
    const worker = startWorker(session, sampleRate, key);
    for (let start = 0; start < samples.length; start += CHUNK) {
      const chunk = samples.slice(start, start + CHUNK);
      worker.postMessage({ type: "samples", samples: chunk }, [chunk.buffer]);
    }
    worker.postMessage({ type: "end" });
  } catch (error) {
    finishReceiving(session, `파일을 읽을 수 없습니다: ${error.message}`, true);
  } finally {
    input.value = "";
  }
});

stopReceiveButton.addEventListener("click", () => finishReceiving(receiving, "수신을 중지했습니다."));

// ───────────────────────── 시도 기록 CSV ─────────────────────────
function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

byId("save-log").addEventListener("click", async () => {
  const session = receiving ?? lastReceive;
  if (!session) return;
  const log = await requestLog(session);
  if (!log) return;
  const header = ["시각_초", "단계", "종류", "암호화", "길이_바이트", "속도보정_ppm", "합친_수"];
  // 시도는 처리한 순서로 쌓이므로(합치기·마지막 수단은 나중에 기록됨) 소리 위치 순으로 다시 늘어놓는다.
  const rows = [...log.attempts].sort((a, b) => a.time - b.time).map((a) => [
    a.time.toFixed(3), STAGE_LABELS[a.stage],
    a.kind === null ? "" : kindName(a.kind),
    a.kind === null ? "" : (a.kind & 0xc0) === 0x80 ? "AES-256-GCM" : (a.kind & 0xc0) === 0xc0 ? "ChaCha20-Poly1305" : "없음",
    a.length, a.ppm, a.stage === "combined" ? a.count : "",
  ]);
  const lines = [header, ...rows].map((row) => row.map(csvCell).join(","));
  lines.push("", `건너뛴 후보(성공한 패킷 안),${log.skipped}`, `받은 메시지,${session.received ?? 0}`);
  saveBlob(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv" }), `수신기록_${timestamp()}.csv`);
});

window.addEventListener("pagehide", () => {
  finishSending(sending, "");
  finishReceiving(receiving, "");
});
