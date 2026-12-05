import { Fft } from "./fft.js";
import {
  SAMPLE_RATE, CHIRP_SAMPLES, PREAMBLE_SAMPLES, SYMBOL_SAMPLES, GUARD, FFT_SIZE, NOISE_SPAN,
  analyzeSymbols, chirp, decidePowers, estimateNoise,
} from "./fsk.js";
import { HEADER_CODED_BITS, coded_total_bits, is_part, read_header, parse_packet } from "./packet.js";

// 수신 순서는 Python acomm/receiver.py와 같다 (INTERFACE.md "수신 순서").
//  1. 프리앰블을 찾고, 그 앞 무신호 구간에서 칸별 잡음 전력을 잡는다.
//  2. 헤더 28비트 → 길이 → 본문을 읽고 CRC를 확인한다.
//  3. 헤더는 읽혔는데 CRC가 틀리면 ±1000 ppm에서 샘플링 속도 비를 찾아 다시 읽는다.
//  4. 이미 성공한 패킷 구간 안에서 잡힌 후보는 건너뛴다.
//  5. 실패한 시도 중 헤더가 읽힌 것끼리, 같은 헤더로, 겹치지 않게 2개 이상 모이면 톤 전력을 더해 다시 판정한다.
//     (긴 메시지 조각 패킷은 반복마다 내용이 달라 합치지 않는다.)
//  6. (마지막 수단) 5에서 살리지 못하면 최근 실패 전부(헤더가 깨진 것 포함)의 톤 전력을 더해 헤더부터 다시 읽는다.
// 실시간 수신이라 Python과 다른 점:
//  - 합치기는 녹음이 끝날 때까지 기다리지 않고 실패가 하나 생길 때마다 해 본다.
//  - 5는 한 번의 송신(3번 반복) 범위 안의 실패만 묶는다. 6은 최근 40초, 24개까지의 실패만 쓴다.
//  - 패킷을 받으면 그때까지의 실패는 버린다. 다음에 보내는 다른 메시지와 섞이지 않게 하려는 것.
//  - Python은 5의 묶음이 있으면 6을 하지 않지만, 여기서는 5가 실패하면 6도 해 본다.
//  - 후보는 들어오는 대로 읽고, 나중에 성공한 패킷 구간 안에 있던 후보는 시도 기록에서 빼고 "건너뜀"으로 센다.

const SCAN = 8192;
const HEADER_SYMBOLS = HEADER_CODED_BITS / 4;
const MAX_SPAN = Math.ceil(coded_total_bits(255) / 4) * SYMBOL_SAMPLES;
const MIN_SCORE = 0.15;
const REPEAT_GAP = Math.round(0.4 * SAMPLE_RATE);
const MAX_ATTEMPTS = 5000;
const RECENT_SAMPLES = 40 * SAMPLE_RATE;
const MAX_RECENT = 24;

function biquad(frequency, highpass) {
  const angle = 2 * Math.PI * frequency / SAMPLE_RATE;
  const cosine = Math.cos(angle);
  const alpha = Math.sin(angle) / Math.SQRT2;
  const scale = 1 + alpha;
  const b0 = (highpass ? 1 + cosine : 1 - cosine) / (2 * scale);
  const b1 = (highpass ? -2 : 2) * b0;
  const a1 = -2 * cosine / scale;
  const a2 = (1 - alpha) / scale;
  let z1 = 0;
  let z2 = 0;
  return (x) => {
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b0 * x - a2 * y;
    return y;
  };
}

function preambleFilter() {
  const high = biquad(17600, true);
  const low = biquad(19850, false);
  return (sample) => low(high(sample));
}

class ChirpMatcher {
  constructor() {
    const size = 16384;
    this.fft = new Fft(size);
    this.real = new Float64Array(size);
    this.imag = new Float64Array(size);
    this.reference = new Float64Array(size);
    this.referenceImag = new Float64Array(size);
    const filtered = chirp().map(preambleFilter());
    this.energy = filtered.reduce((sum, x) => sum + x * x, 0);
    this.reference.set(filtered.reverse());
    this.fft.transform(this.reference, this.referenceImag);
  }

