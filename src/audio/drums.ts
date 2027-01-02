/**
 * Deterministic drum/percussion sample synthesis.
 *
 * The app ships no binary assets: every built-in sound is generated from a
 * seeded algorithm, which keeps the bundle tiny, makes the repo self-contained
 * and makes the output testable in Node.
 */

type F32 = Float32Array<ArrayBuffer>;

export type BuiltinSampleId =
  | 'kick'
  | 'kick808'
  | 'snare'
  | 'snare808'
  | 'clap'
  | 'hatClosed'
  | 'hatOpen'
  | 'shaker'
  | 'rim'
  | 'tom'
  | 'conga'
  | 'cowbell'
  | 'ride'
  | 'zap'
  | 'sweep'
  | 'kick909'
  | 'snare909'
  | 'clap909'
  | 'hat909Closed'
  | 'hat909Open'
  | 'rim909'
  | 'tom909'
  | 'crash909'
  | 'kick707'
  | 'snare707'
  | 'hat707'
  | 'clap707'
  | 'rim707'
  | 'tom707'
  | 'kick606'
  | 'snare606'
  | 'hat606'
  | 'tom606'
  | 'kickLinn'
  | 'snareLinn'
  | 'hatLinn'
  | 'tomLinn'
  | 'rideLinn'
  | 'kickCR78'
  | 'snareCR78'
  | 'hatCR78'
  | 'rimCR78'
  | 'congaCR78'
  | 'tambourineCR78'
  | 'amenBreak'
  | 'thinkBreak';

/** Deterministic PRNG (mulberry32). */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One-pole low-pass, in place. */
function lowpass(buf: Float32Array, sampleRate: number, hz: number): void {
  const a = Math.exp((-2 * Math.PI * hz) / sampleRate);
  let y = 0;
  for (let i = 0; i < buf.length; i += 1) {
    y = (1 - a) * buf[i]! + a * y;
    buf[i] = y;
  }
}

/** One-pole high-pass, in place (complement of the low-pass state). */
function highpass(buf: Float32Array, sampleRate: number, hz: number): void {
  const a = Math.exp((-2 * Math.PI * hz) / sampleRate);
  let y = 0;
  for (let i = 0; i < buf.length; i += 1) {
    y = (1 - a) * buf[i]! + a * y;
    buf[i] = buf[i]! - y;
  }
}

/** Stereo-free normalisation to a peak of 0.92. */
function normalize(buf: F32): F32 {
  let peak = 0;
  for (let i = 0; i < buf.length; i += 1) peak = Math.max(peak, Math.abs(buf[i]!));
  if (peak > 0) {
    const g = 0.92 / peak;
    for (let i = 0; i < buf.length; i += 1) buf[i] = buf[i]! * g;
  }
  return buf;
}

function env(t: number, attack: number, decay: number): number {
  if (t < attack) return attack > 0 ? t / attack : 1;
  return Math.exp(-(t - attack) / Math.max(1e-4, decay));
}

function noiseBuffer(length: number, seed: number, gain = 1): F32 {
  const rng = makeRng(seed);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (rng() * 2 - 1) * gain;
  return out as F32;
}

function sineSweep(
  sr: number,
  dur: number,
  startHz: number,
  endHz: number,
  decay: number,
  click = 0,
): F32 {
  const n = Math.round(dur * sr);
  const out = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i += 1) {
    const t = i / sr;
    const f = endHz + (startHz - endHz) * Math.exp(-t / 0.06);
    phase += (2 * Math.PI * f) / sr;
    const a = Math.exp(-t / decay);
    const c = click > 0 && t < 0.004 ? click * Math.exp(-t / 0.0015) : 0;
    out[i] = Math.sin(phase) * a + c;
  }
  return out;
}

type Recipe = (sr: number) => F32;

/** Inharmonic metallic cluster used by hats/crashes (square-ish 808/909 flavour). */
function metallic(sr: number, dur: number, base: number, ratios: number[], decay: number, noiseMix: number, seed: number): F32 {
  const n = Math.round(dur * sr);
  const noise = noiseBuffer(n, seed);
  highpass(noise, sr, 6000);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / sr;
    let metal = 0;
    for (let p = 0; p < ratios.length; p += 1) {
      metal += Math.sin(2 * Math.PI * base * ratios[p]! * t) * (0.5 / (p + 1));
    }
    out[i] = (metal * (1 - noiseMix) + noise[i]! * noiseMix) * Math.exp(-t / decay);
  }
  return normalize(out);
}

