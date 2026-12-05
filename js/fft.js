/** In-place radix-2 FFT, used for chirp correlation and tone power. */
export class Fft {
  constructor(size) {
    this.size = size;
    this.reverse = new Uint32Array(size);
    this.cos = new Float64Array(size / 2);
    this.sin = new Float64Array(size / 2);
    for (let i = 1; i < size; i++) {
      this.reverse[i] = (this.reverse[i >> 1] >> 1) | ((i & 1) * (size >> 1));
    }
    for (let i = 0; i < size / 2; i++) {
      const phase = 2 * Math.PI * i / size;
      this.cos[i] = Math.cos(phase);
      this.sin[i] = Math.sin(phase);
    }
  }

  transform(real, imag, inverse = false) {
    const { size, reverse, cos, sin } = this;
    for (let i = 0; i < size; i++) {
      const j = reverse[i];
      if (j <= i) continue;
      [real[i], real[j]] = [real[j], real[i]];
      [imag[i], imag[j]] = [imag[j], imag[i]];
    }
    for (let width = 2; width <= size; width *= 2) {
      const half = width / 2;
      for (let start = 0; start < size; start += width) {
        for (let i = 0; i < half; i++) {
          const k = i * size / width;
          const a = start + i;
          const b = a + half;
          const sine = inverse ? sin[k] : -sin[k];
          const r = real[b] * cos[k] - imag[b] * sine;
          const q = real[b] * sine + imag[b] * cos[k];
          real[b] = real[a] - r;
          imag[b] = imag[a] - q;
          real[a] += r;
          imag[a] += q;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < size; i++) {
        real[i] /= size;
        imag[i] /= size;
      }
    }
  }
}
