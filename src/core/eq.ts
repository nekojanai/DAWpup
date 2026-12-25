/**
 * RBJ biquad coefficient + magnitude-response helpers for the Parametric EQ.
 * Pure math: shared by the audio graph (for reference), the UI frequency-response
 * curve and unit tests.
 */

export interface BiquadCoefs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export type EqFilterKind = 'lowpass' | 'highpass' | 'lowshelf' | 'highshelf' | 'peaking';

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export function biquadCoefs(
  kind: EqFilterKind,
  sr: number,
  freq: number,
  gainDb: number,
  q: number,
): BiquadCoefs {
  const f = clamp(freq, 10, sr * 0.45);
  const w0 = (2 * Math.PI * f) / sr;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = sin / (2 * Math.max(0.05, q));
  const A = Math.pow(10, gainDb / 40);

  if (kind === 'lowpass') {
    const b0 = (1 - cos) / 2;
    const b1 = 1 - cos;
    const b2 = (1 - cos) / 2;
    const a0 = 1 + alpha;
    const a1 = -2 * cos;
    const a2 = 1 - alpha;
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }
  if (kind === 'highpass') {
    const b0 = (1 + cos) / 2;
    const b1 = -(1 + cos);
    const b2 = (1 + cos) / 2;
    const a0 = 1 + alpha;
    const a1 = -2 * cos;
    const a2 = 1 - alpha;
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }
  if (kind === 'peaking') {
    const a0 = 1 + alpha / A;
    return {
      b0: (1 + alpha * A) / a0,
      b1: (-2 * cos) / a0,
      b2: (1 - alpha * A) / a0,
      a1: (-2 * cos) / a0,
      a2: (1 - alpha / A) / a0,
    };
  }
  if (kind === 'lowshelf') {
    const sqrtA = Math.sqrt(A);
    const alphaS = (sin / 2) * Math.sqrt(2);
    const a0 = A + 1 + (A - 1) * cos + alphaS * 2 * sqrtA;
    const b0 = (A * (A + 1 - (A - 1) * cos + alphaS * 2 * sqrtA)) / a0;
    const b1 = (2 * A * (A - 1 - (A + 1) * cos)) / a0;
    const b2 = (A * (A + 1 - (A - 1) * cos - alphaS * 2 * sqrtA)) / a0;
    const a1 = (-2 * (A - 1 + (A + 1) * cos)) / a0;
    const a2 = (A + 1 + (A - 1) * cos - alphaS * 2 * sqrtA) / a0;
    return { b0, b1, b2, a1, a2 };
  }
  // highshelf
  const sqrtA = Math.sqrt(A);
  const alphaS = (sin / 2) * Math.sqrt(2);
  const a0 = A + 1 - (A - 1) * cos + alphaS * 2 * sqrtA;
  const b0 = (A * (A + 1 + (A - 1) * cos + alphaS * 2 * sqrtA)) / a0;
  const b1 = (-2 * A * (A - 1 + (A + 1) * cos)) / a0;
  const b2 = (A * (A + 1 + (A - 1) * cos - alphaS * 2 * sqrtA)) / a0;
  const a1 = (2 * (A - 1 - (A + 1) * cos)) / a0;
  const a2 = (A + 1 - (A - 1) * cos - alphaS * 2 * sqrtA) / a0;
  return { b0, b1, b2, a1, a2 };
}

/** Magnitude of a biquad at frequency `freq` in dB. */
export function biquadMagnitudeDb(c: BiquadCoefs, sr: number, freq: number): number {
  const w = (2 * Math.PI * freq) / sr;
  const cos1 = Math.cos(w);
  const sin1 = Math.sin(w);
  const cos2 = Math.cos(2 * w);
  const sin2 = Math.sin(2 * w);
  // H(e^{jw}) = (b0 + b1 e^{-jw} + b2 e^{-2jw}) / (1 + a1 e^{-jw} + a2 e^{-2jw})
  const nRe = c.b0 + c.b1 * cos1 + c.b2 * cos2;
  const nIm = -(c.b1 * sin1 + c.b2 * sin2);
  const dRe = 1 + c.a1 * cos1 + c.a2 * cos2;
  const dIm = -(c.a1 * sin1 + c.a2 * sin2);
  const num = Math.sqrt(nRe * nRe + nIm * nIm);
  const den = Math.sqrt(dRe * dRe + dIm * dIm);
  const mag = den > 1e-12 ? num / den : 1;
  return 20 * Math.log10(Math.max(1e-9, mag));
}

/** Band descriptor for the 7-band Parametric EQ 2-style layout. */
export interface EqBand {
  id: string;
  label: string;
  kind: EqFilterKind;
  /** Param keys in the FX params map. */
  gainKey?: string;
  freqKey: string;
  qKey?: string;
  color: string;
}

export const EQ_BANDS: EqBand[] = [
  { id: 'lowCut', label: 'Low cut', kind: 'highpass', freqKey: 'lowCut', color: '#e8b35c' },
  { id: 'low', label: 'Low shelf', kind: 'lowshelf', gainKey: 'low', freqKey: 'lowFreq', color: '#6fd18a' },
  { id: 'lowMid', label: 'Low-mid', kind: 'peaking', gainKey: 'lowMid', freqKey: 'lowMidFreq', qKey: 'lowMidQ', color: '#5fb3e6' },
  { id: 'mid', label: 'Mid', kind: 'peaking', gainKey: 'mid', freqKey: 'midFreq', qKey: 'midQ', color: '#9d7bff' },
  { id: 'highMid', label: 'High-mid', kind: 'peaking', gainKey: 'highMid', freqKey: 'highMidFreq', qKey: 'highMidQ', color: '#e86fd1' },
  { id: 'high', label: 'High shelf', kind: 'highshelf', gainKey: 'high', freqKey: 'highFreq', color: '#f07a6f' },
  { id: 'highCut', label: 'High cut', kind: 'lowpass', freqKey: 'highCut', color: '#e8b35c' },
];

/** Compute the combined EQ magnitude response (dB) at a set of frequencies. */
export function eqResponseDb(
  params: Record<string, number>,
  freqs: number[],
  sr = 48000,
): number[] {
  const coefs: BiquadCoefs[] = [];
  for (const band of EQ_BANDS) {
    const freq = params[band.freqKey];
    if (typeof freq !== 'number' || !Number.isFinite(freq)) continue;
    if (band.kind === 'highpass' && freq <= 21) continue;
    if (band.kind === 'lowpass' && freq >= 19999) continue;
    const gain = band.gainKey ? (params[band.gainKey] ?? 0) : 0;
    if (band.gainKey && Math.abs(gain) < 0.01) continue;
    const q = band.qKey ? (params[band.qKey] ?? 1) : 0.707;
    coefs.push(biquadCoefs(band.kind, sr, freq, gain, q));
  }
  return freqs.map((f) => {
    let sum = 0;
    for (const c of coefs) sum += biquadMagnitudeDb(c, sr, f);
    return sum;
  });
}