/** Multi-burst handclap. */
function clapBursts(sr: number, seed: number, burstDecay = 0.012, tail = 0.14): F32 {
  const bursts = [0, 0.012, 0.024, 0.036];
  const n = Math.round((tail * 3) * sr);
  const noise = noiseBuffer(n, seed);
  lowpass(noise, sr, 5000);
  highpass(noise, sr, 900);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / sr;
    let envelope = 0;
    for (let b = 0; b < bursts.length; b += 1) {
      const start = bursts[b]!;
      if (t >= start) envelope += Math.exp(-(t - start) / burstDecay) * (b === bursts.length - 1 ? 1 : 0.85);
    }
    out[i] = noise[i]! * Math.min(1.5, envelope + Math.exp(-t / tail) * 0.22);
  }
  return normalize(out);
}

/** A two-bar breakbeat assembled from the machine one-shots. */
function renderBreak(sr: number, bpm: number, style: 'amen' | 'think'): F32 {
  const stepSeconds = 60 / bpm / 4;
  const steps = 32;
  const n = Math.round(steps * stepSeconds * sr);
  const out = new Float32Array(n);
  const patterns =
    style === 'amen'
      ? {
          kick: [0, 10, 16, 22, 27],
          snare: [4, 12, 20, 28],
          ghost: [7, 15, 23, 31],
          open: [14, 30],
        }
      : {
          kick: [0, 7, 16, 23],
          snare: [4, 12, 20, 28],
          ghost: [6, 14, 22, 30],
          open: [18],
        };
  const mix = (sample: F32, step: number, gain: number): void => {
    const offset = Math.round(step * stepSeconds * sr);
    for (let i = 0; i < sample.length && offset + i < n; i += 1) out[offset + i] = out[offset + i]! + sample[i]! * gain;
  };
  const kick = DRUM_RECIPES[style === 'amen' ? 'kick909' : 'kickLinn'](sr);
  const snare = DRUM_RECIPES[style === 'amen' ? 'snare909' : 'snareLinn'](sr);
  const hat = DRUM_RECIPES.hat909Closed(sr);
  const open = DRUM_RECIPES.hat909Open(sr);
  for (const step of patterns.kick) mix(kick, step, step === 0 ? 0.95 : 0.8);
  for (const step of patterns.snare) mix(snare, step, 0.9);
  for (const step of patterns.ghost) mix(snare, step, 0.32);
  for (let step = 0; step < steps; step += 2) mix(hat, step, 0.3);
  for (const step of patterns.open) mix(open, step, 0.32);
  for (const step of patterns.kick) mix(kick, step + 0.5, 0.2);
  return normalize(out as F32);
}

