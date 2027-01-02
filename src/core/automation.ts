import { TICKS_PER_BAR } from './constants';
import { FX_DEFS } from './fx';
import type { Id, Project } from './types';
import { allocId, clamp } from './util';

/**
 * Automation clips: breakpoint envelopes on the playlist timeline that drive a
 * mixer/master/channel parameter. Values are stored normalised (0..1) and mapped
 * to the target's natural range at playback, so a clip survives range tweaks.
 */
export type AutomationTargetKind =
  | 'masterVolume'
  | 'trackVolume'
  | 'trackPan'
  | 'trackStereoSep'
  | 'channelVolume'
  | 'channelPan'
  | 'fxGain'
  | 'fxParam'
  | 'masterFxGain'
  | 'masterFxParam'
  | 'synthParam'
  | 'samplerParam'
  | 'sendAmount';

export interface AutomationTarget {
  kind: AutomationTargetKind;
  /** Mixer track index for trackVolume / trackPan / fxParam / fxGain. */
  track?: number;
  /** Channel id for channelVolume / channelPan / synthParam / samplerParam. */
  channelId?: Id;
  /** Insert id for fxParam / fxGain. */
  fxId?: Id;
  /** Effect / synth / sampler parameter key. */
  paramKey?: string;
  /** Send id for sendAmount (source track is `track`). */
  sendId?: Id;
}

/** Every numeric synth parameter, matching the Channel Settings knob ranges. */
export const SYNTH_AUTOMATION_PARAMS: Record<string, { min: number; max: number; label: string }> = {
  fmRatio: { min: 0.5, max: 8, label: 'FM ratio' },
  fmDepth: { min: 0, max: 8, label: 'FM depth' },
  octave: { min: -2, max: 2, label: 'Octave' },
  detune: { min: 0, max: 60, label: 'Detune' },
  cutoff: { min: 40, max: 18000, label: 'Cutoff' },
  resonance: { min: 0, max: 1, label: 'Resonance' },
  envAmount: { min: 0, max: 1, label: 'Env amount' },
  attack: { min: 0.0005, max: 10, label: 'Attack' },
  hold: { min: 0, max: 10, label: 'Hold' },
  decay: { min: 0.001, max: 10, label: 'Decay' },
  sustain: { min: 0, max: 1, label: 'Sustain' },
  release: { min: 0.001, max: 20, label: 'Release' },
  gain: { min: 0, max: 1.5, label: 'Gain' },
  wtTable: { min: 0, max: 8, label: 'Wavetable' },
  wtPos: { min: 0, max: 1, label: 'WT position' },
  wtSweepRate: { min: 0.05, max: 8, label: 'WT sweep rate' },
  wtWarpMode: { min: 0, max: 3, label: 'WT warp mode' },
  wtWarp: { min: 0, max: 1, label: 'WT warp' },
  wtSub: { min: 0, max: 1, label: 'WT sub' },
  wtNoise: { min: 0, max: 1, label: 'WT noise' },
  wtUnison: { min: 1, max: 3, label: 'WT unison' },
};

/** Every numeric sampler parameter. */
export const SAMPLER_AUTOMATION_PARAMS: Record<string, { min: number; max: number; label: string }> = {
  rootKey: { min: 0, max: 127, label: 'Root key' },
  gain: { min: 0, max: 2, label: 'Gain' },
  startOffset: { min: 0, max: 0.95, label: 'Offset' },
  attack: { min: 0.0005, max: 2, label: 'Attack' },
  hold: { min: 0, max: 4, label: 'Hold' },
  decay: { min: 0.001, max: 6, label: 'Decay' },
  sustain: { min: 0, max: 1, label: 'Sustain' },
  release: { min: 0.001, max: 6, label: 'Release' },
  pitchShift: { min: -24, max: 24, label: 'Pitch' },
  timeMul: { min: 0.25, max: 4, label: 'Time MUL' },
  loopStart: { min: 0, max: 0.98, label: 'Loop Start' },
  loopEnd: { min: 0.02, max: 1, label: 'Loop End' },
  modX: { min: 0, max: 1, label: 'Mod X (Cutoff)' },
  modY: { min: 0, max: 1, label: 'Mod Y (Reso)' },
  pitchEnvAmt: { min: -24, max: 24, label: 'Pitch Env' },
};

export function automationParamDef(
  target: AutomationTarget,
): { min: number; max: number; label: string } | undefined {
  if (target.kind === 'synthParam') return target.paramKey ? SYNTH_AUTOMATION_PARAMS[target.paramKey] : undefined;
  if (target.kind === 'samplerParam') return target.paramKey ? SAMPLER_AUTOMATION_PARAMS[target.paramKey] : undefined;
  if (target.kind === 'fxGain') return { min: 0, max: 1.5, label: 'Insert gain' };
  return undefined;
}

