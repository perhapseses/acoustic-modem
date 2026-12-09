// 결과 통계 모드(stats.html). 온라인 전용, 별도 창.
// 같은 방(room.js)에 들어온 기기 가운데 먼저 들어온 한 대가 송신자, 나머지는 수신자다.
// 메시지는 송신·수신 화면과 같은 방법(fragment.js → fsk.js, receive-worker.js)으로 소리로만 보낸다.
// 인터넷으로는 아래 신호와 통계만 오간다.
//   prep  송신자 → 모두   이번 회차 정보(메시지의 SHA-256 앞 8바이트, 패킷 수, 길이, 암호화 여부). 수신자는 바로 듣기 시작
//   rdy   수신자 → 모두   준비 완료(또는 마이크 없음)
//   go    송신자 → 모두   소리 재생 시작
//   prog  수신자 → 모두   받는 중간 상태(받은 패킷 수, 패킷별 수신 자리, 메시지를 복원했는지)
//   end   송신자 → 모두   재생 끝
//   res   수신자 → 모두   최종 통계
//   stop  송신자 → 모두   취소
// 모든 기기가 같은 신호를 받아 같은 결과판을 그린다(송신자 화면이든 수신자 화면이든 같은 숫자).
// 성공 판정: 수신자가 복원한 글의 해시가 prep의 해시와 같으면 성공. 메시지 내용은 인터넷으로 보내지 않는다.
import { SAMPLE_RATE, packetStarts, transmission, transmissionSeconds } from "./fsk.js";
import { KIND_TEXT, SECURITY_MASK, coded_total_bits, messageBytes, payload_text } from "./packet.js";
import { MAX_SECRET, MAX_TEXT, REPEATS, Reassembler, airing, openBlock, partLengths, prepare } from "./fragment.js";
import { checkCode, loadKey } from "./keys.js";
import { encodeQr, qrSvg } from "./qr.js";
import { NAME_LENGTH, Room, VERSION, normalizeRoom } from "./room.js";

const byId = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
// 연습 모드: 스피커·마이크 대신 같은 브라우저의 탭끼리 신호를 넘긴다(한 PC에서 흐름을 미리 맞춰 볼 때).
//   ?sim            소리 없이 탭끼리
//   &gain=0.01      이 탭이 받는 신호 크기(0이면 아무것도 안 들림)
//   &noise=0.3      이 탭에 섞는 잡음 크기(표준편차, 신호 진폭은 0.5)
const SIM = params.has("sim");
const finite = (value, fallback) => (value !== null && value !== "" && Number.isFinite(Number(value)) ? Number(value) : fallback);
const SIM_GAIN = finite(params.get("gain"), 1);
const SIM_NOISE = finite(params.get("noise"), 0.001);
const NAME_STORE = "acoustic-modem:stats-name";
const ROOM_STORE = "acoustic-modem:stats-room";
const DRAFT_STORE = "acoustic-modem:stats-draft";   // 새 판을 받느라 화면을 다시 열 때 입력하던 이름·방 이름(sessionStorage)
const DEFAULT_ROOM = "기본";
const UPDATE_CHECK_MS = 4000;    // 입장 전에 새 판이 있는지 확인하는 데 기다리는 시간(넘으면 그냥 진행)
const UPDATE_INSTALL_MS = 20000; // 새 판을 받는 동안 기다리는 시간
const READY_PROGRESS = 3;        // 수신기가 소리를 이만큼(0.2초 단위) 처리하면 준비 완료
const MIN_PREP_MS = 1200;        // 준비 신호 뒤 적어도 이만큼은 기다린다(수신 쪽이 송신 전 잡음을 재도록)
const LATE_MS = 8000;            // 이만큼 지나도 준비 안 된 기기가 있으면 "준비된 기기만으로 시작"을 보여 준다
const TAIL_MS = 1500;            // 재생이 끝난 뒤 수신기가 마지막 패킷을 처리할 시간
const COLLECT_MS = 8000;         // 끝 신호 뒤 결과를 기다리는 시간
const PROG_MS = 800;
const SLOT_FIT = 0.15;           // 받은 시각이 패킷 시작 시각과 이만큼(초) 안에서 맞으면 그 자리로 본다
const WHY_TEXT = {
  none: "신호를 찾지 못함", header: "헤더를 읽지 못함", crc: "CRC 실패", partial: "조각이 모자람", key: "키가 달라 열지 못함",
  nokey: "키가 없어 열지 못함", enc: "암호화 설정이 달라 받지 않음", other: "다른 메시지를 받음",
  mic: "마이크 없음", worker: "수신기 실행 실패",
};

let room = null;
let mic = null;                  // 열어 둔 마이크 { context, stream, source, capture, settings }
let micOpening = null;
let micWanted = false;           // 사용자가 마이크를 쓰겠다고 한 적이 있다(입장할 때 또는 '마이크 켜기')
let micError = "";
let run = null;                  // 지금(또는 마지막) 회차의 결과판
let rx = null;                   // 이 기기의 수신 세션
let tx = null;                   // 이 기기의 송신 세션
let lastReceive = null;          // 이 기기가 마지막으로 낸 결과 { run, ok, why, text }
let sendNote = "";
let sendError = false;
const finished = [];             // 끝난 회차(결과판 그대로)

// ───────────────────────── 도구 ─────────────────────────
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const randomId = () => hex(crypto.getRandomValues(new Uint8Array(8)));
const decibel = (value) => 20 * Math.log10(Math.max(value, 1e-9));

async function digest(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", messageBytes(text)));
  return hex(bytes.subarray(0, 8));
}

function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function number(value, min, max) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function integer(value, min, max) {
  const n = number(value, min, max);
  return n === null ? null : Math.round(n);
}

const tri = (value) => (value === true || value === false ? value : null);

function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" :
    /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "기타";
  const browser = /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Edg\//.test(ua) ? "Edge" :
    /Firefox|FxiOS/.test(ua) ? "Firefox" : /CriOS|Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "브라우저";
  return `${os} · ${browser}`;
}

function store(name, value) {
  try {
    if (value === undefined) return localStorage.getItem(name);
    localStorage.setItem(name, value);
  } catch {
    // 저장이 막힌 브라우저에서는 기억하지 않는다
  }
  return null;
}

function chip(text, tone) {
  const element = document.createElement("span");
  element.className = "chip";
  if (tone) element.dataset.tone = tone;
  element.textContent = text;
  return element;
}

function cell(content, numeric = false) {
  const td = document.createElement("td");
  if (numeric) td.className = "num";
  if (content instanceof Node) td.append(content);
  else td.textContent = content ?? "–";
  return td;
}

function tableRow(...cells) {
  const tr = document.createElement("tr");
  tr.append(...cells);
  return tr;
}

// ───────────────────────── 마이크 ─────────────────────────
/** 마이크 샘플(4096개씩)을 지금 수신 세션의 작업 스레드로 넘긴다. 수신 중이 아니면 버린다. */
function feed(samples) {
  if (rx?.worker && !rx.closed) rx.worker.postMessage({ type: "samples", samples }, [samples.buffer]);
}

async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("이 브라우저에서는 마이크를 쓸 수 없습니다. HTTPS 주소에서 열어주세요.");
  }
  const context = new AudioContext();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    await context.resume();
    await context.audioWorklet.addModule(new URL("./microphone-worklet.js", import.meta.url));
  } catch (error) {
    stream?.getTracks().forEach((track) => track.stop());
    context.close().catch(() => {});
    throw error;
  }
  const source = context.createMediaStreamSource(stream);
  const capture = new AudioWorkletNode(context, "microphone-capture", { numberOfOutputs: 0 });
  capture.port.onmessage = ({ data }) => feed(data);
  source.connect(capture);
  const track = stream.getAudioTracks()[0];
  const opened = { context, stream, source, capture, settings: track.getSettings?.() ?? {} };
  track.onended = () => {
    if (mic !== opened) return;
    closeMic();
    room?.setMic(false);
    render();
  };
  return opened;
}

function closeMic() {
  const opened = mic;
  mic = null;
  if (!opened) return;
  for (const track of opened.stream.getTracks()) {
    track.onended = null;
    track.stop();
  }
  opened.capture.port.onmessage = null;
  opened.capture.disconnect();
  opened.source.disconnect();
  opened.context.close().catch(() => {});
}