  find(samples, count) {
    this.real.fill(0);
    this.imag.fill(0);
    this.real.set(samples);
    this.fft.transform(this.real, this.imag);
    for (let i = 0; i < this.real.length; i++) {
      const r = this.real[i];
      const q = this.imag[i];
      this.real[i] = r * this.reference[i] - q * this.referenceImag[i];
      this.imag[i] = r * this.referenceImag[i] + q * this.reference[i];
    }
    // Circular wrap lands before the first valid index of this overlap window.
    this.fft.transform(this.real, this.imag, true);
    let energy = 0;
    for (let i = 0; i < CHIRP_SAMPLES; i++) energy += samples[i] ** 2;
    let best = -1;
    let score = MIN_SCORE;
    for (let i = 0; i < count; i++) {
      const corr = Math.abs(this.real[i + CHIRP_SAMPLES - 1]);
      const normalized = corr / Math.sqrt(this.energy * Math.max(energy, this.energy * 1e-6));
      if (normalized > score) {
        score = normalized;
        best = i;
      }
      if (i + 1 < count) energy += samples[i + CHIRP_SAMPLES] ** 2 - samples[i] ** 2;
    }
    if (best < 0) return null;
    const first = Math.max(0, best - 48);
    const last = Math.min(count - 1, best + 48);
    for (let i = first; i <= last; i++) {
      if (Math.abs(this.real[i + CHIRP_SAMPLES - 1]) >
          Math.abs(this.real[best + CHIRP_SAMPLES - 1])) best = i;
    }
    return best;
  }
}

function neededSamples(symbols, rate = 1) {
  return Math.round(((symbols - 1) * SYMBOL_SAMPLES + GUARD) * rate) + FFT_SIZE;
}

/**
 * 헤더가 읽힌 후보 하나를 끝까지 읽는다.
 * 반환: { bits(성공) 또는 null, ppm(쓴 샘플링 속도 보정값), powers(실패 시 반복 합치기에 쓸 톤 전력) }
 */
function recoverBits(samples, dataStart, header, available, sfo, noise) {
  const bitCount = coded_total_bits(header.length);
  const symbols = Math.ceil(bitCount / 4);
  const nominal = analyzeSymbols(samples, dataStart, symbols, 1, 1, noise);
  const nominalBits = nominal.bits.subarray(0, bitCount);
  if (parse_packet(nominalBits)) return { bits: nominalBits, ppm: 0 };
  if (!sfo) return { bits: null, ppm: 0, powers: nominal.powers };
  const stride = Math.max(1, Math.floor(symbols / 24));
  const candidates = [];
  function score(ppm) {
    if (ppm === 0) return;
    const rate = 1 + ppm * 1e-6;
    if (neededSamples(symbols, rate) > available) return;
    const { concentration } = analyzeSymbols(samples, dataStart, symbols, rate, stride);
    candidates.push({ ppm, rate, concentration });
  }
  for (let ppm = -1000; ppm <= 1000; ppm += 50) score(ppm);
  candidates.sort((a, b) => b.concentration - a.concentration);
  const best = candidates[0]?.ppm ?? 0;
  for (let offset = -45; offset <= 45; offset += 5) {
    if (offset && Math.abs(best + offset) <= 1000) score(best + offset);
  }
  candidates.sort((a, b) => b.concentration - a.concentration);
  for (const { rate, ppm } of candidates.slice(0, 4)) {
    const bits = analyzeSymbols(samples, dataStart, symbols, rate, 1, noise).bits.subarray(0, bitCount);
    if (parse_packet(bits)) return { bits, ppm };
  }
  // 실패: 위치가 가장 잘 맞는 속도(보정 없음 포함)의 톤 전력을 반복 합치기용으로 남긴다.
  const top = candidates[0];
  const nominalScore = analyzeSymbols(samples, dataStart, symbols, 1, stride).concentration;
  if (!top || nominalScore >= top.concentration) return { bits: null, ppm: 0, powers: nominal.powers };
  return { bits: null, ppm: top.ppm, powers: analyzeSymbols(samples, dataStart, symbols, top.rate, 1, noise).powers };
}

