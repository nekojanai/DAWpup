/**
 * Gross Beat mapping envelopes.
 *
 * A mapping panel is 4 beats (1 bar) wide and 8 beats (2 bars) high. The time
 * envelope stores the playback offset in beats (0 = live input, 8 = two bars
 * back); the volume envelope stores gain 0..1. Presets mirror the Xfer/other DAW
 * Gross Beat slot lists.
 */
export interface GbPoint {
  x: number;
  y: number;
}

export interface GbEnvelope {
  points: GbPoint[];
  /** Hold/step interpolation (true) or linear interpolation (false). */
  hold: boolean;
}

export interface GbPreset {
  name: string;
  envelope: GbEnvelope;
}

export const GB_BAR_BEATS = 4;
export const GB_MAX_OFFSET_BEATS = 8;

const pt = (x: number, y: number): GbPoint => ({ x, y });
const hold = (points: GbPoint[]): GbEnvelope => ({ points, hold: true });
const linear = (points: GbPoint[]): GbEnvelope => ({ points, hold: false });
const EMPTY_TIME = linear([pt(0, 0), pt(4, 0)]);
const EMPTY_VOLUME = linear([pt(0, 1), pt(4, 1)]);

function repeatEnvelope(beats: number): GbEnvelope {
  const points: GbPoint[] = [];
  const count = Math.ceil(GB_BAR_BEATS / beats);
  for (let k = 0; k < count; k += 1) points.push(pt(k * beats, beats * (k + 1)));
  points.push(pt(GB_BAR_BEATS, GB_BAR_BEATS));
  return hold(points);
}

function rampEnvelope(y0: number, y1: number): GbEnvelope {
  return linear([pt(0, y0), pt(4, y1)]);
}

function oscillatingEnvelope(base: number, amplitude: number, cycles: number): GbEnvelope {
  const points: GbPoint[] = [];
  const steps = 32;
  for (let i = 0; i <= steps; i += 1) {
    const x = (i / steps) * 4;
    const y = base + Math.sin((i / steps) * Math.PI * 2 * cycles) * amplitude;
    points.push(pt(x, Math.max(0, Math.min(8, y))));
  }
  return linear(points);
}

function gateEnvelope(beats: number): GbEnvelope {
  const points: GbPoint[] = [];
  const period = beats * 2;
  for (let x = 0; x < 4; x += period) {
    points.push(pt(x, 1));
    points.push(pt(x + beats, 0));
  }
  points.push(pt(4, 1));
  return hold(points);
}

function sawEnvelope(period: number): GbEnvelope {
  const points: GbPoint[] = [];
  for (let x = 0; x < 4 - 1e-6; x += period) {
    const end = Math.min(4, x + period);
    points.push(pt(x, 1));
    points.push(pt(end - 0.0001, 0));
    if (end < 4) points.push(pt(end, 1));
  }
  if (points.length === 0) points.push(pt(0, 1), pt(4, 0));
  return linear(points);
}

function tremoloEnvelope(cycles: number): GbEnvelope {
  const points: GbPoint[] = [];
  const steps = 32;
  for (let i = 0; i <= steps; i += 1) {
    const x = (i / steps) * 4;
    points.push(pt(x, 0.5 + 0.5 * Math.sin((i / steps) * Math.PI * 2 * cycles)));
  }
  return linear(points);
}

function sidechainEnvelope(beats = 1): GbEnvelope {
  const points: GbPoint[] = [];
  for (let x = 0; x < 4 - 1e-6; x += beats) {
    const end = Math.min(4, x + beats);
    points.push(pt(x, 0), pt(x + beats * 0.25, 0.55), pt(x + beats * 0.65, 0.95), pt(end - 0.0001, 1));
  }
  points.push(pt(4, 0));
  return linear(points);
}

function tranceGate(pattern: number[]): GbEnvelope {
  const step = 4 / pattern.length;
  const points: GbPoint[] = [];
  for (let i = 0; i < pattern.length; i += 1) points.push(pt(i * step, pattern[i] ? 1 : 0));
  points.push(pt(4, 1));
  return hold(points);
}

const TIME_PRESET_SPECS: Array<[string, GbEnvelope]> = [
  ['Empty', EMPTY_TIME],
  ['2 Beat Rpt', repeatEnvelope(2)],
  ['1.5 Beat Rpt', repeatEnvelope(1.5)],
  ['1 Beat Rpt', repeatEnvelope(1)],
  ['3/4 Repeat', repeatEnvelope(0.75)],
  ['1/2 Repeat', repeatEnvelope(0.5)],
  ['1/3 Repeat', repeatEnvelope(1 / 3)],
  ['1/4 Repeat', repeatEnvelope(0.25)],
  ['1/6 Repeat', repeatEnvelope(1 / 6)],
  ['1/8 Repeat', repeatEnvelope(0.125)],
  ['1/12 Repeat', repeatEnvelope(1 / 12)],
  ['1/16 Repeat', repeatEnvelope(0.0625)],
  ['1.5 Bt Jnggle', repeatEnvelope(1.5)],
  ['1 Beat Jnggle', repeatEnvelope(1)],
  ['Slw Dwn Rpt', repeatEnvelope(1)],
  ['Spd Up Rpt', repeatEnvelope(0.5)],
  ['1/4 Pitch', rampEnvelope(0, 3)],
  ['Jumps', hold([pt(0, 0), pt(0.5, 1), pt(1, 1), pt(1.5, 0), pt(2, 0), pt(2.5, 2), pt(3, 2), pt(3.5, 0), pt(4, 0)])],
  ['Reverse', rampEnvelope(0, 8)],
  ['Backspin', rampEnvelope(0, 12)],
  ['BackspinStart', rampEnvelope(4, 0)],
  ['Vinyl Off', rampEnvelope(0, 4)],
  ['Vinyl On', rampEnvelope(4, 0)],
  ['Vinyl Push', linear([pt(0, 0), pt(2, 4), pt(4, 0)])],
  ['Vinyl Stop', rampEnvelope(0, 4)],
  ['Bar Scratch', oscillatingEnvelope(2, 2, 1)],
  ['Scratch', oscillatingEnvelope(2, 1.5, 2)],
  ['Trip Scratch', oscillatingEnvelope(2, 1.2, 3)],
  ['1/2 Speed', rampEnvelope(0, 2)],
  ['X2 Speed', rampEnvelope(4, 0)],
  ['1/2 Grains', repeatEnvelope(0.5)],
  ['Slow Triplet', rampEnvelope(0, 8 / 3)],
  ['Underwater', rampEnvelope(0, 2.5)],
  ['Digital', hold([pt(0, 1), pt(0.5, 0), pt(1, 1), pt(1.5, 2), pt(2, 0), pt(2.5, 3), pt(3, 1), pt(3.5, 4), pt(4, 0)])],
];