/**
 * 마이크가 없으면 연다(권한을 이미 받았으면 묻지 않고 열린다). 열렸으면 true.
 * '마이크 없이 입장'한 기기는 사용자가 '마이크 켜기'를 누르기 전에는 열지 않는다.
 */
async function ensureMic() {
  if (SIM || mic) return true;
  if (!micWanted) return false;
  micOpening ??= openMic().then((opened) => {
    mic = opened;
    micError = "";
  }).catch(() => {
    micError = "마이크를 열 수 없습니다. 브라우저 주소창의 사이트 설정에서 마이크를 허용해 주세요.";
  }).finally(() => {
    micOpening = null;
  });
  await micOpening;
  // 여는 사이에 송신자가 됐으면 다시 닫는다(마이크가 열려 있으면 일부 휴대폰은 스피커 소리를 줄인다).
  if (mic && room?.me.role === "sender") closeMic();
  room?.setMic(Boolean(mic));
  return Boolean(mic);
}

// 연습 모드의 가상 마이크: 잡음을 계속 만들고, 송신 탭이 넘긴 신호를 실시간 속도로 섞어 넣는다.
const simChannel = SIM ? new BroadcastChannel("acoustic-modem-sim") : null;
function startVirtualMic() {
  let signal = null;
  let last = performance.now();
  simChannel.onmessage = ({ data }) => {
    if (data?.samples instanceof Float32Array) signal = { samples: data.samples, at: 0 };
  };
  setInterval(() => {
    const now = performance.now();
    let left = Math.min(Math.round((now - last) * SAMPLE_RATE / 1000), 3 * SAMPLE_RATE);
    last = now;
    while (left > 0) {
      const chunk = new Float32Array(Math.min(4096, left));
      left -= chunk.length;
      for (let i = 0; i < chunk.length; i++) {
        chunk[i] = (Math.random() + Math.random() + Math.random() - 1.5) * 2 * SIM_NOISE;
        if (signal && signal.at < signal.samples.length) chunk[i] += SIM_GAIN * signal.samples[signal.at++];
      }
      feed(chunk);
    }
  }, 80);
}

// ───────────────────────── 입장 ─────────────────────────
const joinName = byId("join-name");
const joinRoom = byId("join-room");

function joinStatus(text, error = false) {
  const element = byId("join-status");
  element.textContent = text;
  element.toggleAttribute("data-error", error);
}

function roomFromLocation() {
  return new URLSearchParams(location.hash.slice(1)).get("room");
}

let draft = null;
try {
  draft = JSON.parse(sessionStorage.getItem(DRAFT_STORE));
  sessionStorage.removeItem(DRAFT_STORE);
} catch { /* 저장소를 못 쓰면 입력하던 값 없이 연다 */ }
joinName.value = (typeof draft?.name === "string" && draft.name) || (store(NAME_STORE) ?? `기기 ${100 + Math.floor(Math.random() * 900)}`);
joinRoom.value = (typeof draft?.room === "string" && draft.room) || (roomFromLocation() ?? store(ROOM_STORE) ?? DEFAULT_ROOM);
byId("sim-badge").hidden = !SIM;
byId("sim-hint").hidden = !SIM;
if (SIM) {
  byId("join-button").textContent = "입장";
  byId("join-nomic").hidden = true;
}

async function join(withMic) {
  if (room) return;
  const name = joinName.value.trim().slice(0, NAME_LENGTH);
  const roomName = normalizeRoom(joinRoom.value).slice(0, NAME_LENGTH);
  if (!name || !roomName) {
    joinStatus("이름과 방 이름을 입력하세요.", true);
    return;
  }
  if (!globalThis.crypto?.subtle) {
    joinStatus("HTTPS 주소 또는 localhost에서 열어주세요.", true);
    return;
  }
  if (navigator.onLine === false) {
    joinStatus("인터넷에 연결돼 있지 않습니다. 결과 통계 모드는 온라인에서만 됩니다.", true);
    return;
  }
  for (const id of ["join-button", "join-nomic"]) byId(id).disabled = true;
  try {
    if (withMic && !SIM) {
      joinStatus("마이크 권한을 확인하는 중…");
      try {
        mic = await openMic();
        micWanted = true;
      } catch (error) {
        const denied = error.name === "NotAllowedError" || error.name === "SecurityError";
        joinStatus(denied ? "마이크 권한이 거부됐습니다. 브라우저에서 마이크를 허용한 뒤 다시 누르거나, '마이크 없이 입장'을 누르세요(송신만 할 수 있습니다)."
          : `마이크를 열 수 없습니다: ${error.message}`, true);
        return;
      }
    }
    joinStatus("방에 연결하는 중…");
    store(NAME_STORE, name);
    store(ROOM_STORE, roomName);
    room = new Room({ room: roomName, name, mic: SIM || Boolean(mic) });
    room.addEventListener("peers", onPeers);
    room.addEventListener("role", ({ detail }) => onRole(detail));
    room.addEventListener("link", renderLink);
    room.addEventListener("message", ({ detail }) => onMessage(detail.type, detail.from, detail.body));
    await room.join();
    if (SIM) startVirtualMic();
    globalThis.history.replaceState(null, "", `${location.pathname}${location.search}#room=${encodeURIComponent(roomName)}`);
    byId("join").hidden = true;
    byId("room").hidden = false;
    byId("room-name").textContent = roomName;
    byId("my-name").textContent = name;
    renderInvite(roomName);
    keepAwake();
    render();
  } catch (error) {
    joinStatus(`방에 들어갈 수 없습니다: ${error.message}`, true);
    closeMic();
    room = null;
  } finally {
    for (const id of ["join-button", "join-nomic"]) byId(id).disabled = false;
  }
}

byId("join-form").addEventListener("submit", (event) => {
  event.preventDefault();
  join(true);
});
byId("join-nomic").addEventListener("click", () => join(false));

// ───────────────────────── 새 판 받기 ─────────────────────────
// 이 화면도 서비스 워커(sw.js)가 저장해 둔 파일로 열린다. 새 판이 올라와도 저장된 예전 파일로 먼저 열리므로,
// 방에 들어가기 전에 새 판이 있는지 확인하고, 있으면 받아서 화면을 다시 연다.
// 예전 판으로 열린 기기가 섞이면 그 기기는 새로 생긴 값(패킷별 수신 등)을 보내지 못한다.
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let takenOver = () => {};
const takeover = new Promise((resolve) => {
  takenOver = resolve;
});

function reloadKeepingDraft() {
  try {
    sessionStorage.setItem(DRAFT_STORE, JSON.stringify({ name: joinName.value, room: joinRoom.value }));
  } catch { /* 못 남겨도 다시 연다 */ }
  location.reload();
}

function showUpdateNotice(text) {
  byId("update-text").textContent = text;
  byId("update-notice").hidden = false;
}

/** 서버에 새 판이 있으면 받는다. 받아서 넘겨받기까지 끝났으면 true. */
async function fetchUpdate() {
  const registration = await navigator.serviceWorker?.getRegistration();
  if (!registration) return false;
  await Promise.race([registration.update(), pause(UPDATE_CHECK_MS)]);
  if (!registration.installing && !registration.waiting) return false;
  joinStatus("새 판을 받는 중… 곧 화면이 다시 열립니다.");
  return Promise.race([takeover.then(() => true), pause(UPDATE_INSTALL_MS).then(() => false)]);
}

async function watchUpdates() {
  const workers = navigator.serviceWorker;
  if (!workers) return;
  // 새 서비스 워커가 "새 판을 스스로 받는 화면인가"를 묻는다(sw.js). 답하지 않는 예전 화면은 서비스 워커가 다시 연다.
  workers.addEventListener("message", (event) => {
    if (event.data === "new-version") event.ports[0]?.postMessage(true);
  });
  workers.startMessages();
  if (!workers.controller) return;                      // 저장된 판 없이 열렸다: 서버의 파일 그대로다
  workers.addEventListener("controllerchange", () => {
    takenOver();
    if (!room) reloadKeepingDraft();
    else showUpdateNotice("새 판이 나왔습니다. 진행 중인 송수신이 끝나면 새로고침해 주세요.");
  });
  const buttons = [byId("join-button"), byId("join-nomic")];
  for (const button of buttons) button.disabled = true;
  joinStatus("새 판이 있는지 확인하는 중…");
  let updated = false;
  try {
    updated = await fetchUpdate();
  } catch { /* 오프라인이거나 확인하지 못했다: 지금 판으로 진행 */ }
  if (updated || room) return;                          // 넘겨받았으면 곧 다시 열린다
  joinStatus("");
  for (const button of buttons) button.disabled = false;
}

