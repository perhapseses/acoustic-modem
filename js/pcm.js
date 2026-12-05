import { SAMPLE_RATE } from "./fsk.js";

/** Streaming band-limited resampler; preserves phase across capture chunks. */
export class PcmResampler {
  constructor(inputRate) {
    this.step = inputRate / SAMPLE_RATE;
    this.cutoff = Math.min(1, SAMPLE_RATE / inputRate) * 0.96;
    this.pending = new Float32Array(0);
    this.position = 0;
  }

  push(samples, final = false) {
    if (this.step === 1) return samples;
    const radius = 16;
    const input = new Float32Array(this.pending.length + samples.length);
    input.set(this.pending);
    input.set(samples, this.pending.length);
    const end = Math.max(0, input.length - (final ? 0 : radius));
    const result = new Float32Array(Math.max(0, Math.ceil((end - this.position) / this.step)));
    let count = 0;
    while (this.position < end && count < result.length) {
      const center = Math.floor(this.position);
      let sum = 0;
      let weight = 0;
      for (let j = center - radius + 1; j <= center + radius; j++) {
        const distance = this.position - j;
        const phase = Math.PI * this.cutoff * distance;
        const sinc = phase === 0 ? 1 : Math.sin(phase) / phase;
        const window = 0.5 + 0.5 * Math.cos(Math.PI * distance / radius);
        const coefficient = this.cutoff * sinc * window;
        sum += (input[j] ?? 0) * coefficient;
        weight += coefficient;
      }
      result[count++] = sum / weight;
      this.position += this.step;
    }
    const discard = Math.max(0, Math.floor(this.position) - radius);
    this.pending = input.slice(discard);
    this.position -= discard;
    return result.subarray(0, count);
  }
}

export function encodeWav(samples, sampleRate = SAMPLE_RATE) {
  const buffer = new ArrayBuffer(44 + 2 * samples.length);
  const view = new DataView(buffer);
  function label(offset, text) {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  }
  label(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  label(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.round(samples[i] * 32768);
    view.setInt16(44 + 2 * i, Math.max(-32768, Math.min(32767, value)), true);
  }
  return buffer;
}

export function decodeWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 12 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645) {
    throw new Error("RIFF WAV 형식이 필요합니다.");
  }
  let format;
  let data;
  for (let offset = 12; offset + 8 <= view.byteLength;) {
    const type = view.getUint32(offset);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > view.byteLength) throw new Error("WAV 데이터가 잘렸습니다.");
    if (type === 0x666d7420 && length >= 16) {
      format = {
        codec: view.getUint16(start, true),
        channels: view.getUint16(start + 2, true),
        rate: view.getUint32(start + 4, true),
        depth: view.getUint16(start + 14, true),
      };
    } else if (type === 0x64617461) {
      data = { start, length };
    }
    offset = start + length + (length & 1);
  }
  if (!data || format?.codec !== 1 || format.depth !== 16 || !format.channels || !format.rate) {
    throw new Error("16비트 PCM WAV 형식이 필요합니다.");
  }
  const { channels, rate } = format;
  const samples = new Float32Array(Math.floor(data.length / (2 * channels)));
  for (let i = 0; i < samples.length; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) sum += view.getInt16(data.start + 2 * (i * channels + ch), true);
    samples[i] = sum / (32768 * channels);
  }
  return { samples, sampleRate: rate };
}
