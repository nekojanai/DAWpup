// Chord detection for the note HUD.
//
// The input is a set of held MIDI keys in any order. Everything below works on
// octave-collapsed pitch classes (C = 0 .. B = 11), so voicings, doublings and
// key order never change the answer.
//
// Detection is a two-pass shape match over the canonical shapes in `SHAPES`:
//
//   1. exact pitch-class match;
//   2. the same match with the perfect fifth dropped, because seventh and
//      ninth/eleventh/thirteenth chords are routinely voiced without it.
//
// Collapsing to pitch classes also covers the "doubled bass" case: a bass note
// repeated an octave up (or down) is the same pitch class, so it can never
// break a match. A set that fits no shape at all is reported as "no chord"
// (null / ""), not as a guess.
//
// Ties are broken by, in order: pass (exact before missing-fifth), shape rank
// (triads/sixths/sevenths before sus, before added-note colours), root sitting
// on the bass note, and finally the fixed shape order. That keeps the result
// deterministic while preferring what a player most likely meant.
//
// Names use sharps (F#, not Gb) because the module has no key context to spell
// against. The module is pure: no DOM, no imports, safe to call per key event.

export interface ChordInfo {
  /** Chord symbol without slash bass, e.g. "Cmaj7", "Am", "F#dim", "Dsus4", "C5". */
  symbol: string;
  /** MIDI pitch class of the chord root, 0..11 (C=0). */
  rootPc: number;
  /** Human quality label, e.g. "major", "minor 7", "diminished", "sus4", "power". */
  quality: string;
  /** Interval set in semitones above the root used by the matched shape. */
  intervals: number[];
  /** Slash bass as a pitch class when the lowest note is not the root, else null. */
  inversionPc: number | null;
  /** Lowest MIDI key of the input (or null for an empty input). */
  bassKey: number | null;
}

const NOTE_NAMES = [
  'C',
  'C#',
  'D',
  'D#',
  'E',
  'F',
  'F#',
  'G',
  'G#',
  'A',
  'A#',
  'B',
] as const;

/** `noteNames` feeds a HUD with room for eight chips. */
const MAX_NOTE_NAMES = 8;

const PERFECT_FIFTH = 7;

/** Triads, sixths and sevenths: the preferred reading when several shapes fit. */
const CORE_RANK = 0;
/** Suspended chords: valid, but a core reading of the same notes wins. */
const SUS_RANK = 1;
/** Added-note and extended colours: only chosen when nothing else fits. */
const EXTENSION_RANK = 2;

interface ChordShape {
  /** Appended to the root name to build the symbol: "", "m", "maj7", ... */
  suffix: string;
  /** Long quality label exposed as `ChordInfo.quality`. */
  quality: string;
  /** Short qualifier used by `chordLabel`: "maj", "min", "maj7", ... */
  label: string;
  /** Semitones above the root, ascending; also the exact-match key. */
  intervals: readonly number[];
  /** Lower wins when one pitch-class set fits several shapes. */
  rank: number;
}

