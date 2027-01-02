import type { AutomationClip } from './automation';

// Project data model.
//
// Design note: step-sequencer steps are NOT a separate store of data. A step is
// simply a note whose start lands on a 16th-note boundary, exactly like other DAWs, where
// the step grid writes notes into the channel's piano roll. That keeps the two
// editors perfectly in sync and makes copy/paste, undo and serialisation trivial.

export type Id = number;

export type Waveform = 'sine' | 'triangle' | 'saw' | 'square' | 'noise';

/** Oscillator architecture. */
export type SynthModel = 'analog' | 'fm' | 'supersaw' | 'wavetable' | 'acid' | 'pluck';

export interface SynthParams {
  model: SynthModel;
  wave: Waveform;
  /** FM modulator ratio (multiple of the note frequency), 0.5..8. */
  fmRatio: number;
  /** FM modulation index, 0..8. */
  fmDepth: number;
  /** Transpose in octaves, -2..2. */
  octave: number;
  /** Unison detune in cents, 0..50. */
  detune: number;
  /** Filter cutoff in Hz. */
  cutoff: number;
  /** Filter resonance, 0..1 (mapped to Q in the DSP). */
  resonance: number;
  /** How far the envelope pushes the cutoff, 0..1. */
  envAmount: number;
  attack: number;
  /** Hold time at full level before decay, seconds. */
  hold: number;
  decay: number;
  sustain: number;
  release: number;
  /** Output gain, linear 0..1.5. */
  gain: number;
  /** Wavetable model: table index (see src/audio/dsp/wavetables.ts). */
  wtTable: number;
  /** Wavetable scan position, 0..1 across frames. */
  wtPos: number;
  /** Sweep the wavetable position on note trigger, starting at wtPos and looping. */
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

export type DeclickMode = 'out' | 'transient' | 'generic' | 'smooth' | 'crossfade' | 'none';
export type StretchMode = 'resample' | 'stretch' | 'auto';
export type SamplerFilterType = 'lowpass' | 'highpass' | 'bandpass';
export type ArpMode = 'off' | 'up' | 'down' | 'updown' | 'random';

export interface SamplerParams {
  /** MIDI key the sample plays at its natural pitch. */
  rootKey: number;
  gain: number;
  reversed: boolean;
  /** Playback start offset, 0..1 of the sample length (automatable). */
  startOffset: number;
  /** Ignore note pitch (one-shot pads / drum channels). */
  pitchLock: boolean;
  /** Amp envelope: attack/hold/decay/sustain/release in seconds / 0..1. */
  attack: number;
  hold: number;
  decay: number;
  sustain: number;
  release: number;
  // --- DAW SMP: Playback / Loop / Declick ---
  /** Trims sample data from start (0..0.95) - precomputed SMP START. */
  smpStart?: number;
  /** Trims sample data length (0.05..1) - precomputed LENGTH. */
  length?: number;
  /** Precomputed fade-in (0..1 of sample). */
  fadeIn?: number;
  /** Precomputed fade-out (0..1 of sample). */
  fadeOut?: number;
  /** Precomputed crossfade loop blend (0..1). */
  crossfade?: number;
  /** Precomputed silence trim threshold (0..1). */
  trim?: number;
  declickMode?: DeclickMode;
  loopEnabled?: boolean;
  loopStart?: number;
  loopEnd?: number;
  pingPong?: boolean;
  // --- DAW SMP: Time Stretching / Pitch ---
  /** Pitch shift in semitones (-24..+24). */
  pitchShift?: number;
  /** Time multiplier (0.25..4, 1 = normal). */
  timeMul?: number;
  stretchMode?: StretchMode;
  // --- DAW SMP: Precomputed Tools ---
  dcOffset?: boolean;
  reversePolarity?: boolean;
  normalize?: boolean;
  fadeStereo?: boolean;
  swapStereo?: boolean;
  // --- DAW SMP: Precomputed Effects ---
  /** Precomputed boost gain (0..1 to 0..+18 dB). */
  boost?: number;
  /** Hard-clip boosted sample at 0 dB. */
  clip?: boolean;
  /** Bipolar tilt EQ (-1..+1). */
  eqTilt?: number;
  /** Ring modulation mix (0..1) and frequency (20..4000 Hz). */
  rmMix?: number;
  rmFreq?: number;
  /** Precomputed lowpass cutoff (0..1, 1 = open) & resonance (0..1). */
  preCut?: number;
  preRes?: number;
  /** Pogo pitch bend (-1..+1). */
  pogo?: number;
  /** Haas stereo delay (-1..+1, +/- 25 ms). */
  stereoDelay?: number;
  // --- DAW INS: Envelope / Filter / Mod X-Y ---
  /** When false (DAW default for drums), sample plays full one-shot ignoring note-off; when true, AHDSR gates it. */
  volEnvEnabled?: boolean;
  filterType?: SamplerFilterType;
  /** Real-time channel filter cutoff (Mod X, 0..1 to 40 Hz..20 kHz). */
  modX?: number;
  /** Real-time channel filter resonance (Mod Y, 0..1). */
  modY?: number;
  /** Filter envelope modulation amount (-1..+1). */
  filterEnvAmt?: number;
  /** Pitch envelope modulation amount in semitones (-24..+24). */
  pitchEnvAmt?: number;
  // --- DAW MISC: Cut Groups / Polyphony / Arp ---
  /** Cut group this channel belongs to (0 = off). */
  cutGroup?: number;
  /** Cut group that chokes this channel (0 = off). */
  cutBy?: number;
  /** Maximum simultaneous voices (0 = unlimited, 1..16). */
  polyphony?: number;
  /** Monophonic mode (1 voice). */
  mono?: boolean;
  /** Portamento glide time in seconds (0..0.5). */
  portamento?: number;
  arpMode?: ArpMode;
  /** Arp octave range (1..4). */
  arpRange?: number;
  /** Arp step division in 16th steps (0.5..4, default 1 = 1/16). */
  arpSpeed?: number;
}

export type ChannelKind = 'synth' | 'sampler' | 'slicer';

export interface Channel {
  id: Id;
  name: string;
  kind: ChannelKind;
  color: string;
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  /** Mixer track index, or -1 for "straight to master". */
  mixerTrack: number;
  /** Note used by step-sequencer triggers. */
  rootKey: number;
  /** Built-in sample id or user-loaded sample key. */
  sampleId: string | null;
  synth: SynthParams;
  sampler: SamplerParams;
  /** Optional slice map for break chopping; keys start at the channel root key. */
  slicer?: {
    slices: number[];
    mode: 'grid' | 'transient';
  };
}

export interface Note {
  id: Id;
  /** MIDI key 0..127. */
  key: number;
  /** Start position in ticks from the pattern start. */
  start: number;
  /** Length in ticks. */
  length: number;
  /** 0..1 */
  velocity: number;
  /** Stereo pan, -1 (left) .. 1 (right). Defaults to centre. */
  pan?: number;
  /** Muted notes stay editable but do not play (other DAWs' "mute removed steps"). */
  mute?: boolean;
}

export interface Lane {
  notes: Note[];
}

export interface Pattern {
  id: Id;
  name: string;
  color: string;
  /** Pattern length in bars (used when `autoLength === false`). */
  bars: number;
  /**
   * other-DAW-style Auto pattern length: when true/undefined the loop follows the last
   * bar that contains notes; false pins the length to `bars`.
   */
  autoLength?: boolean;
  /** Per-channel note lanes, keyed by channel id. */
  lanes: Record<string, Lane>;
}

export interface Clip {
  id: Id;
  patternId: Id;
  /** Playlist track index. */
  track: number;
  start: number;
  length: number;
  /**
   * Ticks trimmed from the start of the pattern (other-DAW-style left-edge trim). The
   * pattern timeline is anchored at `start - offset`, so trimming the left edge
   * skips the pattern's beginning instead of shifting its notes.
   */
  offset?: number;
}

/** A sample placed on the playlist timeline (other DAWs' audio clip). */
export interface AudioClip {
  id: Id;
  /** Playlist track index; also routes to the same-numbered mixer insert. */
  track: number;
  start: number;
  /** Length in ticks. */
  length: number;
  sampleId: string;
  /** Seconds into the sample where playback begins. */
  offset: number;
  gain: number;
  reversed: boolean;
  /** Time-stretch factor: 2 = twice as fast (half the audio length). */
  stretch?: number;
  /** Pitch shift in semitones (duration preserved). */
  pitch?: number;
  /** Mixer route override: -1 = straight to master, undefined = same-numbered track. */
  route?: number;
  /** Linear fade-in length in seconds (0 = off). */
  fadeIn?: number;
  /** Linear fade-out length in seconds (0 = off). */
  fadeOut?: number;
}

export type FxType =
  | 'eq3'
  | 'filter'
  | 'delay'
  | 'pingpong'
  | 'reverb'
  | 'chorus'
  | 'flanger'
  | 'phaser'
  | 'bitcrush'
  | 'distortion'
  | 'compressor'
  | 'limiter'
  | 'ott'
  | 'grossbeat'
  | 'lovefilter'
  | 'ringmod'
  | 'tremolo'
  | 'wavefolder'
  | 'custom';

export interface Fx {
  id: Id;
  type: FxType;
  enabled: boolean;
  /** Insert output level, 0..1.5. */
  gain: number;
  /** Parameter values keyed by ParamDef.key. */
  params: Record<string, number>;
  /** Persisted custom WASM module as base64 (custom inserts only). */
  wasm?: string;
  /** Runtime-only: the user approved running this session's WASM module. */
  wasmTrusted?: boolean;
  /** Plugin-specific numeric data (e.g. Gross Beat mapping envelopes). */
  data?: Record<string, number[]>;
}

export interface Send {
  id: Id;
  /** Destination mixer track index. */
  track: number;
  /** Post-fader send level, 0..1. */
  amount: number;
  /** Sidechain sends feed a compressor's detector without being heard. */
  sidechain?: boolean;
  /** High-pass cutoff for the sidechain detector in Hz (20 = off). */
  detectorHpf?: number;
  /** Pre-fader send (taps before the track volume fader). */
  preFader?: boolean;
}

export interface MixerTrack {
  id: Id;
  name: string;
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  fx: Fx[];
  sends: Send[];
  /** Whether this track outputs to the Master bus (default true; false = bus/submix routing only). */
  routeToMaster?: boolean;
  /** DAW Stereo Separation: -1 = 100% merged mono, 0 = normal, +1 = 100% separated wide. */
  stereoSep?: number;
  /** Phase invert (DAW Reverse Polarity). */
  reversePolarity?: boolean;
  /** Swap Left and Right channels (DAW Swap Stereo). */
  swapStereo?: boolean;
  /** Frozen tracks play their bounced audio clip instead of the live channels. */
  frozen?: boolean;
  /** Sample id of the frozen bounce (audio clip reference). */
  bounceSampleId?: string;
}

export interface LoopRegion {
  enabled: boolean;
  start: number;
  end: number;
}

export type TrackMode = 'unassigned' | 'instrument' | 'audio';

export interface PlaylistTrack {
  id: Id;
  name: string;
  color: string;
  mute: boolean;
  solo: boolean;
  /** DAW track mode: free, or linked to a channel (instrument) / audio clips. */
  mode: TrackMode;
  /** Channel linked to an instrument-mode track (null when unlinked). */
  linkedChannelId?: Id | null;
}

export interface Project {
  schemaVersion: 1;
  name: string;
  bpm: number;
  /** Global swing, 0..1 (1 = full triplet feel on odd 16ths). */
  swing: number;
  /** Metronome click during playback. */
  metronome: boolean;
  /** Metronome click base frequency in Hz. */
  metronomePitch: number;
  /** Bars of metronome count-in before playback/recording starts (0 = off). */
  countIn: number;
  patterns: Pattern[];
  channels: Channel[];
  mixerTracks: MixerTrack[];
  playlist: PlaylistTrack[];
  clips: Clip[];
  audioClips: AudioClip[];
  automationClips: AutomationClip[];
  loop: LoopRegion;
  masterVolume: number;
  /** Insert chain on the master bus, before the fixed limiter. */
  masterFx: Fx[];
  nextId: Id;
  selectedPatternId: Id;
}

export type PlayMode = 'pattern' | 'song';

export interface TransportState {
  playing: boolean;
  mode: PlayMode;
  /** Song position in ticks (absolute, from song start). */
  position: number;
  recording: boolean;
}

export type ChangeTopic =
  | 'project'
  | 'pattern'
  | 'channels'
  | 'mixer'
  | 'playlist'
  | 'transport'
  | 'selection'
  | 'status'
  | 'all';

export interface DeepPartialProject {
  [key: string]: unknown;
}