export interface AutomationPoint {
  /** Ticks from the clip start. */
  tick: number;
  /** Normalised 0..1. */
  value: number;
  /** Shape of the segment leading to this point (default linear). */
  curve?: 'linear' | 'exp' | 'step';
}

export interface AutomationClip {
  id: Id;
  /** Playlist track index. */
  track: number;
  start: number;
  length: number;
  target: AutomationTarget;
  points: AutomationPoint[];
}

export const AUTOMATION_RANGES: Record<AutomationTargetKind, { min: number; max: number; label: string }> = {
  masterVolume: { min: 0, max: 1.5, label: 'Master volume' },
  trackVolume: { min: 0, max: 1.5, label: 'Track volume' },
  trackPan: { min: -1, max: 1, label: 'Track pan' },
  trackStereoSep: { min: -1, max: 1, label: 'Stereo separation' },
  channelVolume: { min: 0, max: 1.5, label: 'Channel volume' },
  channelPan: { min: -1, max: 1, label: 'Channel pan' },
  fxGain: { min: 0, max: 1.5, label: 'Insert gain' },
  fxParam: { min: 0, max: 1, label: 'FX parameter' },
  masterFxGain: { min: 0, max: 1.5, label: 'Master insert gain' },
  masterFxParam: { min: 0, max: 1, label: 'Master FX parameter' },
  synthParam: { min: 0, max: 1, label: 'Synth parameter' },
  samplerParam: { min: 0, max: 1, label: 'Sampler parameter' },
  sendAmount: { min: 0, max: 1, label: 'Send amount' },
};

export const AUTOMATION_KINDS = Object.keys(AUTOMATION_RANGES) as AutomationTargetKind[];

export function automationTargetKey(target: AutomationTarget): string {
  if (target.kind === 'masterVolume') return 'masterVolume';
  if (target.kind === 'trackVolume' || target.kind === 'trackPan' || target.kind === 'trackStereoSep') {
    return `${target.kind}:${target.track ?? 0}`;
  }
  if (target.kind === 'fxParam') return `fx:${target.track ?? 0}:${target.fxId ?? 0}:${target.paramKey ?? ''}`;
  if (target.kind === 'fxGain') return `fxGain:${target.track ?? 0}:${target.fxId ?? 0}`;
  if (target.kind === 'masterFxParam') return `masterFx:${target.fxId ?? 0}:${target.paramKey ?? ''}`;
  if (target.kind === 'masterFxGain') return `masterFxGain:${target.fxId ?? 0}`;
  if (target.kind === 'synthParam') return `synth:${target.channelId ?? 0}:${target.paramKey ?? ''}`;
  if (target.kind === 'samplerParam') return `sampler:${target.channelId ?? 0}:${target.paramKey ?? ''}`;
  if (target.kind === 'sendAmount') return `send:${target.track ?? 0}:${target.sendId ?? 0}`;
  return `${target.kind}:${target.channelId ?? 0}`;
}

/** Natural min/max/label of a target, resolving FX and synth/sampler parameter ranges. */
export function targetRange(
  project: Project,
  target: AutomationTarget,
): { min: number; max: number; label: string } {
  if (target.kind === 'fxParam') {
    const fx = project.mixerTracks[target.track ?? 0]?.fx.find((candidate) => candidate.id === target.fxId);
    const def = fx && target.paramKey ? FX_DEFS[fx.type]?.params.find((param) => param.key === target.paramKey) : undefined;
    if (fx && def) return { min: def.min, max: def.max, label: def.label };
    return { min: 0, max: 1, label: 'FX parameter' };
  }
  if (target.kind === 'masterFxParam') {
    const fx = project.masterFx.find((candidate) => candidate.id === target.fxId);
    const def = fx && target.paramKey ? FX_DEFS[fx.type]?.params.find((param) => param.key === target.paramKey) : undefined;
    if (fx && def) return { min: def.min, max: def.max, label: def.label };
    return { min: 0, max: 1, label: 'Master FX parameter' };
  }
  const paramDef = automationParamDef(target);
  if (paramDef) return paramDef;
  return AUTOMATION_RANGES[target.kind];
}