const VOLUME_PRESET_SPECS: Array<[string, GbEnvelope]> = [
  ['Empty', EMPTY_VOLUME],
  ['2 Beat Gate', gateEnvelope(2)],
  ['1 Beat Gate', gateEnvelope(1)],
  ['1/2 Bt Gate', gateEnvelope(0.5)],
  ['1/3 Bt Gate', gateEnvelope(1 / 3)],
  ['1/4 Bt Gate', gateEnvelope(0.25)],
  ['1/6 Bt Gate', gateEnvelope(1 / 6)],
  ['1/8 Bt Gate', gateEnvelope(0.125)],
  ['Trance Gt 1', tranceGate([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])],
  ['Trance Gt 2', tranceGate([1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])],
  ['Trance Gt 3', tranceGate([1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0])],
  ['Trance Gt 4', tranceGate([1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1])],
  ['Saw Gate 1/2', sawEnvelope(0.5)],
  ['1st Step', hold([pt(0, 1), pt(0.25, 0), pt(4, 0)])],
  ['1st Stp Fade', linear([pt(0, 1), pt(0.25, 0), pt(4, 0)])],
  ['1/4 Gate Out', linear([pt(0, 1), pt(0.25, 1), pt(0.5, 0), pt(4, 0)])],
  ['1/4 Gate In', linear([pt(0, 0), pt(0.25, 1), pt(4, 1)])],
  ['Spd Up Gate', sawEnvelope(0.25)],
  ['Slw Dn Gate', sawEnvelope(1)],
  ['Gate Fade', linear([pt(0, 1), pt(1, 1), pt(2, 0), pt(4, 0)])],
  ['Gate Beat', gateEnvelope(1)],
  ['Tremelo Slw', tremoloEnvelope(2)],
  ['Tremelo Fst', tremoloEnvelope(8)],
  ['Sidechain', sidechainEnvelope(1)],
  ['Drum Loop', tranceGate([1, 0, 0.7, 0, 0.3, 0, 0.9, 0, 1, 0, 0.5, 0, 0.2, 0, 0.8, 0])],
  ['Copter', tremoloEnvelope(16)],
  ['AM', tremoloEnvelope(4)],
  ['Fade In', linear([pt(0, 0), pt(4, 1)])],
  ['Fade Out', linear([pt(0, 1), pt(4, 0)])],
  ['Fade In Out', linear([pt(0, 0), pt(2, 1), pt(4, 0)])],
  ['Mute', linear([pt(0, 0), pt(4, 0)])],
];

export const GB_TIME_PRESETS: GbPreset[] = TIME_PRESET_SPECS.map(([name, envelope]) => ({ name, envelope }));
export const GB_VOLUME_PRESETS: GbPreset[] = VOLUME_PRESET_SPECS.map(([name, envelope]) => ({ name, envelope }));

export function gbPreset(list: GbPreset[], index: number): GbPreset {
  return list[Math.max(0, Math.min(list.length - 1, Math.round(index)))] ?? list[0]!;
}

/** Evaluate an envelope at beat position x (0..4). */
export function gbEval(env: GbEnvelope, x: number): number {
  const points = env.points;
  if (points.length === 0) return 0;
  if (x < points[0]!.x) return points[0]!.y;
  if (x >= points[points.length - 1]!.x) return points[points.length - 1]!.y;
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]!;
    const next = points[i]!;
    if (x < next.x) {
      if (env.hold) return prev.y;
      const span = next.x - prev.x;
      const t = span > 1e-9 ? (x - prev.x) / span : 0;
      return prev.y + (next.y - prev.y) * t;
    }
  }
  return points[points.length - 1]!.y;
}

/** Flatten an envelope into a numeric array for Fx.data persistence. */
export function gbEncode(env: GbEnvelope): number[] {
  const out: number[] = [env.hold ? 1 : 0];
  for (const point of env.points) {
    out.push(Math.round(point.x * 10000) / 10000, Math.round(point.y * 10000) / 10000);
  }
  return out;
}

export function gbDecode(data: number[] | undefined, fallback: GbEnvelope): GbEnvelope {
  if (!Array.isArray(data) || data.length < 3) return fallback;
  const points: GbPoint[] = [];
  for (let i = 1; i + 1 < data.length; i += 2) {
    const x = data[i]!;
    const y = data[i + 1]!;
    if (Number.isFinite(x) && Number.isFinite(y)) points.push({ x, y });
  }
  if (points.length === 0) return fallback;
  points.sort((a, b) => a.x - b.x);
  return { points, hold: data[0] === 1 };
}
