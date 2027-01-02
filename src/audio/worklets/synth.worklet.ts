import { DEFAULT_VOICE_PARAMS, Voice, type VoiceParams } from '../dsp/voice';
import { ParamLane } from '../dsp/paramlane';
import { WAVETABLES, WT_SIZE } from '../dsp/wavetables';
import { getWasmDsp, type WasmDspCore } from '../dsp/wasmDsp';
import { MAX_VOICES_PER_CHANNEL, type SynthMessage, type SynthParamsMessage } from './protocol';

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

/** The context frame clock; falls back to 0 if a host lacks the global. */
function nowFrame(): number {
  return typeof currentFrame === 'number' ? currentFrame : 0;
}

interface PendingOn {
  frame: number;
  note: number;
  velocity: number;
  pan: number;
}
interface PendingOff {
  frame: number;
  note: number;
}

/**
 * Polyphonic subtractive synth voice pool. Events carry an absolute AudioContext
 * time, so notes are placed to the sample (start) or nearest block (release)
 * regardless of main-thread jitter.
 *
 * Timekeeping uses the worklet global `currentFrame` - the context's own frame
 * clock - NOT a private counter that starts at 0 when the node is created.
 * A node created a minute into a running context would otherwise schedule its
 * first note a minute in the future (the "sound arrives a minute late" bug).
 *
 * The per-sample voice DSP runs in the shared LLVM WASM core when WebAssembly
 * is available; the pure-JS Voice pool stays as the fallback.
 */
class SynthProcessor extends AudioWorkletProcessor {
  private voices: Voice[] = Array.from({ length: MAX_VOICES_PER_CHANNEL }, () => new Voice());
  private pendingOn: PendingOn[] = [];
  private pendingOff: PendingOff[] = [];
  private params: VoiceParams = { ...DEFAULT_VOICE_PARAMS, sampleRate };
  private automation = new Map<string, ParamLane>();
  /** Array mirror of `automation` for allocation-free indexed iteration in process(). */
  private automationList: Array<{ param: string; lane: ParamLane }> = [];
  private disposed = false;
  /** Number of currently sounding voices, for O(1) idle fast-path. */
  private activeVoices = 0;
  private wasm: WasmDspCore | null = null;
  private wasmPtr = 0;
  private wasmTableIndex = -1;

  constructor() {
    super();
    const wasm = getWasmDsp();
    if (wasm) {
      const ptr = wasm.exports.synth_create(sampleRate);
      if (ptr) {
        this.wasm = wasm;
        this.wasmPtr = ptr;
      }
    }
    this.port.onmessage = (event: MessageEvent<SynthMessage>) => {
      const msg = event.data;
      switch (msg.type) {
        case 'noteOn': {
          const frame = Math.round(msg.when * sampleRate);
          this.pendingOn.push({
            frame: Math.max(frame, nowFrame()),
            note: msg.note,
            velocity: msg.velocity,
            pan: msg.pan ?? 0,
          });
          break;
        }
        case 'noteOff': {
          const frame = Math.round(msg.when * sampleRate);
          this.pendingOff.push({ frame: Math.max(frame, nowFrame()), note: msg.note });
          break;
        }
        case 'notes': {
          const now = nowFrame();
          for (const e of msg.events) {
            const at = Math.max(Math.round(e.when * sampleRate), now);
            if (e.on) {
              this.pendingOn.push({ frame: at, note: e.note, velocity: e.velocity ?? 0.8, pan: e.pan ?? 0 });
            } else {
              this.pendingOff.push({ frame: at, note: e.note });
            }
          }
          break;
        }
        case 'allNotesOff': {
          for (let i = 0; i < MAX_VOICES_PER_CHANNEL; i += 1) {
            if (this.voiceActive(i)) this.voiceStartRelease(i);
          }
          this.pendingOn.length = 0;
          this.pendingOff.length = 0;
          break;
        }
        case 'params': {
          this.applyParams(msg.params);
          break;
        }
        case 'automation': {
          const lane = new ParamLane(msg.points);
          this.automation.set(msg.param, lane);
          let found = false;
          for (let i = 0; i < this.automationList.length; i += 1) {
            if (this.automationList[i]!.param === msg.param) {
              this.automationList[i]!.lane = lane;
              found = true;
              break;
            }
          }
          if (!found) this.automationList.push({ param: msg.param, lane });
          break;
        }
        case 'dispose': {
          this.disposed = true;
          this.pendingOn.length = 0;
          this.pendingOff.length = 0;
          this.automation.clear();
          this.automationList.length = 0;
          this.port.onmessage = null;
          break;
        }
      }
    };
  }

