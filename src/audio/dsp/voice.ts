import { polyBlep, Svf } from './svf';
import { WAVETABLES, WT_SIZE } from './wavetables';

export type Waveform = 'sine' | 'triangle' | 'saw' | 'square' | 'noise';
export type SynthModel = 'analog' | 'fm' | 'supersaw' | 'wavetable' | 'acid' | 'pluck';

export interface VoiceParams {
  model: SynthModel;
  wave: Waveform;
  fmRatio: number;
  fmDepth: number;
  detuneCents: number;
  cutoff: number;
  resonance: number;
  envAmount: number;
  attack: number;
  /** Seconds to stay at full level before decay. */
  hold: number;
  decay: number;
  sustain: number;
  release: number;
  gain: number;
  sampleRate: number;
  /** Wavetable model: table index (see WAVETABLES). */
  wtTable: number;
  /** Wavetable scan position, 0..1. */
  wtPos: number;
  /** Sweep the wavetable position on trigger, starting at wtPos and looping. */
  wtSweep: boolean;
  /** Sweep speed in table scans per second (only used when wtSweep is on). */
  wtSweepRate: number;
  /** Warp mode: 0 bend, 1 PWM, 2 sync, 3 mirror. */
  wtWarpMode: number;
  /** Warp depth, 0..1. */
  wtWarp: number;
  /** Sub oscillator level (sine one octave down), 0..1. */
  wtSub: number;
  /** Noise oscillator level, 0..1. */
  wtNoise: number;
  /** Unison voices per side, 1..3. */
  wtUnison: number;
}

export const DEFAULT_VOICE_PARAMS: VoiceParams = {
  model: 'analog',
  wave: 'saw',
  fmRatio: 2,
  fmDepth: 2.5,
  detuneCents: 8,
  cutoff: 4200,
  resonance: 0.2,
  envAmount: 0.4,
  attack: 0.005,
  hold: 0,
  decay: 0.2,
  sustain: 0.6,
  release: 0.2,
  gain: 0.7,
  sampleRate: 48000,
  wtTable: 0,
  wtPos: 0.35,
  wtSweep: false,
  wtSweepRate: 0.5,
  wtWarpMode: 0,
  wtWarp: 0,
  wtSub: 0,
  wtNoise: 0,
  wtUnison: 2,
};

const WT_MASK = WT_SIZE - 1;

/** Bilinear lookup into two pre-selected wavetable frames; phase must be in [0, 1). */
function wtSampleFrames(a: Float32Array, b: Float32Array, ffrac: number, phase: number): number {
  const x = phase * WT_SIZE;
  const j0 = x | 0;
  const j1 = (j0 + 1) & WT_MASK;
  const frac = x - j0;
  const a0 = a[j0]! + (a[j1]! - a[j0]!) * frac;
  if (ffrac === 0) return a0;
  const b0 = b[j0]! + (b[j1]! - b[j0]!) * frac;
  return a0 + (b0 - a0) * ffrac;
}

/** Serum-style warp: reshapes the phase of the scanned frame. */
export function wtWarpPhase(p: number, mode: number, amount: number): number {
  if (amount <= 0) return p;
  if (mode === 1) {
    // PWM: push the whole cycle sideways.
    let q = p + amount * 0.5;
    if (q >= 1) q -= 1;
    return q;
  }
  if (mode === 2) {
    // Hard sync: the cycle restarts faster than the note.
    const q = p * (1 + amount * 7);
    return q - Math.floor(q);
  }
  if (mode === 3) {
    // Mirror: fold the first half over the second half.
    const m = p < 0.5 ? p * 2 : (1 - p) * 2;
    return p + (m - p) * amount;
  }
  // Bend: pinch the cycle toward the centre.
  let q = p - (amount * Math.sin(2 * Math.PI * p)) / (2 * Math.PI);
  if (q < 0) q += 1;
  else if (q >= 1) q -= 1;
  return q;
}

type Stage = 'idle' | 'attack' | 'hold' | 'decay' | 'sustain' | 'release';
const STAGE_NAMES: Stage[] = ['idle', 'attack', 'hold', 'decay', 'sustain', 'release'];
const STAGE_IDLE = 0;
const STAGE_ATTACK = 1;
const STAGE_HOLD = 2;
const STAGE_DECAY = 3;
const STAGE_SUSTAIN = 4;
const STAGE_RELEASE = 5;

