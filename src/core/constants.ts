// Musical + engine-wide constants. DAWpup follows other DAWs' default PPQ of 96,
// which is the resolution the manual recommends for most work.

export const PPQ = 96;
export const BEATS_PER_BAR = 4;
export const TICKS_PER_BEAT = PPQ;
export const TICKS_PER_BAR = PPQ * BEATS_PER_BAR; // 384
export const STEPS_PER_BEAT = 4;
export const STEPS_PER_BAR = STEPS_PER_BEAT * BEATS_PER_BAR; // 16
export const TICKS_PER_STEP = PPQ / STEPS_PER_BEAT; // 24 = one 16th note

export const DEFAULT_BPM = 128;
export const MIN_BPM = 40;
export const MAX_BPM = 300;

export const MIXER_TRACK_COUNT = 32;
export const PLAYLIST_TRACK_COUNT = 16;

export const MIN_NOTE_LENGTH = TICKS_PER_STEP / 4; // 6 ticks, a 64th note
export const MIDDLE_C = 60;
export const LOW_NOTE = 0;
export const HIGH_NOTE = 127;

/** Note-length snap values, in ticks. `none` means free positioning. */
export const SNAP_OPTIONS = [
  { label: 'Bar', ticks: TICKS_PER_BAR },
  { label: '1/2', ticks: TICKS_PER_BAR / 2 },
  { label: '1/4', ticks: TICKS_PER_BEAT },
  { label: '1/8', ticks: TICKS_PER_BEAT / 2 },
  { label: '1/16', ticks: TICKS_PER_STEP },
  { label: '1/32', ticks: TICKS_PER_STEP / 2 },
  { label: '1/64', ticks: TICKS_PER_STEP / 4 },
  { label: 'None', ticks: 0 },
] as const;

/** Channel colour palette (other DAWs' "safe" palette, roughly). */
export const CHANNEL_COLORS = [
  '#e6a23c',
  '#5b9bd5',
  '#70c070',
  '#d06fa8',
  '#9b7ad6',
  '#4fc3c7',
  '#d96a5a',
  '#b8b04a',
  '#7f8c9b',
  '#c98b4a',
] as const;

export const PATTERN_COLORS = [
  '#e6a23c',
  '#5b9bd5',
  '#70c070',
  '#d06fa8',
  '#9b7ad6',
  '#4fc3c7',
  '#d96a5a',
  '#b8b04a',
] as const;
