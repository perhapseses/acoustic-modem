// "키" 화면: 키 만들기, QR 코드로 나눠 주기, 받기(링크·카메라·붙여넣기·파일), 지우기.
// 다른 화면과는 문서 이벤트로만 이어진다.
//   내보냄: "keychange"(저장된 키가 바뀜), "showview"(detail = 열 화면 이름)
//   받음  : "viewchange"(detail = 열린 화면 이름) — 키 화면을 떠나면 QR 코드와 카메라를 끈다
import {
  KEY_BYTES, checkCode, clearKey, clearPending, generateKey, keyLink, loadKey, loadPending, parseKeyText,
  sameKey, saveKey, savePending, storagePersists, takeKeyFromLocation,
} from "./keys.js";
import { encodeQr, qrSvg } from "./qr.js";

const byId = (id) => document.getElementById(id);

function status(text, error = false) {
  const element = byId("keys-status");
  element.textContent = text;
  element.toggleAttribute("data-error", error);
}

const announceChange = () => document.dispatchEvent(new CustomEvent("keychange"));
const openKeysView = () => document.dispatchEvent(new CustomEvent("showview", { detail: "keys" }));

// ───────────────────────── 확인 칸 (바꾸기·지우기·받은 키 저장 전에 묻는다) ─────────────────────────
let confirmAction = null;

function ask({ title, text, ok, cancel = "취소", onOk, onCancel }) {
  byId("key-confirm-title").textContent = title;
  byId("key-confirm-text").textContent = text;
  byId("key-confirm-ok").textContent = ok;
  byId("key-confirm-cancel").textContent = cancel;
  confirmAction = { onOk, onCancel };
  byId("key-confirm").hidden = false;
  byId("key-confirm-title").focus();
  byId("key-confirm").scrollIntoView({ block: "nearest" });
}

function closeConfirm(accepted) {
  const action = confirmAction;
  confirmAction = null;
  byId("key-confirm").hidden = true;
  byId("keys-title").focus();
  if (accepted) action?.onOk?.();
  else action?.onCancel?.();
}

byId("key-confirm-ok").addEventListener("click", () => closeConfirm(true));
byId("key-confirm-cancel").addEventListener("click", () => closeConfirm(false));

// ───────────────────────── 이 기기의 키 ─────────────────────────
/** 화면을 저장된 키에 맞춘다. 다른 화면의 "저장된 키" 줄도 함께 바꾼다. */
async function render() {
  const key = loadKey();
  const code = key ? await checkCode(key) : null;
  byId("key-none").hidden = Boolean(key);
  byId("key-have").hidden = !key;
  byId("key-code").textContent = code ?? "";
  byId("key-share-open").hidden = !key;
  byId("key-delete").hidden = !key;
  byId("key-export").hidden = !key;
  const create = byId("key-create");
  create.textContent = key ? "새 키 만들기" : "키 만들기";
  create.className = key ? "secondary" : "primary";
  const line = key ? `저장된 키: 확인 번호 ${code}` : "저장된 키가 없습니다.";
  for (const element of document.querySelectorAll("[data-key-text]")) element.textContent = line;
  for (const entry of document.querySelectorAll("[data-key-entry]")) entry.hidden = Boolean(key);
  for (const note of document.querySelectorAll("[data-key-note]")) setNote(note, "");
  if (!key) closeShare();
}

async function store(key, text) {
  saveKey(key);
  clearPending();
  closeShare();
  await render();
  announceChange();
  const note = storagePersists() ? "" : " 이 브라우저는 저장을 막아 두어, 화면을 닫으면 키가 사라집니다.";
  status(`${text} 확인 번호 ${await checkCode(key)}.${note}`);
}

byId("key-create").addEventListener("click", async () => {
  const current = loadKey();
  if (!current) {
    await store(generateKey(), "새 키를 만들어 저장했습니다.");
    return;
  }
  ask({
    title: "새 키로 바꿀까요?",
    text: `지금 키(확인 번호 ${await checkCode(current)})를 지우고 새 키를 만듭니다. ` +
      "이미 키를 나눠 준 기기에는 새 키를 다시 나눠 줘야 합니다.",
    ok: "새 키로 바꾸기",
    onOk: () => store(generateKey(), "새 키를 만들어 저장했습니다."),
  });
});

byId("key-delete").addEventListener("click", () => {
  ask({
    title: "키를 지울까요?",
    text: "지우면 이 기기에서는 이 키로 암호화한 메시지를 보내거나 받을 수 없습니다. 다른 기기에 있는 키는 그대로입니다.",
    ok: "지우기",
    onOk: async () => {
      clearKey();
      await render();
      announceChange();
      status("키를 지웠습니다.");
    },
  });
});