export function currentValue(project: Project, target: AutomationTarget): number {
  switch (target.kind) {
    case 'masterVolume':
      return project.masterVolume;
    case 'trackVolume':
      return project.mixerTracks[target.track ?? 0]?.volume ?? 0.8;
    case 'trackPan':
      return project.mixerTracks[target.track ?? 0]?.pan ?? 0;
    case 'trackStereoSep':
      return project.mixerTracks[target.track ?? 0]?.stereoSep ?? 0;
    case 'channelVolume':
      return project.channels.find((c) => c.id === target.channelId)?.volume ?? 0.8;
    case 'channelPan':
      return project.channels.find((c) => c.id === target.channelId)?.pan ?? 0;
    case 'fxGain': {
      const fx = project.mixerTracks[target.track ?? 0]?.fx.find((candidate) => candidate.id === target.fxId);
      return fx?.gain ?? 1;
    }
    case 'masterFxGain': {
      const fx = project.masterFx.find((candidate) => candidate.id === target.fxId);
      return fx?.gain ?? 1;
    }
    case 'masterFxParam': {
      const fx = project.masterFx.find((candidate) => candidate.id === target.fxId);
      return fx && target.paramKey ? (fx.params[target.paramKey] ?? 0) : 0;
    }
    case 'fxParam': {
      const fx = project.mixerTracks[target.track ?? 0]?.fx.find((candidate) => candidate.id === target.fxId);
      return fx && target.paramKey ? (fx.params[target.paramKey] ?? 0) : 0;
    }
    case 'synthParam': {
      const channel = project.channels.find((c) => c.id === target.channelId);
      const key = target.paramKey;
      if (!channel || !key) return 0;
      const value = (channel.synth as unknown as Record<string, number>)[key];
      return typeof value === 'number' ? value : 0;
    }
    case 'samplerParam': {
      const channel = project.channels.find((c) => c.id === target.channelId);
      const key = target.paramKey;
      if (!channel || !key) return 0;
      const value = (channel.sampler as unknown as Record<string, number>)[key];
      return typeof value === 'number' ? value : 0;
    }
    case 'sendAmount': {
      const send = project.mixerTracks[target.track ?? 0]?.sends.find((candidate) => candidate.id === target.sendId);
      return send?.amount ?? 0;
    }
    default:
      return 0;
  }
}

export function automationTargetLabel(project: Project, target: AutomationTarget): string {
  if (target.kind === 'fxParam' || target.kind === 'fxGain') {
    const track = project.mixerTracks[target.track ?? 0];
    const fx = track?.fx.find((candidate) => candidate.id === target.fxId);
    const param =
      target.kind === 'fxParam' && fx && target.paramKey
        ? FX_DEFS[fx.type]?.params.find((p) => p.key === target.paramKey)
        : undefined;
    const what = target.kind === 'fxGain' ? 'Gain' : (param?.label ?? target.paramKey ?? '');
    return `${fx ? FX_DEFS[fx.type].label : 'FX'} ${what} · ${track?.name ?? 'Track'}`;
  }
  if (target.kind === 'masterFxParam' || target.kind === 'masterFxGain') {
    const fx = project.masterFx.find((candidate) => candidate.id === target.fxId);
    const param =
      target.kind === 'masterFxParam' && fx && target.paramKey
        ? FX_DEFS[fx.type]?.params.find((p) => p.key === target.paramKey)
        : undefined;
    const what = target.kind === 'masterFxGain' ? 'Gain' : (param?.label ?? target.paramKey ?? '');
    return `${fx ? FX_DEFS[fx.type].label : 'Master FX'} ${what} · Master`;
  }
  if (target.kind === 'synthParam' || target.kind === 'samplerParam') {
    const channel = project.channels.find((c) => c.id === target.channelId);
    const def = target.kind === 'synthParam'
      ? target.paramKey ? SYNTH_AUTOMATION_PARAMS[target.paramKey] : undefined
      : target.paramKey ? SAMPLER_AUTOMATION_PARAMS[target.paramKey] : undefined;
    return `${def?.label ?? target.paramKey ?? 'Parameter'} · ${channel?.name ?? 'Channel'}`;
  }
  const scope = AUTOMATION_RANGES[target.kind].label;
  if (target.kind === 'masterVolume') return scope;
  if (target.kind === 'sendAmount') {
    const source = project.mixerTracks[target.track ?? 0];
    const send = source?.sends.find((candidate) => candidate.id === target.sendId);
    const destination = send ? project.mixerTracks[send.track] : undefined;
    return `Send · ${source?.name ?? 'Track'} to ${destination?.name ?? 'Track'}${send?.sidechain ? ' (SC)' : ''}`;
  }
  if (target.kind === 'trackVolume' || target.kind === 'trackPan' || target.kind === 'trackStereoSep') {
    const name = project.mixerTracks[target.track ?? 0]?.name ?? `Track ${(target.track ?? 0) + 1}`;
    return `${scope} · ${name}`;
  }
  const name = project.channels.find((c) => c.id === target.channelId)?.name ?? 'Channel';
  return `${scope} · ${name}`;
}

