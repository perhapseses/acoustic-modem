import { SAMPLE_RATE, transmission, transmissionSeconds } from "./fsk.js";
import {
  ENCRYPTED_FLAG, KIND_PART, KIND_TEXT, KIND_URL, KIND_WIFI, SECURITY_MASK,
  coded_total_bits, is_part, make_wifi, messageBytes, parse_wifi, payload_text,
} from "./packet.js";
import {
  MAX_SECRET, MAX_TEXT, PART_MAX_WIRE, REPEATS, Reassembler, airing, openBlock, partLengths, prepare,
} from "./fragment.js";
import { checkCode, loadKey } from "./keys.js";
import { decodeWav, encodeWav } from "./pcm.js";

const byId = (id) => document.getElementById(id);
const sendButton = byId("transmit");
const receiveButton = byId("listen");
const stopSendButton = byId("stop-send");
const stopReceiveButton = byId("stop-receive");
const message = byId("message");
const CHUNK = 4096;
const GROUP_SECONDS = 60;      // 같은 메시지를 이 시간 안에 다시 받으면 한 줄로 묶어 횟수만 늘린다
const KIND_NAMES = { [KIND_TEXT]: "텍스트", [KIND_URL]: "URL", [KIND_WIFI]: "Wi-Fi" };
const STAGE_LABELS = { header: "헤더 실패", crc: "CRC 실패", ok: "받음", combined: "합쳐서 받음" };
const REJECT_TEXT = {
  key_required: "암호화된 메시지를 받았지만 열지 않았습니다. '암호화'를 켜고 다시 시작하세요(보낸 기기와 같은 키가 있어야 합니다).",
  auth_failed: "다른 키로 암호화됐거나 손상된 메시지라 열지 않았습니다. 두 기기의 키 확인 번호가 같은지 보세요.",
  encryption_required: "'암호화'를 켜 두어서 암호화하지 않은 메시지는 받지 않았습니다.",
};
const NO_KEY_TEXT = "키가 없습니다. 키 칸에 받은 키를 넣거나, '키' 화면에서 만드세요.";
let sending;
let receiving;
let lastReceive;
// 마지막으로 준비한 긴 메시지. 같은 입력이면 다시 쓴다(암호화 메시지는 다시 만들면 메시지 번호가 바뀌어 이어지지 않는다).
let lastMessage = null;
// 받은 조각. 수신을 멈췄다 다시 시작하거나 다른 녹음 파일을 읽어도 빠진 조각을 채울 수 있게 세션 밖에 둔다.
const reassembler = new Reassembler();
const messageNumber = (id) => `#${id.toString(16).toUpperCase().padStart(2, "0")}`;

function status(mode, text, error = false) {
  const element = byId(`${mode}-status`);
  element.textContent = text;
  element.toggleAttribute("data-error", error);
}

/** 이 브라우저에 저장된 공유 키(키 화면에서 만들거나 받은 것). 없으면 오류. */
function storedKey() {
  const key = loadKey();
  if (!key) throw new Error(NO_KEY_TEXT);
  return key;
}