export const DRUM_RECIPES: Record<BuiltinSampleId, Recipe> = {
  kick: (sr) => normalize(sineSweep(sr, 0.7, 135, 44, 0.19, 0.5)),

  snare: (sr) => {
    const n = Math.round(0.34 * sr);
    const out = new Float32Array(n);
    const noise = noiseBuffer(n, 0x5eed);
    lowpass(noise, sr, 8200);
    highpass(noise, sr, 1100);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      const tone = Math.sin(2 * Math.PI * 185 * t) * Math.exp(-t / 0.055) * 0.55;
      const noiseAmp = env(t, 0.001, 0.085) * 0.8;
      out[i] = tone + noise[i]! * noiseAmp;
    }
    return normalize(out);
  },

  clap: (sr) => {
    const n = Math.round(0.42 * sr);
    const out = new Float32Array(n);
    const noise = noiseBuffer(n, 0xc1a9);
    lowpass(noise, sr, 4200);
    highpass(noise, sr, 900);
    const bursts = [0, 0.011, 0.022, 0.033];
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      let a = 0;
      for (const b of bursts) {
        if (t >= b) a += Math.exp(-(t - b) / 0.012) * (b === 0.033 ? 1 : 0.8);
      }
      const tail = Math.exp(-t / 0.12) * 0.25;
      out[i] = noise[i]! * Math.min(1.4, a + tail);
    }
    return normalize(out);
  },

  hatClosed: (sr) => {
    const n = Math.round(0.09 * sr);
    const out = noiseBuffer(n, 0x4a7c);
    highpass(out, sr, 7200);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      out[i] = out[i]! * Math.exp(-t / 0.022);
    }
    return normalize(out);
  },

  hatOpen: (sr) => {
    const n = Math.round(0.52 * sr);
    const out = noiseBuffer(n, 0x4a7d);
    highpass(out, sr, 6300);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      out[i] = out[i]! * Math.exp(-t / 0.18);
    }
    return normalize(out);
  },

  rim: (sr) => {
    const n = Math.round(0.07 * sr);
    const out = new Float32Array(n);
    const noise = noiseBuffer(n, 0x21b0);
    highpass(noise, sr, 2500);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      out[i] = (Math.sin(2 * Math.PI * 420 * t) * 0.5 + noise[i]! * 0.6) * Math.exp(-t / 0.016);
    }
    return normalize(out);
  },

  tom: (sr) => normalize(sineSweep(sr, 0.5, 210, 92, 0.16)),

  cowbell: (sr) => {
    const n = Math.round(0.3 * sr);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      const a = Math.sin(2 * Math.PI * 540 * t);
      const b = Math.sin(2 * Math.PI * 803 * t);
      out[i] = (a * 0.5 + b * 0.5) * Math.exp(-t / 0.075);
    }
    highpass(out, sr, 380);
    return normalize(out);
  },

  sweep: (sr) => {
    const n = Math.round(1.4 * sr);
    const out = noiseBuffer(n, 0x77aa);
    let lp = 0;
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      const cutoff = 300 + 9000 * Math.min(1, t / 1.2);
      const a = Math.exp((-2 * Math.PI * cutoff) / sr);
      lp = (1 - a) * out[i]! + a * lp;
      out[i] = lp * Math.min(1, t / 0.5) * Math.exp(-Math.max(0, t - 0.9) / 0.25);
    }
    return normalize(out);
  },

  kick808: (sr) => normalize(sineSweep(sr, 1.2, 110, 38, 0.42, 0.35)),

  snare808: (sr) => {
    const n = Math.round(0.5 * sr);
    const out = new Float32Array(n);
    const noise = noiseBuffer(n, 0x5e11);
    highpass(noise, sr, 900);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      const body = Math.sin(2 * Math.PI * 185 * t) * Math.exp(-t / 0.09) * 0.5;
      out[i] = body + noise[i]! * Math.exp(-t / 0.24) * 0.8;
    }
    return normalize(out);
  },

  shaker: (sr) => {
    const n = Math.round(0.16 * sr);
    const out = noiseBuffer(n, 0x3ac2);
    highpass(out, sr, 5200);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      const attack = Math.min(1, t / 0.012);
      out[i] = out[i]! * attack * Math.exp(-t / 0.045);
    }
    return normalize(out);
  },

  conga: (sr) => {
    const n = Math.round(0.42 * sr);
    const out = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      const f = 190 + 150 * Math.exp(-t / 0.045);
      phase += (2 * Math.PI * f) / sr;
      out[i] = Math.sin(phase) * Math.exp(-t / 0.13);
    }
    return normalize(out);
  },

  ride: (sr) => {
    const n = Math.round(1.1 * sr);
    const out = new Float32Array(n);
    const noise = noiseBuffer(n, 0x6d20);
    highpass(noise, sr, 4200);
    const partials = [1.0, 2.76, 5.4, 8.9].map((ratio) => 520 * ratio);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      let metal = 0;
      for (let p = 0; p < partials.length; p += 1) {
        metal += Math.sin(2 * Math.PI * partials[p]! * t) * (0.3 / (p + 1));
      }
      out[i] = (metal * 0.5 + noise[i]! * 0.5) * Math.exp(-t / 0.28);
    }
    return normalize(out);
  },

  zap: (sr) => normalize(sineSweep(sr, 0.22, 3200, 120, 0.05, 0.2)),

  kick909: (sr) => normalize(sineSweep(sr, 0.55, 220, 50, 0.12, 0.7)),

  snare909: (sr) => {
    const n = Math.round(0.3 * sr);
    const noise = noiseBuffer(n, 0x9095);
    highpass(noise, sr, 1200);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      const body =
        Math.sin(2 * Math.PI * 180 * t) * Math.exp(-t / 0.075) * 0.45 +
        Math.sin(2 * Math.PI * 330 * t) * Math.exp(-t / 0.05) * 0.2;
      out[i] = body + noise[i]! * env(t, 0.001, 0.11) * 0.9;
    }
    return normalize(out as F32);
  },

  clap909: (sr) => clapBursts(sr, 0x909c, 0.011, 0.16),

  hat909Closed: (sr) => metallic(sr, 0.09, 340, [1, 2.76, 5.4, 8.9], 0.024, 0.32, 0x909a),

  hat909Open: (sr) => metallic(sr, 0.55, 340, [1, 2.76, 5.4, 8.9], 0.2, 0.32, 0x909b),

  rim909: (sr) => {
    const n = Math.round(0.065 * sr);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      out[i] =
        (Math.sin(2 * Math.PI * 1700 * t) * 0.55 + Math.sin(2 * Math.PI * 2400 * t) * 0.35) * Math.exp(-t / 0.012);
    }
    return normalize(out as F32);
  },

  tom909: (sr) => normalize(sineSweep(sr, 0.45, 260, 110, 0.16, 0.15)),

  crash909: (sr) =>
    metallic(sr, 1.8, 300, [1, 1.41, 2.76, 5.4, 8.9, 12.7], 0.75, 0.68, 0x909d),

  kick707: (sr) => normalize(sineSweep(sr, 0.45, 180, 52, 0.1, 0.55)),

  snare707: (sr) => {
    const n = Math.round(0.26 * sr);
    const noise = noiseBuffer(n, 0x7075);
    highpass(noise, sr, 1400);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      out[i] = Math.sin(2 * Math.PI * 200 * t) * Math.exp(-t / 0.055) * 0.35 + noise[i]! * Math.exp(-t / 0.09) * 0.9;
    }
    return normalize(out as F32);
  },

  hat707: (sr) => metallic(sr, 0.07, 520, [1, 2.76, 5.4], 0.018, 0.55, 0x707a),

  clap707: (sr) => clapBursts(sr, 0x707c, 0.011, 0.14),

  rim707: (sr) => DRUM_RECIPES.rim909(sr),

  tom707: (sr) => normalize(sineSweep(sr, 0.4, 220, 95, 0.14, 0.1)),

  kick606: (sr) => normalize(sineSweep(sr, 0.35, 165, 55, 0.075, 0.65)),

  snare606: (sr) => {
    const n = Math.round(0.2 * sr);
    const noise = noiseBuffer(n, 0x6065);
    highpass(noise, sr, 1800);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      out[i] = Math.sin(2 * Math.PI * 240 * t) * Math.exp(-t / 0.04) * 0.3 + noise[i]! * Math.exp(-t / 0.07) * 0.9;
    }
    return normalize(out as F32);
  },

  hat606: (sr) => metallic(sr, 0.06, 620, [1, 2.76, 5.4], 0.016, 0.6, 0x606a),

  tom606: (sr) => normalize(sineSweep(sr, 0.3, 230, 105, 0.1, 0.12)),

  kickLinn: (sr) => normalize(sineSweep(sr, 0.5, 150, 48, 0.13, 0.4)),

  snareLinn: (sr) => {
    const n = Math.round(0.36 * sr);
    const noise = noiseBuffer(n, 0x11a5);
    highpass(noise, sr, 900);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      const gate = Math.min(1, t / 0.002) * Math.exp(-t / 0.16);
      out[i] = Math.sin(2 * Math.PI * 220 * t) * Math.exp(-t / 0.07) * 0.4 + noise[i]! * gate * 0.85;
    }
    return normalize(out as F32);
  },

  hatLinn: (sr) => metallic(sr, 0.08, 480, [1, 2.76, 5.4, 8.9], 0.022, 0.45, 0x11aa),

  tomLinn: (sr) => normalize(sineSweep(sr, 0.4, 200, 85, 0.15, 0.08)),

  rideLinn: (sr) => DRUM_RECIPES.ride(sr),

  kickCR78: (sr) => normalize(sineSweep(sr, 0.4, 150, 52, 0.11, 0.3)),

  snareCR78: (sr) => DRUM_RECIPES.snare707(sr),

  hatCR78: (sr) => metallic(sr, 0.06, 560, [1, 2.76, 5.4], 0.017, 0.5, 0x78ab),

  rimCR78: (sr) => DRUM_RECIPES.rim909(sr),

  congaCR78: (sr) => normalize(sineSweep(sr, 0.4, 250, 180, 0.16, 0.1)),

  tambourineCR78: (sr) => metallic(sr, 0.32, 900, [1, 2.76, 5.4], 0.12, 0.8, 0x78aa),

  amenBreak: (sr) => renderBreak(sr, 170, 'amen'),

  thinkBreak: (sr) => renderBreak(sr, 170, 'think'),
};

export function renderDrumSample(id: BuiltinSampleId, sampleRate: number): F32 {
  return DRUM_RECIPES[id](sampleRate);
}