byId("update-reload").addEventListener("click", async () => {
  byId("update-reload").disabled = true;
  try {
    await fetchUpdate();
  } catch { /* 확인하지 못해도 다시 연다 */ }
  location.reload();
});

watchUpdates();

byId("leave").addEventListener("click", () => {
  if (tx) cancelSend("");
  abortReceive();
  room?.leave({ forget: true });
  closeMic();
  setTimeout(() => location.reload(), 300);
});

window.addEventListener("pagehide", () => {
  if (tx) room?.send("stop", { run: tx.id });
  room?.leave();
});

// 수신 기기의 화면이 꺼지면 브라우저가 마이크와 연결을 멈출 수 있어, 방에 있는 동안 화면을 켜 둔다.
let wakeLock = null;
async function keepAwake() {
  try {
    wakeLock = await navigator.wakeLock?.request("screen");
  } catch {
    // 지원하지 않거나 거절됨: 화면이 꺼지지 않게 사용자가 직접 둬야 한다
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !room) return;
  if (!wakeLock || wakeLock.released) keepAwake();
  mic?.context.resume().catch(() => {});
});

function renderInvite(roomName) {
  const url = new URL(location.href);
  url.search = "";
  url.hash = `room=${encodeURIComponent(roomName)}`;
  byId("invite-link").textContent = url.href;
  try {
    byId("invite-qr").replaceChildren(qrSvg(encodeQr(url.href), `${roomName} 방으로 들어오는 링크의 QR 코드`));
  } catch {
    byId("invite-qr").parentElement.hidden = true;      // 링크가 너무 길면 QR 없이 링크만
  }
}

byId("invite-copy").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  try {
    await navigator.clipboard.writeText(byId("invite-link").textContent);
    button.textContent = "복사됨";
  } catch {
    button.textContent = "복사 실패";
  }
  setTimeout(() => (button.textContent = "링크 복사"), 1500);
});

// ───────────────────────── 방 이벤트 ─────────────────────────
function onPeers() {
  // 준비 단계에서 송신자가 사라졌으면 그 회차는 없던 일로 한다.
  if (run?.phase === "prep" && !room.peers.has(run.sender)) stopRun(run);
  maybeStart();
  render();
}

function onRole(role) {
  if (role === "sender") {
    abortReceive();
    closeMic();
    room.setMic(SIM);
  } else if (role === "receiver") {
    if (tx) cancelSend("송신자가 바뀌어 송신을 취소했습니다.");
    ensureMic().then(render);
  }
  render();
}

byId("become-sender").addEventListener("click", () => room?.claimSender());
byId("mic-on").addEventListener("click", async () => {
  micWanted = true;
  await ensureMic();
  render();
});

function cleanInfo(body) {
  const id = typeof body.run === "string" && /^[0-9a-f]{8,32}$/.test(body.run) ? body.run : null;
  const hash = typeof body.hash === "string" && /^[0-9a-f]{16}$/.test(body.hash) ? body.hash : null;
  if (!id || !hash) return null;
  const aired = integer(body.aired, 1, 96) ?? 3;
  // slots: 패킷마다 소리가 시작하는 시각(초). 예전 판 송신자는 보내지 않는다.
  const slots = Array.isArray(body.slots) && body.slots.length === aired &&
    body.slots.every((value) => number(value, 0, 900) !== null) ? body.slots.map(Number) : null;
  return {
    run: id, hash, n: integer(body.n, 1, 9999) ?? 1, enc: Boolean(body.enc),
    code: typeof body.code === "string" ? body.code.slice(0, 12) : null,
    aired, parts: integer(body.parts, 1, 16) ?? 1, slots,
    secs: number(body.secs, 0, 900) ?? 0, bytes: integer(body.bytes, 0, 4000) ?? 0, wire: integer(body.wire, 0, 4000) ?? 0,
  };
}

/** 패킷별 수신 자리: 송신 순서대로 한 글자씩. "1" 받음, "2" 깨진 것끼리 합쳐서 살림, "0" 못 받음. */
const cleanMap = (value) => (typeof value === "string" && /^[012]{1,96}$/.test(value) ? value : null);

function cleanResult(body) {
  const count = (value) => integer(value, 0, 99999) ?? 0;
  return {
    map: cleanMap(body.map),
    ok: Boolean(body.ok), why: Object.hasOwn(WHY_TEXT, body.why) ? body.why : null,
    a: count(body.a), h: count(body.h), c: count(body.c), o: count(body.o), m: count(body.m),
    sk: count(body.sk), rej: count(body.rej), oth: count(body.oth),
    have: integer(body.have, 0, 16), count: integer(body.count, 1, 16),
    ppm: number(body.ppm, -2000, 2000), sig: number(body.sig, -200, 20), noise: number(body.noise, -200, 20),
    snr: number(body.snr, -100, 180), first: number(body.first, 0, 900), sr: integer(body.sr, 8000, 384000),
    ec: tri(body.ec), ns: tri(body.ns), agc: tri(body.agc),
    ua: typeof body.ua === "string" ? body.ua.slice(0, 40) : "",
  };
}

function rowOf(id, name) {
  let row = run.rows.get(id);
  if (!row) {
    row = { name: room.peers.get(id)?.name ?? "이름 없음", ready: null, prog: null, res: null };
    run.rows.set(id, row);
  }
  if (typeof name === "string" && name) row.name = name.slice(0, NAME_LENGTH);
  return row;
}

function beginRun(info, from) {
  if (run) {
    clearTimeout(run.fallback);
    clearTimeout(run.collect);
  }
  run = { id: info.run, n: info.n, info, sender: from, phase: "prep", rows: new Map(), time: new Date() };
  for (const peer of room.list()) {
    if (peer.role === "receiver" && peer.id !== from) rowOf(peer.id);
  }
}

function stopRun(target) {
  if (run !== target || run.phase === "done" || run.phase === "stopped") return;
  clearTimeout(run.fallback);
  clearTimeout(run.collect);
  run.phase = "stopped";
  if (rx?.run === run.id) abortReceive();
}

/** 재생이 끝났다: 수신 세션을 마무리하고 결과를 기다린다. */
function enterCollect(target) {
  if (run !== target || (run.phase !== "prep" && run.phase !== "air")) return;
  clearTimeout(run.fallback);
  run.phase = "collect";
  run.collect = setTimeout(() => finishRun(target), COLLECT_MS);
  if (rx?.run === run.id && !rx.ending) {
    const session = rx;
    session.ending = true;
    setTimeout(() => finalizeReceive(session), TAIL_MS);
  }
  render();
}

const joinedRows = (target) => [...target.rows.values()].filter((row) => row.ready?.ok || row.prog || row.res);

function finishRun(target) {
  if (run !== target || run.phase !== "collect") return;
  clearTimeout(run.collect);
  run.phase = "done";
  finished.push(run);
  render();
}

function onMessage(type, from, body) {
  if (type === "prep") {
    const info = cleanInfo(body);
    if (!info) return;
    if (run?.id !== info.run) {
      beginRun(info, from);
      if (room.me.role === "receiver" && from !== room.me.id) startReceiving(info);
    } else if (rx?.run === info.run && rx.answer) {
      room.send("rdy", rx.answer);                      // 준비 신호를 다시 받았으면 답도 다시 보낸다
      return;
    }
  } else if (!run || body.run !== run.id) {
    return;
  } else if (type === "rdy") {
    rowOf(from, body.name).ready = {
      ok: Boolean(body.ok), why: Object.hasOwn(WHY_TEXT, body.why) ? body.why : null,
      key: body.key === "none" || body.key === "diff" ? body.key : null,
    };
    maybeStart();
  } else if (type === "go") {
    if (from !== run.sender || run.phase !== "prep") return;
    run.phase = "air";
    run.airAt = performance.now();
    const target = run;
    run.fallback = setTimeout(() => enterCollect(target), (run.info.secs + 8) * 1000);
    if (rx?.run === run.id) {
      rx.startedAt = performance.now();
      rx.goSeconds = rx.seconds ?? 0;
    }
  } else if (type === "prog") {
    rowOf(from).prog = {
      got: Boolean(body.got), o: integer(body.o, 0, 99999) ?? 0, m: integer(body.m, 0, 99999) ?? 0, map: cleanMap(body.map),
    };
  } else if (type === "end") {
    if (from === run.sender) enterCollect(run);
  } else if (type === "res") {
    rowOf(from, body.name).res = cleanResult(body);
    if (run.phase === "collect" && joinedRows(run).every((row) => row.res)) finishRun(run);
  } else if (type === "stop") {
    if (from === run.sender) stopRun(run);
  }
  render();
}

