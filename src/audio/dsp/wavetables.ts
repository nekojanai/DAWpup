/**
 * Procedurally generated wavetables for the wavetable synth model.
 *
 * Every table is a stack of single-cycle frames (WT_SIZE samples each). The
 * oscillator scans the stack with WT Pos, blending between neighbouring
 * frames; warp modes reshape the phase of the scanned frame (Serum-style).
 * Tables are generated at module load - no audio assets to ship.
 */

export const WT_SIZE = 2048;
const TWO_PI = 2 * Math.PI;

export interface Wavetable {
  id: string;
  name: string;
  frames: Float32Array[];
}

type WaveFn = (phase: number) => number;

function normalize(frame: Float32Array): Float32Array {
  let mean = 0;
  for (let i = 0; i < frame.length; i += 1) mean += frame[i]!;
  mean /= frame.length;
  let peak = 0;
  for (let i = 0; i < frame.length; i += 1) {
    frame[i] = frame[i]! - mean;
    const a = Math.abs(frame[i]!);
    if (a > peak) peak = a;
  }
  if (peak > 1e-9) {
    for (let i = 0; i < frame.length; i += 1) frame[i] = frame[i]! / peak;
  }
  return frame;
}

function makeTable(id: string, name: string, fns: WaveFn[]): Wavetable {
  const frames = fns.map((fn) => {
    const frame = new Float32Array(WT_SIZE);
    for (let i = 0; i < WT_SIZE; i += 1) frame[i] = fn(i / WT_SIZE);
    return normalize(frame);
  });
  return { id, name, frames };
}

/**
 * Additive sum of sine partials: amps[n-1] is the level of harmonic n.
 * Uses the Chebyshev recurrence sin(k*theta) = 2*cos(theta)*sin((k-1)*theta) - sin((k-2)*theta)
 * so each sample computes 1 sin + 1 cos instead of amps.length Math.sin calls.
 */
function harmonic(amps: number[]): WaveFn {
  const len = amps.length;
  return (phase: number) => {
    if (len === 0) return 0;
    const theta = TWO_PI * phase;
    const s1 = Math.sin(theta);
    let sum = amps[0]! * s1;
    if (len === 1) return sum;
    const twoCos = 2 * Math.cos(theta);
    let prev2 = 0;
    let prev1 = s1;
    for (let n = 1; n < len; n += 1) {
      const cur = twoCos * prev1 - prev2;
      prev2 = prev1;
      prev1 = cur;
      const a = amps[n]!;
      if (a !== 0) sum += a * cur;
    }
    return sum;
  };
}

/** Band-limited-ish pulse with the given duty cycle (DC removed by normalize). */
function pulse(duty: number): WaveFn {
  return (phase: number) => {
    const p = phase - Math.floor(phase);
    return p < duty ? 1 : -1;
  };
}

function saw(phase: number): number {
  const p = phase - Math.floor(phase);
  return 2 * p - 1;
}

function triangle(phase: number): number {
  const p = phase - Math.floor(phase);
  return 1 - 4 * Math.abs(p - 0.5);
}

/** Hard-sync saw: the cycle restarts at `ratio` times the base frequency. */
function syncSaw(ratio: number): WaveFn {
  return (phase: number) => {
    const p = (phase * ratio) % 1;
    return 2 * p - 1;
  };
}

/** Wavefolder: folds the signal back on itself `fold` times. */
function fold(amount: number): WaveFn {
  return (phase: number) => {
    const x = Math.sin(TWO_PI * phase) * amount;
    let y = x;
    for (let k = 0; k < 4; k += 1) {
      if (y > 1) y = 2 - y;
      else if (y < -1) y = -2 - y;
    }
    return y;
  };
}

/** Vowel-like additive spectrum: harmonics shaped by two formant peaks. */
function formant(f1: number, f2: number): WaveFn {
  const amps: number[] = [];
  for (let n = 1; n <= 32; n += 1) {
    const f = n; // harmonic index as a rough frequency proxy
    const g1 = Math.exp(-((f - f1) ** 2) / 12);
    const g2 = Math.exp(-((f - f2) ** 2) / 20) * 0.6;
    amps.push((g1 + g2 + 0.06) / n ** 0.7);
  }
  return harmonic(amps);
}

/** Stack of detuned saws summed inside one cycle (reese-style frame). */
function sawStack(spread: number): WaveFn {
  return (phase: number) => {
    let sum = 0;
    for (let k = 0; k < 5; k += 1) {
      const off = (k / 5) * spread;
      sum += saw(phase + off);
    }
    return sum / 5;
  };
}

