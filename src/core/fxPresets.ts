import { FX_DEFS, defaultFxParams } from './fx';
import type { Fx, FxType } from './types';
import { GB_TIME_PRESETS, GB_VOLUME_PRESETS, gbEncode } from './grossbeat';

export interface FxPreset {
  id: string;
  name: string;
  type: FxType;
  params: Record<string, number>;
  gain?: number;
  /** Optional plugin data (Gross Beat mapping envelopes). */
  data?: Record<string, number[]>;
  builtin: boolean;
}

const p = (params: Record<string, number>): Record<string, number> => params;
const gbSlot = (list: typeof GB_TIME_PRESETS, name: string): number => {
  const index = list.findIndex((preset) => preset.name === name);
  return index >= 0 ? index : 0;
};
const gbPresetData = (timeName: string, volumeName: string): Record<string, number[]> => ({
  time: gbEncode(GB_TIME_PRESETS[gbSlot(GB_TIME_PRESETS, timeName)]!.envelope),
  volume: gbEncode(GB_VOLUME_PRESETS[gbSlot(GB_VOLUME_PRESETS, volumeName)]!.envelope),
});

/**
 * Factory presets for every insert type. Values are clamped to the parameter
 * definitions on apply, so a preset can never move a control out of range.
 */
export const BUILTIN_FX_PRESETS: FxPreset[] = [
  { id: 'eq3-vocal', name: 'Vocal Air', type: 'eq3', builtin: true, params: p({ lowCut: 90, low: -2, lowFreq: 120, lowMid: -1.5, lowMidFreq: 350, mid: 1.5, midFreq: 2600, highMid: 1, highMidFreq: 4200, high: 3.5, highFreq: 9000 }) },
  { id: 'eq3-bass', name: 'Bass Weight', type: 'eq3', builtin: true, params: p({ low: 4.5, lowFreq: 90, lowMid: 1.5, lowMidFreq: 250, mid: -1, midFreq: 700, high: 0.5, highFreq: 6000 }) },
  { id: 'eq3-air', name: 'Top Air', type: 'eq3', builtin: true, params: p({ lowCut: 120, high: 4, highFreq: 11000, highMid: 1.5, highMidFreq: 5000 }) },
  { id: 'eq3-telephone', name: 'Telephone', type: 'eq3', builtin: true, params: p({ lowCut: 400, highCut: 3400, mid: 3, midFreq: 1200, midQ: 1.6 }) },
  { id: 'filter-acid', name: 'Acid Sweep', type: 'filter', builtin: true, params: p({ mode: 0, cutoff: 650, resonance: 0.82 }) },
  { id: 'filter-radio', name: 'Radio Band', type: 'filter', builtin: true, params: p({ mode: 1, cutoff: 1800, resonance: 0.35 }) },
  {
    id: 'delay-dub',
    name: 'Dub Echo',
    type: 'delay',
    builtin: true,
    params: p({ model: 1, timeMs: 375, sync: 0, feedback: 0.62, filterType: 0, cutoff: 3200, res: 0.25, wetOut: 0.38, dry: 1, tone: 0 }),
  },
  {
    id: 'delay-slap',
    name: 'Slapback',
    type: 'delay',
    builtin: true,
    params: p({ model: 1, timeMs: 110, sync: 0, feedback: 0.18, filterType: 0, cutoff: 7000, wetOut: 0.25, dry: 1 }),
  },
  {
    id: 'delay-tapesync',
    name: 'Tempo 1/8 Dotted',
    type: 'delay',
    builtin: true,
    params: p({ model: 1, timeMs: 375, sync: 1, syncSteps: 3, feedback: 0.45, filterType: 0, cutoff: 5200, res: 0.3, modRate: 0.4, modTime: 0.18, wetOut: 0.42, dry: 1 }),
  },
  {
    id: 'delay-tapewow',
    name: 'Tape Wow',
    type: 'delay',
    builtin: true,
    params: p({ model: 1, timeMs: 260, sync: 0, feedback: 0.58, filterType: 0, cutoff: 3400, res: 0.2, satType: 1, satLevel: 0.55, modRate: 0.6, modTime: 0.35, wetOut: 0.4, dry: 1 }),
  },
  {
    id: 'delay-lofi',
    name: 'Lo-Fi Crunch',
    type: 'delay',
    builtin: true,
    params: p({ model: 1, timeMs: 220, sync: 0, feedback: 0.5, filterType: 0, cutoff: 4000, bits: 8, srDecim: 16000, satType: 0, satLevel: 0.6, wetOut: 0.4, dry: 1 }),
  },
  {
    id: 'delay-pingpong',
    name: 'Wide Ping-Pong',
    type: 'pingpong',
    builtin: true,
    params: p({ model: 2, timeMs: 320, sync: 0, feedback: 0.55, filterType: 0, cutoff: 4200, wetOut: 0.34, dry: 1 }),
  },
  {
    id: 'reverb-hall',
    name: 'Big Hall',
    type: 'reverb',
    builtin: true,
    params: p({ size: 0.9, decay: 0.88, damp: 0.25, diffusion: 0.75, predelay: 0.03, wet: 0.34, dry: 1, early: 0.2 }),
  },
  {
    id: 'reverb-room',
    name: 'Tight Room',
    type: 'reverb',
    builtin: true,
    params: p({ size: 0.4, decay: 0.55, damp: 0.6, diffusion: 0.6, predelay: 0.005, wet: 0.2, dry: 1, early: 0.35 }),
  },
  {
    id: 'reverb-cathedral',
    name: 'Cathedral',
    type: 'reverb',
    builtin: true,
    params: p({ size: 1, decay: 0.96, damp: 0.2, diffusion: 0.85, predelay: 0.06, wet: 0.4, dry: 1, early: 0.12, mode: 1 }),
  },
  { id: 'chorus-wide', name: 'Wide Chorus', type: 'chorus', builtin: true, params: p({ rate: 0.42, depth: 0.7, mix: 0.5 }) },
  { id: 'flanger-jet', name: 'Jet Flanger', type: 'flanger', builtin: true, params: p({ rate: 0.18, depth: 0.85, feedback: 0.68, mix: 0.55 }) },
  { id: 'phaser-slow', name: 'Slow Sweep', type: 'phaser', builtin: true, params: p({ rate: 0.22, depth: 0.75, feedback: 0.42, mix: 0.55 }) },
  { id: 'bitcrush-lofi', name: 'Lo-Fi', type: 'bitcrush', builtin: true, params: p({ bits: 6, tone: 4200, mix: 0.85 }) },
  { id: 'ringmod-bell', name: 'Metallic Bell', type: 'ringmod', builtin: true, params: p({ freq: 440, tone: 10000, mix: 0.65 }) },
  { id: 'tremolo-rhodes', name: 'Rhodes Shimmer', type: 'tremolo', builtin: true, params: p({ rate: 5.2, depth: 0.7, mix: 1 }) },
  { id: 'wavefolder-west', name: 'West Coast Fold', type: 'wavefolder', builtin: true, params: p({ folds: 3.5, tone: 8500, mix: 0.75 }) },
  { id: 'dist-tube', name: 'Tube Drive', type: 'distortion', builtin: true, params: p({ drive: 0.55, tone: 3800, mix: 0.7, output: -4 }) },
  { id: 'comp-vocal', name: 'Vocal Comp', type: 'compressor', builtin: true, params: p({ threshold: -22, ratio: 4, attack: 0.008, release: 0.16, makeup: 4 }) },
  { id: 'comp-bus', name: 'Drum Bus', type: 'compressor', builtin: true, params: p({ threshold: -16, ratio: 3, attack: 0.02, release: 0.12, makeup: 2.5 }) },
  { id: 'limiter-master', name: 'Master Safe', type: 'limiter', builtin: true, params: p({ ceiling: -0.5, gain: 0, release: 0.1, ahead: 0.002, compEnabled: 0 }) },
  { id: 'limiter-glue', name: 'Glue + Limit', type: 'limiter', builtin: true, params: p({ ceiling: -0.3, gain: 2, release: 0.12, ahead: 0.003, compEnabled: 1, compThresh: -14, compRatio: 3, compKnee: 4, compAttack: 0.01, compRelease: 0.18 }) },
  { id: 'ott-default', name: 'OTT Default', type: 'ott', builtin: true, params: p({ depth: 1, time: 0.5, inputGain: 0, outputGain: 0, upward: 1, downward: 1, highGain: 0, midGain: 0, lowGain: 0 }) },
  { id: 'ott-bass', name: 'OTT (Bass)', type: 'ott', builtin: true, params: p({ depth: 0.12, time: 1, inputGain: 0, outputGain: 0, upward: 1, downward: 1, highGain: 0, midGain: 0, lowGain: 0 }) },
  { id: 'ott-classic', name: 'OTT Classic', type: 'ott', builtin: true, params: p({ depth: 1, time: 0.5, inputGain: 0, outputGain: 0, upward: 1, downward: 1, highGain: 0, midGain: 0, lowGain: 0 }) },
  { id: 'ott-glue', name: 'OTT Glue', type: 'ott', builtin: true, params: p({ depth: 0.35, time: 0.75, inputGain: 0, outputGain: 0, upward: 0.8, downward: 0.6, highGain: 0, midGain: 0, lowGain: 0 }) },
  { id: 'ott-pump', name: 'OTT Pump', type: 'ott', builtin: true, params: p({ depth: 0.85, time: 0.3, inputGain: 0, outputGain: 0, upward: 1, downward: 1, highGain: 0, midGain: 0, lowGain: 0 }) },
  { id: 'ott-smash', name: 'OTT Smash', type: 'ott', builtin: true, params: p({ depth: 1, time: 0.25, inputGain: 0, outputGain: -2, upward: 1, downward: 1, highGain: 0, midGain: 0, lowGain: 0 }) },
  {
    id: 'grossbeat-stutter',
    name: 'Stutter 1/16',
    type: 'grossbeat',
    builtin: true,
    params: p({ timeMix: 1, volumeMix: 1, att: 0.002, rel: 0.05, tns: 0, timePreset: gbSlot(GB_TIME_PRESETS, '1/16 Repeat'), volumePreset: 0 }),
    data: gbPresetData('1/16 Repeat', 'Empty'),
  },
  {
    id: 'grossbeat-reverse',
    name: 'Reverse',
    type: 'grossbeat',
    builtin: true,
    params: p({ timeMix: 1, volumeMix: 1, att: 0.002, rel: 0.05, tns: 0, timePreset: gbSlot(GB_TIME_PRESETS, 'Reverse'), volumePreset: 0 }),
    data: gbPresetData('Reverse', 'Empty'),
  },
  {
    id: 'grossbeat-gate',
    name: 'Gate 1/8',
    type: 'grossbeat',
    builtin: true,
    params: p({ timeMix: 1, volumeMix: 1, att: 0.002, rel: 0.05, tns: 0, timePreset: 0, volumePreset: gbSlot(GB_VOLUME_PRESETS, '1/8 Bt Gate') }),
    data: gbPresetData('Empty', '1/8 Bt Gate'),
  },
  {
    id: 'grossbeat-tapestop',
    name: 'Tape Stop',
    type: 'grossbeat',
    builtin: true,
    params: p({ timeMix: 1, volumeMix: 1, att: 0.002, rel: 0.05, tns: 0, timePreset: gbSlot(GB_TIME_PRESETS, 'Vinyl Stop'), volumePreset: 0 }),
    data: gbPresetData('Vinyl Stop', 'Empty'),
  },
  {
    id: 'grossbeat-halfspeed',
    name: 'Half Speed',
    type: 'grossbeat',
    builtin: true,
    params: p({ timeMix: 1, volumeMix: 1, att: 0.002, rel: 0.05, tns: 0, timePreset: gbSlot(GB_TIME_PRESETS, '1/2 Speed'), volumePreset: 0 }),
    data: gbPresetData('1/2 Speed', 'Empty'),
  },
  {
    id: 'grossbeat-scratch',
    name: 'Scratch',
    type: 'grossbeat',
    builtin: true,
    params: p({ timeMix: 1, volumeMix: 1, att: 0.002, rel: 0.05, tns: 0, timePreset: gbSlot(GB_TIME_PRESETS, 'Scratch'), volumePreset: 0 }),
    data: gbPresetData('Scratch', 'Empty'),
  },
  { id: 'lovefilter-sweep', name: 'Love Sweep', type: 'lovefilter', builtin: true, params: p({ mode: 0, cutoff: 1400, resonance: 0.55, lfoRate: 0.35, lfoDepth: 0.55, drive: 0.2, mix: 0.85 }) },
  { id: 'lovefilter-acid', name: 'Acid Line', type: 'lovefilter', builtin: true, params: p({ mode: 0, cutoff: 650, resonance: 0.85, lfoRate: 1.6, lfoDepth: 0.4, drive: 0.45, mix: 0.9 }) },
  { id: 'lovefilter-vowel', name: 'Vowel', type: 'lovefilter', builtin: true, params: p({ mode: 1, cutoff: 900, resonance: 0.7, lfoRate: 0.5, lfoDepth: 0.35, drive: 0.2, mix: 0.9 }) },
  { id: 'lovefilter-wobble', name: 'Wobble', type: 'lovefilter', builtin: true, params: p({ mode: 0, cutoff: 500, resonance: 0.75, lfoRate: 2.2, lfoDepth: 0.7, drive: 0.3, mix: 0.9 }) },
  { id: 'custom-default', name: 'Custom Default', type: 'custom', builtin: true, params: p({ drive: 0.35, tone: 6000, mix: 0.6 }) },
];