// ───────────────────────── 송신 ─────────────────────────
const message = byId("message");
const encryptBox = byId("encrypt");

function sendStatus(text, error = false) {
  sendNote = text;
  sendError = error;
}

async function updateSendInfo() {
  const key = loadKey();
  encryptBox.disabled = !key;
  if (!key) encryptBox.checked = false;
  const encrypted = encryptBox.checked;
  const size = messageBytes(message.value).length;
  const max = encrypted ? MAX_SECRET : MAX_TEXT;
  const lengths = partLengths(Math.min(size, max), encrypted);
  const seconds = Math.ceil(transmissionSeconds(lengths.flatMap((length) => Array(REPEATS).fill(coded_total_bits(length)))));
  const output = byId("size");
  output.textContent = `본문 ${size} / ${max}바이트 · ${lengths.length > 1 ? `조각 ${lengths.length}개 · ` : ""}` +
    `패킷 ${lengths.length * REPEATS}개 · 송신 약 ${seconds}초`;
  output.toggleAttribute("data-error", size > max);
  const note = key && globalThis.crypto?.subtle ? `(이 기기의 키 확인 번호 ${await checkCode(key)} · 수신 기기도 같은 키가 있어야 합니다)`
    : "(저장된 키가 없습니다. 음향 모뎀 창의 '키'에서 만드세요)";
  byId("encrypt-note").textContent = note;
}

byId("send-form").addEventListener("input", updateSendInfo);
byId("send-form").addEventListener("change", updateSendInfo);
window.addEventListener("storage", updateSendInfo);     // 다른 창(키 화면)에서 키가 바뀜
updateSendInfo();

function closeSend(session) {
  clearInterval(session.repeat);
  clearTimeout(session.late);
  clearTimeout(session.timer);
  clearInterval(session.ticker);
  if (session.source) {
    session.source.onended = null;
    try {
      session.source.stop();
    } catch {
      // 이미 끝난 재생
    }
    session.source.disconnect();
  }
  session.context?.close().catch(() => {});
  // 연습 모드: 재생 중에 멈췄으면 수신 탭에 넘겨 둔 신호도 끊는다.
  if (SIM && session.phase === "air") simChannel.postMessage({ samples: new Float32Array(0) });
  if (tx === session) tx = null;
}

function cancelSend(note, error = false) {
  if (!tx) return;
  const session = tx;
  if (session.info) room.send("stop", { run: session.id });
  closeSend(session);
  sendStatus(note, error);
  render();
}

const receiverPeers = () => room.list().filter((peer) => peer.role === "receiver");

byId("send-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (tx || !room || room.me.role !== "sender" || senderBusy()) return;
  const text = message.value;
  const encrypted = encryptBox.checked;
  const size = messageBytes(text).length;
  const max = encrypted ? MAX_SECRET : MAX_TEXT;
  const key = encrypted ? loadKey() : null;
  let problem = "";
  if (!text) problem = "메시지를 입력하세요.";
  else if (size > max) problem = `본문이 ${size}바이트입니다. 최대 ${max}바이트까지 보낼 수 있습니다.`;
  else if (encrypted && !key) problem = "저장된 키가 없습니다. '암호화'를 끄거나 음향 모뎀 창의 '키'에서 키를 만드세요.";
  else if (!room.up) problem = "중계 서버에 연결돼 있지 않습니다. 인터넷 연결을 확인하세요.";
  else if (!receiverPeers().length) problem = "수신 기기가 아직 없습니다. 다른 기기가 이 방에 들어온 뒤 보내세요.";
  if (problem) {
    sendStatus(problem, true);
    render();
    return;
  }
  // 재생은 준비가 끝난 뒤 저절로 시작하므로, 버튼을 누른 지금 오디오 출력을 열어 둔다.
  const session = { id: randomId(), context: SIM ? null : new AudioContext(), phase: "prep", started: performance.now() };
  tx = session;
  sendStatus("");
  render();
  try {
    const [prepared, code] = await Promise.all([
      prepare(KIND_TEXT, text, { key }), key ? checkCode(key) : null, session.context?.resume(),
    ]);
    const hash = await digest(text);
    if (tx !== session) return;
    const packets = airing(prepared);
    session.samples = transmission(packets);
    session.info = {
      run: session.id, n: Math.max(0, run?.n ?? 0, ...finished.map((past) => past.n)) + 1, hash, enc: encrypted, code,
      aired: packets.length, parts: prepared.single ? 1 : prepared.chunks.length,
      secs: Math.round(session.samples.length / SAMPLE_RATE * 10) / 10, bytes: size,
      wire: partLengths(size, encrypted).reduce((sum, length) => sum + length, 0),
      slots: packetStarts(packets.map((bits) => bits.length)).map((start) => Math.round(start * 100) / 100),
    };
    room.send("prep", session.info);
    session.repeat = setInterval(() => room.send("prep", session.info), 1500);
    session.late = setTimeout(() => {
      session.isLate = true;
      render();
    }, LATE_MS);
    setTimeout(maybeStart, MIN_PREP_MS + 50);
  } catch (error) {
    if (tx === session) cancelSend(error.message, true);
  }
});

/** 수신 기기가 모두 답했고 하나라도 받을 수 있으면 재생을 시작한다. */
function maybeStart() {
  if (!tx || tx.phase !== "prep" || !tx.info || run?.id !== tx.id) return;
  const receivers = receiverPeers();
  const answered = receivers.length > 0 && receivers.every((peer) => run.rows.get(peer.id)?.ready);
  const usable = [...run.rows.values()].some((row) => row.ready?.ok);
  if (answered && usable && performance.now() - tx.started >= MIN_PREP_MS) startAiring();
}

function startAiring() {
  const session = tx;
  if (!session || session.phase !== "prep" || !session.info) return;
  session.phase = "air";
  clearInterval(session.repeat);
  clearTimeout(session.late);
  room.send("go", { run: session.id });
  session.airAt = performance.now();
  const ended = () => {
    if (tx !== session) return;
    room.send("end", { run: session.id });
    setTimeout(() => room?.send("end", { run: session.id }), 700);   // 한 번 놓쳐도 되게 다시
    closeSend(session);
    sendStatus("송신 완료");
    render();
  };
  if (SIM) {
    simChannel.postMessage({ samples: session.samples });
    session.timer = setTimeout(ended, session.info.secs * 1000);
  } else {
    const { context, samples } = session;
    const audio = context.createBuffer(1, samples.length, SAMPLE_RATE);
    audio.copyToChannel(samples, 0);
    const source = context.createBufferSource();
    source.buffer = audio;
    source.connect(context.destination);
    source.onended = ended;
    source.start();
    session.source = source;
  }
  session.ticker = setInterval(renderSendProgress, 200);
  render();
}

byId("start-anyway").addEventListener("click", startAiring);
byId("cancel-send").addEventListener("click", () => cancelSend("송신을 취소했습니다."));

const senderBusy = () => Boolean(tx) ||
  (run?.sender === room?.me.id && (run.phase === "prep" || run.phase === "air" || run.phase === "collect"));

// ───────────────────────── 수신 ─────────────────────────
function abortReceive() {
  const session = rx;
  rx = null;
  if (!session) return;
  session.closed = true;
  session.worker?.terminate();
}

function answer(session, body) {
  session.answer = { run: session.run, name: room.me.name, ...body };
  room.send("rdy", session.answer);
}