export function normalizeValue(target: AutomationTarget, raw: number, project?: Project): number {
  const { min, max } = project ? targetRange(project, target) : AUTOMATION_RANGES[target.kind];
  if (max === min) return 0;
  return clamp((raw - min) / (max - min), 0, 1);
}

export function denormalizeValue(target: AutomationTarget, value: number, project?: Project): number {
  const { min, max } = project ? targetRange(project, target) : AUTOMATION_RANGES[target.kind];
  return min + clamp(value, 0, 1) * (max - min);
}

export function sortPoints(points: AutomationPoint[]): void {
  points.sort((a, b) => a.tick - b.tick);
}

export function createAutomationClip(
  project: Project,
  init: {
    target: AutomationTarget;
    track: number;
    start: number;
    length?: number;
    value?: number;
  },
): AutomationClip {
  const length = Math.max(TICKS_PER_BAR / 4, Math.round(init.length ?? TICKS_PER_BAR * 4));
  const value = normalizeValue(init.target, init.value ?? currentValue(project, init.target), project);
  const clip: AutomationClip = {
    id: allocId(project),
    track: init.track,
    start: Math.max(0, Math.round(init.start)),
    length,
    target: { ...init.target },
    points: [
      { tick: 0, value },
      { tick: length, value },
    ],
  };
  project.automationClips.push(clip);
  return clip;
}

/** Sample the envelope at a clip-local tick (linear between breakpoints). */
export function valueAt(clip: AutomationClip, localTick: number): number {
  const points = clip.points;
  if (points.length === 0) return 0;
  if (localTick <= points[0]!.tick) return points[0]!.value;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (localTick < b.tick) {
      const span = Math.max(1, b.tick - a.tick);
      const t = clamp((localTick - a.tick) / span, 0, 1);
      const mode = a.curve ?? 'linear';
      if (mode === 'step') return a.value;
      const shaped = mode === 'exp' ? t * t : t;
      return a.value + (b.value - a.value) * shaped;
    }
  }
  return points[points.length - 1]!.value;
}

export interface ActiveAutomation {
  clip: AutomationClip;
  value: number;
  key: string;
}

/** Automation clips active at an absolute project tick. */
export function activeAutomation(project: Project, tick: number): ActiveAutomation[] {
  const out: ActiveAutomation[] = [];
  for (const clip of project.automationClips) {
    if (tick < clip.start || tick >= clip.start + clip.length) continue;
    out.push({
      clip,
      value: valueAt(clip, tick - clip.start),
      key: automationTargetKey(clip.target),
    });
  }
  return out;
}

/** Set of audio-parameter keys that automation should own during playback. */
export function automationKeys(project: Project): Set<string> {
  return new Set(project.automationClips.map((clip) => automationTargetKey(clip.target)));
}

/** Sampler values owned by clips at `tick`, for offline per-note rendering. */
export function samplerParamsAt(project: Project, channelId: Id, tick: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const clip of project.automationClips) {
    const target = clip.target;
    if (target.kind !== 'samplerParam' || target.channelId !== channelId || !target.paramKey) continue;
    if (tick < clip.start || tick >= clip.start + clip.length) continue;
    out[target.paramKey] = denormalizeValue(target, valueAt(clip, tick - clip.start), project);
  }
  return out;
}

/** Find a playlist track that can host a new automation clip in the window. */
export function freePlaylistTrack(project: Project, start: number, length: number): number {
  const end = start + length;
  const busy = (track: number): boolean =>
    project.clips.some((clip) => clip.track === track && clip.start < end && clip.start + clip.length > start) ||
    project.audioClips.some((clip) => clip.track === track && clip.start < end && clip.start + clip.length > start) ||
    project.automationClips.some((clip) => clip.track === track && clip.start < end && clip.start + clip.length > start);
  for (let track = 0; track < project.playlist.length; track += 1) {
    if (!busy(track)) return track;
  }
  return 0;
}

export function addPoint(clip: AutomationClip, tick: number, value: number): number {
  const clampedTick = clamp(Math.round(tick), 0, clip.length);
  const clampedValue = clamp(value, 0, 1);
  const existing = clip.points.findIndex((p) => Math.abs(p.tick - clampedTick) <= 1);
  if (existing >= 0) {
    clip.points[existing]!.value = clampedValue;
    return existing;
  }
  clip.points.push({ tick: clampedTick, value: clampedValue });
  sortPoints(clip.points);
  return clip.points.findIndex((p) => p.tick === clampedTick);
}

export function removePoint(clip: AutomationClip, index: number): void {
  if (clip.points.length <= 2) return;
  clip.points.splice(index, 1);
}
