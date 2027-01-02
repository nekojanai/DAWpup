import type { Note } from './types';

/** Quantise note starts to a grid, clamping at zero. `strength` 0..1 moves each start that fraction of the way. */
export function quantizeNotes(notes: Note[], grid: number, strength = 1): number {
  if (!Number.isFinite(grid) || grid <= 0) return 0;
  const amount = Math.max(0, Math.min(1, strength));
  let changed = 0;
  for (const note of notes) {
    const target = Math.max(0, Math.round(note.start / grid) * grid);
    const start = Math.max(0, Math.round(note.start + (target - note.start) * amount));
    if (start !== note.start) {
      note.start = start;
      changed += 1;
    }
  }
  return changed;
}

export type RandomFn = () => number;

/**
 * Add timing jitter (ticks, symmetric) and velocity jitter (0..1, symmetric) to
 * notes. `rng` is injectable so tests are deterministic.
 */
export function humanizeNotes(
  notes: Note[],
  timingTicks: number,
  velocityAmount: number,
  rng: RandomFn = Math.random,
): number {
  let changed = 0;
  for (const note of notes) {
    const startDelta = Math.round((rng() * 2 - 1) * Math.max(0, timingTicks));
    const velocityDelta = (rng() * 2 - 1) * Math.max(0, velocityAmount);
    const nextStart = Math.max(0, note.start + startDelta);
    const nextVelocity = Math.min(1, Math.max(0.01, note.velocity + velocityDelta));
    if (nextStart !== note.start || Math.abs(nextVelocity - note.velocity) > 1e-6) changed += 1;
    note.start = nextStart;
    note.velocity = nextVelocity;
  }
  return changed;
}

/**
 * Extend each note to the next note of the same key, turning a melody into a
 * legato line. `overlap` adds extra ticks beyond the next start (0 = butt-join).
 * The last note of each key keeps its length.
 */
export function legatoNotes(notes: Note[], minLength = 1, overlap = 0): number {
  const byKey = new Map<number, Note[]>();
  for (const note of notes) {
    const list = byKey.get(note.key) ?? [];
    list.push(note);
    byKey.set(note.key, list);
  }
  let changed = 0;
  for (const list of byKey.values()) {
    list.sort((a, b) => a.start - b.start || a.id - b.id);
    for (let i = 0; i < list.length - 1; i += 1) {
      const note = list[i]!;
      const next = list[i + 1]!;
      const length = Math.max(minLength, next.start - note.start + Math.max(0, overlap));
      if (length !== note.length) {
        note.length = length;
        changed += 1;
      }
    }
  }
  return changed;
}

export interface SliceResult {
  left: Note;
  right: Note;
}

/** Split a note at an absolute tick when both halves meet the minimum length. */
export function sliceNote(note: Note, tick: number, minLength = 1, newId?: number): SliceResult | null {
  const cut = Math.round(tick);
  if (cut <= note.start || cut >= note.start + note.length) return null;
  if (cut - note.start < minLength || note.start + note.length - cut < minLength) return null;
  const left: Note = { ...note, length: cut - note.start };
  const right: Note = {
    ...note,
    id: newId ?? note.id + 1_000_000,
    start: cut,
    length: note.start + note.length - cut,
  };
  return { left, right };
}

/**
 * Slice every note crossing `tick` in a lane. New ids are allocated by the
 * caller's `allocateId`; the lane array is rewritten in place.
 */
export function sliceNotesAt(notes: Note[], tick: number, allocateId: () => number, minLength = 1): number {
  let slices = 0;
  const next: Note[] = [];
  for (const note of notes) {
    const result = sliceNote(note, tick, minLength, allocateId());
    if (!result) {
      next.push(note);
      continue;
    }
    next.push(result.left, result.right);
    slices += 1;
  }
  if (slices > 0) {
    notes.length = 0;
    notes.push(...next.sort((a, b) => a.start - b.start || a.key - b.key));
  }
  return slices;
}

/**
 * other-DAW-style chop: split every note at each multiple of `step` ticks that falls
 * inside it (Quick chop). Pieces shorter than `minLength` are skipped.
 * Returns the number of extra notes created.
 */
export function chopNotes(notes: Note[], step: number, allocateId: () => number, minLength = 1): number {
  if (!Number.isFinite(step) || step <= 0) return 0;
  let created = 0;
  const next: Note[] = [];
  for (const note of notes) {
    const end = note.start + note.length;
    const cuts: number[] = [];
    for (let cut = Math.floor(note.start / step) * step + step; cut < end; cut += step) {
      if (cut - note.start >= minLength && end - cut >= minLength) cuts.push(cut);
    }
    if (cuts.length === 0) {
      next.push(note);
      continue;
    }
    let from = note.start;
    let first = true;
    for (const cut of cuts) {
      next.push({ ...note, id: first ? note.id : allocateId(), start: from, length: cut - from });
      first = false;
      from = cut;
      created += 1;
    }
    next.push({ ...note, id: allocateId(), start: from, length: end - from });
    created += 1;
  }
  if (created > 0) {
    notes.length = 0;
    notes.push(...next.sort((a, b) => a.start - b.start || a.key - b.key));
  }
  return created;
}
