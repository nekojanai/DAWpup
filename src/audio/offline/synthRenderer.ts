import { DEFAULT_VOICE_PARAMS, Voice, type VoiceParams } from '../dsp/voice';
import { WAVETABLES, WT_SIZE } from '../dsp/wavetables';
import { ParamLane, type ParamPoint } from '../dsp/paramlane';
import { getWasmDsp, type WasmDspCore } from '../dsp/wasmDsp';
import { MAX_VOICES_PER_CHANNEL } from '../worklets/protocol';
import type { SynthParams } from '../../core/types';

/** Map the project's synth patch onto the voice DSP parameter set. */
export function voiceParamsFromSynth(synth: SynthParams, sampleRate: number): VoiceParams {
  return {
    ...DEFAULT_VOICE_PARAMS,
    model: synth.model,
    wave: synth.wave,
    fmRatio: synth.fmRatio,
    fmDepth: synth.fmDepth,
    detuneCents: synth.detune,
    cutoff: synth.cutoff,
    resonance: synth.resonance,
    envAmount: synth.envAmount,
    attack: synth.attack,
    hold: synth.hold,
    decay: synth.decay,
    sustain: synth.sustain,
    release: synth.release,
    gain: synth.gain,
    sampleRate,
    wtTable: synth.wtTable,
    wtPos: synth.wtPos,
    wtSweep: synth.wtSweep,
    wtSweepRate: synth.wtSweepRate,
    wtWarpMode: synth.wtWarpMode,
    wtWarp: synth.wtWarp,
    wtSub: synth.wtSub,
    wtNoise: synth.wtNoise,
    wtUnison: synth.wtUnison,
  };
}

const RENDER_QUANTUM = 128;
const RELEASE_NEVER = 0x7fffffff;

const MODEL_CODES: Record<VoiceParams['model'], number> = {
  analog: 0,
  fm: 1,
  supersaw: 2,
  wavetable: 3,
  acid: 4,
  pluck: 5,
};

const WAVE_CODES: Record<VoiceParams['wave'], number> = {
  sine: 0,
  triangle: 1,
  square: 2,
  saw: 3,
  noise: 4,
};

export interface SynthRenderNote {
  /** Absolute sample frame in the rendered context. */
  frame: number;
  on: boolean;
  note: number;
  velocity: number;
  pan: number;
}

export interface SynthRenderLane {
  param: string;
  points: ParamPoint[];
}

export interface SynthRenderJob {
  channelId: number;
  sampleRate: number;
  totalFrames: number;
  params: VoiceParams;
  notes: SynthRenderNote[];
  automation: SynthRenderLane[];
  /** Optional shared output buffer: left at 0, right at totalFrames floats. */
  shared?: SharedArrayBuffer;
}

export interface SynthRenderResult {
  channelId: number;
  left: Float32Array;
  right: Float32Array;
}

interface VoiceRunner {
  active(index: number): boolean;
  note(index: number): number;
  startFrame(index: number): number;
  releaseFrame(index: number): number;
  setReleaseFrame(index: number, frame: number): void;
  startRelease(index: number): void;
  noteOn(index: number, note: number, velocity: number, frame: number, pan: number, params: VoiceParams): void;
  beginBlock(frames: number): void;
  setWavetable(tableIndex: number): void;
  renderVoice(index: number, params: VoiceParams, from: number, frames: number): boolean;
  finishBlock(outL: Float32Array, outR: Float32Array, offset: number, frames: number): void;
  dispose(): void;
}

class WasmVoiceRunner implements VoiceRunner {
  private readonly core: WasmDspCore;
  private readonly ptr: number;
  private tableIndex = -1;

  constructor(core: WasmDspCore, sampleRate: number, params: VoiceParams) {
    this.core = core;
    this.ptr = core.exports.synth_create(sampleRate);
    this.setWavetable(Math.round(params.wtTable));
  }

  setWavetable(tableIndex: number): void {
    const clamped = Math.max(0, Math.min(WAVETABLES.length - 1, Math.round(tableIndex)));
    if (clamped === this.tableIndex) return;
    const table = WAVETABLES[clamped] ?? WAVETABLES[0]!;
    const nFrames = Math.min(table.frames.length, 16);
    const wtPtr = this.core.exports.synth_wt_buffer(this.ptr);
    const view = new Float32Array(this.core.exports.memory.buffer, wtPtr, nFrames * WT_SIZE);
    for (let f = 0; f < nFrames; f += 1) view.set(table.frames[f]!, f * WT_SIZE);
    this.core.exports.synth_set_wt_frames(this.ptr, nFrames);
    this.tableIndex = clamped;
  }