export function presetsForType(type: FxType, userPresets: FxPreset[] = []): FxPreset[] {
  return [...BUILTIN_FX_PRESETS, ...userPresets].filter((preset) => preset.type === type);
}

/** Merge a preset over the type's defaults and clamp to the parameter ranges. */
export function presetParams(type: FxType, preset: FxPreset): Record<string, number> {
  const params = defaultFxParams(type);
  for (const def of FX_DEFS[type].params) {
    const value = preset.params[def.key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const clamped = Math.max(def.min, Math.min(def.max, value));
    params[def.key] = def.step ? Math.round(clamped / def.step) * def.step : clamped;
  }
  return params;
}

export function applyPreset(fx: Fx, preset: FxPreset): void {
  if (fx.type !== preset.type) return;
  fx.params = presetParams(fx.type, preset);
  if (typeof preset.gain === 'number') fx.gain = Math.max(0, Math.min(1.5, preset.gain));
  if (preset.data) fx.data = structuredClone(preset.data);
  else delete fx.data;
}

export interface PresetStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const STORAGE_KEY = 'dawpup.fxPresets.v1';

function systemStore(): PresetStore | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function sanitizePreset(raw: unknown): FxPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.name !== 'string' || !value.name.trim()) return null;
  const type = value.type as FxType;
  if (!FX_DEFS[type]) return null;
  const params: Record<string, number> = {};
  if (value.params && typeof value.params === 'object') {
    for (const def of FX_DEFS[type].params) {
      const numeric = (value.params as Record<string, unknown>)[def.key];
      if (typeof numeric === 'number' && Number.isFinite(numeric)) params[def.key] = numeric;
    }
  }
  const data: Record<string, number[]> = {};
  if (value.data && typeof value.data === 'object') {
    for (const [key, entry] of Object.entries(value.data as Record<string, unknown>)) {
      if (!Array.isArray(entry)) continue;
      const numbers = entry
        .filter((candidate): candidate is number => typeof candidate === 'number' && Number.isFinite(candidate))
        .slice(0, 2048)
        .map((candidate) => Math.round(candidate * 10000) / 10000);
      if (numbers.length > 0) data[key] = numbers;
    }
  }
  return {
    id: typeof value.id === 'string' && value.id ? value.id : `user-${type}-${Date.now()}`,
    name: value.name.trim().slice(0, 48),
    type,
    params,
    ...(Object.keys(data).length > 0 ? { data } : {}),
    builtin: false,
  };
}