// ───────────────────────── 받은 키 ─────────────────────────
/** 링크·카메라·붙여넣기·파일로 들어온 키. 확인 번호를 보여 주고 저장할지 묻는다. */
async function offerKey(key) {
  const current = loadKey();
  if (sameKey(current, key)) {
    clearPending();
    status(`이미 같은 키가 저장돼 있습니다. 확인 번호 ${await checkCode(key)}.`);
    return;
  }
  savePending(key);
  const replace = current ? ` 저장하면 지금 키(확인 번호 ${await checkCode(current)})를 대신합니다.` : "";
  ask({
    title: "받은 키를 저장할까요?",
    text: `받은 키의 확인 번호는 ${await checkCode(key)}입니다. 주는 기기에 보이는 번호와 같은지 확인하세요.${replace}`,
    ok: "이 키 저장",
    cancel: "버리기",
    onOk: () => store(key, "받은 키를 저장했습니다."),
    onCancel: () => {
      clearPending();
      status("받은 키를 버렸습니다.");
    },
  });
}

/** 주소에 담겨 온 키(#k=…)를 꺼낸다. 앱이 열릴 때와, 열린 채로 링크가 다시 들어올 때. */
function importFromLocation() {
  const key = takeKeyFromLocation();
  if (key === null) return false;
  openKeysView();
  if (key) offerKey(key);
  else status("링크에 든 키의 형식이 올바르지 않습니다. QR 코드를 다시 찍어 보세요.", true);
  return true;
}

byId("key-text-import").addEventListener("click", () => {
  const input = byId("key-text");
  const key = parseKeyText(input.value);
  if (!key) {
    status("키 링크(…#k=…)나 키 글자를 붙여 넣으세요.", true);
    input.focus();
    return;
  }
  input.value = "";
  offerKey(key);
});

byId("key-file").addEventListener("change", async (event) => {
  const input = event.target;
  const file = input.files[0];
  if (!file) return;
  try {
    if (file.size !== KEY_BYTES) throw new Error(`키 파일은 정확히 ${KEY_BYTES}바이트여야 합니다. 이 파일은 ${file.size}바이트입니다.`);
    await offerKey(new Uint8Array(await file.arrayBuffer()));
  } catch (error) {
    status(error.message, true);
  } finally {
    input.value = "";
  }
});

byId("key-export").addEventListener("click", () => {
  const key = loadKey();
  if (!key) return;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([key], { type: "application/octet-stream" }));
  link.download = "acoustic-modem.key";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  status("키 파일을 저장했습니다. 이 파일을 가진 사람은 암호화한 메시지를 읽을 수 있으니 조심해서 다루세요.");
});

// ───────────────────────── 송신·수신 화면의 키 칸 ─────────────────────────
// "암호화"를 켰는데 저장된 키가 없을 때만 보이는 입력란. 대신할 키가 없으므로 바로 저장하고 확인 번호를 보여 준다.
function setNote(note, text, error = false) {
  note.textContent = text;
  note.toggleAttribute("data-error", error);
}

for (const box of document.querySelectorAll("[data-key-box]")) {
  const input = box.querySelector("[data-key-input]");
  const note = box.querySelector("[data-key-note]");
  const enter = async () => {
    const key = parseKeyText(input.value);
    if (!key) {
      setNote(note, "키 링크(…#k=…)나 키 글자를 붙여 넣으세요.", true);
      input.focus();
      return;
    }
    input.value = "";
    if (loadKey()) {            // 그 사이 다른 탭에서 키가 저장된 경우: 키 화면에서 확인을 받는다
      openKeysView();
      await offerKey(key);
      return;
    }
    await store(key, "받은 키를 저장했습니다.");
    setNote(note, "키를 저장했습니다. 주는 기기의 확인 번호와 같은지 보세요.");
  };
  box.querySelector("[data-key-enter]").addEventListener("click", enter);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();     // 송신·수신 폼이 제출되지 않게
    enter();
  });
}

// ───────────────────────── 나눠 주기 (QR 코드) ─────────────────────────
function closeShare() {
  byId("key-share").hidden = true;
  byId("key-qr").replaceChildren();
  byId("qr-large").replaceChildren();
  if (byId("qr-dialog").open) byId("qr-dialog").close();
}

