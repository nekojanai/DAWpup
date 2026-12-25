import { polyBlep, Svf } from './svf';
import { WAVETABLES, WT_SIZE } from './wavetables';

export type Waveform = 'sine' | 'triangle' | 'saw' | 'square' | 'noise';
export type SynthModel = 'analog' | 'fm' | 'supersaw' | 'wavetable';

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
  wtWarpMode: 0,
  wtWarp: 0,
  wtSub: 0,
  wtNoise: 0,
  wtUnison: 2,
};

/** Bilinear lookup into a wavetable: frame position + phase with wrap. */
function wtSample(frames: Float32Array[], pos: number, phase: number): number {
  const n = frames.length;
  const fpos = pos * (n - 1);
  const i0 = fpos | 0;
  const i1 = i0 + 1 < n ? i0 + 1 : i0;
  const ffrac = fpos - i0;
  let p = phase - Math.floor(phase);
  const x = p * WT_SIZE;
  const j0 = x | 0;
  const j1 = j0 + 1 < WT_SIZE ? j0 + 1 : 0;
  const frac = x - j0;
  const a = frames[i0]!;
  const b = frames[i1]!;
  const a0 = a[j0]! + (a[j1]! - a[j0]!) * frac;
  const b0 = b[j0]! + (b[j1]! - b[j0]!) * frac;
  return a0 + (b0 - a0) * ffrac;
}