const sameHeader = (a, b) => a.kind === b.kind && a.length === b.length;

/** Incremental 48 kHz mono decoder, retaining only unprocessed audio. */
export class FskReceiver {
  constructor() {
    this.raw = new Float32Array(2 * SCAN);
    this.filtered = new Float32Array(2 * SCAN);
    this.filter = preambleFilter();
    this.matcher = new ChirpMatcher();
    this.used = 0;
    this.offset = 0;
    this.scan = 0;
    this.pending = [];
    this.busyUntil = 0;
    /** 시도 기록: { time(s), start(샘플), stage: "header" | "crc" | "ok" | "combined", kind, length, ppm, count } */
    this.attempts = [];
    /** 성공한 패킷 구간 안에서 잡혀 시도에서 뺀 후보 수 (Python skipped_inside) */
    this.skipped = 0;
    this.failures = [];      // 헤더가 읽힌 실패 (톤 전력 포함) → 같은 헤더끼리 합치기
    this.recent = [];        // 최근 실패 전부 → 마지막 수단 합치기
    this.fallbackTried = "";
    this.fallbackWaiting = false;
    /** 마지막으로 넣은 묶음의 RMS: 전체(input)와 근초음파 대역(band, 17.6–19.85 kHz). */
    this.level = { input: 0, band: 0 };
  }

  push(samples, final = false) {
    const frames = [];
    // Bound pending data even if a caller supplies an entire WAV at once.
    for (let start = 0; start < samples.length; start += SCAN) {
      frames.push(...this.process(samples.subarray(start, start + SCAN), false));
    }
    if (final) frames.push(...this.process(new Float32Array(0), true));
    return frames;
  }

  record(start, stage, header = null, ppm = null, count = 1) {
    if (this.attempts.length >= MAX_ATTEMPTS) this.attempts.shift();
    this.attempts.push({
      time: start / SAMPLE_RATE, start, stage,
      kind: header?.kind ?? null, length: header?.length ?? null, ppm, count,
    });
  }

  /** 실패 하나를 남기고, 같은 헤더의 실패가 2개 이상 모이면 톤 전력을 더해 다시 판정한다. */
  combine(failure) {
    // 긴 메시지 조각은 3번의 섞기 회차가 달라 내용이 다르므로 합치지 않는다(fragment.js).
    if (is_part(failure.header.kind)) return null;
    const window = 3 * (failure.span + PREAMBLE_SAMPLES + REPEAT_GAP);
    this.failures = this.failures.filter((f) => failure.start - f.start <= window);
    this.failures.push(failure);
    const group = [];
    for (const f of this.failures.filter((f) => sameHeader(f.header, failure.header))) {
      if (!group.length || f.start - group.at(-1).start >= f.span) group.push(f);
    }
    if (group.length < 2) return null;
    const total = new Float64Array(failure.powers.length);
    for (const f of group) for (let i = 0; i < total.length; i++) total[i] += f.powers[i];
    const bits = decidePowers(total, failure.symbols).subarray(0, coded_total_bits(failure.header.length));
    if (!parse_packet(bits)) return null;
    this.record(group[0].start, "combined", failure.header, null, group.length);
    return { bits, start: group[0].start, combined: true, from: group.length };
  }

  /** 마지막 수단에 쓸 실패를 남긴다 (start: 절대 위치, headerPowers: 헤더 7심볼의 톤 전력). */
  remember(entry) {
    this.recent = this.recent.filter((r) => entry.start - r.start <= RECENT_SAMPLES);
    this.recent.push(entry);
    if (this.recent.length > MAX_RECENT) this.recent.shift();
  }

