import { HIGH_NOTE, LOW_NOTE, SNAP_OPTIONS, TICKS_PER_BAR, TICKS_PER_STEP } from './constants';
import type { Channel, Clip, Id, Lane, Note, Pattern, Project } from './types';
import { allocId, clamp, floorQuantize } from './util';

/** End tick of the last note in the pattern (0 when the pattern is empty). */
export function patternContentEndTicks(pattern: Pattern): number {
  let end = 0;
  for (const lane of Object.values(pattern.lanes)) {
    for (const note of lane.notes) end = Math.max(end, note.start + note.length);
  }
  return end;
}

/**
 * Effective pattern length: other-DAW-style "Auto" follows the last bar that contains
 * notes; a fixed length set with the channel-rack +/- controls overrides it.
 */
export function patternLengthTicks(pattern: Pattern): number {
  if (pattern.autoLength !== false) {
    const end = patternContentEndTicks(pattern);
    if (end > 0) return Math.max(1, Math.ceil(end / TICKS_PER_BAR)) * TICKS_PER_BAR;
  }
  return Math.max(1, pattern.bars) * TICKS_PER_BAR;
}

/** Effective pattern length in bars (rounded to whole bars). */
export function patternLengthBars(pattern: Pattern): number {
  return Math.max(1, Math.round(patternLengthTicks(pattern) / TICKS_PER_BAR));
}

export function getLane(pattern: Pattern, channelId: Id): Lane | undefined {
  return pattern.lanes[String(channelId)];
}

export function ensureLane(pattern: Pattern, channelId: Id): Lane {
  const key = String(channelId);
  let lane = pattern.lanes[key];
  if (!lane) {
    lane = { notes: [] };
    pattern.lanes[key] = lane;
  }
  return lane;
}

export function laneNotes(pattern: Pattern, channelId: Id): Note[] {
  return getLane(pattern, channelId)?.notes ?? [];
}

export function sortLane(notes: Note[]): void {
  notes.sort((a, b) => a.start - b.start || a.key - b.key || a.id - b.id);
}

export function stepStartTick(step: number): number {
  return step * TICKS_PER_STEP;
}

export function stepForTick(tick: number): number {
  return Math.floor(tick / TICKS_PER_STEP);
}

export function quantizedStep(tick: number): number {
  return Math.round(tick / TICKS_PER_STEP);
}

/** Notes whose start lands inside the given 16th-note step. */
export function notesInStep(lane: Lane, step: number, includeMuted = true): Note[] {
  const start = stepStartTick(step);
  return lane.notes.filter(
    (n) => n.start >= start && n.start < start + TICKS_PER_STEP && (includeMuted || !n.mute),
  );
}

export function stepVelocity(lane: Lane, step: number): number | null {
  const notes = notesInStep(lane, step);
  if (notes.length === 0) return null;
  return Math.max(...notes.map((n) => n.velocity));
}

export function noteEnd(note: Note): number {
  return note.start + note.length;
}

export function notesOverlapping(lane: Lane, start: number, end: number): Note[] {
  const out: Note[] = [];
  for (const n of lane.notes) {
    if (n.start < end && n.start + n.length > start) out.push(n);
  }
  return out;
}

export function notesStartingIn(lane: Lane, start: number, end: number): Note[] {
  const out: Note[] = [];
  for (const n of lane.notes) {
    if (n.start >= start && n.start < end) out.push(n);
  }
  return out;
}

export function findNoteAt(lane: Lane, tick: number, key: number, toleranceTicks = 0): Note | undefined {
  for (const n of lane.notes) {
    if (n.key !== key) continue;
    if (tick >= n.start - toleranceTicks && tick < n.start + n.length + toleranceTicks) return n;
  }
  return undefined;
}

export function addNote(
  project: Project,
  pattern: Pattern,
  channelId: Id,
  init: { key: number; start: number; length: number; velocity: number },
): Note {
  const lane = ensureLane(pattern, channelId);
  const note: Note = {
    id: allocId(project),
    key: clamp(Math.round(init.key), LOW_NOTE, HIGH_NOTE),
    start: Math.max(0, Math.round(init.start)),
    length: Math.max(1, Math.round(init.length)),
    velocity: clamp(init.velocity, 0.01, 1),
  };
  lane.notes.push(note);
  sortLane(lane.notes);
  return note;
}

