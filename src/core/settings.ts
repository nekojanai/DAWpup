import type { SnapValue } from './notes';
import type { ScaleName } from './scales';
import { SNAP_OPTIONS } from './constants';

export type ThemeName = 'dark' | 'midnight' | 'light';

export interface AppSettings {
  version: 1;
  theme: ThemeName;
  sampleView: 'wave' | 'spectro';
  snap: SnapValue;
  /** Playlist snap grid (independent from the piano roll). */
  playlistSnap: SnapValue;
  /** Piano-roll note start/move snap grid. */
  pianoRollSnap: SnapValue;
  /** Default length for newly drawn piano-roll notes. */
  pianoRollNoteLength: SnapValue;
  recordQuantize: boolean;
  pianoVelocityLane: boolean;
  pianoTool: 'draw' | 'paint' | 'delete' | 'mute' | 'select';
  pianoScale: ScaleName;
  pianoScaleRoot: number;
  ghostNotes: boolean;
  /** Show note names on piano-roll blocks. */
  pianoNoteNames: boolean;
  /** Ghost-note opacity, 0..1. */
  pianoGhostOpacity: number;
  /** Quantize strength, 0..1 (1 = snap fully to grid). */
  pianoQuantizeStrength: number;
  /** Legato overlap added beyond the next note start, in ticks. */
  pianoLegatoOverlap: number;
  /** Humanize amount preset. */
  pianoHumanizeLevel: 'subtle' | 'normal' | 'loose';
  /** Seed used by the next Humanize pass. */
  pianoHumanizeSeed: number;
  /** Piano-roll drawer state restored on reload. */
  pianoRollOpen: boolean;
  pianoRollChannelId: number | null;
  /** Playlist auto-scrolls to keep the playhead visible during playback. */
  playlistFollow: boolean;
  /** What Space does: toggle pause, or stop and rewind to the start. */
  spacebarMode: 'pause' | 'stop';
  /** Playlist track row height in CSS px. */
  playlistTrackHeight: number;
  /** Typing keyboard (Z-M / Q-U) armed as a piano across reloads. */
  typingKeyboard: boolean;
  browserTab: 'all' | 'sounds' | 'synths' | 'fx';
  fxPlacement: 'auto' | 'right' | 'below';
  exportFormat: 'wav' | 'flac' | 'mp3' | 'ogg';
  exportBitDepth: 16 | 24 | 32;
  exportSampleRate: number;
  exportKbps: number;
  exportNormalize: boolean;
  /** Metronome click pitch, Hz. */
  metronomePitch: number;
  /** Preferred audio-input device id ('' = system default). */
  inputDeviceId: string;
  /** Monitor the microphone input while recording (use headphones). */
  inputMonitor: boolean;
  /** Latency compensation trimmed from the start of recordings, in ms. */
  inputLatencyMs: number;
}

export const SETTINGS_KEY = 'dawpup.settings.v1';

export const DEFAULT_SETTINGS: AppSettings = {
  version: 1,
  theme: 'dark',
  sampleView: 'wave',
  snap: '1/16',
  playlistSnap: '1/16',
  pianoRollSnap: '1/16',
  pianoRollNoteLength: '1/16',
  recordQuantize: true,
  pianoVelocityLane: true,
  pianoTool: 'draw',
  pianoScale: 'off',
  pianoScaleRoot: 0,
  ghostNotes: false,
  pianoNoteNames: false,
  pianoGhostOpacity: 0.3,
  pianoQuantizeStrength: 1,
  pianoLegatoOverlap: 0,
  pianoHumanizeLevel: 'normal',
  pianoHumanizeSeed: 1,
  pianoRollOpen: false,
  pianoRollChannelId: null,
  playlistFollow: false,
  spacebarMode: 'pause',
  playlistTrackHeight: 52,
  typingKeyboard: true,
  browserTab: 'all',
  fxPlacement: 'auto',
  exportFormat: 'wav',
  exportBitDepth: 24,
  exportSampleRate: 44100,
  exportKbps: 192,
  exportNormalize: false,
  metronomePitch: 1180,
  inputDeviceId: '',
  inputMonitor: false,
  inputLatencyMs: 0,
};

