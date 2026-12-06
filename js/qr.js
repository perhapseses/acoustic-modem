// QR 코드(모델 2) 만들기. 외부 라이브러리 없이 이 앱에 필요한 만큼만 구현한다.
//   바이트 모드, 오류 정정 수준 M(약 15% 복원), 버전 1~10(21×21 ~ 57×57칸, 최대 213바이트).
//   키 링크(약 90바이트)는 버전 6(41×41칸)이 된다.
// 규격: ISO/IEC 18004. 만든 결과는 acoustic-modem/tools/qr_check.py(따로 짠 Python 판독기)로 확인한다.

// 버전별 표 (수준 M): 전체 부호어 수, 블록당 오류 정정 부호어 수, 블록 수, 정렬 무늬 중심 좌표
const TOTAL_CODEWORDS = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const EC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const ALIGNMENT = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
export const MAX_VERSION = TOTAL_CODEWORDS.length - 1;

const dataCodewords = (version) => TOTAL_CODEWORDS[version] - EC_PER_BLOCK[version] * BLOCKS[version];
const countBits = (version) => (version < 10 ? 8 : 16);
/** 그 버전에 담을 수 있는 바이트 수. */
export const capacity = (version) => Math.floor((dataCodewords(version) * 8 - 4 - countBits(version)) / 8);

// ── GF(256) 연산 (원시 다항식 x^8 + x^4 + x^3 + x^2 + 1 = 0x11D) ──
const EXP = new Uint8Array(510);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
const multiply = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

/** Reed–Solomon 오류 정정 부호어 count개 (생성 다항식의 근은 α^0 … α^(count-1)). */
export function reedSolomon(data, count) {
  const generator = new Uint8Array(count);      // 최고차 계수 1은 빼고 저장
  generator[count - 1] = 1;
  for (let i = 0, root = 1; i < count; i++) {
    for (let j = 0; j < count; j++) {
      generator[j] = multiply(generator[j], root) ^ (j + 1 < count ? generator[j + 1] : 0);
    }
    root = multiply(root, 2);
  }
  const remainder = new Uint8Array(count);
  for (const byte of data) {
    const factor = byte ^ remainder[0];
    remainder.copyWithin(0, 1);
    remainder[count - 1] = 0;
    for (let j = 0; j < count; j++) remainder[j] ^= multiply(generator[j], factor);
  }
  return remainder;
}

/** 형식 정보 15비트: 수준 M(00) + 마스크 3비트 + BCH(15,5), 0x5412와 XOR. */
export function formatBits(mask) {
  const data = mask;                              // 수준 M의 표시는 00
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** 버전 정보 18비트 (버전 7 이상): 버전 6비트 + BCH(18,6). */
export function versionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

/** 바이트열 → 부호어 전체(데이터 + 오류 정정, 블록 섞기까지). */
function codewords(bytes, version) {
  const capacityBits = dataCodewords(version) * 8;
  const bits = [];
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);                                // 바이트 모드
  push(bytes.length, countBits(version));
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacityBits - bits.length));          // 끝 표시
  push(0, (8 - (bits.length % 8)) % 8);                      // 바이트 경계까지
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) push(pad, 8);
  const data = new Uint8Array(capacityBits / 8);
  bits.forEach((bit, i) => (data[i >> 3] |= bit << (7 - (i & 7))));

  // 블록으로 나눈다. 뒤쪽 블록 몇 개는 데이터가 1바이트 더 길다.
  const blockCount = BLOCKS[version];
  const ecLength = EC_PER_BLOCK[version];
  const shortLength = Math.floor(data.length / blockCount);
  const longBlocks = data.length % blockCount;
  const blocks = [];
  for (let i = 0, offset = 0; i < blockCount; i++) {
    const length = shortLength + (i >= blockCount - longBlocks ? 1 : 0);
    const block = data.subarray(offset, offset + length);
    blocks.push({ data: block, ec: reedSolomon(block, ecLength) });
    offset += length;
  }
  // 블록에서 한 바이트씩 번갈아 꺼낸다(데이터 먼저, 그다음 오류 정정).
  const out = [];
  for (let i = 0; i <= shortLength; i++) {
    for (const block of blocks) if (i < block.data.length) out.push(block.data[i]);
  }
  for (let i = 0; i < ecLength; i++) for (const block of blocks) out.push(block.ec[i]);
  return out;
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** 판독기가 읽기 어려운 무늬에 매기는 벌점(규격의 네 가지 규칙). 낮을수록 좋다. */
function penalty(modules, size) {
  const at = (x, y) => modules[y * size + x];
  let score = 0;
  // 규칙 1: 같은 색이 5칸 이상 이어짐. 규칙 3: 위치 찾기 무늬와 닮은 1011101 + 흰 4칸
  const finder = [[1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0], [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1]];
  for (const line of [(i, j) => at(j, i), (i, j) => at(i, j)]) {
    for (let i = 0; i < size; i++) {
      let run = 1;
      for (let j = 1; j <= size; j++) {
        if (j < size && line(i, j) === line(i, j - 1)) {
          run++;
        } else {
          if (run >= 5) score += run - 2;
          run = 1;
        }
      }
      for (let j = 0; j + 11 <= size; j++) {
        for (const pattern of finder) {
          if (pattern.every((bit, k) => line(i, j + k) === bit)) score += 40;
        }
      }
    }
  }
  // 규칙 2: 같은 색 2×2 덩어리
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const color = at(x, y);
      if (color === at(x + 1, y) && color === at(x, y + 1) && color === at(x + 1, y + 1)) score += 3;
    }
  }
  // 규칙 4: 검은 칸 비율이 50%에서 벗어난 정도
  const dark = modules.reduce((sum, bit) => sum + bit, 0);
  score += Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
  return score;
}