let noiseState = 0x1234567;

/** Reset the shared noise generator (used by parity tests). */
export function resetVoiceNoise(seed = 0x1234567): void {
  noiseState = seed;
}

function nextNoise(): number {
  noiseState ^= noiseState << 13;
  noiseState ^= noiseState >>> 17;
  noiseState ^= noiseState << 5;
  return ((noiseState >>> 0) / 4294967296) * 2 - 1;
}

const MIDI_FREQ = new Float64Array(128);
for (let n = 0; n < 128; n += 1) {
  MIDI_FREQ[n] = 440 * Math.pow(2, (n - 69) / 12);
}

const SIN_TABLE_SIZE = 4096;
const SIN_TABLE_MASK = SIN_TABLE_SIZE - 1;
const SIN_TABLE = new Float32Array(SIN_TABLE_SIZE);
for (let i = 0; i < SIN_TABLE_SIZE; i += 1) {
  SIN_TABLE[i] = Math.sin((2 * Math.PI * i) / SIN_TABLE_SIZE);
}

/** Fast linear-interpolated sine for phase in cycles (any finite number). */
function fastSin(cycles: number): number {
  const x = (cycles - Math.floor(cycles)) * SIN_TABLE_SIZE;
  const i0 = x | 0;
  const i1 = (i0 + 1) & SIN_TABLE_MASK;
  const a = SIN_TABLE[i0]!;
  return a + (SIN_TABLE[i1]! - a) * (x - i0);
}

/** Numeric-waveform oscillator shape (avoids string switches in the sample loop). */
function shapeFast(code: number, phase: number, dt: number): number {
  if (code === 0) return fastSin(phase);
  if (code === 1) return 1 - 4 * Math.abs(phase - 0.5);
  if (code === 2) {
    let p2 = phase + 0.5;
    if (p2 >= 1) p2 -= 1;
    return (phase < 0.5 ? 0.6 : -0.6) + polyBlep(phase, dt) - polyBlep(p2, dt);
  }
  return (2 * phase - 1) * 0.7 - polyBlep(phase, dt);
}

/**
 * One monophonic voice: two detuned oscillators summed into stereo. Every
 * parameter is constant across a block (the processor refreshes them per
 * render quantum), so the per-sample path stays branch-light.
 */
export class Voice {
  active = false;
  note = 60;
  velocity = 0;
  /** Per-note stereo position, -1..1. */
  pan = 0;
  /** Absolute sample frame at which this voice may start producing output. */
  startFrame = 0;
  /** Absolute sample frame at which the release stage begins. */
  releaseFrame = Number.POSITIVE_INFINITY;

  private phaseL = 0;
  private phaseR = 0;
  private phaseL2 = 0;
  private phaseL3 = 0;
  private phaseR2 = 0;
  private phaseR3 = 0;
  private incL = 0;
  private incR = 0;
  private incL2 = 0;
  private incL3 = 0;
  private incR2 = 0;
  private incR3 = 0;
  private env = 0;
  private stageCode = STAGE_IDLE;
  private holdLeft = 0;
  private filterL = new Svf('lowpass');
  private filterR = new Svf('lowpass');
  private age = 0;
  private subPhase = 0;
  private subInc = 0;
  /** Per-voice wavetable sweep position (initialised from wtPos on first render). */
  private wtScan = 0;
  private wtScanPrimed = false;
  /** Karplus-Strong plucked-string delay line (lazy-allocated on first pluck). */
  private ksBuf: Float32Array | null = null;
  private ksLen = 0;
  private ksIdx = 0;
  private ksPrev = 0;
  private ksPrimed = false;

  start(note: number, velocity: number, startFrame: number, pan = 0, phaseSeed = Math.random()): void {
    this.active = true;
    this.note = note;
    this.velocity = velocity;
    this.pan = Math.max(-1, Math.min(1, pan));
    this.startFrame = startFrame;
    this.releaseFrame = Number.POSITIVE_INFINITY;
    this.stageCode = STAGE_ATTACK;
    this.env = 0;
    this.holdLeft = 0;
    this.wtScan = 0;
    this.wtScanPrimed = false;
    this.phaseL = phaseSeed * 0.01;
    this.phaseR = this.phaseL + 0.5;
    this.phaseL2 = (this.phaseL + 0.17) % 1;
    this.phaseL3 = (this.phaseL + 0.41) % 1;
    this.phaseR2 = (this.phaseR + 0.23) % 1;
    this.phaseR3 = (this.phaseR + 0.67) % 1;
    this.age = 0;
    this.subPhase = 0;
    this.ksPrimed = false;
    this.ksIdx = 0;
    this.ksPrev = 0;
    this.filterL.reset();
    this.filterR.reset();
  }