/** 준비 신호를 받았다: 수신기를 띄우고, 소리가 흘러 들어오면 준비 완료를 알린다. */
async function startReceiving(info) {
  abortReceive();
  const session = {
    run: info.run, info, pre: [], levels: [], progress: 0, counts: null, seconds: 0, matched: false, text: null,
    others: 0, rejects: {}, reassembler: new Reassembler(), tasks: Promise.resolve(), first: null, ready: false,
    keyState: null, hits: [],                           // hits: 받은 패킷 { time, slot(조각이면 자리 번호, 아니면 null), combined }
  };
  rx = session;
  lastReceive = null;
  if (!(await ensureMic()) && rx === session) {
    session.failed = "mic";
    answer(session, { ok: false, why: "mic" });
    render();
    return;
  }
  let key = null;
  if (info.enc) {
    key = loadKey();
    if (!key) session.keyState = "none";
    else if ((await checkCode(key)) !== info.code) session.keyState = "diff";
  }
  if (rx !== session) return;
  session.key = key;
  const worker = new Worker(new URL("./receive-worker.js", import.meta.url), { type: "module" });
  session.worker = worker;
  worker.onmessage = ({ data }) => onWorker(session, data);
  worker.onerror = () => {
    if (rx !== session || session.failed) return;
    session.failed = "worker";
    session.closed = true;
    answer(session, { ok: false, why: "worker" });
    render();
  };
  const copy = key ? key.slice() : null;
  worker.postMessage({ type: "start", sampleRate: SIM ? SAMPLE_RATE : mic.context.sampleRate, key: copy },
    copy ? [copy.buffer] : []);
  render();
}

function onWorker(session, data) {
  if (data.type === "log") {
    session.onLog?.(data);
    return;
  }
  if (data.type === "done") {
    session.onDone?.();
    return;
  }
  if (rx !== session) return;
  if (data.type === "progress") {
    session.counts = data.counts;
    session.seconds = data.seconds;
    session.band = data.level.band;
    (session.startedAt ? session.levels : session.pre).push(data.level.band);
    if (!session.ready && ++session.progress >= READY_PROGRESS) {
      session.ready = true;
      answer(session, { ok: true, key: session.keyState });
    }
    reportProgress(session);
    renderReceiver();
  } else if (data.type === "packet") {
    const hit = { time: data.time, slot: null, combined: Boolean(data.combined) };
    session.tasks = session.tasks.then(() => check(session, data.kind, data.text, hit));
  } else if (data.type === "fragment") {
    const slot = partSlot(session.info, data.part);
    if (slot !== null) session.hits.push({ time: data.time, slot, combined: Boolean(data.combined) });
    session.tasks = session.tasks.then(() => addFragment(session, data));
  } else if (data.type === "rejected") {
    session.rejects[data.code] = (session.rejects[data.code] ?? 0) + 1;
  } else if (data.type === "fatal") {
    session.fatal = data.message;
  }
}

/** 조각 패킷이 송신 순서의 몇 번째 자리인지. 조각마다 연달아 반복하므로 (조각 번호 × 반복 수 + 반복 회차). */
function partSlot(info, part) {
  const repeats = info.aired / info.parts;
  if (info.parts < 2 || part.count !== info.parts || !Number.isInteger(repeats) || part.round >= repeats) return null;
  return part.index * repeats + part.round;
}

/**
 * 패킷별 수신 자리("1" 받음, "2" 깨진 것끼리 합쳐서 살림, "0" 못 받음)를 송신 순서대로 만든다.
 * 조각 패킷은 안에 적힌 조각·반복 번호로 자리를 안다. 한 패킷짜리 메시지는 세 번이 똑같은 패킷이라
 * 받은 시각으로 찾는다: 패킷 시작 시각표(info.slots)를 받은 시각들에 가장 잘 맞게 밀어 맞추고,
 * 똑같이 맞는 자리가 여럿이면 시작 신호(go)를 받은 때에 가까운 쪽을 고른다.
 * attempts: 수신기의 시도 기록(끝난 뒤). 합쳐서 살린 패킷에 쓰인 반복 수를 여기서 읽는다.
 */
function placeHits(session, attempts = null) {
  const { info } = session;
  const cells = new Uint8Array(info.aired);
  const mark = (slot, combined) => {
    if (combined) cells[slot] ||= 2;
    else cells[slot] = 1;
  };
  for (const hit of session.hits) if (hit.slot !== null) mark(hit.slot, hit.combined);
  const timed = session.hits.filter((hit) => hit.slot === null);
  const { slots } = info;
  if (timed.length && slots) {
    const near = (time, offset) => {
      let best = 0;
      for (let k = 1; k < slots.length; k++) {
        if (Math.abs(time - offset - slots[k]) < Math.abs(time - offset - slots[best])) best = k;
      }
      return Math.abs(time - offset - slots[best]) < SLOT_FIT ? best : null;
    };
    const guess = session.goSeconds ?? 0;
    let offset = guess;
    let top = -1;
    for (const hit of timed) {
      for (const start of slots) {
        const candidate = hit.time - start;
        const fit = timed.filter((other) => near(other.time, candidate) !== null).length;
        if (fit > top || (fit === top && Math.abs(candidate - guess) < Math.abs(offset - guess))) {
          top = fit;
          offset = candidate;
        }
      }
    }
    for (const hit of timed) {
      const slot = near(hit.time, offset);
      if (slot !== null) mark(slot, hit.combined);
    }
    // 합쳐서 살린 패킷은 깨진 반복 여러 개로 만든 것이다: 첫 자리부터 쓰인 수만큼 표시한다.
    for (const attempt of attempts ?? []) {
      if (attempt.stage !== "combined") continue;
      const first = near(attempt.time, offset);
      if (first === null || cells[first] !== 2) continue;
      let left = (attempt.count ?? 1) - 1;
      for (let k = first + 1; k < cells.length && left > 0; k++) {
        if (cells[k] === 0) {
          cells[k] = 2;
          left--;
        }
      }
    }
  }
  return cells.join("");
}

/** 복원한 글이 송신자가 보낸 것과 같은지 해시로 견준다. hit: 한 패킷짜리 메시지로 받았을 때의 수신 기록. */
async function check(session, kind, text, hit = null) {
  if ((kind & ~SECURITY_MASK) === KIND_TEXT && (await digest(text)) === session.info.hash) {
    if (hit) session.hits.push(hit);
    if (!session.matched) {
      session.matched = true;
      session.text = text;
      session.first = session.startedAt ? (performance.now() - session.startedAt) / 1000 : 0;
      reportProgress(session, true);
      render();
    }
  } else {
    session.others++;
  }
}

async function addFragment(session, data) {
  const { state, group } = session.reassembler.add(data.part, { time: data.time, combined: data.combined });
  if (state !== "complete") return;
  try {
    const { kind, payload } = await openBlock(group.block, group.encrypted, session.key);
    await check(session, kind, payload_text(payload));
  } catch (error) {
    const code = error.code ?? "block";
    session.rejects[code] = (session.rejects[code] ?? 0) + 1;
  }
}

function reportProgress(session, force = false) {
  if (!session.startedAt || !session.counts || rx !== session) return;
  const now = performance.now();
  const map = placeHits(session);
  const mark = `${session.matched}|${session.counts.ok}|${session.counts.combined}|${map}`;
  if (!force && (mark === session.progMark || now - (session.progAt ?? 0) < PROG_MS)) return;
  session.progMark = mark;
  session.progAt = now;
  room.send("prog", { run: session.run, got: session.matched, o: session.counts.ok, m: session.counts.combined, map });
}

function askWorker(session, type, wait, hook) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), wait);
    session[hook] = (data) => {
      clearTimeout(timer);
      resolve(data ?? true);
    };
    session.worker.postMessage({ type });
  });
}

