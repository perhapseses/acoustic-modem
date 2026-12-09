import { Fft } from "./fft.js";

export const SAMPLE_RATE = 48000;
export const GUARD = 1024;
export const FFT_SIZE = 1024;
export const SYMBOL_SAMPLES = GUARD + FFT_SIZE;
export const CHIRP_SAMPLES = 4800;
export const PREAMBLE_SAMPLES = CHIRP_SAMPLES + 960;
const EDGE = 128;
const LEAD = SAMPLE_RATE;
const REPEAT_GAP = Math.round(0.4 * SAMPLE_RATE);
const BASE_BIN = 384;
const BIN_HZ = SAMPLE_RATE / FFT_SIZE;
const TAU = 2 * Math.PI;

function ramp(index, length) {
  return 0.5 - 0.5 * Math.cos(Math.PI * (index + 0.5) / length);
}

function toneBin(symbol, tone) {
  return BASE_BIN + 2 * tone + (symbol & 1);
}

export function chirp() {
  const result = new Float32Array(CHIRP_SAMPLES);
  const lo = BASE_BIN * BIN_HZ;
  const hi = (BASE_BIN + 31) * BIN_HZ;
  const end = (CHIRP_SAMPLES - 1) / SAMPLE_RATE;
  for (let i = 0; i < result.length; i++) {
    const time = i / SAMPLE_RATE;
    const edge = Math.min(i, result.length - 1 - i);
    const amplitude = edge < 96 ? 0.5 * ramp(edge, 96) : 0.5;
    result[i] = amplitude * Math.sin(TAU * (lo * time + (hi - lo) * time * time / (2 * end)));
  }
  return result;
}

export function modulate(bits) {
  if (!bits.length) throw new RangeError("보낼 비트가 없습니다.");
  const symbols = Math.ceil(bits.length / 4);
  const out = new Float32Array(PREAMBLE_SAMPLES + symbols * SYMBOL_SAMPLES + EDGE);
  out.set(chirp());
  let phase = 0;
  let lastTone;
  for (let symbol = 0; symbol < symbols; symbol++) {
    let tone = 0;
    for (let bit = 0; bit < 4; bit++) tone = (tone << 1) | (bits[symbol * 4 + bit] ?? 0);
    const step = TAU * toneBin(symbol, tone) / FFT_SIZE;
    const start = PREAMBLE_SAMPLES + symbol * SYMBOL_SAMPLES;
    for (let i = 0; i < SYMBOL_SAMPLES; i++) {
      const gain = symbol === 0 && i < EDGE ? ramp(i, EDGE) : 1;
      out[start + i] = 0.5 * gain * Math.sin(phase + step * i);
    }
    phase = (phase + step * SYMBOL_SAMPLES) % TAU;
    lastTone = tone;
  }
  const tailStep = TAU * toneBin(symbols, lastTone) / FFT_SIZE;
  for (let i = 0; i < EDGE; i++) {
    out[out.length - EDGE + i] = 0.5 * ramp(EDGE - 1 - i, EDGE) * Math.sin(phase + tailStep * i);
  }
  return out;
}

/**
 * 송신 전체: 앞 무음 1초, 패킷들(사이 0.4초), 뒤 무음 1초. Python acomm/messages.py transmission()과 같은 배치.
 * packets: 패킷 비트 하나(같은 패킷을 3번 보낸다) 또는 송신 순서대로 늘어놓은 패킷 비트 배열(fragment.js airing).
 */
export function transmission(packets) {
  const list = packets instanceof Uint8Array ? [packets, packets, packets] : packets;
  const cache = new Map();          // 같은 패킷(같은 배열)을 반복하면 한 번만 변조한다
  const waves = list.map((bits) => {
    if (!cache.has(bits)) cache.set(bits, modulate(bits));
    return cache.get(bits);
  });
  const total = 2 * LEAD + waves.reduce((sum, wave) => sum + wave.length, 0) + (waves.length - 1) * REPEAT_GAP;
  const result = new Float32Array(total);
  let position = LEAD;
  for (const wave of waves) {
    result.set(wave, position);
    position += wave.length + REPEAT_GAP;
  }
  return result;
}

const toneFFT = new Fft(FFT_SIZE);
const real = new Float64Array(FFT_SIZE);
const imag = new Float64Array(FFT_SIZE);

function tonePower(samples, start) {
  for (let i = 0; i < FFT_SIZE; i++) real[i] = samples[start + i] ?? 0;
  imag.fill(0);
  toneFFT.transform(real, imag);
}

// ───── 칸별 잡음 바닥 (Python acomm/fsk.py estimate_noise와 같은 방법) ─────
// 근초음파 묶음이 쓰는 FFT 칸 384..415(짝수·홀수 심볼 모두)의 잡음 전력을 프리앰블 앞 무신호 구간에서 잰다.
const NOISE_FRAMES = 20;
const NOISE_BINS = 32;
export const NOISE_GAP = Math.round(0.01 * SAMPLE_RATE);
/** 프리앰블 시작 앞에 남겨 둬야 하는 샘플 수 (잡음 추정 구간). */
export const NOISE_SPAN = NOISE_FRAMES * FFT_SIZE + NOISE_GAP;

