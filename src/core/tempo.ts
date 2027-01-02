/** Tempo helpers shared by the toolbar's tap-tempo control. */

const MIN_BPM = 40;
const MAX_BPM = 300;

/**
 * Estimate BPM from tap timestamps (milliseconds). Gaps outside a musical range
 * are ignored so the first tap after a pause does not poison the average. The
 * most recent five intervals are averaged.
 */
export function bpmFromTaps(timestamps: number[]): number | null {
  if (timestamps.length < 2) return null;
  const sorted = [...timestamps].sort((a, b) => a - b);
  const intervals: number[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const gap = sorted[i]! - sorted[i - 1]!;
    if (gap >= 200 && gap <= 2000) intervals.push(gap); // 30–300 BPM
  }
  if (intervals.length === 0) return null;
  const recent = intervals.slice(-5);
  const average = recent.reduce((sum, value) => sum + value, 0) / recent.length;
  if (average <= 0) return null;
  const bpm = 60_000 / average;
  if (!Number.isFinite(bpm)) return null;
  return Math.round(Math.max(MIN_BPM, Math.min(MAX_BPM, bpm)) * 10) / 10;
}

/** True when a new tap should start a fresh measurement instead of extending. */
export function tapStartsNewSequence(previous: number | undefined, now: number, gapMs = 2000): boolean {
  return previous === undefined || now - previous > gapMs;
}