  private applyParams(next: SynthParamsMessage): void {
    this.params = {
      ...next,
      sampleRate,
    };
    this.syncWavetable();
  }

  /** Copy the active wavetable frames into this synth's WASM buffer when it changes. */
  private syncWavetable(): void {
    if (!this.wasm || !this.wasmPtr) return;
    const tableIdx = Math.max(0, Math.min(WAVETABLES.length - 1, Math.round(this.params.wtTable)));
    if (tableIdx === this.wasmTableIndex) return;
    const table = WAVETABLES[tableIdx] ?? WAVETABLES[0]!;
    const nFrames = Math.min(table.frames.length, 16);
    const ptr = this.wasm.exports.synth_wt_buffer(this.wasmPtr);
    const view = new Float32Array(this.wasm.exports.memory.buffer, ptr, nFrames * WT_SIZE);
    for (let f = 0; f < nFrames; f += 1) view.set(table.frames[f]!, f * WT_SIZE);
    this.wasm.exports.synth_set_wt_frames(this.wasmPtr, nFrames);
    this.wasmTableIndex = tableIdx;
  }

  // ---- voice pool accessors (WASM or JS fallback) -------------------------

  private voiceActive(index: number): boolean {
    if (this.wasm) return this.wasm.exports.synth_voice_active(this.wasmPtr, index) !== 0;
    return this.voices[index]!.active;
  }

  private voiceNote(index: number): number {
    if (this.wasm) return this.wasm.exports.synth_voice_note(this.wasmPtr, index);
    return this.voices[index]!.note;
  }

  private voiceStartFrame(index: number): number {
    if (this.wasm) return this.wasm.exports.synth_voice_start_frame(this.wasmPtr, index);
    return this.voices[index]!.startFrame;
  }

  private voiceReleaseFrame(index: number): number {
    if (this.wasm) return this.wasm.exports.synth_voice_release_frame(this.wasmPtr, index);
    return this.voices[index]!.releaseFrame;
  }

  private voiceSetReleaseFrame(index: number, frame: number): void {
    if (this.wasm) {
      this.wasm.exports.synth_voice_set_release_frame(this.wasmPtr, index, frame);
      return;
    }
    this.voices[index]!.releaseFrame = frame;
  }

  private voiceStartRelease(index: number): void {
    if (this.wasm) {
      this.wasm.exports.synth_voice_start_release(this.wasmPtr, index);
      return;
    }
    this.voices[index]!.startRelease();
  }

  private voiceNoteOn(index: number, note: number, velocity: number, frame: number, pan: number): void {
    if (this.wasm) {
      this.wasm.exports.synth_voice_note_on(this.wasmPtr, index, note, velocity, frame, pan, Math.random());
      const baseOverSr = (440 * Math.pow(2, (note - 69) / 12)) / sampleRate;
      this.wasm.exports.synth_voice_update_oscillator(this.wasmPtr, index, baseOverSr, this.params.detuneCents);
      return;
    }
    const voice = this.voices[index]!;
    voice.start(note, velocity, frame, pan);
    voice.updateOscillator(this.params);
  }

  private allocVoice(): number {
    let fallback = 0;
    for (let i = 0; i < MAX_VOICES_PER_CHANNEL; i += 1) {
      if (!this.voiceActive(i)) return i;
      if (i === 0) fallback = 0;
    }
    return fallback;
  }

  private renderVoice(index: number, outL: Float32Array, outR: Float32Array, from: number): boolean {
    if (!this.wasm) {
      return this.voices[index]!.render(this.params, outL, outR, from);
    }
    const p = this.params;
    return (
      this.wasm.exports.synth_voice_render(
        this.wasmPtr,
        index,
        outL.length,
        from,
        MODEL_CODES[p.model] ?? 0,
        WAVE_CODES[p.wave] ?? 3,
        p.fmRatio,
        p.fmDepth,
        p.cutoff,
        p.resonance,
        p.envAmount,
        p.attack,
        p.hold,
        p.decay,
        p.sustain,
        p.release,
        p.gain,
        Math.round(p.wtWarpMode),
        p.wtWarp,
        Math.round(p.wtUnison),
        p.wtSub,
        p.wtNoise,
        p.wtPos,
        p.wtSweep ? 1 : 0,
        p.wtSweepRate,
      ) !== 0
    );
  }