function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function kindName(kind) {
  if (is_part(kind)) return `조각 ${(kind & ~SECURITY_MASK) - KIND_PART + 1}`;
  return KIND_NAMES[kind & ~SECURITY_MASK] ?? `종류 ${kind}`;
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
const VIEWS = ["home", "send", "receive", "keys"];

/** 화면을 바꾼다. 송신·수신 화면을 떠나면 진행 중인 송수신을 멈춘다. */
function showView(view) {
  if (!byId("send").hidden && view !== "send") finishSending(sending, "");
  if (!byId("receive").hidden && view !== "receive") finishReceiving(receiving, "");
  for (const mode of VIEWS) byId(mode).hidden = mode !== view;
  for (const tab of document.querySelectorAll(".tabs [data-view]")) {
    if (tab.dataset.view === view) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  if (view === "home") document.querySelector('.choices [data-view="send"]').focus();
  else byId(`${view}-title`).focus();
  window.scrollTo(0, 0);
  document.dispatchEvent(new CustomEvent("viewchange", { detail: view }));
}

for (const button of document.querySelectorAll("[data-view]")) {
  button.addEventListener("click", () => showView(button.dataset.view));
}
// 키 화면(keys-view.js)이 화면을 열어 달라고 할 때(키 링크로 앱이 열렸을 때 등)
document.addEventListener("showview", ({ detail }) => {
  if (VIEWS.includes(detail)) showView(detail);
});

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

/**
 * "다시 보낼 조각" 칸을 읽는다. 비었으면 null(전부), 아니면 0부터 센 조각 번호 목록.
 * strict이면 형식 오류를 Error로 알린다.
 */
function chosenParts(count, strict) {
  const text = byId("resend").value.trim();
  if (!text || count < 2) return null;
  const numbers = text.split(/[\s,]+/).filter(Boolean).map(Number);
  const valid = numbers.length && numbers.every((n) => Number.isInteger(n) && n >= 1 && n <= count);
  if (!valid) {
    if (strict) throw new Error(`다시 보낼 조각은 1부터 ${count}까지의 번호를 쉼표로 나눠 적으세요. 예: 2, 4`);
    return null;
  }
  return [...new Set(numbers)].sort((a, b) => a - b).map((n) => n - 1);
}

/** 송신·저장 전에 입력을 검사한다(동기). 암호화는 buildAiring에서. */
function prepareSend() {
  const request = composePayload(true);
  request.cipher = byId("encrypt").checked ? "aes-gcm" : "none";
  const encrypted = request.cipher !== "none";
  const size = messageBytes(request.text).length;
  const max = encrypted ? MAX_SECRET : MAX_TEXT;
  if (size > max) throw new Error(`본문이 ${size}바이트입니다. ${encrypted ? "암호화하면 " : ""}최대 ${max}바이트까지 보낼 수 있습니다.`);
  if (encrypted && !globalThis.crypto?.subtle) throw new Error("암호화하려면 HTTPS 또는 localhost에서 앱을 열어주세요.");
  if (encrypted && !loadKey()) throw new Error(`${NO_KEY_TEXT} 키 없이 보내려면 '암호화'를 끄세요.`);
  request.count = partLengths(size, encrypted).length;
  request.parts = chosenParts(request.count, true);
  return request;
}

/**
 * 입력을 구별하는 값. 같으면 이미 준비한 메시지(같은 암호문, 같은 메시지 번호)를 다시 쓴다.
 * 저장된 키가 바뀌면 준비해 둔 메시지를 버린다(아래 keychange).
 */
function signatureOf(request) {
  return JSON.stringify([request.kind, request.text, request.cipher]);
}

/**
 * 보낼 패킷을 송신 순서대로 만든다. 긴 메시지는 조각마다 3번(섞기 회차를 바꿔 가며),
 * 같은 메시지를 다시 보낼 때는 다음 회차부터 쓴다.
 */
async function buildAiring(request) {
  const signature = signatureOf(request);
  let entry = lastMessage?.signature === signature ? lastMessage : null;
  if (request.parts && !entry && request.cipher !== "none") {
    throw new Error("암호화한 긴 메시지의 빠진 조각은, 처음 보낸 뒤 이 화면을 닫지 않고 같은 입력으로 보내야 이어집니다. " +
      "'다시 보낼 조각'을 비우고 전체를 다시 보내세요.");
  }
  if (!entry) {
    const key = request.cipher === "none" ? null : storedKey();
    entry = { signature, message: await prepare(request.kind, request.text, { key }), nextRound: 0 };
  }
  const { message } = entry;
  const packets = airing(message, { parts: request.parts, firstRound: entry.nextRound });
  if (!message.single) {
    entry.nextRound += REPEATS;
    lastMessage = entry;
  }
  return { message, packets };
}

function describeAiring(message, request) {
  if (message.single) return "";
  const parts = request.parts ? ` 중 ${request.parts.map((i) => i + 1).join(", ")}번` : "";
  return ` · 긴 메시지 ${messageNumber(message.id)}, 조각 ${message.chunks.length}개${parts}`;
}

/** 입력이 바뀔 때마다 입력란을 바꾸고 본문 길이, 조각 수, 예상 송신 시간을 보여 준다. */
function updateSendInfo() {
  const kind = selectedKind();
  for (const name of ["text", "url", "wifi"]) byId(`${name}-fields`).hidden = name !== kind;
  byId("wifi-password").disabled = byId("wifi-auth").value === "nopass";
  const encrypted = byId("encrypt").checked;
  byId("send-key-box").hidden = !encrypted;
  const size = messageBytes(composePayload(false).text).length;
  const max = encrypted ? MAX_SECRET : MAX_TEXT;
  const lengths = partLengths(Math.min(size, max), encrypted);
  const count = lengths.length;
  byId("resend-fields").hidden = count < 2;
  const parts = chosenParts(count, false);
  const aired = (parts ?? lengths.map((_, i) => i)).flatMap((i) => Array(REPEATS).fill(coded_total_bits(lengths[i])));
  const seconds = Math.ceil(transmissionSeconds(aired));
  const warning = byId("size-warning");
  if (count < 2) {
    byId("size").textContent = `본문 ${size} / ${max}바이트 · 전송 ${lengths[0]}바이트 · 송신 약 ${seconds}초 (3번 반복)`;
  } else {
    byId("size").textContent = `본문 ${size} / ${max}바이트 · 조각 ${count}개(조각당 전송 ${PART_MAX_WIRE}바이트 이하) · ` +
      `송신 약 ${seconds}초 (${parts ? `조각 ${parts.length}개만, ` : ""}조각마다 3번)`;
  }
  if (size > max) {
    warning.textContent = `본문이 ${size - max}바이트 넘칩니다. 줄여야 보낼 수 있습니다.`;
  } else if (count >= 2) {
    warning.textContent = `길어서 조각 ${count}개로 나눠 보냅니다. 받는 쪽에 빠진 조각이 표시되면 ` +
      "그 번호를 '다시 보낼 조각'에 적고 다시 보내세요. 빠진 조각만 보내면 됩니다.";
  }
  warning.hidden = size <= max && count < 2;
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
    const { message, packets } = await buildAiring(request);
    const samples = transmission(packets);
    const cipher = request.cipher === "none" ? "평문" : "암호화";
    const parts = request.parts ? `_조각${request.parts.map((i) => i + 1).join("-")}` : "";
    saveBlob(new Blob([encodeWav(samples)], { type: "audio/wav" }), `송신_${request.name}_${cipher}${parts}_${timestamp()}.wav`);
    status("send", `WAV 파일을 저장했습니다 · ${Math.ceil(samples.length / SAMPLE_RATE)}초, 48 kHz 16비트` +
      describeAiring(message, request));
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
    const [, { message, packets }] = await Promise.all([session.context.resume(), buildAiring(request)]);
    if (sending !== session) return;
    const samples = transmission(packets);
    const detail = describeAiring(message, request);
    const audio = session.context.createBuffer(1, samples.length, SAMPLE_RATE);
    audio.copyToChannel(samples, 0);
    const source = session.context.createBufferSource();
    source.buffer = audio;
    source.connect(session.context.destination);
    source.start();
    session.source = source;
    source.onended = () => {
      session.ended = true;
      finishSending(session, `송신 완료${detail}`);
    };
    status("send", `송신 중 · 약 ${Math.ceil(audio.duration)}초${detail}`);
  } catch (error) {
    if (session) finishSending(session, error.message, true);
    else status("send", error.message, true);
  }
});