  startRelease(): void {
    if (!this.active || this.stageCode === STAGE_RELEASE || this.stageCode === STAGE_IDLE) return;
    this.stageCode = STAGE_RELEASE;
  }

  /** Refresh oscillator increments for the block. */
  updateOscillator(params: VoiceParams): void {
    const n = this.note;
    const freq = n >= 0 && n < 128 && (n | 0) === n ? MIDI_FREQ[n]! : 440 * Math.pow(2, (n - 69) / 12);
    const baseOverSr = freq / params.sampleRate;
    this.subInc = baseOverSr * 0.5;
    const d = params.detuneCents;
    if (d === 0) {
      this.incL = baseOverSr;
      this.incR = baseOverSr;
      this.incL2 = baseOverSr;
      this.incL3 = baseOverSr;
      this.incR2 = baseOverSr;
      this.incR3 = baseOverSr;
      return;
    }
    const step = Math.pow(2, d / 1200);
    const invStep = 1 / step;
    this.incL = baseOverSr * invStep;
    this.incR = baseOverSr * step;
    // Supersaw spread: three detuned saws per side, fanning outwards.
    const half = Math.sqrt(step);
    const invHalf = 1 / half;
    this.incL2 = baseOverSr * invHalf;
    this.incL3 = baseOverSr * half;
    this.incR2 = baseOverSr * invStep * invHalf;
    this.incR3 = baseOverSr * step * half;
  }