function median(values) {
  const sorted = Float64Array.from(values).sort();
  const mid = sorted.length >> 1;
  return sorted.length & 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 프리앰블 앞 최대 20프레임의 칸별 잡음 전력 (Float64Array(32), 칸 384가 0번). 구간이 없으면 null.
 * 반복 송신에서는 이 구간 앞쪽에 이전 패킷의 꼬리가 걸릴 수 있어 프레임이 3개 이상이면 평균 대신
 * 칸별 중앙값을 쓰고 ln2로 나눠 평균에 맞춘다(잡음 전력은 자유도 2 카이제곱 분포).
 */
export function estimateNoise(samples, preambleStart) {
  const end = preambleStart - NOISE_GAP;
  const frames = end > 0 ? Math.min(NOISE_FRAMES, Math.floor(end / FFT_SIZE)) : 0;
  if (frames < 1) return null;
  const powers = Array.from({ length: NOISE_BINS }, () => new Float64Array(frames));
  for (let frame = 0; frame < frames; frame++) {
    tonePower(samples, end - (frames - frame) * FFT_SIZE);
    for (let k = 0; k < NOISE_BINS; k++) {
      const bin = BASE_BIN + k;
      powers[k][frame] = real[bin] ** 2 + imag[bin] ** 2;
    }
  }
  return Float64Array.from(powers, (values) =>
    frames < 3 ? values.reduce((sum, v) => sum + v, 0) / frames : median(values) / Math.LN2);
}

/**
 * 심볼마다 후보 톤 16개를 비교한다.
 * - bits: 가장 센 톤(잡음 바닥을 뺀 전력 기준)의 4비트
 * - concentration: 가장 센 톤이 16개 전력 합에서 차지하는 비율의 평균(잡음 빼기 전). 위치가 맞을수록 1에 가깝다.
 * - powers: stride가 1이면 잡음을 뺀 톤 전력 (심볼 × 16). 반복 합치기에서 여러 번 받은 것을 더하는 데 쓴다.
 */
export function analyzeSymbols(samples, dataStart, symbols, rate = 1, stride = 1, noise = null) {
  const bits = new Uint8Array(symbols * 4);
  const powers = stride === 1 ? new Float64Array(symbols * 16) : null;
  let concentration = 0;
  let measured = 0;
  for (let symbol = 0; symbol < symbols; symbol += stride) {
    const start = dataStart + Math.round((symbol * SYMBOL_SAMPLES + GUARD) * rate);
    tonePower(samples, start);
    let strongest = -1;
    let best = -Infinity;
    let sum = 0;
    let winner = 0;
    for (let tone = 0; tone < 16; tone++) {
      const bin = toneBin(symbol, tone);
      const power = real[bin] ** 2 + imag[bin] ** 2;
      const clean = noise ? power - noise[bin - BASE_BIN] : power;
      sum += power;
      if (power > strongest) strongest = power;
      if (clean > best) {
        best = clean;
        winner = tone;
      }
      if (powers) powers[symbol * 16 + tone] = clean;
    }
    concentration += strongest / (sum + 1e-20);
    measured++;
    for (let bit = 0; bit < 4; bit++) bits[symbol * 4 + bit] = (winner >> (3 - bit)) & 1;
  }
  return { bits, concentration: concentration / measured, powers };
}

/** analyzeSymbols의 powers(또는 여러 번 받은 powers의 합)에서 심볼마다 가장 센 톤의 비트. */
export function decidePowers(powers, symbols) {
  const bits = new Uint8Array(symbols * 4);
  for (let symbol = 0; symbol < symbols; symbol++) {
    let winner = 0;
    for (let tone = 1; tone < 16; tone++) {
      if (powers[symbol * 16 + tone] > powers[symbol * 16 + winner]) winner = tone;
    }
    for (let bit = 0; bit < 4; bit++) bits[symbol * 4 + bit] = (winner >> (3 - bit)) & 1;
  }
  return bits;
}

/** 패킷 하나(프리앰블 포함)의 길이 [초]. codedBits = coded_total_bits(전송 본문 길이). */
export function packetSeconds(codedBits) {
  return (PREAMBLE_SAMPLES + Math.ceil(codedBits / 4) * SYMBOL_SAMPLES + EDGE) / SAMPLE_RATE;
}

/**
 * transmission()으로 만든 송신 전체 길이 [초].
 * codedBits: 패킷 하나의 부호화 비트 수(같은 패킷 3번), 또는 송신 순서대로 늘어놓은 패킷마다의 비트 수 배열.
 */
/** transmission()이 만든 소리에서 각 패킷이 시작하는 시각(초). codedBits: 패킷마다의 부호화 비트 수. */
export function packetStarts(codedBits) {
  let position = LEAD;
  return codedBits.map((bits) => {
    const start = position;
    position += PREAMBLE_SAMPLES + Math.ceil(bits / 4) * SYMBOL_SAMPLES + EDGE + REPEAT_GAP;
    return start / SAMPLE_RATE;
  });
}

export function transmissionSeconds(codedBits) {
  const list = Array.isArray(codedBits) ? codedBits : [codedBits, codedBits, codedBits];
  const packets = list.reduce((sum, bits) => sum + PREAMBLE_SAMPLES + Math.ceil(bits / 4) * SYMBOL_SAMPLES + EDGE, 0);
  return (2 * LEAD + packets + (list.length - 1) * REPEAT_GAP) / SAMPLE_RATE;
}