/** 재생이 끝난 뒤: 남은 소리를 마저 처리하고, 시도 기록에서 통계를 만들어 방에 알린다. */
async function finalizeReceive(session) {
  if (rx !== session || session.finalized) return;
  session.finalized = true;
  if (session.failed) {
    // 마이크가 없거나 수신기를 띄우지 못해 처음부터 참여하지 않았다: 통계를 내지 않는다(결과판에서 "참여 안 함").
    lastReceive = { run: session.run, ok: false, why: session.failed, text: null };
    abortReceive();
    render();
    return;
  }
  let log = null;
  if (session.worker) {
    session.closed = true;                              // 더 넣지 않는다
    await askWorker(session, "end", 2500, "onDone");
    log = await askWorker(session, "log", 1500, "onLog");
    await session.tasks;
  }
  if (rx !== session) return;
  const from = (session.goSeconds ?? 0) - 1;
  const attempts = (log?.attempts ?? []).filter((attempt) => attempt.time >= from);
  const counts = { a: 0, h: 0, c: 0, o: 0, m: 0 };
  const short = { header: "h", crc: "c", ok: "o", combined: "m" };
  for (const attempt of attempts) {
    if (attempt.stage !== "combined") counts.a++;
    counts[short[attempt.stage]]++;
  }
  const ppm = quantile(attempts.filter((a) => a.stage === "ok" && a.ppm !== null).map((a) => a.ppm), 0.5);
  // 대역 신호 대 잡음(추정): 송신 전 대역 세기(잡음)와 송신 중 대역 세기(신호+잡음)에서 잡음 전력을 뺀 것.
  // 톤은 FFT로 골라 읽으므로 이 값이 0 dB 아래여도 받을 수 있다. 잡음보다 7 dB 넘게 작으면 재지 못한다(null).
  const noise = quantile(session.pre, 0.5);
  const peak = quantile(session.levels, 0.9);
  const excess = noise === null || peak === null ? null : peak ** 2 - noise ** 2;
  const signal = excess !== null && excess > 0.2 * noise ** 2 ? Math.sqrt(excess) : null;
  const pending = session.reassembler.pending()[0] ?? null;
  const rejected = Object.values(session.rejects).reduce((sum, n) => sum + n, 0);
  let why = null;
  if (!session.matched) {
    if (session.failed) why = session.failed;
    else if (session.rejects.auth_failed) why = "key";
    else if (session.rejects.key_required) why = "nokey";
    else if (session.rejects.encryption_required) why = "enc";
    else if (pending) why = "partial";
    else if (session.others) why = "other";
    else if (!counts.a) why = "none";                  // 프리앰블을 한 번도 못 잡음
    else if (!counts.c) why = "header";                // 프리앰블 후보는 있었지만 헤더를 못 읽음(신호가 아주 약하거나 잡음)
    else why = "crc";                                  // 헤더까지 읽었지만 본문이 깨짐
  }
  const round = (value, digits = 1) => (value === null || value === undefined ? null : Number(value.toFixed(digits)));
  const settings = mic?.settings ?? {};
  const result = {
    run: session.run, name: room.me.name, ok: session.matched, why, ...counts, map: placeHits(session, attempts),
    sk: log?.skipped ?? 0, rej: rejected, oth: session.others,
    have: pending ? pending.have : null, count: pending ? pending.count : null,
    ppm: round(ppm, 0), sig: signal === null ? null : round(decibel(signal)), noise: noise === null ? null : round(decibel(noise)),
    snr: signal === null || noise < 1e-8 ? null : round(decibel(signal) - decibel(noise)),
    first: round(session.first, 2), sr: SIM ? SAMPLE_RATE : mic?.context.sampleRate ?? null,
    ec: tri(settings.echoCancellation), ns: tri(settings.noiseSuppression), agc: tri(settings.autoGainControl),
    ua: SIM ? `${deviceLabel()} · 연습` : deviceLabel(),
  };
  room.send("res", result);
  setTimeout(() => room?.send("res", result), 900);     // 한 번 놓쳐도 되게 다시
  lastReceive = { run: session.run, ok: session.matched, why, text: session.text, have: result.have, count: result.count };
  session.worker?.terminate();
  rx = null;
  render();
}

// ───────────────────────── 그리기 ─────────────────────────
function renderLink() {
  if (!room) return;
  const up = room.up;
  byId("link-status").querySelector(".dot").toggleAttribute("data-on", up > 0);
  byId("link-text").textContent = up ? `연결됨 (중계 서버 ${up} / ${room.links.length})` :
    navigator.onLine === false ? "인터넷 연결 없음" : "연결하는 중…";
}

function whyText(result) {
  if (result.why === "partial" && result.count) return `조각 ${result.have} / ${result.count}개만 받음`;
  return WHY_TEXT[result.why] ?? "받지 못함";
}

/** 참가 기기 한 대의 지금 상태: [글자, 색조]. */
function peerState(peer) {
  if (peer.role === "sender") return ["송신자", "sender"];
  if (peer.role === "new") return ["입장 중", "wait"];
  const row = run?.rows.get(peer.id);
  if (row && run.phase !== "stopped") {
    if (row.res) return row.res.ok ? ["성공", "good"] : ["실패", "bad"];
    if (row.ready && !row.ready.ok) return [WHY_TEXT[row.ready.why] ?? "받을 수 없음", "bad"];
    if (run.phase === "done") return row.ready ? ["응답 없음", "bad"] : ["대기", null];
    if (row.prog?.got) return ["받음", "good"];
    if (run.phase === "collect") return ["결과 보내는 중", "wait"];
    if (run.phase === "air") return row.ready ? ["받는 중", "wait"] : ["준비 안 됨", "bad"];
    return row.ready ? ["준비 완료", "good"] : ["준비 중…", "wait"];
  }
  return peer.mic ? ["대기", null] : ["마이크 없음", "bad"];
}

function renderPeers() {
  const peers = room.list();
  if (peers.some((peer) => peer.v > VERSION)) {
    showUpdateNotice("이 기기는 예전 판으로 열려 있습니다. 새로고침하면 새 판이 됩니다.");
  }
  byId("peer-count").textContent = `${peers.length}대`;
  byId("peer-list").replaceChildren(...peers.map((peer) => {
    const item = document.createElement("li");
    item.className = "peer";
    if (peer === room.me) item.dataset.me = "";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = peer === room.me ? `${peer.name} (이 기기)` : peer.name;
    item.append(name, chip(...peerState(peer)));
    if (peer.v < VERSION) {
      const old = chip("예전 판", "bad");
      old.title = "이 기기에서 화면을 새로고침하면 새 판이 됩니다.";
      item.append(old);
    }
    return item;
  }));
  const role = byId("my-role");
  const mine = room.me.role;
  role.textContent = mine === "sender" ? "송신자" : mine === "receiver" ? "수신자" : "입장 중";
  if (mine === "sender") role.dataset.tone = "sender";
  else delete role.dataset.tone;
}

function renderSendProgress() {
  const airing = tx?.phase === "air";
  byId("send-progress").hidden = !airing;
  if (!airing) return;
  const done = Math.min(1, (performance.now() - tx.airAt) / 1000 / Math.max(tx.info.secs, 0.1));
  byId("send-bar").style.width = `${Math.round(done * 100)}%`;
}

function renderSender() {
  const visible = room.me.role === "sender";
  byId("sender-panel").hidden = !visible;
  if (!visible) return;
  const busy = senderBusy();
  byId("transmit").disabled = busy;
  message.disabled = busy;
  byId("cancel-send").hidden = !tx;
  const status = byId("send-status");
  let text = sendNote;
  let showAnyway = false;
  if (tx?.phase === "prep") {
    const receivers = receiverPeers();
    const ready = receivers.filter((peer) => run?.id === tx.id && run.rows.get(peer.id)?.ready?.ok).length;
    text = `수신 기기가 받을 준비를 하는 중 · ${ready} / ${receivers.length}대 준비 완료`;
    if (tx.isLate) {
      text += ready ? " · 준비 안 된 기기가 있습니다." : " · 준비된 기기가 없습니다. 수신 기기의 마이크를 확인하세요.";
      showAnyway = ready > 0;
    }
  } else if (tx?.phase === "air") {
    text = `송신 중 · 약 ${Math.ceil(tx.info.secs)}초 · 패킷 ${tx.info.aired}개`;
  } else if (busy) {
    text = "송신 완료 · 수신 기기의 결과를 모으는 중…";
  }
  byId("start-anyway").hidden = !showAnyway;
  status.textContent = text;
  status.toggleAttribute("data-error", !tx && !busy && sendError);
  renderSendProgress();
}

