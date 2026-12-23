const SAMPLE_RATE = 16000;
const N_FFT = 400;
const HOP = 160;
const FRAMES = 3000;
const BINS = N_FFT / 2 + 1;

function hzToMel(hz: number): number {
  return hz < 1000 ? (3 * hz) / 200 : 15 + (Math.log(hz / 1000) * 27) / Math.log(6.4);
}

function melToHz(mel: number): number {
  return mel < 15 ? (200 * mel) / 3 : 1000 * Math.exp((Math.log(6.4) / 27) * (mel - 15));
}

function slaneyFilters(melBins: number): Float64Array[] {
  const top = hzToMel(SAMPLE_RATE / 2);
  const edges = Array.from({ length: melBins + 2 }, (_, i) => melToHz((top * i) / (melBins + 1)));
  return Array.from({ length: melBins }, (_, m) => {
    const [low, mid, high] = [edges[m]!, edges[m + 1]!, edges[m + 2]!];
    return Float64Array.from({ length: BINS }, (_, k) => {
      const hz = (k * SAMPLE_RATE) / N_FFT;
      const weight = Math.min((hz - low) / (mid - low), (high - hz) / (high - mid));
      return (Math.max(0, weight) * 2) / (high - low);
    });
  });
}

/** Whisper's log-mel input for up to 30 s of 16 kHz mono audio, laid out as [melBins, 3000]. */
export function logMel(pcm: Float32Array, melBins: number): Float32Array {
  const half = N_FFT / 2;
  const padded = new Float64Array(FRAMES * HOP + N_FFT);
  padded.set(pcm.subarray(0, FRAMES * HOP), half);
  for (let i = 0; i < half; i++) padded[i] = padded[N_FFT - i]!;

  const window = Float64Array.from({ length: N_FFT }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT));
  const cos = Float64Array.from({ length: N_FFT }, (_, n) => Math.cos((2 * Math.PI * n) / N_FFT));
  const sin = Float64Array.from({ length: N_FFT }, (_, n) => Math.sin((2 * Math.PI * n) / N_FFT));
  const filters = slaneyFilters(melBins);
  const out = new Float32Array(melBins * FRAMES);
  const power = new Float64Array(BINS);
  const frame = new Float64Array(N_FFT);
  let peak = -Infinity;

  for (let t = 0; t < FRAMES; t++) {
    let silent = true;
    for (let n = 0; n < N_FFT; n++) {
      frame[n] = padded[t * HOP + n]! * window[n]!;
      if (frame[n] !== 0) silent = false;
    }
    power.fill(0);
    for (let k = 0; k < BINS && !silent; k++) {
      let re = 0;
      let im = 0;
      for (let n = 0; n < N_FFT; n++) {
        const angle = (k * n) % N_FFT;
        re += frame[n]! * cos[angle]!;
        im -= frame[n]! * sin[angle]!;
      }
      power[k] = re * re + im * im;
    }
    for (let m = 0; m < melBins; m++) {
      const filter = filters[m]!;
      let energy = 0;
      for (let k = 0; k < BINS; k++) energy += filter[k]! * power[k]!;
      const value = Math.log10(Math.max(energy, 1e-10));
      out[m * FRAMES + t] = value;
      peak = Math.max(peak, value);
    }
  }
  return out.map((value) => (Math.max(value, peak - 8) + 4) / 4);
}