  /**
   * Render samples [from, 128) of the current block into the stereo buffers.
   * Returns true while the voice still produces sound.
   */
  render(params: VoiceParams, outL: Float32Array, outR: Float32Array, from: number): boolean {
    if (!this.active) return false;
    const sr = params.sampleRate;
    // A 1 ms floor on the attack is the declick guard: even set to 0 the voice
    // still ramps in, so a note start can never produce a step discontinuity.
    const attackInc = 1 / (Math.max(0.001, params.attack) * sr);
    const decayCoef = Math.exp(-1 / (Math.max(0.001, params.decay) * sr * 0.35));
    const releaseCoef = Math.exp(-1 / (Math.max(0.001, params.release) * sr * 0.35));
    const gain = params.gain * 0.5;
    const sustain = params.sustain;
    // Equal-power pan for the voice; centred pan is 0.707/0.707 just like the
    // stereo panner, so per-note pan from the graph lane is stereo-consistent.
    const panAngle = ((this.pan + 1) * Math.PI) / 4;
    const outGainL = this.velocity * gain * Math.cos(panAngle) * 1.4142;
    const outGainR = this.velocity * gain * Math.sin(panAngle) * 1.4142;
    const model = params.model;
    const isSupersaw = model === 'supersaw';
    const isFm = model === 'fm';
    const isWavetable = model === 'wavetable';
    const isAcid = model === 'acid';
    const isPluck = model === 'pluck';
    // Numeric wave code: 0=sine, 1=triangle, 2=square, 3=saw, 4=noise.
    const waveCode =
      params.wave === 'sine'
        ? 0
        : params.wave === 'triangle'
          ? 1
          : params.wave === 'square'
            ? 2
            : params.wave === 'noise'
              ? 4
              : 3;
    const shapeCode = waveCode === 4 ? 0 : waveCode;
    if (isPluck && !this.ksPrimed) {
      if (!this.ksBuf) this.ksBuf = new Float32Array(2048);
      const period = Math.max(8, Math.min(2047, Math.round(1 / Math.max(1e-5, this.incL))));
      this.ksLen = period;
      this.ksIdx = 0;
      this.ksPrev = 0;
      // Excite the string using the selected waveform shape so each Waveform
      // button (sine/triangle/saw/square/noise) produces a distinct pluck timbre.
      const buf = this.ksBuf;
      let dc = 0;
      for (let k = 0; k < period; k += 1) {
        const phase = k / period;
        const s =
          waveCode === 4
            ? nextNoise() * 0.85
            : shapeFast(shapeCode, phase, 1 / period) * 0.82 + nextNoise() * 0.18;
        buf[k] = s;
        dc += s;
      }
      dc /= period;
      for (let k = 0; k < period; k += 1) buf[k] = buf[k]! - dc;
      this.ksPrimed = true;
    }
    const ksDamp = isPluck ? (waveCode === 4 ? 0.985 : 0.992) + Math.max(0, Math.min(1, params.sustain)) * 0.007 : 0;
    const wtFrames = isWavetable
      ? (WAVETABLES[Math.max(0, Math.min(WAVETABLES.length - 1, Math.round(params.wtTable)))]?.frames ?? WAVETABLES[0]!.frames)
      : null;
    const wtPos = Math.max(0, Math.min(1, params.wtPos));
    const wtSweep = isWavetable && params.wtSweep === true;
    const wtSweepInc = wtSweep ? Math.max(0.01, params.wtSweepRate) / sr : 0;
    let wtScan = this.wtScan;
    if (wtSweep) {
      if (!this.wtScanPrimed) {
        // A trigger starts the sweep at the configured WT Pos, then loops.
        wtScan = wtPos;
        this.wtScanPrimed = true;
      }
    } else {
      this.wtScanPrimed = false;
    }
    let wtFrameA: Float32Array | null = null;
    let wtFrameB: Float32Array | null = null;
    let wtFfrac = 0;
    if (wtFrames) {
      const n = wtFrames.length;
      const fpos = wtPos * (n - 1);
      const i0 = fpos | 0;
      const i1 = i0 + 1 < n ? i0 + 1 : i0;
      wtFfrac = fpos - i0;
      wtFrameA = wtFrames[i0]!;
      wtFrameB = wtFrames[i1]!;
    }
    const wtWarpMode = Math.round(params.wtWarpMode);
    const wtWarpAmt = Math.max(0, Math.min(1, params.wtWarp));
    const hasWtWarp = wtWarpAmt > 0;
    const wtUnison = Math.max(1, Math.min(3, Math.round(params.wtUnison)));
    const wtSubLevel = Math.max(0, Math.min(1, params.wtSub));
    const wtNoiseLevel = Math.max(0, Math.min(1, params.wtNoise));
    const wtNorm = 1 / wtUnison;
    const fmRatio = isFm ? Math.max(0.25, params.fmRatio) : 1;
    const fmDepth = isFm ? Math.max(0, params.fmDepth) : 0;
    const twoPi = 2 * Math.PI;
    // Prime the filter once (filterL and filterR share identical coefficients).
    {
      const open = 1 - 0.75 * params.envAmount + 0.75 * params.envAmount * this.env;
      const q = 0.55 + params.resonance * params.resonance * 17;
      this.filterL.setParams(sr, params.cutoff * open, q);
    }
    const fA1 = this.filterL.a1;
    const fA2 = this.filterL.a2;
    const fA3 = this.filterL.a3;
    let ic1L = this.filterL.ic1;
    let ic2L = this.filterL.ic2;
    let ic1R = this.filterR.ic1;
    let ic2R = this.filterR.ic2;
    let phaseL = this.phaseL;
    let phaseR = this.phaseR;
    const incL = this.incL;
    const incR = this.incR;
    let env = this.env;
    let stage = this.stageCode;
    let holdLeft = this.holdLeft;
    const startIdx = from > 0 ? from : 0;
    const len = outL.length;

    for (let i = startIdx; i < len; i += 1) {
      if (stage === STAGE_ATTACK) {
        env += attackInc;
        if (env >= 1) {
          env = 1;
          holdLeft = Math.max(0, params.hold) * sr;
          stage = holdLeft > 0 ? STAGE_HOLD : STAGE_DECAY;
        }
      } else if (stage === STAGE_DECAY) {
        env = sustain + (env - sustain) * decayCoef;
        if (env - sustain < 0.001) {
          env = sustain;
          stage = STAGE_SUSTAIN;
        }
      } else if (stage === STAGE_SUSTAIN) {
        env = sustain;
      } else if (stage === STAGE_RELEASE) {
        env *= releaseCoef;
        if (env < 0.0002) {
          this.active = false;
          this.env = env;
          this.stageCode = stage;
          this.phaseL = phaseL;
          this.phaseR = phaseR;
          this.wtScan = wtScan;
          this.filterL.ic1 = ic1L;
          this.filterL.ic2 = ic2L;
          this.filterR.ic1 = ic1R;
          this.filterR.ic2 = ic2R;
          return false;
        }
      } else if (stage === STAGE_HOLD) {
        holdLeft -= 1;
        if (holdLeft <= 0) stage = STAGE_DECAY;
      }

      phaseL += incL;
      phaseR += incR;
      if (phaseL >= 1) phaseL -= 1;
      if (phaseR >= 1) phaseR -= 1;

      let l: number;
      let r: number;
      if (isFm) {
        // The waveform selector picks the modulator shape (carrier stays a sine,
        // which is what makes FM timbres recognisable) - so switching it changes
        // the harmonic content instead of doing nothing.
        const modL = shapeFast(shapeCode, phaseL * fmRatio, incL * fmRatio);
        const modR = shapeFast(shapeCode, phaseR * fmRatio, incR * fmRatio);
        l = fastSin(phaseL + (fmDepth * modL) / twoPi);
        r = fastSin(phaseR + (fmDepth * modR) / twoPi);
      } else if (isSupersaw) {
        this.phaseL2 += this.incL2;
        this.phaseL3 += this.incL3;
        this.phaseR2 += this.incR2;
        this.phaseR3 += this.incR3;
        if (this.phaseL2 >= 1) this.phaseL2 -= 1;
        if (this.phaseL3 >= 1) this.phaseL3 -= 1;
        if (this.phaseR2 >= 1) this.phaseR2 -= 1;
        if (this.phaseR3 >= 1) this.phaseR3 -= 1;
        // Three detuned oscillators per channel, each in the selected shape.
        l =
          (shapeFast(shapeCode, phaseL, incL) +
            shapeFast(shapeCode, this.phaseL2, this.incL2) +
            shapeFast(shapeCode, this.phaseL3, this.incL3)) *
          0.42;
        r =
          (shapeFast(shapeCode, phaseR, incR) +
            shapeFast(shapeCode, this.phaseR2, this.incR2) +
            shapeFast(shapeCode, this.phaseR3, this.incR3)) *
          0.42;
      } else if (isWavetable && wtFrameA && wtFrameB) {
        // Unison wavetable oscillators. Without sweep the frame pair is fixed
        // for the whole block; with sweep each voice scans it sample by sample.
        let frameA = wtFrameA;
        let frameB = wtFrameB;
        let ffrac = wtFfrac;
        if (wtSweep && wtFrames) {
          const nFrames = wtFrames.length;
          const fpos = wtScan * (nFrames - 1);
          const i0 = fpos | 0;
          const i1 = i0 + 1 < nFrames ? i0 + 1 : i0;
          ffrac = fpos - i0;
          frameA = wtFrames[i0]!;
          frameB = wtFrames[i1]!;
          wtScan += wtSweepInc;
          if (wtScan >= 1) wtScan -= 1;
        }
        let sl = wtSampleFrames(
          frameA,
          frameB,
          ffrac,
          hasWtWarp ? wtWarpPhase(phaseL, wtWarpMode, wtWarpAmt) : phaseL,
        );
        let sr_ = wtSampleFrames(
          frameA,
          frameB,
          ffrac,
          hasWtWarp ? wtWarpPhase(phaseR, wtWarpMode, wtWarpAmt) : phaseR,
        );
        if (wtUnison >= 2) {
          this.phaseL2 += this.incL2;
          this.phaseR2 += this.incR2;
          if (this.phaseL2 >= 1) this.phaseL2 -= 1;
          if (this.phaseR2 >= 1) this.phaseR2 -= 1;
          sl += wtSampleFrames(
            frameA,
            frameB,
            ffrac,
            hasWtWarp ? wtWarpPhase(this.phaseL2, wtWarpMode, wtWarpAmt) : this.phaseL2,
          );
          sr_ += wtSampleFrames(
            frameA,
            frameB,
            ffrac,
            hasWtWarp ? wtWarpPhase(this.phaseR2, wtWarpMode, wtWarpAmt) : this.phaseR2,
          );
        }
        if (wtUnison >= 3) {
          this.phaseL3 += this.incL3;
          this.phaseR3 += this.incR3;
          if (this.phaseL3 >= 1) this.phaseL3 -= 1;
          if (this.phaseR3 >= 1) this.phaseR3 -= 1;
          sl += wtSampleFrames(
            frameA,
            frameB,
            ffrac,
            hasWtWarp ? wtWarpPhase(this.phaseL3, wtWarpMode, wtWarpAmt) : this.phaseL3,
          );
          sr_ += wtSampleFrames(
            frameA,
            frameB,
            ffrac,
            hasWtWarp ? wtWarpPhase(this.phaseR3, wtWarpMode, wtWarpAmt) : this.phaseR3,
          );
        }
        l = sl * wtNorm;
        r = sr_ * wtNorm;
        if (wtSubLevel > 0) {
          this.subPhase += this.subInc;
          if (this.subPhase >= 1) this.subPhase -= 1;
          const sub = fastSin(this.subPhase) * wtSubLevel;
          l += sub;
          r += sub;
        }
        if (wtNoiseLevel > 0) {
          l += nextNoise() * wtNoiseLevel;
          r += nextNoise() * wtNoiseLevel;
        }
      } else if (isAcid) {
        // TB-303 style acid: saw/square + subtle sub-octave warmth + diode soft-clip drive.
        const rawL = waveCode === 4 ? nextNoise() : shapeFast(shapeCode, phaseL, incL);
        const rawR = waveCode === 4 ? nextNoise() : shapeFast(shapeCode, phaseR, incR);
        this.subPhase += this.subInc;
        if (this.subPhase >= 1) this.subPhase -= 1;
        const sub = fastSin(this.subPhase) * 0.25;
        const dL = (rawL + sub) * 2.2;
        const dR = (rawR + sub) * 2.2;
        const dL2 = dL * dL;
        const dR2 = dR * dR;
        l = (dL * (27 + dL2)) / (27 + 9 * dL2);
        r = (dR * (27 + dR2)) / (27 + 9 * dR2);
      } else if (isPluck && this.ksBuf) {
        // Karplus-Strong physical modeling plucked string with one-zero lowpass damping.
        const buf = this.ksBuf;
        const cur = buf[this.ksIdx]!;
        const filtered = 0.5 * (cur + this.ksPrev) * ksDamp;
        this.ksPrev = cur;
        buf[this.ksIdx] = filtered;
        this.ksIdx += 1;
        if (this.ksIdx >= this.ksLen) this.ksIdx = 0;
        l = cur;
        r = cur;
      } else if (waveCode === 4) {
        l = nextNoise();
        r = nextNoise();
      } else {
        l = shapeFast(waveCode, phaseL, incL);
        r = shapeFast(waveCode, phaseR, incR);
      }

      // Inlined TPT lowpass SVF (L & R share fA1/fA2/fA3).
      const v3L = l - ic2L;
      const v1L = fA1 * ic1L + fA2 * v3L;
      const v2L = ic2L + fA2 * ic1L + fA3 * v3L;
      ic1L = 2 * v1L - ic1L;
      ic2L = 2 * v2L - ic2L;

      const v3R = r - ic2R;
      const v1R = fA1 * ic1R + fA2 * v3R;
      const v2R = ic2R + fA2 * ic1R + fA3 * v3R;
      ic1R = 2 * v1R - ic1R;
      ic2R = 2 * v2R - ic2R;

      outL[i] = outL[i]! + v2L * env * outGainL;
      outR[i] = outR[i]! + v2R * env * outGainR;
    }
    this.age += len - startIdx;
    this.env = env;
    this.stageCode = stage;
    this.holdLeft = holdLeft;
    this.phaseL = phaseL;
    this.phaseR = phaseR;
    this.wtScan = wtScan;
    this.filterL.ic1 = ic1L;
    this.filterL.ic2 = ic2L;
    this.filterR.ic1 = ic1R;
    this.filterR.ic2 = ic2R;
    return true;
  }

  get envelope(): number {
    return this.env;
  }

  get stageName(): Stage {
    return STAGE_NAMES[this.stageCode] ?? 'idle';
  }
}