  /**
   * 마지막 수단: 최근 실패 전부의 헤더 톤 전력을 더해 헤더를 읽고, 그 길이만큼 모두의 톤 전력을 더해 다시 판정한다.
   * 필요한 소리가 아직 다 들어오지 않았으면 기다렸다가(fallbackWaiting) 다음 묶음에서 다시 해 본다.
   */
  fallback(final) {
    if (this.recent.length < 2) return null;
    const signature = this.recent.map((r) => r.start).join(",");
    if (signature === this.fallbackTried) return null;
    const headerTotal = new Float64Array(HEADER_SYMBOLS * 16);
    for (const r of this.recent) for (let i = 0; i < headerTotal.length; i++) headerTotal[i] += r.headerPowers[i];
    const header = read_header(decidePowers(headerTotal, HEADER_SYMBOLS));
    const done = () => {
      this.fallbackTried = signature;
      this.fallbackWaiting = false;
      return null;
    };
    if (header === null) return done();
    const bitCount = coded_total_bits(header.length);
    const symbols = Math.ceil(bitCount / 4);
    const members = [];
    for (const r of this.recent) {
      const dataStart = r.start - this.offset + PREAMBLE_SAMPLES;
      if (dataStart < 0) continue;
      if (this.used - dataStart < neededSamples(symbols, r.rate)) {
        if (!final) {
          this.fallbackWaiting = true;
          return null;
        }
        continue;
      }
      members.push({ ...r, dataStart });
    }
    if (members.length < 2) return done();
    const total = new Float64Array(symbols * 16);
    for (const m of members) {
      const { powers } = analyzeSymbols(this.raw, m.dataStart, symbols, m.rate, 1, m.noise);
      for (let i = 0; i < total.length; i++) total[i] += powers[i];
    }
    const bits = decidePowers(total, symbols).subarray(0, bitCount);
    if (!parse_packet(bits)) return done();
    done();
    this.record(members[0].start, "combined", header, null, members.length);
    return { bits, start: members[0].start, combined: true, from: members.length };
  }

  /** 합치기로 살린 패킷: 내보내고, 그때까지의 실패는 버린다(같은 메시지를 다시 합치지 않게). */
  accept(frames, rescued) {
    frames.push(rescued);
    this.failures = [];
    this.recent = [];
    this.fallbackWaiting = false;
  }

  /** 패킷을 받았을 때: 그 구간 안에서 잡힌 후보는 시도에서 빼고, 그때까지의 실패는 버린다. */
  received(start, end) {
    const inside = (a) => a.start > start && a.start < end && (a.stage === "header" || a.stage === "crc");
    const before = this.attempts.length;
    this.attempts = this.attempts.filter((a) => !inside(a));
    this.skipped += before - this.attempts.length;
    this.failures = this.failures.filter((f) => f.start >= end);
    this.recent = this.recent.filter((r) => r.start >= end);
    this.fallbackWaiting = false;
  }

