// AudioWorklet: zmiana wysokości dźwięku (pitch) bez zmiany tempa.
// Phase vocoder (algorytm S. M. Bernsee'ego), osobny stan na każdy kanał.
// Tempo zmienia sama przeglądarka (video.playbackRate + preservesPitch),
// więc obraz i dźwięk zostają zsynchronizowane.

const FRAME = 2048;      // rozmiar FFT
const OSAMP = 8;         // nakładanie się ramek
const STEP = FRAME / OSAMP;
const LATENCY = FRAME - STEP;
const HALF = FRAME / 2;
const TWO_PI = Math.PI * 2;

const WINDOW = new Float32Array(FRAME);
for (let k = 0; k < FRAME; k++) WINDOW[k] = 0.5 - 0.5 * Math.cos((TWO_PI * k) / FRAME);

// tablice do bit-reversal i twiddle factors dla FFT radix-2
const BITS = Math.log2(FRAME);
const REV = new Uint32Array(FRAME);
for (let i = 0; i < FRAME; i++) {
  let r = 0;
  for (let b = 0; b < BITS; b++) r |= ((i >> b) & 1) << (BITS - 1 - b);
  REV[i] = r;
}
const COS = new Float64Array(HALF);
const SIN = new Float64Array(HALF);
for (let i = 0; i < HALF; i++) { COS[i] = Math.cos((TWO_PI * i) / FRAME); SIN[i] = Math.sin((TWO_PI * i) / FRAME); }

// sign = -1: transformata w przód, +1: odwrotna (bez normalizacji)
function fft(re, im, sign) {
  for (let i = 0; i < FRAME; i++) {
    const j = REV[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let size = 2; size <= FRAME; size <<= 1) {
    const half = size >> 1;
    const step = FRAME / size;
    for (let start = 0; start < FRAME; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = COS[k * step];
        const wi = sign * SIN[k * step];
        const a = start + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
}

class ChannelShifter {
  constructor(sampleRate) {
    this.freqPerBin = sampleRate / FRAME;
    this.expct = (TWO_PI * STEP) / FRAME;
    this.inFifo = new Float32Array(FRAME);
    this.outFifo = new Float32Array(FRAME);
    this.accum = new Float64Array(FRAME * 2);
    this.lastPhase = new Float64Array(HALF + 1);
    this.sumPhase = new Float64Array(HALF + 1);
    this.anaMagn = new Float64Array(HALF + 1);
    this.anaFreq = new Float64Array(HALF + 1);
    this.synMagn = new Float64Array(HALF + 1);
    this.synFreq = new Float64Array(HALF + 1);
    this.re = new Float64Array(FRAME);
    this.im = new Float64Array(FRAME);
    this.rover = LATENCY;
  }

  reset() {
    this.inFifo.fill(0); this.outFifo.fill(0); this.accum.fill(0);
    this.lastPhase.fill(0); this.sumPhase.fill(0);
    this.rover = LATENCY;
  }

  process(input, output, ratio) {
    const n = input.length;
    for (let i = 0; i < n; i++) {
      this.inFifo[this.rover] = input[i];
      output[i] = this.outFifo[this.rover - LATENCY];
      this.rover++;
      if (this.rover >= FRAME) {
        this.rover = LATENCY;
        this.frame(ratio);
      }
    }
  }

  frame(ratio) {
    const { re, im, freqPerBin, expct } = this;
    for (let k = 0; k < FRAME; k++) { re[k] = this.inFifo[k] * WINDOW[k]; im[k] = 0; }
    fft(re, im, -1);

    // analiza: prawdziwa częstotliwość każdego binu
    for (let k = 0; k <= HALF; k++) {
      const real = re[k]; const imag = im[k];
      const magn = 2 * Math.sqrt(real * real + imag * imag);
      const phase = Math.atan2(imag, real);
      let tmp = phase - this.lastPhase[k];
      this.lastPhase[k] = phase;
      tmp -= k * expct;
      let qpd = Math.trunc(tmp / Math.PI);
      if (qpd >= 0) qpd += qpd & 1; else qpd -= qpd & 1;
      tmp -= Math.PI * qpd;
      tmp = (OSAMP * tmp) / TWO_PI;
      this.anaMagn[k] = magn;
      this.anaFreq[k] = k * freqPerBin + tmp * freqPerBin;
    }

    // przesunięcie widma
    this.synMagn.fill(0); this.synFreq.fill(0);
    for (let k = 0; k <= HALF; k++) {
      const idx = Math.floor(k * ratio);
      if (idx <= HALF) {
        this.synMagn[idx] += this.anaMagn[k];
        this.synFreq[idx] = this.anaFreq[k] * ratio;
      }
    }

    // synteza
    for (let k = 0; k <= HALF; k++) {
      const magn = this.synMagn[k];
      let tmp = this.synFreq[k];
      tmp -= k * freqPerBin;
      tmp /= freqPerBin;
      tmp = (TWO_PI * tmp) / OSAMP;
      tmp += k * expct;
      let ph = this.sumPhase[k] + tmp;
      ph -= TWO_PI * Math.floor(ph / TWO_PI); // trzymamy fazę w [0, 2π)
      this.sumPhase[k] = ph;
      re[k] = magn * Math.cos(ph);
      im[k] = magn * Math.sin(ph);
    }
    for (let k = HALF + 1; k < FRAME; k++) { re[k] = 0; im[k] = 0; }
    fft(re, im, 1);

    // 0.8 ≈ -2 dB: phase vocoder średnio lekko podbija głośność, wyrównujemy do bypassu
    const scale = (0.8 * 2) / (HALF * OSAMP);
    const acc = this.accum;
    for (let k = 0; k < FRAME; k++) acc[k] += scale * WINDOW[k] * re[k];
    for (let k = 0; k < STEP; k++) this.outFifo[k] = acc[k];
    acc.copyWithin(0, STEP, STEP + FRAME);
    this.inFifo.copyWithin(0, STEP, FRAME);
  }
}

class PitchShifterProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'pitch', defaultValue: 1, minValue: 0.25, maxValue: 4, automationRate: 'k-rate' }];
  }

  constructor() {
    super();
    this.shifters = [];
    this.active = false;
  }

  process(inputs, outputs, params) {
    const input = inputs[0];
    const output = outputs[0];
    const ratio = params.pitch[0];
    const bypass = Math.abs(ratio - 1) < 1e-4;

    if (!input || input.length === 0) {
      for (const ch of output) ch.fill(0);
      return true;
    }

    if (bypass) {
      if (this.active) { this.active = false; }
      for (let c = 0; c < output.length; c++) output[c].set(input[Math.min(c, input.length - 1)]);
      return true;
    }

    if (!this.active) {
      for (const s of this.shifters) s.reset();
      this.active = true;
    }
    for (let c = 0; c < output.length; c++) {
      if (!this.shifters[c]) this.shifters[c] = new ChannelShifter(sampleRate);
      this.shifters[c].process(input[Math.min(c, input.length - 1)], output[c], ratio);
    }
    return true;
  }
}

registerProcessor('pitch-shifter', PitchShifterProcessor);
