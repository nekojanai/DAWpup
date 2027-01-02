import type { Waveform } from '../dsp/voice';
import type { ParamPoint } from '../dsp/paramlane';

export interface SynthParamsMessage {
  model: 'analog' | 'fm' | 'supersaw' | 'wavetable' | 'acid' | 'pluck';
  wave: Waveform;
  fmRatio: number;
  fmDepth: number;
  detuneCents: number;
  cutoff: number;
  resonance: number;
  envAmount: number;
  attack: number;
  hold: number;
  decay: number;
  sustain: number;
  release: number;
  gain: number;
  wtTable: number;
  wtPos: number;
  wtSweep: boolean;
  wtSweepRate: number;
  wtWarpMode: number;
  wtWarp: number;
  wtSub: number;
  wtNoise: number;
  wtUnison: number;
}

/** One event inside a batched synth message (cutting MessagePort IPC overhead). */
export interface SynthBatchEvent {
  on: boolean;
  note: number;
  velocity?: number;
  when: number;
  pan?: number;
}

/** Messages main thread to synth AudioWorklet. */
export type SynthMessage =
  | { type: 'noteOn'; note: number; velocity: number; when: number; pan?: number }
  | { type: 'noteOff'; note: number; when: number }
  | { type: 'notes'; events: SynthBatchEvent[] }
  | { type: 'params'; params: SynthParamsMessage }
  | { type: 'automation'; param: string; points: ParamPoint[] }
  | { type: 'allNotesOff'; when: number }
  | { type: 'dispose' };

export const MAX_VOICES_PER_CHANNEL = 16;
