// 공유 키(32바이트, AES-256-GCM)를 만들고, 이 브라우저에 저장하고, 글자·링크로 바꾼다.
//   저장: localStorage "acoustic-modem:key" = 키의 base64url 43글자. 이 기기 밖으로 나가지 않는다.
//   링크: <앱 주소>#k=<base64url>. '#' 뒤는 서버로 전송되지 않는다(QR 코드에 이 링크를 담는다).
//   확인 번호: SHA-256(키) 앞 4바이트를 100만으로 나눈 나머지 6자리. 두 기기의 키가 같은지 눈으로 견줄 때 쓴다.
export const KEY_BYTES = 32;
const STORAGE_NAME = "acoustic-modem:key";
const PENDING_NAME = "acoustic-modem:pending-key";
const HASH_PREFIX = "#k=";

export function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64(text) {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

/** 새 키: 브라우저의 암호용 난수 32바이트. */
export function generateKey() {
  return globalThis.crypto.getRandomValues(new Uint8Array(KEY_BYTES));
}

/**
 * 글자에서 키를 읽는다. 키 링크(…#k=…), base64url 43글자(또는 base64 44글자), 16진수 64글자를 받는다.
 * 키가 아니면 null.
 */
export function parseKeyText(text) {
  let value = String(text ?? "").trim();
  const at = value.indexOf(HASH_PREFIX);
  if (at >= 0) value = value.slice(at + HASH_PREFIX.length);
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Uint8Array.from(value.match(/../g), (pair) => parseInt(pair, 16));
  }
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(value)) return null;
  try {
    const bytes = fromBase64(value.replace(/=$/, ""));
    return bytes.length === KEY_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

/** 키를 담은 앱 링크. base는 앱 주소(기본: 지금 열린 주소의 폴더). */
export function keyLink(key, base = new URL(".", globalThis.location.href).href) {
  const url = new URL(base);
  url.search = "";
  url.hash = "";
  return `${url.href}${HASH_PREFIX}${toBase64Url(key)}`;
}

/** 확인 번호 "123 456". */
export async function checkCode(key) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", key));
  const number = new DataView(digest.buffer).getUint32(0) % 1_000_000;
  const digits = String(number).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

export const sameKey = (a, b) => Boolean(a && b) && a.length === b.length && a.every((byte, i) => byte === b[i]);

// ── 저장 (브라우저가 저장을 막아 둔 경우에는 이 화면을 닫을 때까지만 기억한다) ──
const memory = new Map();
function storage(kind) {
  try {
    const store = globalThis[kind];
    store.getItem(STORAGE_NAME);                  // 막혀 있으면 여기서 오류
    return store;
  } catch {
    return { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: (k) => memory.delete(k) };
  }
}
const read = (kind, name) => parseKeyText(storage(kind).getItem(name) ?? "");

/** 저장이 실제로 남는지(사생활 보호 모드 등에서는 false). */
export function storagePersists() {
  try {
    globalThis.localStorage.getItem(STORAGE_NAME);
    return true;
  } catch {
    return false;
  }
}

export const loadKey = () => read("localStorage", STORAGE_NAME);
export const saveKey = (key) => storage("localStorage").setItem(STORAGE_NAME, toBase64Url(key));
export const clearKey = () => storage("localStorage").removeItem(STORAGE_NAME);

// 받았지만 아직 저장을 확인하지 않은 키. 새 판 새로고침으로 화면이 다시 열려도 물어볼 수 있게 탭에만 둔다.
export const loadPending = () => read("sessionStorage", PENDING_NAME);
export const savePending = (key) => storage("sessionStorage").setItem(PENDING_NAME, toBase64Url(key));
export const clearPending = () => storage("sessionStorage").removeItem(PENDING_NAME);

/**
 * 주소의 #k=… 에서 키를 꺼내고, 주소창과 방문 기록에서 키를 지운다.
 * 반환: 키(Uint8Array), 형식이 틀리면 false, #k=가 없으면 null.
 */
export function takeKeyFromLocation() {
  const { hash } = globalThis.location;
  if (!hash.startsWith(HASH_PREFIX)) return null;
  globalThis.history.replaceState(null, "", globalThis.location.pathname + globalThis.location.search);
  return parseKeyText(hash) ?? false;
}
