import type { Id } from './types';

// Small, dependency-free helpers shared by the model, the audio engine and the UI.

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function inverseLerp(a: number, b: number, value: number): number {
  if (a === b) return 0;
  return clamp((value - a) / (b - a), 0, 1);
}

/** Mono-log mapping helper used by knobs for frequency-style parameters. */
export function logMap(norm: number, min: number, max: number): number {
  return min * Math.pow(max / min, clamp(norm, 0, 1));
}

export function logUnmap(value: number, min: number, max: number): number {
  return clamp(Math.log(value / min) / Math.log(max / min), 0, 1);
}

export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

export function gainToDb(gain: number): number {
  if (gain <= 1e-6) return -Infinity;
  return 20 * Math.log10(gain);
}

export function midiToFreq(note: number): number {
  // A4 (MIDI 69) = 440 Hz
  return 440 * Math.pow(2, (note - 69) / 12);
}

export function freqToMidi(freq: number): number {
  return 69 + 12 * Math.log2(freq / 440);
}

export function ticksToSeconds(ticks: number, bpm: number): number {
  return (ticks / 96) * (60 / bpm);
}

export function secondsToTicks(seconds: number, bpm: number): number {
  return (seconds * bpm * 96) / 60;
}

export function quantize(value: number, step: number): number {
  if (step <= 0) return value;
  return Math.round(value / step) * step;
}

export function floorQuantize(value: number, step: number): number {
  if (step <= 0) return value;
  return Math.floor(value / step) * step;
}

/**
 * Fast recursive clone for plain project data (objects / arrays / primitives).
 * Falls back to structuredClone for exotic objects (TypedArray, Map, Set, Date).
 * Roughly 2-4x faster than structuredClone for large note-heavy projects.
 */
export function deepClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array(len);
    for (let i = 0; i < len; i += 1) out[i] = deepClone(value[i]);
    return out as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return structuredClone(value);
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key in src) {
    if (Object.prototype.hasOwnProperty.call(src, key)) out[key] = deepClone(src[key]);
  }
  return out as T;
}

export function uid(prefix: string, n: number): string {
  return `${prefix}${n}`;
}

export function allocId(project: { nextId: number }): Id {
  const id = project.nextId;
  project.nextId += 1;
  return id;
}

export function noteName(note: number): string {
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const octave = Math.floor(note / 12) - 1;
  return `${names[((note % 12) + 12) % 12]}${octave}`;
}

export function isBlackKey(note: number): boolean {
  const pc = ((note % 12) + 12) % 12;
  return pc === 1 || pc === 3 || pc === 6 || pc === 8 || pc === 10;
}

export function formatDb(gain: number): string {
  const db = gainToDb(gain);
  if (!Number.isFinite(db)) return '-inf dB';
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

export function formatPercent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function formatPan(pan: number): string {
  if (Math.abs(pan) < 0.005) return 'C';
  const pct = Math.round(Math.abs(pan) * 100);
  return pan < 0 ? `${pct}% L` : `${pct}% R`;
}

export function formatHz(hz: number): string {
  if (hz >= 1000) return `${(hz / 1000).toFixed(hz >= 10000 ? 1 : 2)} kHz`;
  return `${Math.round(hz)} Hz`;
}

export function formatSeconds(seconds: number): string {
  if (seconds >= 1) return `${seconds.toFixed(2)} s`;
  return `${Math.round(seconds * 1000)} ms`;
}

export function formatTime(seconds: number): string {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  const ms = Math.floor((s % 1) * 100);
  return `${m}:${String(sec).padStart(2, '0')}.${String(ms).padStart(2, '0')}`;
}

/** Clamp helper for ids that may have been removed from the project. */
export function idOrNull<T extends { id: number }>(items: T[], id: number | null): number | null {
  if (id === null) return null;
  return items.some((item) => item.id === id) ? id : null;
}