const SNAPS = SNAP_OPTIONS.map((option) => option.label) as SnapValue[];
const THEMES: ThemeName[] = ['dark', 'midnight', 'light'];
const SCALES: ScaleName[] = ['off', 'major', 'minor', 'majorPent', 'minorPent', 'dorian', 'mixolydian'];

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function numberIn(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
  return typeof value === 'string' && (options as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** Validate any JSON blob into a complete settings object. */
export function normalizeSettings(raw: unknown): AppSettings {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const depth = value.exportBitDepth === 32 ? 32 : value.exportBitDepth === 16 ? 16 : 24;
  const legacySnap = oneOf(value.snap, SNAPS, DEFAULT_SETTINGS.snap);
  return {
    version: 1,
    theme: oneOf(value.theme, THEMES, DEFAULT_SETTINGS.theme),
    sampleView: oneOf(value.sampleView, ['wave', 'spectro'] as const, DEFAULT_SETTINGS.sampleView),
    snap: legacySnap,
    // Older profiles only had one global snap: inherit it for both editors.
    playlistSnap: oneOf(value.playlistSnap, SNAPS, legacySnap),
    pianoRollSnap: oneOf(value.pianoRollSnap, SNAPS, legacySnap),
    pianoRollNoteLength: oneOf(value.pianoRollNoteLength, SNAPS, legacySnap),
    recordQuantize: bool(value.recordQuantize, DEFAULT_SETTINGS.recordQuantize),
    pianoVelocityLane: bool(value.pianoVelocityLane, DEFAULT_SETTINGS.pianoVelocityLane),
    pianoTool: oneOf(value.pianoTool, ['draw', 'paint', 'delete', 'mute', 'select'] as const, DEFAULT_SETTINGS.pianoTool),
    pianoScale: oneOf(value.pianoScale, SCALES, DEFAULT_SETTINGS.pianoScale),
    pianoScaleRoot: Math.round(numberIn(value.pianoScaleRoot, 0, 0, 11)),
    ghostNotes: bool(value.ghostNotes, DEFAULT_SETTINGS.ghostNotes),
    pianoNoteNames: bool(value.pianoNoteNames, DEFAULT_SETTINGS.pianoNoteNames),
    pianoGhostOpacity: numberIn(value.pianoGhostOpacity, DEFAULT_SETTINGS.pianoGhostOpacity, 0, 1),
    pianoQuantizeStrength: numberIn(value.pianoQuantizeStrength, DEFAULT_SETTINGS.pianoQuantizeStrength, 0, 1),
    pianoLegatoOverlap: Math.round(numberIn(value.pianoLegatoOverlap, DEFAULT_SETTINGS.pianoLegatoOverlap, 0, 48)),
    pianoHumanizeLevel: oneOf(
      value.pianoHumanizeLevel,
      ['subtle', 'normal', 'loose'] as const,
      DEFAULT_SETTINGS.pianoHumanizeLevel,
    ),
    pianoHumanizeSeed: Math.round(numberIn(value.pianoHumanizeSeed, DEFAULT_SETTINGS.pianoHumanizeSeed, 1, 1_000_000_000)),
    pianoRollOpen: bool(value.pianoRollOpen, DEFAULT_SETTINGS.pianoRollOpen),
    pianoRollChannelId:
      typeof value.pianoRollChannelId === 'number' && Number.isFinite(value.pianoRollChannelId)
        ? Math.round(value.pianoRollChannelId)
        : null,
    playlistFollow: bool(value.playlistFollow, DEFAULT_SETTINGS.playlistFollow),
    spacebarMode: oneOf(value.spacebarMode, ['pause', 'stop'] as const, DEFAULT_SETTINGS.spacebarMode),
    playlistTrackHeight: Math.round(numberIn(value.playlistTrackHeight, DEFAULT_SETTINGS.playlistTrackHeight, 36, 96)),
    typingKeyboard: bool(value.typingKeyboard, DEFAULT_SETTINGS.typingKeyboard),
    browserTab: oneOf(value.browserTab, ['all', 'sounds', 'synths', 'fx'] as const, DEFAULT_SETTINGS.browserTab),
    fxPlacement: oneOf(value.fxPlacement, ['auto', 'right', 'below'] as const, DEFAULT_SETTINGS.fxPlacement),
    exportFormat: oneOf(value.exportFormat, ['wav', 'flac', 'mp3', 'ogg'] as const, DEFAULT_SETTINGS.exportFormat),
    exportBitDepth: depth as 16 | 24 | 32,
    exportSampleRate: Math.round(numberIn(value.exportSampleRate, DEFAULT_SETTINGS.exportSampleRate, 22050, 192000)),
    exportKbps: Math.round(numberIn(value.exportKbps, DEFAULT_SETTINGS.exportKbps, 64, 320)),
    exportNormalize: bool(value.exportNormalize, DEFAULT_SETTINGS.exportNormalize),
    metronomePitch: numberIn(value.metronomePitch, DEFAULT_SETTINGS.metronomePitch, 200, 4000),
    inputDeviceId: typeof value.inputDeviceId === 'string' ? value.inputDeviceId.slice(0, 200) : '',
    inputMonitor: bool(value.inputMonitor, DEFAULT_SETTINGS.inputMonitor),
    inputLatencyMs: Math.round(numberIn(value.inputLatencyMs, DEFAULT_SETTINGS.inputLatencyMs, 0, 500)),
  };
}

export function readSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? normalizeSettings(JSON.parse(raw)) : { ...DEFAULT_SETTINGS };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function writeSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // private mode / quota: settings remain in memory
  }
}

/** Export format version for profile files. */
export const PROFILE_KIND = 'dawpup-profile';
export const PROFILE_VERSION = 1;