/** Serum-style warp: reshapes the phase of the scanned frame. */
function wtWarpPhase(p: number, mode: number, amount: number): number {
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

function nextNoise(): number {
  noiseState ^= noiseState << 13;
  noiseState ^= noiseState >>> 17;
  noiseState ^= noiseState << 5;
  return ((noiseState >>> 0) / 4294967296) * 2 - 1;
}

/** Numeric-waveform oscillator shape (avoids string switches in the sample loop). */
function shapeFast(code: number, phase: number, dt: number): number {
  if (code === 0) return Math.sin(6.283185307179586 * phase);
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

  start(note: number, velocity: number, startFrame: number, pan = 0): void {
    this.active = true;
    this.note = note;
    this.velocity = velocity;
    this.pan = Math.max(-1, Math.min(1, pan));
    this.startFrame = startFrame;
    this.releaseFrame = Number.POSITIVE_INFINITY;
    this.stageCode = STAGE_ATTACK;
    this.env = 0;
    this.holdLeft = 0;
    this.phaseL = Math.random() * 0.01;
    this.phaseR = this.phaseL + 0.5;
    this.phaseL2 = (this.phaseL + 0.17) % 1;
    this.phaseL3 = (this.phaseL + 0.41) % 1;
    this.phaseR2 = (this.phaseR + 0.23) % 1;
    this.phaseR3 = (this.phaseR + 0.67) % 1;
    this.age = 0;
    this.subPhase = 0;
    this.filterL.reset();
    this.filterR.reset();
  }

  startRelease(): void {
    if (!this.active || this.stageCode === STAGE_RELEASE || this.stageCode === STAGE_IDLE) return;
    this.stageCode = STAGE_RELEASE;
  }

  /** Refresh oscillator increments for the block. */
  updateOscillator(params: VoiceParams): void {
    const baseOverSr = (440 * Math.pow(2, (this.note - 69) / 12)) / params.sampleRate;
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
    const wtFrames = isWavetable
      ? (WAVETABLES[Math.max(0, Math.min(WAVETABLES.length - 1, Math.round(params.wtTable)))]?.frames ?? WAVETABLES[0]!.frames)
      : null;
    const wtPos = Math.max(0, Math.min(1, params.wtPos));
    const wtWarpMode = Math.round(params.wtWarpMode);
    const wtWarpAmt = Math.max(0, Math.min(1, params.wtWarp));
    const wtUnison = Math.max(1, Math.min(3, Math.round(params.wtUnison)));
    const wtSubLevel = Math.max(0, Math.min(1, params.wtSub));
    const wtNoiseLevel = Math.max(0, Math.min(1, params.wtNoise));
    const wtNorm = 1 / wtUnison;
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
    const fmRatio = isFm ? Math.max(0.25, params.fmRatio) : 1;
    const fmDepth = isFm ? Math.max(0, params.fmDepth) : 0;
    const twoPi = 2 * Math.PI;
    // Prime the filter so the very first samples are filtered with real
    // coefficients (otherwise the first ~16 samples bypass the filter).
    {
      const open = 1 - 0.75 * params.envAmount + 0.75 * params.envAmount * this.env;
      const q = 0.55 + params.resonance * params.resonance * 17;
      this.filterL.setParams(sr, params.cutoff * open, q);
      this.filterR.setParams(sr, params.cutoff * open, q);
    }

    for (let i = Math.max(0, from); i < outL.length; i += 1) {
      this.age += 1;
      const stage = this.stageCode;
      if (stage === STAGE_ATTACK) {
        this.env += attackInc;
        if (this.env >= 1) {
          this.env = 1;
          this.holdLeft = Math.max(0, params.hold) * sr;
          this.stageCode = this.holdLeft > 0 ? STAGE_HOLD : STAGE_DECAY;
        }
      } else if (stage === STAGE_DECAY) {
        this.env = sustain + (this.env - sustain) * decayCoef;
        if (this.env - sustain < 0.001) {
          this.env = sustain;
          this.stageCode = STAGE_SUSTAIN;
        }
      } else if (stage === STAGE_SUSTAIN) {
        this.env = sustain;
      } else if (stage === STAGE_RELEASE) {
        this.env *= releaseCoef;
        if (this.env < 0.0002) {
          this.active = false;
          return false;
        }
      } else if (stage === STAGE_HOLD) {
        this.holdLeft -= 1;
        if (this.holdLeft <= 0) this.stageCode = STAGE_DECAY;
      }

      this.phaseL += this.incL;
      this.phaseR += this.incR;
      if (this.phaseL >= 1) this.phaseL -= 1;
      if (this.phaseR >= 1) this.phaseR -= 1;

      let l: number;
      let r: number;
      if (isFm) {
        // The waveform selector picks the modulator shape (carrier stays a sine,
        // which is what makes FM timbres recognisable) - so switching it changes
        // the harmonic content instead of doing nothing.
        const modL = shapeFast(shapeCode, this.phaseL * fmRatio, this.incL * fmRatio);
        const modR = shapeFast(shapeCode, this.phaseR * fmRatio, this.incR * fmRatio);
        l = Math.sin(twoPi * this.phaseL + fmDepth * modL);
        r = Math.sin(twoPi * this.phaseR + fmDepth * modR);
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
          (shapeFast(shapeCode, this.phaseL, this.incL) +
            shapeFast(shapeCode, this.phaseL2, this.incL2) +
            shapeFast(shapeCode, this.phaseL3, this.incL3)) *
          0.42;
        r =
          (shapeFast(shapeCode, this.phaseR, this.incR) +
            shapeFast(shapeCode, this.phaseR2, this.incR2) +
            shapeFast(shapeCode, this.phaseR3, this.incR3)) *
          0.42;
      } else if (isWavetable && wtFrames) {
        this.phaseL2 += this.incL2;
        this.phaseL3 += this.incL3;
        this.phaseR2 += this.incR2;
        this.phaseR3 += this.incR3;
        if (this.phaseL2 >= 1) this.phaseL2 -= 1;
        if (this.phaseL3 >= 1) this.phaseL3 -= 1;
        if (this.phaseR2 >= 1) this.phaseR2 -= 1;
        if (this.phaseR3 >= 1) this.phaseR3 -= 1;
        // Unison wavetable oscillators, each scanning the table at WT Pos.
        let sl = wtSample(wtFrames, wtPos, wtWarpPhase(this.phaseL, wtWarpMode, wtWarpAmt));
        let sr = wtSample(wtFrames, wtPos, wtWarpPhase(this.phaseR, wtWarpMode, wtWarpAmt));
        if (wtUnison >= 2) {
          sl += wtSample(wtFrames, wtPos, wtWarpPhase(this.phaseL2, wtWarpMode, wtWarpAmt));
          sr += wtSample(wtFrames, wtPos, wtWarpPhase(this.phaseR2, wtWarpMode, wtWarpAmt));
        }
        if (wtUnison >= 3) {
          sl += wtSample(wtFrames, wtPos, wtWarpPhase(this.phaseL3, wtWarpMode, wtWarpAmt));
          sr += wtSample(wtFrames, wtPos, wtWarpPhase(this.phaseR3, wtWarpMode, wtWarpAmt));
        }
        l = sl * wtNorm;
        r = sr * wtNorm;
        if (wtSubLevel > 0) {
          this.subPhase += this.subInc;
          if (this.subPhase >= 1) this.subPhase -= 1;
          const sub = Math.sin(twoPi * this.subPhase) * wtSubLevel;
          l += sub;
          r += sub;
        }
        if (wtNoiseLevel > 0) {
          l += nextNoise() * wtNoiseLevel;
          r += nextNoise() * wtNoiseLevel;
        }
      } else if (waveCode === 4) {
        l = nextNoise();
        r = nextNoise();
      } else {
        l = shapeFast(waveCode, this.phaseL, this.incL);
        r = shapeFast(waveCode, this.phaseR, this.incR);
      }

      const env = this.env;
      outL[i] = outL[i]! + this.filterL.process(l) * env * outGainL;
      outR[i] = outR[i]! + this.filterR.process(r) * env * outGainR;
    }
    return true;
  }

  get envelope(): number {
    return this.env;
  }

  get stageName(): Stage {
    return STAGE_NAMES[this.stageCode] ?? 'idle';
  }
}