  override process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.disposed) return false;
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0]!;
    const outR = output[1] ?? output[0]!;
    // O(1) idle fast-path: when no voices are sounding and no events are queued,
    // skip automation evaluation and voice loops entirely (DAW "Smart Disable").
    if (this.activeVoices === 0 && this.pendingOn.length === 0 && this.pendingOff.length === 0) {
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
      return true;
    }
    outL.fill(0);
    if (outR !== outL) outR.fill(0);

    if (this.wasm) {
      const wOutL = this.wasm.outL();
      const wOutR = this.wasm.outR();
      wOutL.fill(0);
      wOutR.fill(0);
      this.syncWavetable();
    }

    const blockStart = nowFrame();
    const blockEnd = blockStart + RENDER_QUANTUM;

    // Parameter lanes are evaluated once per render quantum. 2.9 ms of
    // granularity at 44.1 kHz is well below the ear's modulation resolution and
    // keeps the per-sample path free of interpolation branches.
    if (this.automationList.length > 0) {
      const target = this.params as unknown as Record<string, number>;
      for (let i = 0; i < this.automationList.length; i += 1) {
        const entry = this.automationList[i]!;
        if (typeof target[entry.param] !== 'number') continue;
        target[entry.param] = entry.lane.valueAt(blockStart);
      }
    }

    // Releases first so a re-triggered note on the same key gets a fresh voice.
    for (let i = this.pendingOff.length - 1; i >= 0; i -= 1) {
      const off = this.pendingOff[i]!;
      if (off.frame >= blockEnd) continue;
      for (let v = 0; v < MAX_VOICES_PER_CHANNEL; v += 1) {
        if (this.voiceActive(v) && this.voiceNote(v) === off.note) {
          if (off.frame <= blockStart) this.voiceStartRelease(v);
          else this.voiceSetReleaseFrame(v, Math.min(this.voiceReleaseFrame(v), off.frame));
        }
      }
      // Swap-pop: splice() allocates a removed-elements array every block.
      const last = this.pendingOff.length - 1;
      this.pendingOff[i] = this.pendingOff[last]!;
      this.pendingOff.pop();
    }

    for (let v = 0; v < MAX_VOICES_PER_CHANNEL; v += 1) {
      if (this.voiceActive(v) && this.voiceReleaseFrame(v) <= blockEnd) {
        this.voiceStartRelease(v);
        this.voiceSetReleaseFrame(v, RELEASE_NEVER);
      }
    }

    for (let i = this.pendingOn.length - 1; i >= 0; i -= 1) {
      const on = this.pendingOn[i]!;
      if (on.frame >= blockEnd) continue;
      const voiceIndex = this.allocVoice();
      if (!this.voiceActive(voiceIndex)) this.activeVoices += 1;
      this.voiceNoteOn(voiceIndex, on.note, on.velocity, on.frame, on.pan);
      const last = this.pendingOn.length - 1;
      this.pendingOn[i] = this.pendingOn[last]!;
      this.pendingOn.pop();
    }

    for (let v = 0; v < MAX_VOICES_PER_CHANNEL; v += 1) {
      if (!this.voiceActive(v)) continue;
      const from = Math.max(0, this.voiceStartFrame(v) - blockStart);
      if (from >= RENDER_QUANTUM) continue;
      const alive = this.renderVoice(v, outL, outR, from);
      if (!alive) this.activeVoices -= 1;
    }
    if (this.activeVoices < 0) this.activeVoices = 0;

    if (this.wasm) {
      const wOutL = this.wasm.outL();
      const wOutR = this.wasm.outR();
      const frames = Math.min(outL.length, RENDER_QUANTUM);
      for (let i = 0; i < frames; i += 1) {
        outL[i] = wOutL[i]!;
        if (outR !== outL) outR[i] = wOutR[i]!;
      }
    }

    return true;
  }
}

registerProcessor('dawpup-synth', SynthProcessor);