  active(index: number): boolean {
    return this.core.exports.synth_voice_active(this.ptr, index) !== 0;
  }

  note(index: number): number {
    return this.core.exports.synth_voice_note(this.ptr, index);
  }

  startFrame(index: number): number {
    return this.core.exports.synth_voice_start_frame(this.ptr, index);
  }

  releaseFrame(index: number): number {
    return this.core.exports.synth_voice_release_frame(this.ptr, index);
  }

  setReleaseFrame(index: number, frame: number): void {
    this.core.exports.synth_voice_set_release_frame(this.ptr, index, frame);
  }

  startRelease(index: number): void {
    this.core.exports.synth_voice_start_release(this.ptr, index);
  }

  noteOn(index: number, note: number, velocity: number, frame: number, pan: number, params: VoiceParams): void {
    this.core.exports.synth_voice_note_on(this.ptr, index, note, velocity, frame, pan, Math.random());
    const baseOverSr = (440 * Math.pow(2, (note - 69) / 12)) / params.sampleRate;
    this.core.exports.synth_voice_update_oscillator(this.ptr, index, baseOverSr, params.detuneCents);
  }

  beginBlock(_frames: number): void {
    this.core.outL().fill(0);
    this.core.outR().fill(0);
  }

  renderVoice(index: number, params: VoiceParams, from: number, frames: number): boolean {
    return (
      this.core.exports.synth_voice_render(
        this.ptr,
        index,
        frames,
        from,
        MODEL_CODES[params.model] ?? 0,
        WAVE_CODES[params.wave] ?? 3,
        params.fmRatio,
        params.fmDepth,
        params.cutoff,
        params.resonance,
        params.envAmount,
        params.attack,
        params.hold,
        params.decay,
        params.sustain,
        params.release,
        params.gain,
        Math.round(params.wtWarpMode),
        params.wtWarp,
        Math.round(params.wtUnison),
        params.wtSub,
        params.wtNoise,
        params.wtPos,
        params.wtSweep ? 1 : 0,
        params.wtSweepRate,
      ) !== 0
    );
  }

  finishBlock(outL: Float32Array, outR: Float32Array, offset: number, frames: number): void {
    const wl = this.core.outL();
    const wr = this.core.outR();
    for (let i = 0; i < frames; i += 1) {
      outL[offset + i] = wl[i]!;
      outR[offset + i] = wr[i]!;
    }
  }

  dispose(): void {
    // The WASM state stays allocated in the shared heap for the lifetime of the worker.
  }
}

class JsVoiceRunner implements VoiceRunner {
  private readonly voices = Array.from({ length: MAX_VOICES_PER_CHANNEL }, () => new Voice());
  private readonly blockL = new Float32Array(RENDER_QUANTUM);
  private readonly blockR = new Float32Array(RENDER_QUANTUM);

  active(index: number): boolean {
    return this.voices[index]!.active;
  }

  note(index: number): number {
    return this.voices[index]!.note;
  }

  startFrame(index: number): number {
    return this.voices[index]!.startFrame;
  }

  releaseFrame(index: number): number {
    return this.voices[index]!.releaseFrame;
  }

  setReleaseFrame(index: number, frame: number): void {
    this.voices[index]!.releaseFrame = frame;
  }

  startRelease(index: number): void {
    this.voices[index]!.startRelease();
  }

  noteOn(index: number, note: number, velocity: number, frame: number, pan: number, params: VoiceParams): void {
    const voice = this.voices[index]!;
    voice.start(note, velocity, frame, pan);
    voice.updateOscillator(params);
  }

  beginBlock(_frames: number): void {
    this.blockL.fill(0);
    this.blockR.fill(0);
  }

  setWavetable(_tableIndex: number): void {
    // The JS voice reads WAVETABLES per render, so nothing to upload.
  }

  renderVoice(index: number, params: VoiceParams, from: number, _frames: number): boolean {
    return this.voices[index]!.render(params, this.blockL, this.blockR, from);
  }