// Order matters: after rank, it is the tie-break for two shapes that fit the
// same notes (e.g. C6 and Am7). The bass note resolves those in practice.
const SHAPES: readonly ChordShape[] = [
  { suffix: '', quality: 'major', label: 'maj', intervals: [0, 4, 7], rank: CORE_RANK },
  { suffix: 'm', quality: 'minor', label: 'min', intervals: [0, 3, 7], rank: CORE_RANK },
  { suffix: 'dim', quality: 'diminished', label: 'dim', intervals: [0, 3, 6], rank: CORE_RANK },
  { suffix: 'aug', quality: 'augmented', label: 'aug', intervals: [0, 4, 8], rank: CORE_RANK },
  { suffix: '6', quality: 'major 6', label: '6', intervals: [0, 4, 7, 9], rank: CORE_RANK },
  { suffix: 'm6', quality: 'minor 6', label: 'm6', intervals: [0, 3, 7, 9], rank: CORE_RANK },
  { suffix: '7', quality: 'dominant 7', label: '7', intervals: [0, 4, 7, 10], rank: CORE_RANK },
  { suffix: 'maj7', quality: 'major 7', label: 'maj7', intervals: [0, 4, 7, 11], rank: CORE_RANK },
  { suffix: 'm7', quality: 'minor 7', label: 'm7', intervals: [0, 3, 7, 10], rank: CORE_RANK },
  { suffix: 'dim7', quality: 'diminished 7', label: 'dim7', intervals: [0, 3, 6, 9], rank: CORE_RANK },
  { suffix: 'm7b5', quality: 'half-diminished', label: 'm7b5', intervals: [0, 3, 6, 10], rank: CORE_RANK },
  { suffix: 'sus2', quality: 'sus2', label: 'sus2', intervals: [0, 2, 7], rank: SUS_RANK },
  { suffix: 'sus4', quality: 'sus4', label: 'sus4', intervals: [0, 5, 7], rank: SUS_RANK },
  { suffix: 'add9', quality: 'add 9', label: 'add9', intervals: [0, 2, 4, 7], rank: EXTENSION_RANK },
  { suffix: '9', quality: 'dominant 9', label: '9', intervals: [0, 2, 4, 7, 10], rank: EXTENSION_RANK },
  { suffix: 'm9', quality: 'minor 9', label: 'm9', intervals: [0, 2, 3, 7, 10], rank: EXTENSION_RANK },
  { suffix: 'maj9', quality: 'major 9', label: 'maj9', intervals: [0, 2, 4, 7, 11], rank: EXTENSION_RANK },
  {
    suffix: '11',
    quality: 'dominant 11',
    label: '11',
    intervals: [0, 2, 4, 5, 7, 10],
    rank: EXTENSION_RANK,
  },
  {
    suffix: '13',
    quality: 'dominant 13',
    label: '13',
    // Dominant 13th: 7, 9 and 13 over the triad; the natural 11 clashes with
    // the major third, so it is left out of the canonical shape.
    intervals: [0, 2, 4, 7, 9, 10],
    rank: EXTENSION_RANK,
  },
];

interface ShapeMatcher {
  shape: ChordShape;
  /** Canonical pitch-class key for an exact match. */
  exactKey: string;
  /** Canonical key minus the perfect fifth, for the tolerated omission. */
  noFifthKey: string | null;
}

const MATCHERS: readonly ShapeMatcher[] = SHAPES.map((shape) => ({
  shape,
  exactKey: keyOf(shape.intervals),
  noFifthKey:
    shape.intervals.length >= 4 && shape.intervals.includes(PERFECT_FIFTH)
      ? keyOf(shape.intervals.filter((interval) => interval !== PERFECT_FIFTH))
      : null,
}));

interface ShapeMatch {
  shape: ChordShape;
  rootPc: number;
}

interface AnalysedChord {
  info: ChordInfo;
  /** Finished HUD label, e.g. "C maj7 / E". */
  label: string;
}

function keyOf(intervals: readonly number[]): string {
  return intervals.join(',');
}

function pitchClass(key: number): number {
  return ((key % 12) + 12) % 12;
}

function noteName(key: number): string {
  return `${NOTE_NAMES[pitchClass(key)]}${Math.floor(key / 12) - 1}`;
}

/**
 * Validates, de-duplicates and sorts keys low to high. Non-finite values are
 * ignored, fractional keys are rounded to the nearest MIDI number.
 */
function normalizeKeys(keys: number[]): number[] {
  const result: number[] = [];
  for (const key of keys) {
    if (!Number.isFinite(key)) continue;
    const rounded = Math.round(key);
    if (!result.includes(rounded)) result.push(rounded);
  }
  return result.sort((a, b) => a - b);
}