byId("key-share-open").addEventListener("click", async () => {
  const key = loadKey();
  if (!key) return;
  try {
    const code = await checkCode(key);
    const qr = encodeQr(keyLink(key));
    const label = `키를 담은 QR 코드. 확인 번호 ${code}`;
    byId("key-qr").replaceChildren(qrSvg(qr, label));
    byId("qr-large").replaceChildren(qrSvg(qr, label));
    byId("key-share-code").textContent = code;
    byId("qr-dialog-code").textContent = code;
    byId("key-share").hidden = false;
    byId("key-share-title").focus();
    byId("key-share").scrollIntoView({ block: "nearest" });
    status("QR 코드를 보여 주고 있습니다. 다 나눠 줬으면 숨기세요.");
  } catch (error) {
    status(`QR 코드를 만들 수 없습니다: ${error.message}`, true);
  }
});

byId("key-share-close").addEventListener("click", () => {
  closeShare();
  byId("key-share-open").focus();
  status("QR 코드를 숨겼습니다.");
});

byId("key-enlarge").addEventListener("click", () => byId("qr-dialog").showModal());
byId("qr-dialog").addEventListener("close", () => {
  if (!byId("key-share").hidden) byId("key-enlarge").focus();
});

byId("key-copy-link").addEventListener("click", async (event) => {
  const key = loadKey();
  if (!key) return;
  const button = event.currentTarget;
  try {
    await navigator.clipboard.writeText(keyLink(key));
    button.textContent = "복사됨";
    status("키 링크를 복사했습니다. 이 링크를 받은 사람은 키를 갖게 됩니다.");
  } catch {
    button.textContent = "복사 실패";
  }
  setTimeout(() => (button.textContent = "링크 복사"), 1500);
});

// ───────────────────────── 이 화면에서 카메라로 읽기 (브라우저가 QR 판독을 지원할 때만) ─────────────────────────
let scan = null;

function stopScan(text) {
  if (!scan) return;
  clearInterval(scan.timer);
  scan.stream?.getTracks().forEach((track) => track.stop());
  scan = null;
  const video = byId("scan-video");
  video.srcObject = null;
  video.hidden = true;
  byId("scan-stop").hidden = true;
  byId("scan-start").hidden = false;
  if (text !== undefined) status(text);
}

async function startScan() {
  if (scan) return;
  const session = { stream: null, timer: null };
  scan = session;
  byId("scan-start").hidden = true;
  byId("scan-stop").hidden = false;
  status("카메라를 여는 중…");
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    if (scan !== session) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    session.stream = stream;
    const video = byId("scan-video");
    video.srcObject = stream;
    video.hidden = false;
    await video.play();
    const detector = new globalThis.BarcodeDetector({ formats: ["qr_code"] });
    let working = false;
    let wrong = false;
    status("QR 코드를 카메라에 비추세요.");
    session.timer = setInterval(async () => {
      if (working || scan !== session) return;
      working = true;
      try {
        const codes = await detector.detect(video);
        const key = codes.map((code) => parseKeyText(code.rawValue)).find(Boolean);
        if (key && scan === session) {
          stopScan();
          await offerKey(key);
        } else if (codes.length && !wrong) {
          wrong = true;
          status("이 QR 코드에는 키가 없습니다. 키 화면의 QR 코드를 비추세요.", true);
        }
      } catch {
        // 한 장을 읽지 못한 것은 넘어가고 다음 장을 본다.
      } finally {
        working = false;
      }
    }, 250);
  } catch (error) {
    if (scan !== session) return;
    stopScan();
    status(error.name === "NotAllowedError" ? "브라우저에서 카메라 권한을 허용해주세요." : `카메라를 열 수 없습니다: ${error.message}`, true);
  }
}

byId("scan-start").addEventListener("click", startScan);
byId("scan-stop").addEventListener("click", () => {
  stopScan("카메라를 껐습니다.");
  byId("scan-start").focus();
});

async function enableScanIfSupported() {
  try {
    if (!globalThis.BarcodeDetector || !navigator.mediaDevices?.getUserMedia) return;
    const formats = await globalThis.BarcodeDetector.getSupportedFormats();
    byId("scan-fields").hidden = !formats.includes("qr_code");
  } catch {
    // 지원하지 않으면 기본 카메라 앱 안내만 보인다.
  }
}

// ───────────────────────── 시작 ─────────────────────────
document.addEventListener("viewchange", ({ detail }) => {
  if (detail === "keys") return;
  closeShare();
  stopScan();
});
window.addEventListener("pagehide", () => stopScan());
window.addEventListener("hashchange", importFromLocation);

await render();
announceChange();
enableScanIfSupported();
if (!importFromLocation()) {
  const pending = loadPending();
  if (pending) {
    openKeysView();
    offerKey(pending);
  }
}
