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

async function prepare() {
  if (!navigator.serviceWorker) {
    status.textContent = "오프라인 준비에는 HTTPS 또는 localhost가 필요합니다.";
    return;
  }
  const serviceWorkers = navigator.serviceWorker;
  serviceWorkers.addEventListener("controllerchange", showStatus);
  // A saved app can already be controlled when opened without a network.
  if (serviceWorkers.controller) {
    await showStatus();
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
