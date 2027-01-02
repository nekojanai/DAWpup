// Pure note-edit maths shared by the piano roll and its tests.
//
// The golden rule: dragging a note must not move it under the cursor. Every
// delta is relative to where the pointer went down, so the note keeps the grab
// offset it had at press time. This is what makes a mid-note grab feel solid
// instead of snapping the note's start to the pointer.

export interface NoteSpan {
  start: number;
  length: number;
}

export type SnapFn = (tick: number) => number;

/**
 * Tick delta for moving a note so its grab point stays under the pointer.
 * `pressTick` is the raw tick at pointerdown, `pointerTick` the raw tick now.
 * Snapping applies to the resulting note start, not to the raw delta.
 */
export function moveDelta(anchor: NoteSpan, pressTick: number, pointerTick: number, snap: SnapFn): number {
  const desired = Math.max(0, snap(anchor.start + (pointerTick - pressTick)));
  return desired - anchor.start;
}

export interface ResizeResult {
  start: number;
  length: number;
  /** Delta applied to start (group resizes use the same shift for every note). */
  shift: number;
}

/**
 * Resize from one edge, anchored at the grab point so a mid-note Alt+drag does
 * not jump. Right-edge resize snaps the end tick; left-edge resize snaps the
 * new start and keeps the end fixed.
 */
export function resizedSpan(
  anchor: NoteSpan,
  pressTick: number,
  pointerTick: number,
  snap: SnapFn,
  edge: 'left' | 'right',
  minLength: number,
): ResizeResult {
  const end = anchor.start + anchor.length;
  const rawDelta = pointerTick - pressTick;
  if (edge === 'right') {
    const snappedEnd = Math.max(anchor.start + minLength, snap(end + rawDelta));
    return { start: anchor.start, length: snappedEnd - anchor.start, shift: 0 };
  }
  const maxStart = Math.max(0, end - minLength);
  const start = Math.min(maxStart, Math.max(0, snap(anchor.start + rawDelta)));
  return { start, length: end - start, shift: start - anchor.start };
}

/**
 * Which edge a pointer grabs. Alt turns the whole note into a resize target and
 * picks the nearest edge; without Alt only the 6px edge strips resize.
 */
export function grabbedEdge(noteX: number, noteW: number, pointerX: number, alt: boolean, edgePx = 6): 'left' | 'right' | null {
  const left = pointerX <= noteX + edgePx;
  const right = pointerX >= noteX + noteW - edgePx;
  if (alt) {
    if (left && right) return pointerX < noteX + noteW / 2 ? 'left' : 'right';
    if (left) return 'left';
    if (right) return 'right';
    return pointerX <= noteX + noteW / 2 ? 'left' : 'right';
  }
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

/** Apply a group resize delta to a note, preserving its end when resizing from the left. */
export function applyResize(note: NoteSpan, anchor: NoteSpan, result: ResizeResult, edge: 'left' | 'right', minLength: number): NoteSpan {
  if (edge === 'right') {
    const growth = result.length - anchor.length;
    return { start: note.start, length: Math.max(minLength, note.length + growth) };
  }
  const end = note.start + note.length;
  const start = Math.max(0, note.start + result.shift);
  return { start, length: Math.max(minLength, end - start) };
}
