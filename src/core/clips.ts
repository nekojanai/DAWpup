import { TICKS_PER_BAR, TICKS_PER_STEP } from './constants';
import { createPattern } from './project';
import { allocId } from './util';
import type { Clip, Id, Project } from './types';

/** Smallest slice we allow, so repeated slicing can't collapse a clip to nothing. */
export const MIN_CLIP_LENGTH = TICKS_PER_STEP;

/**
 * Split a clip at an absolute timeline tick. The left half keeps the original id;
 * the right half is a new clip that references the same pattern. Returns the new
 * clip's id, or null when the tick falls outside the clip (with a margin).
 */
export function sliceClipAt(project: Project, clipId: Id, tick: number): Id | null {
  const clip = project.clips.find((candidate) => candidate.id === clipId);
  if (!clip) return null;
  const relative = Math.round(tick - clip.start);
  if (relative < MIN_CLIP_LENGTH) return null;
  if (relative > clip.length - MIN_CLIP_LENGTH) return null;
  const rightId = project.nextId;
  project.nextId += 1;
  const right: Clip = {
    id: rightId,
    patternId: clip.patternId,
    track: clip.track,
    start: clip.start + relative,
    length: clip.length - relative,
    // The right half continues the same pattern timeline (keeps its alignment).
    offset: (clip.offset ?? 0) + relative,
  };
  clip.length = relative;
  project.clips.push(right);
  return rightId;
}

/** Duplicate clips after their original on the same track; returns created ids. */
export function duplicateClips(project: Project, clipIds: readonly Id[], offsetTicks?: number): Id[] {
  const sources = project.clips.filter((clip) => clipIds.includes(clip.id));
  const created: Id[] = [];
  for (const clip of sources) {
    const id = project.nextId;
    project.nextId += 1;
    project.clips.push({
      ...clip,
      id,
      start: clip.start + (offsetTicks ?? clip.length),
    });
    created.push(id);
  }
  return created;
}

/**
 * Give a clip its own copy of the pattern it references, so edits no longer
 * affect the other clips using the original. Returns the new pattern id.
 */
export function makeClipUnique(project: Project, clipId: Id): Id | null {
  const clip = project.clips.find((candidate) => candidate.id === clipId);
  if (!clip) return null;
  const source = project.patterns.find((pattern) => pattern.id === clip.patternId);
  if (!source) return null;
  const copy = createPattern(project, uniquePatternName(project, source.name));
  copy.bars = source.bars;
  copy.autoLength = source.autoLength;
  copy.lanes = structuredClone(source.lanes);
  for (const lane of Object.values(copy.lanes)) {
    for (const note of lane.notes) note.id = allocId(project);
  }
  clip.patternId = copy.id;
  return copy.id;
}

/** Pattern length in bars, used when fitting clips back to their pattern. */
export function patternBars(project: Project, patternId: Id): number {
  return project.patterns.find((pattern) => pattern.id === patternId)?.bars ?? 1;
}

export function patternLength(project: Project, patternId: Id, multiplier = 1): number {
  return Math.max(TICKS_PER_BAR, patternBars(project, patternId) * TICKS_PER_BAR * multiplier);
}

/** "Lead" becomes "Lead copy", "Lead copy" becomes "Lead copy 2", always unique in project. */
export function uniquePatternName(project: Project, base: string): string {
  const names = new Set(project.patterns.map((pattern) => pattern.name));
  const stem = base.replace(/ copy(?: \d+)?$/, '');
  let candidate = `${stem} copy`;
  let counter = 2;
  while (names.has(candidate)) {
    candidate = `${stem} copy ${counter}`;
    counter += 1;
  }
  return candidate;
}

/**
 * Fade multiplier for an audio clip at `elapsed` seconds from its start.
 * Fades are linear and clamped to the clip duration; overlapping fades take the
 * smaller gain so a very short clip can never exceed unity in the middle.
 */
export function audioFadeGain(
  fadeIn: number,
  fadeOut: number,
  duration: number,
  elapsed: number,
): number {
  if (duration <= 0) return 1;
  const t = Math.max(0, Math.min(duration, elapsed));
  const inGain = fadeIn > 0 && t < fadeIn ? t / fadeIn : 1;
  const outGain = fadeOut > 0 && t > duration - fadeOut ? (duration - t) / fadeOut : 1;
  return Math.max(0, Math.min(1, Math.min(inGain, outGain)));
}

/**
 * Automatic equal-gain crossfade for overlapping audio clips on one track:
 * the later clip fades in over the overlap and the earlier clip fades out.
 */
export function overlapFade(
  clip: { id: number; track: number; start: number; length: number; fadeIn?: number; fadeOut?: number },
  clips: Array<{ id: number; track: number; start: number; length: number }>,
  secondsPerTick: number,
): { fadeIn: number; fadeOut: number } {
  let fadeIn = Math.max(0, clip.fadeIn ?? 0);
  let fadeOut = Math.max(0, clip.fadeOut ?? 0);
  const end = clip.start + clip.length;
  const clipSeconds = clip.length * secondsPerTick;
  for (const other of clips) {
    if (other.id === clip.id || other.track !== clip.track) continue;
    const otherEnd = other.start + other.length;
    if (other.start < clip.start && otherEnd > clip.start) {
      fadeIn = Math.max(fadeIn, Math.min(clipSeconds, (otherEnd - clip.start) * secondsPerTick));
    } else if (other.start > clip.start && other.start < end) {
      fadeOut = Math.max(fadeOut, Math.min(clipSeconds, (end - other.start) * secondsPerTick));
    }
  }
  return { fadeIn, fadeOut };
}
