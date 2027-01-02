import type { Id, Note } from './types';

/** A rectangular selection in piano-roll grid space. */
export interface Marquee {
  tickA: number;
  tickB: number;
  keyA: number;
  keyB: number;
}

function normalize(a: number, b: number): [number, number] {
  return a <= b ? [a, b] : [b, a];
}

/**
 * Notes intersecting a marquee. A note counts when its time span overlaps the
 * box and its pitch lane is inside it (DAWs select on intersection, not full
 * containment).
 */
export function notesInMarquee(notes: Note[], marquee: Marquee): Set<Id> {
  const [tickStart, tickEnd] = normalize(marquee.tickA, marquee.tickB);
  const [keyLow, keyHigh] = normalize(marquee.keyA, marquee.keyB);
  const selected = new Set<Id>();
  for (const note of notes) {
    if (note.key < keyLow || note.key > keyHigh) continue;
    if (note.start >= tickEnd) continue;
    if (note.start + note.length <= tickStart) continue;
    selected.add(note.id);
  }
  return selected;
}

/** Every 16th-note step crossed by a drag, inclusive and ascending. */
export function stepRange(from: number, to: number, limit = 1024): number[] {
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  const out: number[] = [];
  for (let step = Math.max(0, start); step <= end && out.length < limit; step += 1) out.push(step);
  return out;
}
