import {
  CHANNEL_COLORS,
  DEFAULT_BPM,
  MIDDLE_C,
  MIXER_TRACK_COUNT,
  PATTERN_COLORS,
  PLAYLIST_TRACK_COUNT,
  TICKS_PER_BAR,
  TICKS_PER_STEP,
} from './constants';
import { FX_TYPES, createFx, migrateLegacyFxParams } from './fx';
import { clampDetectorHpf, sanitizeSends } from './routing';import { normalizeSlices } from './slicer';
import { AUTOMATION_KINDS, sortPoints, type AutomationClip, type AutomationPoint, type AutomationTargetKind } from './automation';
import { addNote, ensureLane } from './notes';
import type {
  Channel,
  ChannelKind,
  Clip,
  FxType,
  MixerTrack,
  Pattern,
  PlaylistTrack,
  Project,
  SamplerParams,
  SynthParams,
} from './types';
import { allocId, clamp } from './util';

export const BUILTIN_SAMPLES = [
  { id: 'kick', label: 'Kick 808', category: 'Drums' },
  { id: 'kick808', label: 'Kick Long', category: 'Drums' },
  { id: 'snare', label: 'Snare Tight', category: 'Drums' },
  { id: 'snare808', label: 'Snare 808', category: 'Drums' },
  { id: 'clap', label: 'Clap Wide', category: 'Drums' },
  { id: 'hatClosed', label: 'Hat Closed', category: 'Drums' },
  { id: 'hatOpen', label: 'Hat Open', category: 'Drums' },
  { id: 'shaker', label: 'Shaker', category: 'Percussion' },
  { id: 'rim', label: 'Rimshot', category: 'Percussion' },
  { id: 'tom', label: 'Tom Low', category: 'Percussion' },
  { id: 'conga', label: 'Conga', category: 'Percussion' },
  { id: 'cowbell', label: 'Cowbell', category: 'Percussion' },
  { id: 'ride', label: 'Ride Cymbal', category: 'Percussion' },
  { id: 'zap', label: 'Laser Zap', category: 'FX' },
  { id: 'sweep', label: 'Noise Sweep', category: 'FX' },
  { id: 'kick909', label: '909 Kick', category: 'TR-909' },
  { id: 'snare909', label: '909 Snare', category: 'TR-909' },
  { id: 'clap909', label: '909 Clap', category: 'TR-909' },
  { id: 'hat909Closed', label: '909 Hat Closed', category: 'TR-909' },
  { id: 'hat909Open', label: '909 Hat Open', category: 'TR-909' },
  { id: 'rim909', label: '909 Rim', category: 'TR-909' },
  { id: 'tom909', label: '909 Tom', category: 'TR-909' },
  { id: 'crash909', label: '909 Crash', category: 'TR-909' },
  { id: 'kick707', label: '707 Kick', category: 'TR-707/606' },
  { id: 'snare707', label: '707 Snare', category: 'TR-707/606' },
  { id: 'hat707', label: '707 Hat', category: 'TR-707/606' },
  { id: 'clap707', label: '707 Clap', category: 'TR-707/606' },
  { id: 'rim707', label: '707 Rim', category: 'TR-707/606' },
  { id: 'tom707', label: '707 Tom', category: 'TR-707/606' },
  { id: 'kick606', label: '606 Kick', category: 'TR-707/606' },
  { id: 'snare606', label: '606 Snare', category: 'TR-707/606' },
  { id: 'hat606', label: '606 Hat', category: 'TR-707/606' },
  { id: 'tom606', label: '606 Tom', category: 'TR-707/606' },
  { id: 'kickLinn', label: 'Linn Kick', category: 'LinnDrum' },
  { id: 'snareLinn', label: 'Linn Snare', category: 'LinnDrum' },
  { id: 'hatLinn', label: 'Linn Hat', category: 'LinnDrum' },
  { id: 'tomLinn', label: 'Linn Tom', category: 'LinnDrum' },
  { id: 'rideLinn', label: 'Linn Ride', category: 'LinnDrum' },
  { id: 'kickCR78', label: 'CR-78 Kick', category: 'CR-78' },
  { id: 'snareCR78', label: 'CR-78 Snare', category: 'CR-78' },
  { id: 'hatCR78', label: 'CR-78 Hat', category: 'CR-78' },
  { id: 'rimCR78', label: 'CR-78 Rim', category: 'CR-78' },
  { id: 'congaCR78', label: 'CR-78 Conga', category: 'CR-78' },
  { id: 'tambourineCR78', label: 'CR-78 Tambourine', category: 'CR-78' },
  { id: 'amenBreak', label: 'Amen Break 170', category: 'Breaks' },
  { id: 'thinkBreak', label: 'Breakbeat 170', category: 'Breaks' },
] as const;

export type BuiltinSampleId = (typeof BUILTIN_SAMPLES)[number]['id'];

export const MIXER_TRACK_NAMES = ['Kick', 'Clap', 'Hats', 'Bass', 'Lead', 'Pad'];
export const PLAYLIST_TRACK_NAMES = ['Drums', 'Percussion', 'Bass', 'Lead', 'Pads', 'FX', 'Vox', 'Audio'];
export const PLAYLIST_TRACK_COLORS = [
  '#5b9bd5',
  '#70c070',
  '#e6a23c',
  '#d06fa8',
  '#9b7ad6',
  '#4fc3c7',
  '#d96a5a',
  '#b8b04a',
];