function compareScores(a: readonly number[], b: readonly number[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const difference = a[i] - b[i];
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function matchShape(pcs: readonly number[], bassPc: number): ShapeMatch | null {
  // The bass root is tried first so a genuine tie lands on the lowest held key.
  const roots = [bassPc, ...pcs.filter((pc) => pc !== bassPc)];
  let best: ShapeMatch | null = null;
  let bestScore: readonly number[] | null = null;

  for (const [rootIndex, rootPc] of roots.entries()) {
    const observed = keyOf(pcs.map((pc) => (pc - rootPc + 12) % 12).sort((a, b) => a - b));

    for (const [matcherIndex, matcher] of MATCHERS.entries()) {
      const pass = observed === matcher.exactKey ? 0 : observed === matcher.noFifthKey ? 1 : -1;
      if (pass < 0) continue;

      // Ordered criteria: exactness, core over colour, root on the bass, then
      // the fixed shape order, so the winner never depends on iteration luck.
      const score = [pass, matcher.shape.rank, rootPc === bassPc ? 0 : 1, matcherIndex, rootIndex];
      if (bestScore !== null && compareScores(score, bestScore) >= 0) continue;
      best = { shape: matcher.shape, rootPc };
      bestScore = score;
    }
  }

  return best;
}

function analyzeTwoNotes(pcs: readonly number[], bassKey: number): AnalysedChord {
  const bassPc = pitchClass(bassKey);
  const otherPc = pcs[0] === bassPc ? pcs[1] : pcs[0];
  const interval = (otherPc - bassPc + 12) % 12;
  const bassName = NOTE_NAMES[bassPc];

  if (interval === PERFECT_FIFTH) {
    return {
      info: {
        symbol: `${bassName}5`,
        rootPc: bassPc,
        quality: 'power',
        intervals: [0, PERFECT_FIFTH],
        inversionPc: null,
        bassKey,
      },
      label: `${bassName} 5`,
    };
  }

  // Anything else is spelled as an interval instead of being forced into a
  // chord: G3 + C4 ("G + C") is a fourth even though it is an inverted fifth.
  const symbol = `${bassName} + ${NOTE_NAMES[otherPc]}`;
  return {
    info: {
      symbol,
      rootPc: bassPc,
      quality: 'interval',
      intervals: [0, interval],
      inversionPc: null,
      bassKey,
    },
    label: symbol,
  };
}

function analyzeShapeChord(pcs: readonly number[], bassKey: number): AnalysedChord | null {
  const bassPc = pitchClass(bassKey);
  const match = matchShape(pcs, bassPc);
  if (match === null) return null;

  const rootName = NOTE_NAMES[match.rootPc];
  const inversionPc = bassPc === match.rootPc ? null : bassPc;
  let label = `${rootName} ${match.shape.label}`;
  if (inversionPc !== null) label += ` / ${NOTE_NAMES[inversionPc]}`;

  return {
    info: {
      // The slash bass lives in `inversionPc`; the symbol itself stays compact.
      symbol: `${rootName}${match.shape.suffix}`,
      rootPc: match.rootPc,
      quality: match.shape.quality,
      // The shape's own intervals, even when the fifth was omitted in the
      // voicing that matched it.
      intervals: [...match.shape.intervals],
      inversionPc,
      bassKey,
    },
    label,
  };
}

function analyze(keys: number[]): AnalysedChord | null {
  const sorted = normalizeKeys(keys);
  if (sorted.length === 0) return null;

  const bassKey = sorted[0];
  const pcs = [...new Set(sorted.map(pitchClass))].sort((a, b) => a - b);

  if (pcs.length === 1) {
    // A single pitch class is a bare note, even when it is held in octaves.
    const name = NOTE_NAMES[pcs[0]];
    return {
      info: {
        symbol: name,
        rootPc: pcs[0],
        quality: 'single',
        intervals: [0],
        inversionPc: null,
        bassKey,
      },
      label: name,
    };
  }

  if (pcs.length === 2) return analyzeTwoNotes(pcs, bassKey);
  return analyzeShapeChord(pcs, bassKey);
}

/** Detect the best chord for a set of held MIDI keys (order-independent, octave-collapsed). */
export function detectChord(keys: number[]): ChordInfo | null {
  const result = analyze(keys);
  return result === null ? null : result.info;
}

/** Display label for a HUD: "C maj" or "C maj / E", or "" for no chord. */
export function chordLabel(keys: number[]): string {
  const result = analyze(keys);
  return result === null ? '' : result.label;
}

/** Note names for a HUD: ["C4","E4","G4"] sorted low to high, max 8 keys. */
export function noteNames(keys: number[]): string[] {
  // Duplicate keys collapse; the HUD keeps the eight lowest notes, so the bass
  // and the chord tones under it stay visible.
  return normalizeKeys(keys)
    .slice(0, MAX_NOTE_NAMES)
    .map(noteName);
}
