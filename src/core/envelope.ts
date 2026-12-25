// Shared amp-envelope model for synths and samplers.
//
// Attack, hold, decay, sustain, release, with the same curve maths used by
// the AudioWorklet synth, the sampler's AudioParam automation and the envelope
// visualiser. Keeping one implementation means the knobs, the drawing and the
// audio cannot drift apart.

export interface AHDSR {
  /** Seconds to rise from 0 to full level. */
  attack: number;
  /** Seconds to stay at full level before decaying. */
  hold: number;
  /** Seconds for the exponential decay towards sustain. */
  decay: number;
  /** Sustain level, 0..1. */
  sustain: number;
  /** Seconds for the release tail after note-off. */
  release: number;
}

export const DEFAULT_AHDSR: AHDSR = {
  attack: 0.005,
  hold: 0,
  decay: 0.18,
  sustain: 0.6,
  release: 0.18,
};

/** Decay/release curves share this time constant (matches the synth voice). */
export const ENVELOPE_CURVE = 0.35;

export function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

export function normalizeAHDSR(input: Partial<AHDSR> | undefined, fallback: AHDSR = DEFAULT_AHDSR): AHDSR {
  const source = input ?? {};
  const num = (value: unknown, fallbackValue: number, min: number, max: number): number => {
    const parsed = typeof value === 'number' && Number.isFinite(value) ? value : fallbackValue;
    return Math.min(max, Math.max(min, parsed));
  };
  return {
    attack: num(source.attack, fallback.attack, 0.0005, 10),
    hold: num(source.hold, fallback.hold, 0, 10),
    decay: num(source.decay, fallback.decay, 0.001, 10),
    sustain: num(source.sustain, fallback.sustain, 0, 1),
    release: num(source.release, fallback.release, 0.001, 20),
  };
}

/** Envelope level ignoring note-off. */
export function heldEnvelopeAt(elapsed: number, env: AHDSR): number {
  const attack = Math.max(0.0005, env.attack);
  const hold = Math.max(0, env.hold);
  const decay = Math.max(0.001, env.decay);
  const sustain = clamp01(env.sustain);
  const holdEnd = attack + hold;
  if (elapsed <= 0) return 0;
  if (elapsed < attack) return elapsed / attack;
  if (elapsed < holdEnd) return 1;
  if (sustain >= 0.9999) return 1;
  const d = elapsed - holdEnd;
  const k = Math.exp(-d / (decay * ENVELOPE_CURVE));
  const value = sustain + (1 - sustain) * k;
  // Land exactly on sustain once the exponential is inaudibly close.
  return Math.abs(value - sustain) < 0.0005 ? sustain : value;
}

/**
 * Envelope level at `elapsed` seconds since note-on, released at `gate` seconds.
 * `gate` is the held duration; release decays from the level reached at gate.
 */
export function envelopeAt(elapsed: number, gate: number, env: AHDSR): number {
  if (elapsed <= 0) return 0;
  const releaseStart = Math.max(0, gate);
  if (elapsed <= releaseStart) return heldEnvelopeAt(elapsed, env);
  const level = heldEnvelopeAt(releaseStart, env);
  const release = Math.max(0.001, env.release);
  return level * Math.exp(-(elapsed - releaseStart) / (release * ENVELOPE_CURVE));
}

/** Time in seconds until the release tail is inaudible (< -80 dB of the peak). */
export function releaseTail(env: AHDSR): number {
  return Math.max(0.005, env.release * ENVELOPE_CURVE * Math.log(1 / 0.0001));
}

/** Sample positions for drawing an AHDSR curve over `width` points. */
export function envelopePath(env: AHDSR, gate: number, points: number): number[] {
  const total = gate + releaseTail(env);
  const out: number[] = [];
  for (let i = 0; i < points; i += 1) {
    const t = (i / Math.max(1, points - 1)) * total;
    out.push(envelopeAt(t, gate, env));
  }
  return out;
}

/** Time-axis ladder for the envelope visualiser, in seconds. */
export const ENVELOPE_WINDOWS = [0.25, 0.5, 1, 2, 4, 8, 16] as const;

/**
 * Fixed time window for the envelope preview.
 *
 * The window is quantised to a ladder so the x-axis is real time: turning a
 * knob lengthens its own segment instead of rescaling the whole picture. (The
 * old preview derived its span from the parameters themselves, which made hold
 * look like it did nothing and made every knob appear to move the whole curve.)
 */
export function envelopeWindow(env: AHDSR): number {
  const span = env.attack + env.hold + env.decay + releaseTail(env) + 0.05;
  for (const window of ENVELOPE_WINDOWS) {
    if (span <= window) return window;
  }
  return ENVELOPE_WINDOWS[ENVELOPE_WINDOWS.length - 1]!;
}

export interface EnvelopeSegments {
  /** Seconds from note-on to the end of the attack ramp. */
  attackEnd: number;
  /** End of the hold plateau. */
  holdEnd: number;
  /** End of the decay ramp. */
  decayEnd: number;
  /** Note-off / release start, in seconds. */
  gate: number;
  /** Total drawn span in seconds. */
  window: number;
}

/** Segment boundaries for labelling and tick marks, in seconds. */
export function envelopeSegments(env: AHDSR, gate: number): EnvelopeSegments {
  const attack = Math.max(0.0005, env.attack);
  const hold = Math.max(0, env.hold);
  const decay = Math.max(0.001, env.decay);
  return {
    attackEnd: attack,
    holdEnd: attack + hold,
    decayEnd: attack + hold + decay,
    gate,
    window: Math.max(gate + releaseTail(env), envelopeWindow(env)),
  };
}

/** Envelope level sampled across a fixed window, for the visualiser. */
export function envelopePathOverWindow(env: AHDSR, gate: number, window: number, points: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < points; i += 1) {
    const t = (i / Math.max(1, points - 1)) * window;
    out.push(envelopeAt(t, gate, env));
  }
  return out;
}
