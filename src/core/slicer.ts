/** Slice-map helpers shared by the slicer channel plugin and its UI. */

export const MAX_SLICES = 128;

/** Sort, de-duplicate, clamp to 0..1 and guarantee a slice at 0. */
export function normalizeSlices(slices: number[]): number[] {
  const unique: number[] = [0];
  for (const slice of slices) {
    if (!Number.isFinite(slice)) continue;
    const value = Math.max(0, Math.min(0.999, slice));
    if (unique.some((existing) => Math.abs(existing - value) < 1e-4)) continue;
    unique.push(value);
  }
  unique.sort((a, b) => a - b);
  return unique.slice(0, MAX_SLICES);
}

export function slicesFromTransients(times: number[], durationSeconds: number): number[] {
  if (durationSeconds <= 0) return [0];
  return normalizeSlices(times.map((time) => time / durationSeconds));
}

/** Slice selected by a MIDI key relative to the channel root key. */
export function sliceIndexForKey(key: number, rootKey: number, sliceCount: number): number {
  if (sliceCount <= 0) return 0;
  return Math.max(0, Math.min(sliceCount - 1, Math.round(key - rootKey)));
}

/** Normalised [start, end) bounds of a slice. */
export function sliceBounds(slices: number[], index: number): { start: number; end: number } {
  const normalized = normalizeSlices(slices);
  const safeIndex = Math.max(0, Math.min(normalized.length - 1, Math.round(index)));
  const start = normalized[safeIndex] ?? 0;
  const end = normalized[safeIndex + 1] ?? 1;
  return { start, end };
}

export interface SliceNotePlan {
  key: number;
  start: number;
  length: number;
  velocity: number;
}

/**
 * Plan step notes for a "chop to steps" action: one note per slice, ascending
 * from the root key, laid out on consecutive steps.
 */
export function slicerNotePlan(sliceCount: number, rootKey: number, stepTicks: number, startTick = 0): SliceNotePlan[] {
  const count = Math.max(0, Math.min(MAX_SLICES, Math.round(sliceCount)));
  const plan: SliceNotePlan[] = [];
  for (let index = 0; index < count; index += 1) {
    plan.push({
      key: rootKey + index,
      start: startTick + index * stepTicks,
      length: stepTicks,
      velocity: 0.85,
    });
  }
  return plan;
}

/** Equal-time slices for a sample of `durationSeconds`. */
export function gridSlices(count: number, durationSeconds: number): number[] {
  const safeCount = Math.max(1, Math.min(MAX_SLICES, Math.round(count)));
  const slices: number[] = [];
  for (let index = 0; index < safeCount; index += 1) slices.push(index / safeCount);
  void durationSeconds;
  return normalizeSlices(slices);
}
