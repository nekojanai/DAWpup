/**
 * Tiny state-variable filter (TPT / topology-preserving transform).
 * Used by the synth voices and by the drum generator. Stable at high resonance
 * and cheap: one g/k pair per block, a handful of multiplies per sample.
 */

export type SvfMode = 'lowpass' | 'highpass' | 'bandpass';

export class Svf {
  private a1 = 0;
  private a2 = 0;
  private a3 = 0;
  private k = 1;
  private ic1 = 0;
  private ic2 = 0;
  private g = 0;
  /** 0 = lowpass, 1 = highpass, 2 = bandpass (numeric for fast per-sample branching). */
  private modeCode = 0;

  constructor(private mode: SvfMode = 'lowpass') {
    this.modeCode = mode === 'bandpass' ? 2 : mode === 'highpass' ? 1 : 0;
  }

  /** cutoff in Hz, q in [0.5 .. ~20] */
  setParams(sampleRate: number, cutoff: number, q: number, mode: SvfMode = this.mode): void {
    this.mode = mode;
    this.modeCode = mode === 'bandpass' ? 2 : mode === 'highpass' ? 1 : 0;
    const nyquist = sampleRate * 0.49;
    const fc = Math.min(Math.max(cutoff, 20), nyquist);
    this.g = Math.tan((Math.PI * fc) / sampleRate);
    this.k = 1 / Math.max(0.5, q);
    this.a1 = 1 / (1 + this.g * (this.g + this.k));
    this.a2 = this.g * this.a1;
    this.a3 = this.g * this.a2;
  }

  process(x: number): number {
    const v3 = x - this.ic2;
    const v1 = this.a1 * this.ic1 + this.a2 * v3;
    const v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3;
    this.ic1 = 2 * v1 - this.ic1;
    this.ic2 = 2 * v2 - this.ic2;
    const code = this.modeCode;
    if (code === 0) return v2;
    if (code === 1) return x - this.k * v1 - v2;
    return v1;
  }

  reset(): void {
    this.ic1 = 0;
    this.ic2 = 0;
  }
}

/** polyBLEP correction for band-limited saw/square oscillators. */
export function polyBlep(t: number, dt: number): number {
  if (t < dt) {
    const x = t / dt;
    return x + x - x * x - 1;
  }
  if (t > 1 - dt) {
    const x = (t - 1) / dt;
    return x * x + x + x + 1;
  }
  return 0;
}

/**
 * Band-limited oscillator shape at `phase` (0..1) with per-sample increment
 * `dt`. Used by every synth model, so the waveform selector changes the sound
 * of the FM and supersaw engines too - not just the plain analog voice.
 */
export function shapeAt(shape: WaveShape, phase: number, dt: number): number {
  switch (shape) {
    case 'sine':
      return Math.sin(2 * Math.PI * phase);
    case 'triangle':
      return 1 - 4 * Math.abs(phase - 0.5);
    case 'square':
      return (
        (phase < 0.5 ? 0.6 : -0.6) +
        polyBlep(phase, dt) -
        polyBlep((phase + 0.5) % 1, dt)
      );
    case 'saw':
    default:
      return (2 * phase - 1) * 0.7 - polyBlep(phase, dt);
  }
}

export type WaveShape = 'sine' | 'triangle' | 'saw' | 'square';