/**
 * 글자(UTF-8) 또는 바이트열을 QR 코드로 만든다.
 * 반환: { version, size, mask, modules } — modules[y * size + x]가 1이면 검은 칸.
 * forceMask는 시험용(마스크 번호를 고정).
 */
export function encodeQr(content, { forceMask = null } = {}) {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  let version = 1;
  while (version <= MAX_VERSION && capacity(version) < bytes.length) version++;
  if (version > MAX_VERSION) throw new RangeError(`QR 코드에 담기에는 너무 깁니다(최대 ${capacity(MAX_VERSION)}바이트).`);
  const size = 17 + 4 * version;
  const modules = new Uint8Array(size * size);
  const reserved = new Uint8Array(size * size);          // 기능 무늬 자리(데이터를 놓지 않고 마스크도 하지 않음)
  const set = (x, y, dark) => {
    modules[y * size + x] = dark ? 1 : 0;
    reserved[y * size + x] = 1;
  };

  // 타이밍 무늬
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // 위치 찾기 무늬 3개(둘레의 흰 띠 포함)
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, ring !== 2 && ring !== 4);
      }
    }
  }
  // 정렬 무늬(위치 찾기 무늬와 겹치는 세 모서리는 뺀다)
  const centers = ALIGNMENT[version];
  centers.forEach((cy, i) => centers.forEach((cx, j) => {
    const last = centers.length - 1;
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }));
  // 형식 정보 자리(값은 마스크를 고른 뒤 채운다)와 늘 검은 칸
  const drawFormat = (mask) => {
    const bits = formatBits(mask);
    const bit = (i) => (bits >>> i) & 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, 1);
  };
  drawFormat(0);
  // 버전 정보(버전 7 이상)
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, (bits >>> i) & 1);
      set(b, a, (bits >>> i) & 1);
    }
  }

  // 데이터 놓기: 오른쪽 아래에서 시작해 두 열씩 위아래로 오가며 채운다(6번 열은 건너뜀)
  const stream = codewords(bytes, version);
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - step : step;
        if (reserved[y * size + x] || index >= stream.length * 8) continue;
        modules[y * size + x] = (stream[index >> 3] >>> (7 - (index & 7))) & 1;
        index++;
      }
    }
  }

  // 마스크: 여덟 가지를 모두 해 보고 벌점이 가장 낮은 것을 고른다
  const applyMask = (mask) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!reserved[y * size + x] && MASKS[mask](x, y)) modules[y * size + x] ^= 1;
      }
    }
  };
  let best = forceMask;
  if (best === null) {
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      applyMask(mask);
      drawFormat(mask);
      const score = penalty(modules, size);
      if (score < bestScore) {
        bestScore = score;
        best = mask;
      }
      applyMask(mask);                            // 되돌리기(XOR)
    }
  }
  applyMask(best);
  drawFormat(best);
  return { version, size, mask: best, modules };
}

/**
 * QR 코드를 SVG 요소로 그린다. 둘레에 흰 여백 4칸(규격의 조용한 영역)을 둔다.
 * label은 화면 낭독기가 읽을 설명.
 */
export function qrSvg(qr, label) {
  const NS = "http://www.w3.org/2000/svg";
  const quiet = 4;
  const full = qr.size + 2 * quiet;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${full} ${full}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  svg.setAttribute("shape-rendering", "crispEdges");
  const background = document.createElementNS(NS, "rect");
  background.setAttribute("width", full);
  background.setAttribute("height", full);
  background.setAttribute("fill", "#fff");
  let path = "";
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.modules[y * qr.size + x]) continue;
      let run = 1;
      while (x + run < qr.size && qr.modules[y * qr.size + x + run]) run++;
      path += `M${x + quiet} ${y + quiet}h${run}v1h${-run}z`;
      x += run;
    }
  }
  const dark = document.createElementNS(NS, "path");
  dark.setAttribute("d", path);
  dark.setAttribute("fill", "#000");
  svg.append(background, dark);
  return svg;
}