export function removeNote(pattern: Pattern, channelId: Id, noteId: Id): boolean {
  const lane = getLane(pattern, channelId);
  if (!lane) return false;
  const idx = lane.notes.findIndex((n) => n.id === noteId);
  if (idx < 0) return false;
  lane.notes.splice(idx, 1);
  return true;
}

export function removeNotesInStep(pattern: Pattern, channelId: Id, step: number): number {
  const lane = getLane(pattern, channelId);
  if (!lane) return 0;
  const start = stepStartTick(step);
  const before = lane.notes.length;
  lane.notes = lane.notes.filter((n) => n.start < start || n.start >= start + TICKS_PER_STEP);
  return before - lane.notes.length;
}

/**
 * Toggle a step-sequencer cell. A "step" is just a note starting on a 16th
 * boundary, so this writes into the same lane the piano roll edits.
 */
export function toggleStep(
  project: Project,
  pattern: Pattern,
  channel: Channel,
  step: number,
  velocity = 0.78,
): Note | null {
  const lane = ensureLane(pattern, channel.id);
  const existing = notesInStep(lane, step);
  if (existing.length > 0) {
    const ids = new Set(existing.map((n) => n.id));
    lane.notes = lane.notes.filter((n) => !ids.has(n.id));
    return null;
  }
  return addNote(project, pattern, channel.id, {
    key: channel.rootKey,
    start: stepStartTick(step),
    length: TICKS_PER_STEP,
    velocity,
  });
}

/** Clear every note that starts inside a step (used by the right-click erase). */
export function clearStep(pattern: Pattern, channelId: Id, step: number): number {
  return removeNotesInStep(pattern, channelId, step);
}

/** Mute/unmute every note starting in a step, preserving its data. */
export function setStepMute(pattern: Pattern, channelId: Id, step: number, mute: boolean): number {
  const lane = getLane(pattern, channelId);
  if (!lane) return 0;
  const notes = notesInStep(lane, step);
  for (const note of notes) note.mute = mute;
  return notes.length;
}

export function setStepVelocity(pattern: Pattern, channelId: Id, step: number, velocity: number): number {
  const lane = getLane(pattern, channelId);
  if (!lane) return 0;
  const notes = notesInStep(lane, step);
  for (const n of notes) n.velocity = clamp(velocity, 0.01, 1);
  return notes.length;
}

export function transposeNote(note: Note, semitones: number): void {
  note.key = clamp(note.key + semitones, LOW_NOTE, HIGH_NOTE);
}

export function snapTick(tick: number, snapTicks: number, mode: 'round' | 'floor' = 'round'): number {
  if (snapTicks <= 0) return Math.round(tick);
  return mode === 'floor' ? floorQuantize(tick, snapTicks) : Math.round(tick / snapTicks) * snapTicks;
}

export type SnapValue = (typeof SNAP_OPTIONS)[number]['label'];

export function snapTicksFor(label: SnapValue): number {
  return SNAP_OPTIONS.find((o) => o.label === label)?.ticks ?? 0;
}

/** Snap a live-recorded note to the grid; length is at least one snap unit. */
export function quantizeRecordedNote(
  start: number,
  length: number,
  snapTicks: number,
): { start: number; length: number } {
  if (snapTicks <= 0) return { start: Math.max(0, Math.round(start)), length: Math.max(1, Math.round(length)) };
  return {
    start: Math.max(0, Math.round(start / snapTicks) * snapTicks),
    length: Math.max(snapTicks, Math.round(length / snapTicks) * snapTicks),
  };
}

export function clipsSorted(clips: Clip[]): Clip[] {
  return [...clips].sort((a, b) => a.start - b.start || a.track - b.track);
}

/** Duration of the arrangement, in ticks (last clip end, at least one bar). */
export function projectDurationTicks(project: Project): number {
  let end = 0;
  for (const clip of project.clips) end = Math.max(end, clip.start + clip.length);
  return Math.max(TICKS_PER_BAR, end);
}

export function channelById(project: Project, id: Id | null): Channel | undefined {
  if (id === null) return undefined;
  return project.channels.find((c) => c.id === id);
}

export function patternById(project: Project, id: Id | null): Pattern | undefined {
  if (id === null) return undefined;
  return project.patterns.find((p) => p.id === id);
}

/** Effective mute state including solo logic. */
export function isAudible(item: { mute: boolean; solo: boolean }, anySolo: boolean): boolean {
  return anySolo ? item.solo && !item.mute : !item.mute;
}

export function anySoloed(items: { solo: boolean }[]): boolean {
  return items.some((i) => i.solo);
}