export function readUserPresets(store: PresetStore | null = systemStore()): FxPreset[] {
  if (!store) return [];
  try {
    const parsed = JSON.parse(store.getItem(STORAGE_KEY) ?? '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.map(sanitizePreset).filter((preset): preset is FxPreset => preset !== null);
  } catch {
    return [];
  }
}

export function writeUserPresets(presets: FxPreset[], store: PresetStore | null = systemStore()): boolean {
  if (!store) return false;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(presets.filter((preset) => !preset.builtin)));
    return true;
  } catch {
    return false;
  }
}

export function saveUserPreset(preset: Omit<FxPreset, 'id' | 'builtin'>, store: PresetStore | null = systemStore()): FxPreset | null {
  const sanitized = sanitizePreset({ ...preset, id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, builtin: false });
  if (!sanitized) return null;
  const existing = readUserPresets(store);
  const next = [...existing.filter((candidate) => candidate.name !== sanitized.name || candidate.type !== sanitized.type), sanitized];
  return writeUserPresets(next, store) ? sanitized : null;
}

export function deleteUserPreset(id: string, store: PresetStore | null = systemStore()): void {
  writeUserPresets(
    readUserPresets(store).filter((preset) => preset.id !== id),
    store,
  );
}

export { STORAGE_KEY as FX_PRESET_STORAGE_KEY };