  finishBlock(outL: Float32Array, outR: Float32Array, offset: number, frames: number): void {
    for (let i = 0; i < frames; i += 1) {
      outL[offset + i] = this.blockL[i]!;
      outR[offset + i] = this.blockR[i]!;
    }
  }

  dispose(): void {
    // no-op
  }
}

/**
 * Render one synth channel's complete note stream (and synth-parameter
 * automation) into a stereo stem. Runs in a worker for parallel offline
 * bounces, or on the main thread when workers are unavailable.
 */
export function renderSynthChannel(job: SynthRenderJob): SynthRenderResult {
  const totalFrames = Math.max(0, job.totalFrames);
  let left: Float32Array;
  let right: Float32Array;
  if (job.shared) {
    left = new Float32Array(job.shared, 0, totalFrames);
    right = new Float32Array(job.shared, totalFrames * 4, totalFrames);
  } else {
    left = new Float32Array(totalFrames);
    right = new Float32Array(totalFrames);
  }
  const params: VoiceParams = { ...DEFAULT_VOICE_PARAMS, ...job.params, sampleRate: job.sampleRate };
  const core = getWasmDsp();
  const runner: VoiceRunner = core
    ? new WasmVoiceRunner(core, job.sampleRate, params)
    : new JsVoiceRunner();

  const lanes = job.automation.map((lane) => ({ param: lane.param, lane: new ParamLane(lane.points) }));
  const ons = job.notes.filter((n) => n.on).sort((a, b) => a.frame - b.frame);
  const offs = job.notes.filter((n) => !n.on).sort((a, b) => a.frame - b.frame);
  let onIndex = 0;
  let offIndex = 0;
  let activeVoices = 0;

  for (let blockStart = 0; blockStart < totalFrames; blockStart += RENDER_QUANTUM) {
    const frames = Math.min(RENDER_QUANTUM, totalFrames - blockStart);
    const blockEnd = blockStart + frames;

    for (let i = 0; i < lanes.length; i += 1) {
      const entry = lanes[i]!;
      if (typeof (params as unknown as Record<string, unknown>)[entry.param] !== 'number') continue;
      (params as unknown as Record<string, number>)[entry.param] = entry.lane.valueAt(blockStart);
    }

    runner.beginBlock(frames);
    runner.setWavetable(Math.round(params.wtTable));

    while (offIndex < offs.length && offs[offIndex]!.frame < blockEnd) {
      const off = offs[offIndex]!;
      offIndex += 1;
      for (let v = 0; v < MAX_VOICES_PER_CHANNEL; v += 1) {
        if (runner.active(v) && runner.note(v) === off.note) {
          if (off.frame <= blockStart) runner.startRelease(v);
          else runner.setReleaseFrame(v, Math.min(runner.releaseFrame(v), off.frame));
        }
      }
    }

    for (let v = 0; v < MAX_VOICES_PER_CHANNEL; v += 1) {
      if (runner.active(v) && runner.releaseFrame(v) <= blockEnd) {
        runner.startRelease(v);
        runner.setReleaseFrame(v, RELEASE_NEVER);
      }
    }

    while (onIndex < ons.length && ons[onIndex]!.frame < blockEnd) {
      const on = ons[onIndex]!;
      onIndex += 1;
      let voiceIndex = 0;
      for (let v = 0; v < MAX_VOICES_PER_CHANNEL; v += 1) {
        if (!runner.active(v)) {
          voiceIndex = v;
          break;
        }
      }
      if (!runner.active(voiceIndex)) activeVoices += 1;
      runner.noteOn(voiceIndex, on.note, on.velocity, on.frame, on.pan, params);
    }

    for (let v = 0; v < MAX_VOICES_PER_CHANNEL; v += 1) {
      if (!runner.active(v)) continue;
      const from = Math.max(0, runner.startFrame(v) - blockStart);
      if (from >= frames) continue;
      const alive = runner.renderVoice(v, params, from, frames);
      if (!alive) activeVoices -= 1;
    }
    if (activeVoices < 0) activeVoices = 0;

    runner.finishBlock(left, right, blockStart, frames);
  }

  runner.dispose();
  return { channelId: job.channelId, left, right };
}