export const WAVETABLES: Wavetable[] = [
  makeTable('basic', 'Basic Shapes', [
    (p) => Math.sin(TWO_PI * p),
    triangle,
    (p) => (saw(p) + triangle(p)) * 0.5,
    saw,
    (p) => (saw(p) + pulse(0.5)(p)) * 0.5,
    pulse(0.5),
    pulse(0.25),
    pulse(0.08),
  ]),
  makeTable('harmonic', 'Harmonic Sweep', [
    harmonic([1, 0.05, 0.02]),
    harmonic([1, 0.3, 0.1, 0.04]),
    harmonic([1, 0.5, 0.25, 0.12, 0.06]),
    harmonic([1, 0.7, 0.4, 0.25, 0.15, 0.1]),
    harmonic([1, 0.8, 0.55, 0.4, 0.3, 0.22, 0.16, 0.12]),
    harmonic([1, 0.9, 0.7, 0.55, 0.45, 0.36, 0.3, 0.25, 0.2, 0.16]),
    harmonic([1, 1, 0.85, 0.72, 0.6, 0.5, 0.42, 0.36, 0.3, 0.26, 0.22, 0.18]),
    harmonic(Array.from({ length: 16 }, (_, i) => 1 / (i + 1))),
  ]),
  makeTable('pwm', 'Pulse Width', [
    pulse(0.5),
    pulse(0.42),
    pulse(0.34),
    pulse(0.26),
    pulse(0.18),
    pulse(0.12),
    pulse(0.07),
    pulse(0.04),
  ]),
  makeTable('vocal', 'Vocal Formants', [
    formant(3, 9),
    formant(4, 10),
    formant(2.5, 8),
    formant(2, 7),
    formant(3.5, 11),
    formant(5, 12),
    formant(4, 9),
    formant(2.5, 6),
  ]),
  makeTable('sync', 'Hard Sync', [
    syncSaw(1),
    syncSaw(1.5),
    syncSaw(2),
    syncSaw(2.6),
    syncSaw(3.3),
    syncSaw(4.2),
    syncSaw(5.5),
    syncSaw(7),
  ]),
  makeTable('fold', 'Digital Fold', [
    fold(0.6),
    fold(1),
    fold(1.5),
    fold(2),
    fold(2.6),
    fold(3.2),
    fold(4),
    fold(5),
  ]),
  makeTable('bell', 'Metallic Bell', [
    harmonic([1, 0, 0.5, 0, 0, 0.35]),
    harmonic([1, 0, 0.6, 0, 0, 0.45, 0, 0.3]),
    harmonic([1, 0, 0.7, 0.2, 0, 0.5, 0, 0.35, 0, 0.25]),
    harmonic([1, 0.2, 0.8, 0.3, 0.1, 0.55, 0.15, 0.4, 0.1, 0.3]),
    harmonic([1, 0.4, 0.9, 0.45, 0.25, 0.6, 0.3, 0.45, 0.2, 0.35, 0.15, 0.3]),
    harmonic([1, 0.6, 1, 0.6, 0.4, 0.7, 0.45, 0.5, 0.35, 0.4, 0.3, 0.35, 0.25, 0.3]),
    harmonic([1, 0.75, 1, 0.75, 0.55, 0.8, 0.6, 0.6, 0.45, 0.5, 0.4, 0.4, 0.35, 0.35, 0.3, 0.3]),
    harmonic([1, 0.85, 1, 0.85, 0.7, 0.9, 0.7, 0.7, 0.55, 0.6, 0.5, 0.5, 0.45, 0.45, 0.4, 0.4]),
  ]),
  makeTable('organ', 'Drawbar Organ', [
    harmonic([1]),
    harmonic([1, 0, 0.6]),
    harmonic([1, 0.5, 0.6, 0.3]),
    harmonic([1, 0.6, 0.8, 0.4, 0, 0.3]),
    harmonic([1, 0.7, 0.9, 0.5, 0.2, 0.4, 0, 0.3]),
    harmonic([1, 0.8, 1, 0.6, 0.3, 0.5, 0.2, 0.4, 0, 0.3]),
    harmonic([1, 0.9, 1, 0.7, 0.4, 0.6, 0.3, 0.5, 0.2, 0.4, 0, 0.3]),
    harmonic([1, 1, 1, 0.8, 0.5, 0.7, 0.4, 0.6, 0.3, 0.5, 0.2, 0.4, 0.2, 0.3, 0, 0.3]),
  ]),
  makeTable('reese', 'Reese Stack', [
    saw,
    sawStack(0.02),
    sawStack(0.05),
    sawStack(0.1),
    sawStack(0.18),
    sawStack(0.28),
    sawStack(0.4),
    sawStack(0.55),
  ]),
];

export const WAVETABLE_NAMES = WAVETABLES.map((table) => table.name);
