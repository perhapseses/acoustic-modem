const status = document.getElementById("offline-status");

function checkCache(worker) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (ready) => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(ready);
    };
    const timeout = setTimeout(() => finish(false), 5000);
    channel.port1.onmessage = ({ data }) => finish(data === true);
    worker.postMessage("verify-offline", [channel.port2]);
  });
}

async function showStatus() {
  const controller = navigator.serviceWorker.controller;
  if (!controller) return;
  const ready = await checkCache(controller);
  if (controller !== navigator.serviceWorker.controller) return;
  status.toggleAttribute("data-ready", ready);
  status.textContent = ready ? "오프라인 준비 완료" : "저장 상태를 확인할 수 없습니다. 온라인에서 다시 열어주세요.";
}

// 송신 재생, 수신, 키 QR 읽기(카메라)가 진행 중이면 그 중지 단추가 보인다.
const BUSY_BUTTONS = ["stop-send", "stop-receive", "scan-stop"];
const busy = () => BUSY_BUTTONS.some((id) => !document.getElementById(id)?.hidden);

/** 새 판이 넘겨받았을 때: 송수신 중이 아니면 바로, 진행 중이면 끝난 뒤 새로고침한다. */
function reloadForUpdate() {
  if (!busy()) {
    location.reload();
    return;
  }
  status.removeAttribute("data-ready");
  status.textContent = "새 판을 받았습니다. 송수신이 끝나면 새로 고칩니다.";
  const watcher = new MutationObserver(() => {
    if (busy()) return;
    watcher.disconnect();
    location.reload();
  });
  for (const id of BUSY_BUTTONS) {
    const button = document.getElementById(id);
    if (button) watcher.observe(button, { attributes: true, attributeFilter: ["hidden"] });
  }
}

async function prepare() {
  if (!navigator.serviceWorker) {
    status.textContent = "오프라인 준비에는 HTTPS 또는 localhost가 필요합니다.";
    return;
  }
  const serviceWorkers = navigator.serviceWorker;
  // 처음 설치될 때는 저장 상태만 보이고, 이미 저장된 판이 있는데 바뀌면 새 판으로 새로고침한다.
  const updating = Boolean(serviceWorkers.controller);
  let reloading = false;
  serviceWorkers.addEventListener("controllerchange", () => {
    if (!updating) {
      showStatus();
    } else if (!reloading) {
      reloading = true;
      reloadForUpdate();
    }
  });
  // A saved app can already be controlled when opened without a network.
  if (serviceWorkers.controller) {
    await showStatus();
    // 온라인이면 새 판이 있는지 확인한다(앱을 열 때와 다시 앞으로 가져올 때).
    const checkUpdate = () => serviceWorkers.getRegistration().then((r) => r?.update()).catch(() => {});
    checkUpdate();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") checkUpdate();
    });
    return;
  }
  try {
    const registration = await serviceWorkers.register(new URL("../sw.js", import.meta.url));
    const worker = registration.installing;
    worker?.addEventListener("statechange", () => {
      if (worker.state === "redundant" && !serviceWorkers.controller) {
        status.textContent = "오프라인 저장에 실패했습니다. 온라인에서 새로고침해 주세요.";
      }
    });
    await showStatus();
  } catch (error) {
    console.error("Offline service worker could not be registered.", error);
    status.textContent = "오프라인 저장에 실패했습니다. 온라인에서 새로고침해 주세요.";
  }
}

prepare();