stopSendButton.addEventListener("click", () => finishSending(sending, "송신을 중지했습니다."));

// ───────────────────────── 수신 ─────────────────────────
const receiveEncrypted = byId("receive-encrypted");

/** 수신에 쓸 키: "암호화"를 켰으면 저장된 키(없으면 오류), 아니면 null. */
function receiveKey() {
  return receiveEncrypted.checked ? storedKey() : null;
}

async function receiveNote(key) {
  return key ? `암호화한 메시지만 받음 (키 확인 번호 ${await checkCode(key)})` : "암호화하지 않은 메시지만 받음";
}

/** "암호화" 체크에 맞춰 키 칸을 보이고, 무엇을 받는지 한 줄로 알린다. */
function updateReceiveHint() {
  const encrypted = receiveEncrypted.checked;
  byId("receive-key-box").hidden = !encrypted;
  let text = "암호화하지 않은 메시지만 받습니다. 암호화한 메시지를 받으려면 '암호화'를 켜세요.";
  if (encrypted) text = loadKey() ? "이 키로 암호화한 메시지만 받습니다." : "키를 넣어야 암호화한 메시지를 받을 수 있습니다.";
  byId("receive-mode-hint").textContent = text;
}

receiveEncrypted.addEventListener("change", updateReceiveHint);
// 저장된 키가 바뀌면(키 화면, 키 칸): 준비해 둔 긴 메시지를 버리고 안내를 고친다. 체크는 사용자가 정한 대로 둔다.
document.addEventListener("keychange", () => {
  lastMessage = null;
  updateReceiveHint();
  // "키가 없습니다" 같은 지난 오류 문구는 지운다(진행 중인 송수신의 문구는 그대로).
  if (!sending && byId("send-status").hasAttribute("data-error")) status("send", "");
  if (!receiving && byId("receive-status").hasAttribute("data-error")) status("receive", "");
});
updateReceiveHint();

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
  reassembler.newSession();
  renderPartials();
}