  process(samples, final) {
    if (this.used + samples.length > this.raw.length) {
      const capacity = Math.max(this.raw.length * 2, this.used + samples.length);
      const raw = new Float32Array(capacity);
      const filtered = new Float32Array(capacity);
      raw.set(this.raw.subarray(0, this.used));
      filtered.set(this.filtered.subarray(0, this.used));
      this.raw = raw;
      this.filtered = filtered;
    }
    this.raw.set(samples, this.used);
    let inputPower = 0;
    let bandPower = 0;
    for (let i = 0; i < samples.length; i++) {
      const y = this.filter(samples[i]);
      this.filtered[this.used + i] = y;
      inputPower += samples[i] * samples[i];
      bandPower += y * y;
    }
    if (samples.length) {
      this.level = { input: Math.sqrt(inputPower / samples.length), band: Math.sqrt(bandPower / samples.length) };
    }
    this.used += samples.length;

    while (this.used - this.scan >= CHIRP_SAMPLES + (final ? 0 : SCAN - 1)) {
      const count = Math.min(SCAN, this.used - this.scan - CHIRP_SAMPLES + 1);
      const window = this.filtered.subarray(this.scan, this.scan + count + CHIRP_SAMPLES - 1);
      const position = this.matcher.find(window, count);
      if (position !== null && this.scan + position >= this.busyUntil) {
        this.pending.push({ start: this.scan + position, header: undefined });
      }
      this.scan += count;
    }

    const frames = [];
    const waiting = [];
    for (const candidate of this.pending) {
      const { start } = candidate;
      if (start < this.busyUntil) continue;
      const dataStart = start + PREAMBLE_SAMPLES;
      const available = this.used - dataStart;
      if (available < HEADER_SYMBOLS * SYMBOL_SAMPLES) {
        waiting.push(candidate);
        continue;
      }
      if (candidate.header === undefined) {
        candidate.noise = estimateNoise(this.raw, start);
        const head = analyzeSymbols(this.raw, dataStart, HEADER_SYMBOLS, 1, 1, candidate.noise);
        candidate.header = read_header(head.bits);
        if (candidate.header === null) {
          this.record(this.offset + start, "header");
          this.remember({ start: this.offset + start, noise: candidate.noise, rate: 1, headerPowers: head.powers });
          const rescued = this.fallback(final);
          if (rescued) this.accept(frames, rescued);
          continue;
        }
      }
      const symbols = Math.ceil(coded_total_bits(candidate.header.length) / 4);
      const span = symbols * SYMBOL_SAMPLES;
      if (available < span || (candidate.retry && !final && available < neededSamples(symbols, 1.001))) {
        waiting.push(candidate);
        continue;
      }
      const sfo = final || available >= neededSamples(symbols, 1.001);
      const result = recoverBits(this.raw, dataStart, candidate.header, available, sfo, candidate.noise);
      if (result.bits !== null) {
        const absolute = this.offset + start;
        frames.push({ bits: result.bits, start: absolute, combined: false, ppm: result.ppm });
        this.busyUntil = dataStart + span;
        this.received(absolute, this.offset + dataStart + span);
        this.record(absolute, "ok", candidate.header, result.ppm);
      } else if (!sfo) {
        candidate.retry = true;
        waiting.push(candidate);
      } else {
        const absolute = this.offset + start;
        this.record(absolute, "crc", candidate.header, result.ppm);
        this.remember({
          start: absolute, noise: candidate.noise, rate: 1 + result.ppm * 1e-6,
          headerPowers: result.powers.subarray(0, HEADER_SYMBOLS * 16),
        });
        const rescued = this.combine({ start: absolute, header: candidate.header, symbols, span, powers: result.powers }) ??
          this.fallback(final);
        if (rescued) this.accept(frames, rescued);
      }
    }
    if (this.fallbackWaiting) {
      const rescued = this.fallback(final);
      if (rescued) this.accept(frames, rescued);
    }
    this.pending = waiting.filter(({ start }) => start >= this.busyUntil && this.used - start <= MAX_SPAN + PREAMBLE_SAMPLES + SCAN);
    // 오래 조용하면 최근 실패도 버려서 소리를 무한히 쌓지 않는다.
    const now = this.offset + this.used;
    this.recent = this.recent.filter((r) => now - r.start <= RECENT_SAMPLES);
    // 잡음 추정에 쓸 프리앰블 앞 구간(NOISE_SPAN)과 마지막 수단 합치기에 쓸 최근 실패의 소리는 남겨 둔다.
    const anchor = Math.min(this.scan, this.pending[0]?.start ?? this.scan,
      this.recent.length ? this.recent[0].start - this.offset : this.scan);
    const discard = anchor - NOISE_SPAN;
    if (discard >= SCAN) {
      this.used -= discard;
      this.raw.copyWithin(0, discard, discard + this.used);
      this.filtered.copyWithin(0, discard, discard + this.used);
      this.offset += discard;
      this.scan -= discard;
      this.busyUntil -= discard;
      for (const candidate of this.pending) candidate.start -= discard;
    }
    return frames;
  }
}
