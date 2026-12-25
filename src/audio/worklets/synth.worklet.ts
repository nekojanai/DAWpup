import { DEFAULT_VOICE_PARAMS, Voice, type VoiceParams } from '../dsp/voice';
import { ParamLane } from '../dsp/paramlane';
import { MAX_VOICES_PER_CHANNEL, type SynthMessage, type SynthParamsMessage } from './protocol';

const RENDER_QUANTUM = 128;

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

  constructor() {
    super();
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
          for (let i = 0; i < this.voices.length; i += 1) {
            const v = this.voices[i]!;
            if (v.active) v.startRelease();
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
  }

  private allocVoice(): Voice {
    let oldest: Voice | null = null;
    for (let i = 0; i < this.voices.length; i += 1) {
      const voice = this.voices[i]!;
      if (!voice.active) return voice;
      if (!oldest) oldest = voice;
    }
    return oldest ?? this.voices[0]!;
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
      for (let v = 0; v < this.voices.length; v += 1) {
        const voice = this.voices[v]!;
        if (voice.active && voice.note === off.note) {
          if (off.frame <= blockStart) voice.startRelease();
          else voice.releaseFrame = Math.min(voice.releaseFrame, off.frame);
        }
      }
      // Swap-pop: splice() allocates a removed-elements array every block.
      const last = this.pendingOff.length - 1;
      this.pendingOff[i] = this.pendingOff[last]!;
      this.pendingOff.pop();
    }

    for (let v = 0; v < this.voices.length; v += 1) {
      const voice = this.voices[v]!;
      if (voice.active && voice.releaseFrame <= blockEnd) {
        voice.startRelease();
        voice.releaseFrame = Number.POSITIVE_INFINITY;
      }
    }

    for (let i = this.pendingOn.length - 1; i >= 0; i -= 1) {
      const on = this.pendingOn[i]!;
      if (on.frame >= blockEnd) continue;
      const voice = this.allocVoice();
      if (!voice.active) this.activeVoices += 1;
      voice.start(on.note, on.velocity, on.frame, on.pan);
      voice.updateOscillator(this.params);
      const last = this.pendingOn.length - 1;
      this.pendingOn[i] = this.pendingOn[last]!;
      this.pendingOn.pop();
    }

    for (let v = 0; v < this.voices.length; v += 1) {
      const voice = this.voices[v]!;
      if (!voice.active) continue;
      const from = Math.max(0, voice.startFrame - blockStart);
      if (from >= RENDER_QUANTUM) continue;
      const alive = voice.render(this.params, outL, outR, from);
      if (!alive) this.activeVoices -= 1;
    }
    if (this.activeVoices < 0) this.activeVoices = 0;

    return true;
  }
}

registerProcessor('dawpup-synth', SynthProcessor);