/** 덜 모인 긴 메시지 목록을 그린다. 빠진 조각 번호(1부터)를 송신 쪽 "다시 보낼 조각"에 적으면 된다. */
function renderPartials() {
  const pending = reassembler.pending();
  const list = byId("partial-list");
  list.replaceChildren(...pending.map((group) => {
    const item = document.createElement("li");
    item.className = "packet";
    const head = document.createElement("div");
    head.className = "packet-head";
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = `긴 메시지 ${messageNumber(group.id)}`;
    const lock = document.createElement("span");
    lock.className = group.encrypted ? "badge lock" : "badge open";
    lock.textContent = group.encrypted ? "암호화" : "암호화 안 됨";
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = `조각 ${group.have} / ${group.count}개 받음`;
    head.append(badge, lock, meta);
    const missing = group.missing.map((i) => i + 1).join(", ");
    const text = document.createElement("p");
    text.className = "packet-text";
    text.textContent = `빠진 조각: ${missing}`;
    const actions = document.createElement("div");
    actions.className = "packet-actions";
    actions.append(copyButton("번호 복사", missing));
    const drop = document.createElement("button");
    drop.type = "button";
    drop.className = "secondary small";
    drop.textContent = "버리기";
    drop.addEventListener("click", () => {
      reassembler.forget(group.key);
      renderPartials();
    });
    actions.append(drop);
    item.append(head, text, actions);
    return item;
  }));
  byId("partials").hidden = pending.length === 0;
}