function renderReceiver() {
  const visible = Boolean(room) && room.me.role !== "sender";
  byId("receiver-panel").hidden = !visible;
  if (!visible) return;
  const noMic = !SIM && !mic;
  byId("mic-on").hidden = !noMic || room.me.role !== "receiver";
  byId("become-sender").hidden = room.me.role !== "receiver" || Boolean(rx);
  let state = room.me.role === "new" ? "방에 들어가는 중…" : "송신자가 메시지를 보내기를 기다리는 중";
  let detail = "";
  let text = null;
  if (rx) {
    const counts = rx.counts ?? { attempts: 0, ok: 0 };
    if (rx.failed) state = `받을 수 없습니다 · ${WHY_TEXT[rx.failed]}`;
    else if (!rx.ready) state = "받을 준비 중…";
    else if (rx.matched) state = "받았습니다";
    else if (rx.ending) state = "마무리하는 중…";
    else if (!rx.startedAt) state = "준비 완료 · 송신을 기다리는 중";
    else state = "듣는 중…";
    if (rx.startedAt) detail = `시도 ${counts.attempts}번 · 받은 패킷 ${counts.ok}개`;
    if (rx.keyState === "none") detail = `${detail ? `${detail} · ` : ""}암호화한 메시지인데 이 기기에 키가 없습니다.`;
    if (rx.keyState === "diff") detail = `${detail ? `${detail} · ` : ""}송신자와 키 확인 번호가 다릅니다.`;
    text = rx.text;
  } else if (lastReceive && run?.id === lastReceive.run && run.phase !== "stopped") {
    state = lastReceive.ok ? "받았습니다" : `받지 못했습니다 · ${whyText(lastReceive)}`;
    text = lastReceive.text;
  } else if (noMic && room.me.role === "receiver") {
    state = "마이크가 꺼져 있습니다";
    detail = micError || "마이크를 켜야 메시지를 받을 수 있습니다.";
  }
  byId("receive-state").textContent = state;
  byId("receive-state").dataset.tone = rx?.matched || (!rx && lastReceive?.ok && state === "받았습니다") ? "good" : "";
  byId("receive-detail").textContent = detail;
  byId("receive-text").hidden = text === null;
  byId("receive-text").textContent = text ?? "";
  const metering = Boolean(rx?.worker) && rx.band !== undefined;
  byId("receive-meter").hidden = !metering;
  if (metering) {
    const level = decibel(rx.band);
    byId("band-bar").style.width = `${Math.round(100 * Math.min(1, Math.max(0, (level + 90) / 80)))}%`;
    byId("band-db").textContent = `${level.toFixed(0)} dBFS`;
  }
}

/** 한 회차의 요약 숫자. 끝나기 전에는 그때까지 들어온 것으로 센다. */
function summarize(target) {
  const final = target.phase === "done";
  const rows = [...target.rows.values()];
  const joined = joinedRows(target);
  const success = joined.filter((row) => (row.res ? row.res.ok : row.prog?.got)).length;
  const silent = final ? joined.filter((row) => !row.res).length : 0;
  const failed = final ? joined.length - success : joined.filter((row) => row.res && !row.res.ok).length;
  const counted = joined.filter((row) => row.res || row.prog);
  const aired = counted.length * target.info.aired;
  const packets = counted.reduce((sum, row) => sum + Math.min(target.info.aired, row.res?.o ?? row.prog.o), 0);
  const rescued = counted.reduce((sum, row) => sum + (row.res?.m ?? row.prog.m), 0);
  const snrs = joined.map((row) => row.res?.snr).filter((value) => value !== null && value !== undefined);
  return {
    final, joined: joined.length, excluded: rows.length - joined.length, success, failed, silent, aired, packets, rescued,
    rate: aired ? packets / aired : null,
    snr: snrs.length ? snrs.reduce((sum, value) => sum + value, 0) / snrs.length : null,
    snrMin: snrs.length ? Math.min(...snrs) : null, snrMax: snrs.length ? Math.max(...snrs) : null,
  };
}

const percent = (value) => (value === null ? "–" : `${Math.round(value * 100)}%`);
const PHASE_TEXT = {
  prep: "수신 기기가 받을 준비를 하는 중", air: "송신 중 · 받는 대로 표시합니다", collect: "송신 완료 · 결과를 모으는 중",
  done: "완료", stopped: "취소됨",
};

function resultCell(row, phase) {
  const box = document.createElement("span");
  box.className = "outcome";
  if (row.res) {
    box.append(chip(row.res.ok ? "성공" : "실패", row.res.ok ? "good" : "bad"));
    if (!row.res.ok) box.append(` ${whyText(row.res)}`);
    else if (row.res.m && !row.res.o) box.append(" 합쳐서 받음");
  } else if (row.ready && !row.ready.ok) {
    box.append(chip("참여 안 함", null), ` ${WHY_TEXT[row.ready.why] ?? ""}`);
  } else if (!row.ready && !row.prog) {
    box.append(phase === "prep" ? chip("준비 중…", "wait") : chip("참여 안 함", null));
    if (phase !== "prep") box.append(" 준비 안 됨");
  } else if (phase === "done") {
    box.append(chip("응답 없음", "bad"));
  } else if (row.prog?.got) {
    box.append(chip("받음", "good"));
  } else if (phase === "prep") {
    box.append(chip("준비 완료", "good"));
  } else if (phase === "stopped") {
    box.append(chip("취소됨", null));
  } else {
    box.append(chip(phase === "collect" ? "결과 기다리는 중" : "받는 중", "wait"));
  }
  if (row.ready?.key === "none") box.append(" (키 없음)");
  if (row.ready?.key === "diff") box.append(" (키 다름)");
  return box;
}

const CELL_TEXT = { ok: "받음", mix: "깨진 것끼리 합쳐서 살림", no: "못 받음", wait: "아직 모름" };

/**
 * 패킷별 수신 칸. 가로는 조각, 세로는 반복 회차(위부터 1·2·3번째)이므로 5조각 × 3번이면 5칸짜리 줄이 3개다.
 * 세로줄에 초록이 하나라도 있으면 그 조각은 받은 것이다. final이 아니면 못 받은 칸을 아직 모르는 칸으로 그린다.
 */
function packetGrid(info, map, final) {
  const repeats = info.aired / info.parts;
  if (!map || map.length !== info.aired || !Number.isInteger(repeats)) return null;
  const grid = document.createElement("span");
  grid.className = "pgrid";
  grid.style.gridTemplateColumns = `repeat(${info.parts}, auto)`;
  const tally = { ok: 0, mix: 0, no: 0, wait: 0 };
  for (let round = 0; round < repeats; round++) {
    for (let part = 0; part < info.parts; part++) {
      const value = map[part * repeats + round];
      const state = value === "1" ? "ok" : value === "2" ? "mix" : final ? "no" : "wait";
      tally[state]++;
      const box = document.createElement("i");
      box.dataset.state = state;
      box.title = `${info.parts > 1 ? `조각 ${part + 1} · ` : ""}${round + 1}번째: ${CELL_TEXT[state]}`;
      grid.append(box);
    }
  }
  grid.setAttribute("role", "img");
  grid.setAttribute("aria-label", `패킷 ${info.aired}개 가운데 받음 ${tally.ok}개` +
    `${tally.mix ? `, 합쳐서 살림 ${tally.mix}개` : ""}, ${final ? `못 받음 ${tally.no}개` : `아직 모름 ${tally.wait}개`}`);
  return grid;
}

/** 결과는 보냈는데 패킷별 수신이 없다: 그 기기가 예전 판으로 열려 있다. */
function oldVersionMark() {
  const mark = chip("예전 판", "bad");
  mark.title = "이 기기가 예전 판으로 열려 있어 패킷별 수신을 보내지 않았습니다. 그 기기에서 화면을 새로고침하세요.";
  const box = document.createElement("span");
  box.className = "outcome";
  box.append(mark, " 새로고침 필요");
  return box;
}

const onOff = (value) => (value === null ? "?" : value ? "켜짐" : "꺼짐");
const signed = (value) => (value > 0 ? `+${value}` : String(value));