export function defaultSynthParams(): SynthParams {
  return {
    model: 'analog',
    wave: 'saw',
    fmRatio: 2,
    fmDepth: 2.5,
    octave: 0,
    detune: 8,
    cutoff: 4200,
    resonance: 0.18,
    envAmount: 0.4,
    attack: 0.005,
    hold: 0,
    decay: 0.18,
    sustain: 0.6,
    release: 0.18,
    gain: 0.7,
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
}

export function defaultSamplerParams(): SamplerParams {
  return {
    rootKey: MIDDLE_C,
    gain: 0.9,
    reversed: false,
    startOffset: 0,
    pitchLock: false,
    attack: 0.002,
    hold: 0,
    decay: 0.4,
    sustain: 1,
    release: 0.06,
    smpStart: 0,
    length: 1,
    fadeIn: 0,
    fadeOut: 0,
    crossfade: 0,
    trim: 0,
    declickMode: 'out',
    loopEnabled: false,
    loopStart: 0,
    loopEnd: 1,
    pingPong: false,
    pitchShift: 0,
    timeMul: 1,
    stretchMode: 'resample',
    dcOffset: false,
    reversePolarity: false,
    normalize: false,
    fadeStereo: false,
    swapStereo: false,
    boost: 0,
    clip: false,
    eqTilt: 0,
    rmMix: 0,
    rmFreq: 440,
    preCut: 1,
    preRes: 0,
    pogo: 0,
    stereoDelay: 0,
    volEnvEnabled: true,
    filterType: 'lowpass',
    modX: 1,
    modY: 0,
    filterEnvAmt: 0,
    pitchEnvAmt: 0,
    cutGroup: 0,
    cutBy: 0,
    polyphony: 0,
    mono: false,
    portamento: 0,
    arpMode: 'off',
    arpRange: 1,
    arpSpeed: 1,
  };
}

export function createChannel(
  project: Project,
  init: {
    name: string;
    kind?: ChannelKind;
    sampleId?: string | null;
    color?: string;
    mixerTrack?: number;
    rootKey?: number;
    synth?: Partial<SynthParams>;
    sampler?: Partial<SamplerParams>;
  },
): Channel {
  const id = allocId(project);
  const paletteIndex = project.channels.length % CHANNEL_COLORS.length;
  const channel: Channel = {
    id,
    name: init.name,
    kind: init.kind ?? (init.sampleId ? 'sampler' : 'synth'),
    color: init.color ?? CHANNEL_COLORS[paletteIndex],
    volume: 0.8,
    pan: 0,
    mute: false,
    solo: false,
    mixerTrack: init.mixerTrack ?? -1,
    rootKey: init.rootKey ?? MIDDLE_C,
    sampleId: init.sampleId ?? null,
    synth: { ...defaultSynthParams(), ...init.synth },
    sampler: { ...defaultSamplerParams(), ...init.sampler },
  };
  project.channels.push(channel);
  return channel;
}

export function createPattern(project: Project, name?: string): Pattern {
  const id = allocId(project);
  const pattern: Pattern = {
    id,
    name: name ?? `Pattern ${project.patterns.length + 1}`,
    color: PATTERN_COLORS[project.patterns.length % PATTERN_COLORS.length],
    bars: 4,
    autoLength: true,
    lanes: {},
  };
  project.patterns.push(pattern);
  return pattern;
}

export function createMixerTracks(): MixerTrack[] {
  const tracks: MixerTrack[] = [];
  for (let i = 0; i < MIXER_TRACK_COUNT; i += 1) {
    tracks.push({
      id: i + 1,
      name: MIXER_TRACK_NAMES[i] ?? `Track ${i + 1}`,
      volume: 0.8,
      pan: 0,
      mute: false,
      solo: false,
      fx: [],
      sends: [],
    });
  }
  return tracks;
}

export function createPlaylistTracks(): PlaylistTrack[] {
  const tracks: PlaylistTrack[] = [];
  for (let i = 0; i < PLAYLIST_TRACK_COUNT; i += 1) {
    tracks.push({
      id: i + 1,
      name: PLAYLIST_TRACK_NAMES[i] ?? `Track ${i + 1}`,
      color: PLAYLIST_TRACK_COLORS[i % PLAYLIST_TRACK_COLORS.length]!,
      mute: false,
      solo: false,
      mode: 'unassigned',
      linkedChannelId: null,
    });
  }
  return tracks;
}

function addSteps(
  project: Project,
  pattern: Pattern,
  channel: Channel,
  steps: number[],
  velocity = 0.78,
): void {
  for (const step of steps) {
    addNote(project, pattern, channel.id, {
      key: channel.rootKey,
      start: step * TICKS_PER_STEP,
      length: TICKS_PER_STEP,
      velocity,
    });
  }
}

function buildBeatPattern(project: Project, pattern: Pattern, channels: Record<string, Channel>): void {
  const barSteps = 16;
  const kick: number[] = [];
  const clap: number[] = [];
  const closed: number[] = [];
  const open: number[] = [];
  for (let bar = 0; bar < pattern.bars; bar += 1) {
    const base = bar * barSteps;
    kick.push(base, base + 4, base + 8, base + 12);
    if (bar % 2 === 1) kick.push(base + 14);
    clap.push(base + 4, base + 12);
    for (let s = 0; s < barSteps; s += 2) closed.push(base + s);
    open.push(base + 14);
  }
  addSteps(project, pattern, channels.kick!, kick, 0.92);
  addSteps(project, pattern, channels.clap!, clap, 0.7);
  addSteps(project, pattern, channels.hatClosed!, closed, 0.55);
  addSteps(project, pattern, channels.hatOpen!, open, 0.45);

  // A-minor bass riff.
  const riff: Array<[number, number, number]> = [
    [0, 45, 6], [6, 45, 2], [8, 48, 6], [12, 52, 2],
    [16, 43, 6], [22, 43, 2], [24, 47, 6], [28, 50, 2],
    [32, 41, 6], [38, 41, 2], [40, 45, 6], [44, 48, 2],
    [48, 43, 6], [54, 43, 2], [56, 47, 6], [60, 50, 2],
  ];
  for (const [start, key, len] of riff) {
    addNote(project, pattern, channels.bass!.id, {
      key,
      start: start * TICKS_PER_STEP,
      length: len * TICKS_PER_STEP,
      velocity: 0.85,
    });
  }
}

function buildHookPattern(project: Project, pattern: Pattern, channels: Record<string, Channel>): void {
  buildBeatPattern(project, pattern, channels);

  // Lead: eight-bar phrase compressed into four bars, 8th/16th mix.
  const lead: Array<[number, number, number]> = [
    [0, 76, 1], [2, 74, 1], [4, 72, 2], [8, 69, 3], [14, 72, 1],
    [16, 72, 1], [18, 74, 1], [20, 76, 2], [24, 79, 3], [30, 76, 1],
    [32, 72, 1], [34, 74, 1], [36, 76, 2], [40, 81, 3], [46, 79, 1],
    [48, 74, 1], [50, 76, 1], [52, 79, 2], [56, 76, 4],
  ];
  for (const [start, key, len] of lead) {
    addNote(project, pattern, channels.lead!.id, {
      key,
      start: start * TICKS_PER_STEP,
      length: Math.max(1, len * TICKS_PER_STEP),
      velocity: 0.82,
    });
  }

  // Pads: Am, F, C, G - one chord per bar.
  const chords: number[][] = [
    [57, 60, 64],
    [53, 57, 60],
    [52, 55, 59],
    [55, 59, 62],
  ];
  for (let bar = 0; bar < pattern.bars; bar += 1) {
    const chord = chords[bar % chords.length]!;
    for (const key of chord) {
      addNote(project, pattern, channels.pad!.id, {
        key,
        start: bar * 16 * TICKS_PER_STEP,
        length: 16 * TICKS_PER_STEP,
        velocity: 0.4,
      });
    }
  }
}

function makeClip(project: Project, pattern: Pattern, track: number, startBar: number, bars: number): Clip {
  const clip: Clip = {
    id: allocId(project),
    patternId: pattern.id,
    track,
    start: startBar * TICKS_PER_BAR,
    length: bars * TICKS_PER_BAR,
  };
  project.clips.push(clip);
  return clip;
}

export function createProject(name = 'DAWpup Demo'): Project {
  const project: Project = {
    schemaVersion: 1,
    name,
    bpm: DEFAULT_BPM,
    swing: 0,
    metronome: false,
    metronomePitch: 1180,
    countIn: 0,
    patterns: [],
    channels: [],
    mixerTracks: createMixerTracks(),
    playlist: createPlaylistTracks(),
    clips: [],
    audioClips: [],
    automationClips: [],
    loop: { enabled: true, start: 0, end: 16 * TICKS_PER_BAR },
    masterVolume: 0.85,
    masterFx: [],
    nextId: 1,
    selectedPatternId: 0,
  };

  const kick = createChannel(project, { name: 'Kick', sampleId: 'kick', mixerTrack: 0, color: '#e6a23c' });
  const clap = createChannel(project, { name: 'Clap', sampleId: 'clap', mixerTrack: 1, color: '#d96a5a' });
  const hatClosed = createChannel(project, {
    name: 'Hat Closed',
    sampleId: 'hatClosed',
    mixerTrack: 2,
    color: '#b8b04a',
  });
  const hatOpen = createChannel(project, {
    name: 'Hat Open',
    sampleId: 'hatOpen',
    mixerTrack: 2,
    color: '#b8b04a',
  });
  const bass = createChannel(project, {
    name: 'Bass',
    mixerTrack: 3,
    color: '#5b9bd5',
    rootKey: 45,
    synth: {
      wave: 'saw',
      cutoff: 900,
      resonance: 0.25,
      envAmount: 0.55,
      attack: 0.004,
      hold: 0,
      decay: 0.14,
      sustain: 0.35,
      release: 0.09,
      gain: 0.85,
      detune: 4,
      octave: -1,
    },
  });
  const lead = createChannel(project, {
    name: 'Lead',
    mixerTrack: 4,
    color: '#d06fa8',
    rootKey: 72,
    synth: {
      wave: 'square',
      cutoff: 5200,
      resonance: 0.22,
      envAmount: 0.5,
      attack: 0.006,
      hold: 0,
      decay: 0.22,
      sustain: 0.45,
      release: 0.25,
      gain: 0.45,
      detune: 10,
      octave: 0,
    },
  });
  const pad = createChannel(project, {
    name: 'Pad',
    mixerTrack: 5,
    color: '#9b7ad6',
    rootKey: 60,
    synth: {
      wave: 'triangle',
      cutoff: 2200,
      resonance: 0.12,
      envAmount: 0.2,
      attack: 0.6,
      hold: 0,
      decay: 1.2,
      sustain: 0.7,
      release: 1.4,
      gain: 0.35,
      detune: 14,
      octave: 0,
    },
  });

  const channels: Record<string, Channel> = { kick, clap, hatClosed, hatOpen, bass, lead, pad };

  const beat = createPattern(project, 'Beat');
  buildBeatPattern(project, beat, channels);

  const hook = createPattern(project, 'Hook');
  buildHookPattern(project, hook, channels);

  project.selectedPatternId = beat.id;

  makeClip(project, beat, 0, 0, 4);
  makeClip(project, hook, 1, 4, 4);
  makeClip(project, beat, 0, 8, 4);
  makeClip(project, hook, 1, 12, 4);

  return project;
}

export function serializeProject(project: Project, pretty = true): string {
  return JSON.stringify(project, null, pretty ? 2 : 0);
}

function num(value: unknown, fallback: number, min = -Infinity, max = Infinity): number {
  return typeof value === 'number' && Number.isFinite(value) ? clamp(value, min, max) : fallback;
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

const VALID_FX: FxType[] = FX_TYPES;

/** Preserve bounded numeric plugin data (Gross Beat mapping envelopes). */
function copyFxData(target: ReturnType<typeof createFx>, raw: Record<string, unknown>): void {
  const dataRaw = raw.data;
  if (!dataRaw || typeof dataRaw !== 'object') return;
  const data: Record<string, number[]> = {};
  for (const [key, value] of Object.entries(dataRaw as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const numbers = value
      .filter((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry))
      .slice(0, 2048)
      .map((entry) => Math.round(entry * 10000) / 10000);
    if (numbers.length > 0) data[key] = numbers;
  }
  if (Object.keys(data).length > 0) target.data = data;
}

/** Hard limits so a hostile project file cannot hang the app. */
const MAX_CHANNELS = 512;
const MAX_PATTERNS = 512;
const MAX_NOTES_PER_LANE = 8192;
const MAX_CLIPS = 20000;
const MAX_AUDIO_CLIPS = 2000;
const MAX_AUTOMATION_CLIPS = 2000;

export function normalizeProject(raw: unknown): Project {
  if (!raw || typeof raw !== 'object') throw new Error('Project data is not an object');
  const src = raw as Record<string, unknown>;
  if (src.schemaVersion !== 1) {
    throw new Error(`Unsupported project schema version: ${String(src.schemaVersion)}`);
  }
  if (!Array.isArray(src.patterns) || !Array.isArray(src.channels)) {
    throw new Error('Project is missing patterns or channels');
  }

  const project: Project = {
    schemaVersion: 1,
    name: str(src.name, 'Loaded Project'),
    bpm: num(src.bpm, DEFAULT_BPM, 40, 300),
    swing: num(src.swing, 0, 0, 1),
    metronome: src.metronome === true,
    metronomePitch: clamp(num(src.metronomePitch, 1180), 200, 4000),
    countIn: Math.round(clamp(num(src.countIn, 0), 0, 4)),
    patterns: [],
    channels: [],
    mixerTracks: createMixerTracks(),
    playlist: createPlaylistTracks(),
    clips: [],
    audioClips: [],
    automationClips: [],
    loop: { enabled: false, start: 0, end: 16 * TICKS_PER_BAR },
    masterVolume: num(src.masterVolume, 0.85, 0, 1.5),
    masterFx: [],
    nextId: 1,
    selectedPatternId: 0,
  };

  const channels: Channel[] = [];
  for (const item of (src.channels as unknown[]).slice(0, MAX_CHANNELS)) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    const synthRaw = (c.synth && typeof c.synth === 'object' ? c.synth : {}) as Record<string, unknown>;
    const samplerRaw = (c.sampler && typeof c.sampler === 'object' ? c.sampler : {}) as Record<string, unknown>;
    const slicerRaw = (c.slicer && typeof c.slicer === 'object' ? c.slicer : null) as Record<string, unknown> | null;
    let slicer: Channel['slicer'];
    if (slicerRaw && Array.isArray(slicerRaw.slices)) {
      const slices = normalizeSlices(
        (slicerRaw.slices as unknown[]).filter((value): value is number => typeof value === 'number'),
      );
      if (slices.length > 1) slicer = { slices, mode: slicerRaw.mode === 'transient' ? 'transient' : 'grid' };
    }
    const defaults = defaultSynthParams();
    const samplerDefaults = defaultSamplerParams();
    const wave = ['sine', 'triangle', 'saw', 'square', 'noise'].includes(String(synthRaw.wave))
      ? (synthRaw.wave as SynthParams['wave'])
      : defaults.wave;
    const channel: Channel = {
      id: Math.round(num(c.id, channels.length + 1, 0, Number.MAX_SAFE_INTEGER)),
      name: str(c.name, 'Channel'),
      kind: c.kind === 'sampler' || c.kind === 'slicer' ? c.kind : 'synth',
      color: str(c.color, CHANNEL_COLORS[0]),
      volume: num(c.volume, 0.8, 0, 2),
      pan: num(c.pan, 0, -1, 1),
      mute: c.mute === true,
      solo: c.solo === true,
      mixerTrack: Math.round(num(c.mixerTrack, -1, -1, MIXER_TRACK_COUNT - 1)),
      rootKey: Math.round(num(c.rootKey, MIDDLE_C, 0, 127)),
      sampleId: typeof c.sampleId === 'string' ? c.sampleId : null,
      synth: {
        model:
          synthRaw.model === 'fm' ||
          synthRaw.model === 'supersaw' ||
          synthRaw.model === 'wavetable' ||
          synthRaw.model === 'acid' ||
          synthRaw.model === 'pluck'
            ? synthRaw.model
            : 'analog',
        wave,
        fmRatio: num(synthRaw.fmRatio, defaults.fmRatio, 0.5, 8),
        fmDepth: num(synthRaw.fmDepth, defaults.fmDepth, 0, 8),
        octave: num(synthRaw.octave, defaults.octave, -2, 2),
        detune: num(synthRaw.detune, defaults.detune, 0, 60),
        cutoff: num(synthRaw.cutoff, defaults.cutoff, 20, 20000),
        resonance: num(synthRaw.resonance, defaults.resonance, 0, 1),
        envAmount: num(synthRaw.envAmount, defaults.envAmount, 0, 1),
        attack: num(synthRaw.attack, defaults.attack, 0.0005, 10),
        hold: num(synthRaw.hold, defaults.hold, 0, 10),
        decay: num(synthRaw.decay, defaults.decay, 0.001, 10),
        sustain: num(synthRaw.sustain, defaults.sustain, 0, 1),
        release: num(synthRaw.release, defaults.release, 0.001, 20),
        gain: num(synthRaw.gain, defaults.gain, 0, 1.5),
        wtTable: Math.round(num(synthRaw.wtTable, defaults.wtTable, 0, 32)),
        wtPos: num(synthRaw.wtPos, defaults.wtPos, 0, 1),
        wtSweep: synthRaw.wtSweep === true,
        wtSweepRate: num(synthRaw.wtSweepRate, defaults.wtSweepRate, 0.05, 8),
        wtWarpMode: Math.round(num(synthRaw.wtWarpMode, defaults.wtWarpMode, 0, 3)),
        wtWarp: num(synthRaw.wtWarp, defaults.wtWarp, 0, 1),
        wtSub: num(synthRaw.wtSub, defaults.wtSub, 0, 1),
        wtNoise: num(synthRaw.wtNoise, defaults.wtNoise, 0, 1),
        wtUnison: Math.round(num(synthRaw.wtUnison, defaults.wtUnison, 1, 3)),
      },
      sampler: {
        rootKey: Math.round(num(samplerRaw.rootKey, samplerDefaults.rootKey, 0, 127)),
        gain: num(samplerRaw.gain, samplerDefaults.gain, 0, 2),
        reversed: samplerRaw.reversed === true,
        startOffset: num(samplerRaw.startOffset, 0, 0, 0.95),
        pitchLock: samplerRaw.pitchLock === true,
        attack: num(samplerRaw.attack, samplerDefaults.attack, 0.0005, 10),
        hold: num(samplerRaw.hold, samplerDefaults.hold, 0, 10),
        decay: num(samplerRaw.decay, num(samplerRaw.decayTime, samplerDefaults.decay, 0.001, 10), 0.001, 10),
        sustain: num(samplerRaw.sustain, samplerDefaults.sustain, 0, 1),
        release: num(samplerRaw.release, samplerDefaults.release, 0.001, 20),
        smpStart: num(samplerRaw.smpStart, 0, 0, 0.95),
        length: num(samplerRaw.length, 1, 0.05, 1),
        fadeIn: num(samplerRaw.fadeIn, 0, 0, 1),
        fadeOut: num(samplerRaw.fadeOut, 0, 0, 1),
        crossfade: num(samplerRaw.crossfade, 0, 0, 1),
        trim: num(samplerRaw.trim, 0, 0, 1),
        declickMode:
          samplerRaw.declickMode === 'out' ||
          samplerRaw.declickMode === 'transient' ||
          samplerRaw.declickMode === 'generic' ||
          samplerRaw.declickMode === 'smooth' ||
          samplerRaw.declickMode === 'crossfade' ||
          samplerRaw.declickMode === 'none'
            ? samplerRaw.declickMode
            : 'out',
        loopEnabled: samplerRaw.loopEnabled === true,
        loopStart: num(samplerRaw.loopStart, 0, 0, 0.99),
        loopEnd: num(samplerRaw.loopEnd, 1, 0.01, 1),
        pingPong: samplerRaw.pingPong === true,
        pitchShift: num(samplerRaw.pitchShift, 0, -24, 24),
        timeMul: num(samplerRaw.timeMul, 1, 0.25, 4),
        stretchMode:
          samplerRaw.stretchMode === 'stretch' || samplerRaw.stretchMode === 'auto' ? samplerRaw.stretchMode : 'resample',
        dcOffset: samplerRaw.dcOffset === true,
        reversePolarity: samplerRaw.reversePolarity === true,
        normalize: samplerRaw.normalize === true,
        fadeStereo: samplerRaw.fadeStereo === true,
        swapStereo: samplerRaw.swapStereo === true,
        boost: num(samplerRaw.boost, 0, 0, 1),
        clip: samplerRaw.clip === true,
        eqTilt: num(samplerRaw.eqTilt, 0, -1, 1),
        rmMix: num(samplerRaw.rmMix, 0, 0, 1),
        rmFreq: num(samplerRaw.rmFreq, 440, 20, 4000),
        preCut: num(samplerRaw.preCut, 1, 0, 1),
        preRes: num(samplerRaw.preRes, 0, 0, 1),
        pogo: num(samplerRaw.pogo, 0, -1, 1),
        stereoDelay: num(samplerRaw.stereoDelay, 0, -1, 1),
        volEnvEnabled: samplerRaw.volEnvEnabled !== false,
        filterType:
          samplerRaw.filterType === 'highpass' || samplerRaw.filterType === 'bandpass' ? samplerRaw.filterType : 'lowpass',
        modX: num(samplerRaw.modX, 1, 0, 1),
        modY: num(samplerRaw.modY, 0, 0, 1),
        filterEnvAmt: num(samplerRaw.filterEnvAmt, 0, -1, 1),
        pitchEnvAmt: num(samplerRaw.pitchEnvAmt, 0, -24, 24),
        cutGroup: Math.round(num(samplerRaw.cutGroup, 0, 0, 16)),
        cutBy: Math.round(num(samplerRaw.cutBy, 0, 0, 16)),
        polyphony: Math.round(num(samplerRaw.polyphony, 0, 0, 16)),
        mono: samplerRaw.mono === true,
        portamento: num(samplerRaw.portamento, 0, 0, 0.5),
        arpMode:
          samplerRaw.arpMode === 'up' ||
          samplerRaw.arpMode === 'down' ||
          samplerRaw.arpMode === 'updown' ||
          samplerRaw.arpMode === 'random'
            ? samplerRaw.arpMode
            : 'off',
        arpRange: Math.round(num(samplerRaw.arpRange, 1, 1, 4)),
        arpSpeed: num(samplerRaw.arpSpeed, 1, 0.25, 4),
      },
      slicer,
    };
    channels.push(channel);
  }
  project.channels = channels;

  const patterns: Pattern[] = [];
  for (const item of (src.patterns as unknown[]).slice(0, MAX_PATTERNS)) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    const pattern: Pattern = {
      id: Math.round(num(p.id, patterns.length + 1, 0, Number.MAX_SAFE_INTEGER)),
      name: str(p.name, 'Pattern'),
      color: str(p.color, PATTERN_COLORS[0]),
      bars: Math.round(num(p.bars, 4, 1, 64)),
      autoLength: p.autoLength !== false,
      lanes: {},
    };
    const lanesRaw = (p.lanes && typeof p.lanes === 'object' ? p.lanes : {}) as Record<string, unknown>;
    for (const [channelKey, laneRaw] of Object.entries(lanesRaw)) {
      if (!laneRaw || typeof laneRaw !== 'object') continue;
      const notesRaw = (laneRaw as Record<string, unknown>).notes;
      if (!Array.isArray(notesRaw)) continue;
      const lane = ensureLane(pattern, Number(channelKey));
      for (const noteRaw of notesRaw.slice(0, MAX_NOTES_PER_LANE)) {
        if (!noteRaw || typeof noteRaw !== 'object') continue;
        const n = noteRaw as Record<string, unknown>;
        lane.notes.push({
          id: Math.round(num(n.id, 0, 0, Number.MAX_SAFE_INTEGER)),
          key: Math.round(num(n.key, MIDDLE_C, 0, 127)),
          start: Math.round(Math.max(0, num(n.start, 0))),
          length: Math.round(Math.max(1, num(n.length, TICKS_PER_STEP))),
          velocity: num(n.velocity, 0.78, 0.01, 1),
          ...(typeof n.pan === 'number' && Number.isFinite(n.pan) ? { pan: clamp(n.pan, -1, 1) } : {}),
          ...(n.mute === true ? { mute: true } : {}),
        });
      }
      lane.notes.sort((a, b) => a.start - b.start || a.key - b.key || a.id - b.id);
    }
    patterns.push(pattern);
  }
  project.patterns = patterns;

  const clipsRaw = Array.isArray(src.clips) ? (src.clips as unknown[]).slice(0, MAX_CLIPS) : [];
  for (const item of clipsRaw) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    project.clips.push({
      id: Math.round(num(c.id, 0, 0, Number.MAX_SAFE_INTEGER)),
      patternId: Math.round(num(c.patternId, 0, 0, Number.MAX_SAFE_INTEGER)),
      track: Math.round(num(c.track, 0, 0, PLAYLIST_TRACK_COUNT - 1)),
      start: Math.round(Math.max(0, num(c.start, 0))),
      length: Math.round(Math.max(TICKS_PER_STEP, num(c.length, TICKS_PER_BAR))),
      offset: Math.round(Math.max(0, num(c.offset, 0))),
    });
  }

  const automationRaw = Array.isArray(src.automationClips)
    ? (src.automationClips as unknown[]).slice(0, MAX_AUTOMATION_CLIPS)
    : [];
  project.automationClips = [];
  for (const item of automationRaw) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    const targetRaw = (a.target && typeof a.target === 'object' ? a.target : {}) as Record<string, unknown>;
    const kind = targetRaw.kind as AutomationTargetKind;
    if (!AUTOMATION_KINDS.includes(kind)) continue;
    const length = Math.max(TICKS_PER_STEP, Math.round(num(a.length, TICKS_PER_BAR)));
    const pointsRaw = Array.isArray(a.points) ? (a.points as unknown[]) : [];
    const points = pointsRaw
      .map((pointRaw): AutomationPoint | null => {
        if (!pointRaw || typeof pointRaw !== 'object') return null;
        const point = pointRaw as Record<string, unknown>;
        return {
          tick: Math.round(clamp(num(point.tick, 0), 0, length)),
          value: clamp(num(point.value, 0.5), 0, 1),
          curve: point.curve === 'exp' || point.curve === 'step' ? point.curve : undefined,
        };
      })
      .filter((point): point is AutomationPoint => point !== null);
    if (points.length === 0) points.push({ tick: 0, value: 0.5 }, { tick: length, value: 0.5 });
    sortPoints(points);
    const clip: AutomationClip = {
      id: Math.round(num(a.id, 0, 0, Number.MAX_SAFE_INTEGER)),
      track: Math.round(num(a.track, 0, 0, PLAYLIST_TRACK_COUNT - 1)),
      start: Math.round(Math.max(0, num(a.start, 0))),
      length,
      target: {
        kind,
        track: Math.round(num(targetRaw.track, 0, 0, MIXER_TRACK_COUNT - 1)),
        channelId: Math.round(num(targetRaw.channelId, 0, 0, Number.MAX_SAFE_INTEGER)),
        fxId: Math.round(num(targetRaw.fxId, 0, 0, Number.MAX_SAFE_INTEGER)),
        sendId: Math.round(num(targetRaw.sendId, 0, 0, Number.MAX_SAFE_INTEGER)),
        paramKey: typeof targetRaw.paramKey === 'string' ? targetRaw.paramKey : undefined,
      },
      points,
    };
    project.automationClips.push(clip);
  }

  const audioRaw = Array.isArray(src.audioClips) ? (src.audioClips as unknown[]).slice(0, MAX_AUDIO_CLIPS) : [];
  project.audioClips = [];
  for (const item of audioRaw) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    const sampleId = str(a.sampleId, '').trim();
    if (!sampleId) continue;
    project.audioClips.push({
      id: Math.round(num(a.id, 0, 0, Number.MAX_SAFE_INTEGER)),
      track: Math.round(num(a.track, 0, 0, PLAYLIST_TRACK_COUNT - 1)),
      start: Math.round(Math.max(0, num(a.start, 0))),
      length: Math.max(TICKS_PER_STEP, Math.round(num(a.length, TICKS_PER_BAR))),
      sampleId,
      offset: Math.max(0, num(a.offset, 0)),
      gain: clamp(num(a.gain, 1), 0, 2),
      reversed: a.reversed === true,
      stretch: clamp(num(a.stretch, 1), 0.25, 4),
      pitch: clamp(num(a.pitch, 0), -24, 24),
      route: a.route === -1 ? -1 : a.route === undefined ? undefined : Math.round(clamp(num(a.route, 0), 0, MIXER_TRACK_COUNT - 1)),
      fadeIn: clamp(num(a.fadeIn, 0), 0, 10),
      fadeOut: clamp(num(a.fadeOut, 0), 0, 10),
    });
  }

  const rawTracks = Array.isArray(src.mixerTracks) ? (src.mixerTracks as unknown[]) : [];
  const defaultsTracks = createMixerTracks();
  project.mixerTracks = defaultsTracks.map((fallback, i) => {
    const raw = rawTracks[i];
    const t = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const fx: MixerTrack['fx'] = [];
    if (Array.isArray(t.fx)) {
      for (const fxRaw of t.fx as unknown[]) {
        if (!fxRaw || typeof fxRaw !== 'object') continue;
        const f = fxRaw as Record<string, unknown>;
        if (!VALID_FX.includes(f.type as FxType)) continue;
        const def = createFx(f.type as FxType, Math.round(num(f.id, i * 100 + fx.length + 1)));
        const paramsRaw = (f.params && typeof f.params === 'object' ? f.params : {}) as Record<string, unknown>;
        for (const key of Object.keys(def.params)) {
          def.params[key] = num(paramsRaw[key], def.params[key] ?? 0);
        }
        migrateLegacyFxParams(def.type, paramsRaw, def.params);
        def.enabled = f.enabled !== false;
        def.gain = clamp(num(f.gain, 1), 0, 1.5);
        if (typeof f.wasm === 'string' && f.wasm.length > 0 && f.wasm.length <= 2_000_000) def.wasm = f.wasm;
        copyFxData(def, f);
        fx.push(def);
      }
    }
    const sends: MixerTrack['sends'] = [];
    if (Array.isArray(t.sends)) {
      for (const sendRaw of t.sends as unknown[]) {
        if (!sendRaw || typeof sendRaw !== 'object') continue;
        const send = sendRaw as Record<string, unknown>;
        const destination = Math.round(num(send.track, -1, 0, MIXER_TRACK_COUNT - 1));
        if (destination < 0 || destination === i) continue;
        sends.push({
          id: Math.round(num(send.id, i * 100 + sends.length + 1)),
          track: destination,
          amount: clamp(num(send.amount, 0.5), 0, 1),
          sidechain: send.sidechain === true,
          detectorHpf: send.detectorHpf === undefined ? undefined : clampDetectorHpf(num(send.detectorHpf, 20)),
          preFader: send.preFader === true,
        });
      }
    }
    return {
      id: i + 1,
      name: str(t.name, fallback.name),
      volume: num(t.volume, fallback.volume, 0, 2),
      pan: num(t.pan, fallback.pan, -1, 1),
      mute: t.mute === true,
      solo: t.solo === true,
      fx,
      sends,
      routeToMaster: t.routeToMaster !== false,
      stereoSep: num(t.stereoSep, 0, -1, 1),
      reversePolarity: t.reversePolarity === true,
      swapStereo: t.swapStereo === true,
      frozen: t.frozen === true,
      bounceSampleId: typeof t.bounceSampleId === 'string' ? t.bounceSampleId : undefined,
    };
  });
  sanitizeSends(project.mixerTracks);

  if (Array.isArray(src.masterFx)) {
    for (const fxRaw of src.masterFx as unknown[]) {
      if (!fxRaw || typeof fxRaw !== 'object') continue;
      const f = fxRaw as Record<string, unknown>;
      if (!VALID_FX.includes(f.type as FxType)) continue;
      const def = createFx(f.type as FxType, Math.round(num(f.id, 5000 + project.masterFx.length)));
      const paramsRaw = (f.params && typeof f.params === 'object' ? f.params : {}) as Record<string, unknown>;
      for (const key of Object.keys(def.params)) def.params[key] = num(paramsRaw[key], def.params[key] ?? 0);
      def.enabled = f.enabled !== false;
      def.gain = clamp(num(f.gain, 1), 0, 1.5);
      if (typeof f.wasm === 'string' && f.wasm.length > 0 && f.wasm.length <= 2_000_000) def.wasm = f.wasm;
      copyFxData(def, f);
      project.masterFx.push(def);
    }
  }

  const playlistRaw = Array.isArray(src.playlist) ? (src.playlist as unknown[]) : [];
  project.playlist = project.playlist.map((fallback, i) => {
    const raw = playlistRaw[i];
    const t = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    return {
      id: i + 1,
      name: str(t.name, fallback.name),
      color: str(t.color, fallback.color),
      mute: t.mute === true,
      solo: t.solo === true,
      mode: t.mode === 'instrument' || t.mode === 'audio' ? t.mode : 'unassigned',
      linkedChannelId:
        typeof t.linkedChannelId === 'number' && Number.isFinite(t.linkedChannelId) && t.linkedChannelId > 0
          ? Math.round(t.linkedChannelId)
          : null,
    };
  });

  const loopRaw = (src.loop && typeof src.loop === 'object' ? src.loop : {}) as Record<string, unknown>;
  project.loop = {
    enabled: loopRaw.enabled === true,
    start: Math.round(Math.max(0, num(loopRaw.start, 0))),
    end: Math.round(Math.max(TICKS_PER_BAR, num(loopRaw.end, 16 * TICKS_PER_BAR))),
  };
  // An untouched default 16-bar loop follows the arrangement when the song is longer.
  if (project.loop.enabled && project.loop.end === 16 * TICKS_PER_BAR) {
    let contentEnd = 0;
    for (const clip of project.clips) contentEnd = Math.max(contentEnd, clip.start + clip.length);
    for (const clip of project.audioClips) contentEnd = Math.max(contentEnd, clip.start + clip.length);
    const barEnd = Math.ceil(contentEnd / TICKS_PER_BAR) * TICKS_PER_BAR;
    if (barEnd > project.loop.end) project.loop.end = barEnd;
  }
  project.selectedPatternId = Math.round(num(src.selectedPatternId, 0));

  // Rebuild the id counter from every observable id.
  let maxId = 0;
  for (const c of project.channels) maxId = Math.max(maxId, c.id);
  for (const p of project.patterns) {
    maxId = Math.max(maxId, p.id);
    for (const lane of Object.values(p.lanes)) for (const n of lane.notes) maxId = Math.max(maxId, n.id);
  }
  for (const c of project.clips) maxId = Math.max(maxId, c.id);
  for (const c of project.automationClips) maxId = Math.max(maxId, c.id);
  for (const c of project.audioClips) maxId = Math.max(maxId, c.id);
  for (const t of project.mixerTracks) {
    for (const f of t.fx) maxId = Math.max(maxId, f.id);
    for (const s of t.sends) maxId = Math.max(maxId, s.id);
  }
  for (const f of project.masterFx) maxId = Math.max(maxId, f.id);
  project.nextId = Math.max(Math.round(num(src.nextId, 1)), maxId + 1, 1);

  if (project.patterns.length === 0) {
    const pattern = createPattern(project, 'Pattern 1');
    project.selectedPatternId = pattern.id;
  }
  if (project.channels.length === 0) {
    createChannel(project, { name: 'Synth', mixerTrack: -1 });
  }
  if (!project.patterns.some((p) => p.id === project.selectedPatternId)) {
    project.selectedPatternId = project.patterns[0]!.id;
  }

  return project;
}

export function loadProject(json: string): Project {
  return normalizeProject(JSON.parse(json));
}

/** Total arrangement length in bars (at least 1). */
export function songBars(project: Project): number {
  let end = TICKS_PER_BAR;
  for (const clip of project.clips) end = Math.max(end, clip.start + clip.length);
  return Math.ceil(end / TICKS_PER_BAR);
}