/** 조각 하나를 받았을 때: 모으고, 다 모이면 잇고 열어 받은 메시지 목록에 넣는다. */
async function addFragment(session, data) {
  const { part } = data;
  const { state, group } = reassembler.add(part, { time: data.time, combined: data.combined });
  session.lastShown = data.start;
  const label = `${clock(data.time)} 긴 메시지 ${messageNumber(part.id)}의 ${part.index + 1}번 조각`;
  if (state === "duplicate") {
    byId("last-event").textContent = `${label}을 다시 받음`;
  } else if (state === "partial") {
    byId("last-event").textContent = `${label} 받음 (${group.count}개 중 ${group.chunks.size}개 모음)`;
  } else {
    try {
      const { kind, payload } = await openBlock(group.block, group.encrypted, session.key);
      addPacket(session, {
        kind, text: payload_text(payload), encrypted: group.encrypted, cipher: group.encrypted ? "aes-gcm" : null,
        combined: group.combined, time: group.first, parts: group.count,
      });
      byId("last-event").textContent = `${label} 받음 → 조각 ${group.count}개를 모두 이었습니다`;
    } catch (error) {
      session.rejected = (session.rejected ?? 0) + 1;
      byId("last-event").textContent =
        `${clock(data.time)} 긴 메시지 ${messageNumber(part.id)}: ${REJECT_TEXT[error.code] ?? error.message}`;
    }
  }
  renderPartials();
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
  session.key = key;            // 긴 메시지는 화면 쪽에서 이어 붙인 뒤 연다
  worker.onmessage = ({ data }) => onWorkerMessage(session, data);
  worker.onerror = () => finishReceiving(session, "수신기를 실행할 수 없습니다.", true);
  const copy = key ? key.slice() : null;
  worker.postMessage({ type: "start", sampleRate, key: copy }, copy ? [copy.buffer] : []);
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
  } else if (data.type === "fragment") {
    session.fragments = (session.fragments ?? Promise.resolve()).then(() => addFragment(session, data));
  } else if (data.type === "rejected") {
    // 같은 시도의 진행 표시가 이 안내를 덮지 않도록 표시한 시도로 기록한다.
    session.lastShown = data.start;
    session.rejected = (session.rejected ?? 0) + 1;
    byId("last-event").textContent = `${clock(data.time)} ${REJECT_TEXT[data.code] ?? data.message}`;
  } else if (data.type === "done") {
    // 조각을 잇고 여는 일(비동기)이 끝난 뒤에 결과를 알린다.
    (session.fragments ?? Promise.resolve()).then(() => {
      const n = session.received ?? 0;
      const refused = session.rejected ? ` 열지 않은 메시지 ${session.rejected}번(키 설정 또는 손상).` : "";
      const pending = reassembler.pending().length ? " 조각이 덜 모인 긴 메시지가 있습니다(아래 목록)." : "";
      finishReceiving(session, (n ? `파일에서 메시지 ${n}번을 받았습니다.` : "파일에서 메시지를 찾지 못했습니다.") +
        refused + pending);
    });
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
  const entry = { count: 1, firstTime: packet.time, lastTime: packet.time, combined: packet.combined, parts: packet.parts };
  const item = document.createElement("li");
  item.className = "packet";
  const head = document.createElement("div");
  head.className = "packet-head";
  const kind = document.createElement("span");
  kind.className = "badge";
  kind.textContent = kindName(packet.kind);
  const lock = document.createElement("span");
  lock.className = packet.encrypted ? "badge lock" : "badge open";
  lock.textContent = packet.encrypted ? "암호화됨" : "암호화 안 됨";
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
  if (entry.parts) {
    return `${clock(entry.firstTime)} · 조각 ${entry.parts}개를 이어 받음${entry.count > 1 ? ` · ${entry.count}번` : ""}`;
  }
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
    const key = receiveKey();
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
    const [, stream, keyNote] = await Promise.all([session.context.resume(), streamPromise, receiveNote(key)]);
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
      `잡음 억제 ${onOff(s.noiseSuppression)} · 자동 음량 ${onOff(s.autoGainControl)} · ${keyNote}`;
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
  let key;
  try {
    key = receiveKey();
  } catch (error) {
    status("receive", error.message, true);
    input.value = "";
    return;
  }
  const session = { mode: "file", groups: new Map() };
  receiving = session;
  resetReceiveView();
  status("receive", `${file.name} 여는 중…`);
  try {
    const keyNote = await receiveNote(key);
    const { samples, sampleRate } = await readRecording(file);
    if (receiving !== session) return;
    session.duration = samples.length / sampleRate;
    byId("mic-settings").textContent = `파일: ${file.name} · ${sampleRate} Hz · ${clock(session.duration)} · ${keyNote}`;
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
    a.kind === null ? "" : (a.kind & SECURITY_MASK) === ENCRYPTED_FLAG ? "AES-256-GCM" : "없음",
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