function renderBoard() {
  // 취소된 회차는 결과가 없으므로 그 전에 끝난 회차를 그대로 보여 준다.
  const shown = run?.phase === "stopped" ? finished.at(-1) ?? null : run;
  byId("board").hidden = !shown;
  if (!shown) return;
  const { info } = shown;
  const summary = summarize(shown);
  byId("board-title").textContent = `${shown.n}회차 결과`;
  byId("board-phase").textContent = `${PHASE_TEXT[shown.phase]} · 송신자 ${room.peers.get(shown.sender)?.name ?? "나감"}`;
  byId("stat-success").textContent = `${summary.success} / ${summary.joined}`;
  byId("stat-success-note").textContent = summary.joined ?
    `${percent(summary.success / summary.joined)}${summary.final ? "" : " · 집계 중"}` : "참여한 수신 기기 없음";
  byId("tile-success").dataset.tone = summary.final && summary.joined && summary.success === summary.joined ? "good" : "";
  byId("stat-fail").textContent = String(summary.failed);
  byId("stat-fail-note").textContent = [
    summary.silent ? `응답 없음 ${summary.silent}대 포함` : "", summary.excluded ? `참여 안 한 ${summary.excluded}대 제외` : "",
  ].filter(Boolean).join(" · ");
  byId("tile-fail").dataset.tone = summary.failed ? "bad" : "";
  byId("stat-packets").textContent = percent(summary.rate);
  byId("stat-packets-note").textContent = summary.aired ?
    `${summary.packets} / ${summary.aired}개${summary.rescued ? ` · 합쳐서 살린 것 ${summary.rescued}번` : ""}` +
    `${summary.final ? "" : " · 집계 중"}` : "";
  byId("stat-snr").textContent = summary.snr === null ? "–" : `${summary.snr.toFixed(0)} dB`;
  byId("stat-snr-note").textContent = summary.snr === null ? "" :
    `최저 ${summary.snrMin.toFixed(0)} · 최고 ${summary.snrMax.toFixed(0)} dB`;

  const rows = [...shown.rows.values()];
  byId("board-rows").replaceChildren(...rows.map((row) => {
    const result = row.res;
    const got = result?.o ?? row.prog?.o;
    const packets = got === undefined ? "–" :
      `${Math.min(info.aired, got)} / ${info.aired}${(result?.m ?? row.prog?.m) ? ` (+합침 ${result?.m ?? row.prog.m})` : ""}`;
    const listening = row.ready?.ok && shown.phase !== "done" && shown.phase !== "stopped";
    const map = result ? result.map : row.prog?.map ?? (listening ? "0".repeat(info.aired) : null);
    return tableRow(cell(row.name), cell(resultCell(row, shown.phase)), cell(packets, true),
      cell(packetGrid(info, map, Boolean(result)) ?? (result ? oldVersionMark() : "–")),
      cell(result?.snr === null || result?.snr === undefined ? "–" : `${result.snr.toFixed(0)} dB`, true),
      cell(result?.first === null || result?.first === undefined ? "–" : `${result.first.toFixed(1)}초`, true));
  }));
  if (!rows.length) byId("board-rows").replaceChildren(tableRow(cell("수신 기기가 없습니다.")));

  byId("run-info").textContent = `본문 ${info.bytes}바이트 · 전송 ${info.wire}바이트 · ` +
    `${info.parts > 1 ? `조각 ${info.parts}개 · ` : ""}패킷 ${info.aired}개(반복 포함) · 송신 ${info.secs.toFixed(1)}초 · ` +
    `${info.enc ? `암호화(키 확인 번호 ${info.code ?? "?"})` : "암호화 안 함"}`;
  const detailed = rows.filter((row) => row.res);
  byId("more-rows").replaceChildren(...detailed.map((row) => {
    const r = row.res;
    return tableRow(cell(row.name), cell(String(r.a), true), cell(String(r.h), true), cell(String(r.c), true),
      cell(String(r.o), true), cell(String(r.m), true), cell(String(r.sk), true), cell(String(r.rej), true),
      cell(r.count ? `${r.have} / ${r.count}` : info.parts > 1 && r.ok ? `${info.parts} / ${info.parts}` : "–", true),
      cell(r.ppm === null ? "–" : `${signed(r.ppm)} ppm`, true),
      cell(r.sig === null ? "–" : `${r.sig.toFixed(0)} dBFS`, true), cell(r.noise === null ? "–" : `${r.noise.toFixed(0)} dBFS`, true),
      cell(r.sr ? `${r.sr} Hz` : "–", true), cell(`${onOff(r.ec)} · ${onOff(r.ns)} · ${onOff(r.agc)}`), cell(r.ua || "–"));
  }));
  if (!detailed.length) byId("more-rows").replaceChildren(tableRow(cell("아직 들어온 결과가 없습니다.")));
}

const clockTime = (date) => [date.getHours(), date.getMinutes(), date.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");

function renderHistory() {
  byId("history").hidden = finished.length === 0;
  if (!finished.length) return;
  let success = 0;
  let joined = 0;
  byId("history-rows").replaceChildren(...[...finished].reverse().map((past) => {
    const summary = summarize(past);
    success += summary.success;
    joined += summary.joined;
    return tableRow(cell(String(past.n), true), cell(clockTime(past.time)), cell(`${past.info.bytes}바이트`, true),
      cell(`${summary.success} / ${summary.joined}`, true), cell(percent(summary.rate), true),
      cell(summary.snr === null ? "–" : `${summary.snr.toFixed(0)} dB`, true));
  }));
  byId("history-total").textContent = `이 화면에서 본 송신 ${finished.length}회 · ` +
    `기기별 수신 ${success} / ${joined}번 성공 (${percent(joined ? success / joined : null)})`;
}

function render() {
  if (!room) return;
  renderLink();
  renderPeers();
  renderSender();
  renderReceiver();
  renderBoard();
  renderHistory();
}

// ───────────────────────── CSV ─────────────────────────
function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** 패킷별 수신을 글자로: 조각마다 반복 순서대로 O(받음)·X(못 받음)·C(합쳐서 살림), 조각 사이는 빈칸. */
function mapText(info, map) {
  const repeats = info.aired / info.parts;
  if (!map || map.length !== info.aired || !Number.isInteger(repeats)) return "";
  const letters = [...map].map((value) => (value === "1" ? "O" : value === "2" ? "C" : "X")).join("");
  return letters.match(new RegExp(`.{${repeats}}`, "g")).join(" ");
}

byId("save-csv").addEventListener("click", () => {
  const header = ["회차", "시각", "본문_바이트", "전송_바이트", "패킷_수", "조각_수", "송신_초", "암호화", "기기", "결과", "사유",
    "받은_패킷", "패킷별_수신", "합쳐서_받음", "시도", "헤더_실패", "CRC_실패", "건너뜀", "열지_않음", "속도보정_ppm", "신호_dBFS", "잡음_dBFS",
    "신호대잡음_dB", "첫수신_초", "마이크_Hz", "에코제거", "잡음억제", "자동음량", "기기_종류"];
  const lines = [header];
  for (const past of finished) {
    const { info } = past;
    const base = [past.n, clockTime(past.time), info.bytes, info.wire, info.aired, info.parts, info.secs, info.enc ? "AES-256-GCM" : "없음"];
    for (const row of past.rows.values()) {
      const r = row.res;
      if (r) {
        lines.push([...base, row.name, r.ok ? "성공" : "실패", r.ok ? "" : whyText(r), r.o, mapText(info, r.map), r.m, r.a, r.h, r.c, r.sk, r.rej,
          r.ppm, r.sig, r.noise, r.snr, r.first, r.sr, onOff(r.ec), onOff(r.ns), onOff(r.agc), r.ua]);
      } else {
        const state = row.ready?.ok ? "응답 없음" : "참여 안 함";
        lines.push([...base, row.name, state, row.ready && !row.ready.ok ? WHY_TEXT[row.ready.why] ?? "" : ""]);
      }
    }
  }
  const now = new Date();
  const two = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}_${two(now.getHours())}${two(now.getMinutes())}`;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(["\ufeff" + lines.map((line) => line.map(csvCell).join(",")).join("\r\n")], { type: "text/csv" }));
  link.download = `결과통계_${room?.name ?? ""}_${stamp}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});

window.addEventListener("online", renderLink);
window.addEventListener("offline", renderLink);
