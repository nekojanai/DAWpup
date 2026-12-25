/** Scale pitch-class sets used by the piano-roll row highlighting. */

export type ScaleName = 'off' | 'major' | 'minor' | 'majorPent' | 'minorPent' | 'dorian' | 'mixolydian';

export interface ScaleDef {
  name: ScaleName;
  label: string;
  /** Pitch classes (0 = C) that belong to the scale. */
  pitchClasses: number[];
}

const rotate = (root: number, intervals: number[]): number[] => intervals.map((interval) => (root + interval) % 12);

const SCALES: Record<Exclude<ScaleName, 'off'>, { label: string; intervals: number[] }> = {
  major: { label: 'Major', intervals: [0, 2, 4, 5, 7, 9, 11] },
  minor: { label: 'Natural minor', intervals: [0, 2, 3, 5, 7, 8, 10] },
  majorPent: { label: 'Major pentatonic', intervals: [0, 2, 4, 7, 9] },
  minorPent: { label: 'Minor pentatonic', intervals: [0, 3, 5, 7, 10] },
  dorian: { label: 'Dorian', intervals: [0, 2, 3, 5, 7, 9, 10] },
  mixolydian: { label: 'Mixolydian', intervals: [0, 2, 4, 5, 7, 9, 10] },
};

export const SCALE_NAMES: ScaleName[] = ['off', 'major', 'minor', 'majorPent', 'minorPent', 'dorian', 'mixolydian'];

export function scaleLabel(scale: ScaleName, root: number): string {
  if (scale === 'off') return 'No scale';
  return `${NOTE_NAMES[((root % 12) + 12) % 12]} ${SCALES[scale].label}`;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** Pitch classes of a scale rooted at `root` (0 = C), or an empty set when off. */
export function scalePitchClasses(scale: ScaleName, root = 0): Set<number> {
  if (scale === 'off') return new Set();
  return new Set(rotate(root, SCALES[scale].intervals));
}

/** True when a MIDI key belongs to the scale (always true when scale is off). */
export function inScale(key: number, scale: ScaleName, root = 0): boolean {
  if (scale === 'off') return true;
  return scalePitchClasses(scale, root).has(((key % 12) + 12) % 12);
}

export function scaleDefinitions(): Array<{ name: ScaleName; label: string }> {
  return SCALE_NAMES.map((name) => ({ name, label: name === 'off' ? 'No scale' : SCALES[name].label }));
}
