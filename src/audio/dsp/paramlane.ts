// Breakpoint lanes for parameters that are not Web Audio AudioParams (the synth
// audio-worklet parameters). The worklet evaluates these per render block, and
// the engine converts automation-clip ticks into sample frames before sending
// them, so both sides share one tested interpolation implementation.

export interface ParamPoint {
  /** Absolute sample frame in the rendering context. */
  frame: number;
  value: number;
}

function sortPoints(points: ParamPoint[]): ParamPoint[] {
  return [...points].sort((a, b) => a.frame - b.frame);
}

/** Linear interpolation between points, clamped to the lane's ends. */
export function laneValueAt(points: ParamPoint[], frame: number): number {
  if (points.length === 0) return 0;
  if (frame < points[0]!.frame) return points[0]!.value;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (frame < b.frame) {
      const span = b.frame - a.frame;
      if (span <= 0) return b.value;
      const t = (frame - a.frame) / span;
      return a.value + (b.value - a.value) * t;
    }
  }
  return points[points.length - 1]!.value;
}

/** Convert normalised automation points to frames in a render context. */
export function buildFramePoints(
  points: Array<{ tick: number; value: number }>,
  clipStartTick: number,
  sampleRate: number,
  secondsPerTick: number,
): ParamPoint[] {
  return sortPoints(
    points.map((point) => ({
      frame: Math.max(0, Math.round((clipStartTick + point.tick) * secondsPerTick * sampleRate)),
      value: point.value,
    })),
  );
}

/** Stateful cursor used by the worklet: O(1) per block for forward playback. */
export class ParamLane {
  private readonly points: ParamPoint[];
  private cursor = 0;

  constructor(points: ParamPoint[]) {
    this.points = sortPoints(points);
  }

  valueAt(frame: number): number {
    if (this.points.length === 0) return 0;
    if (frame < this.points[0]!.frame) return this.points[0]!.value;
    // Seeking backwards (scrubbing, offline restarts) must rewind the cursor.
    if (this.points[this.cursor]!.frame > frame) this.cursor = 0;
    while (this.cursor + 1 < this.points.length && this.points[this.cursor + 1]!.frame <= frame) {
      this.cursor += 1;
    }
    const a = this.points[this.cursor]!;
    const b = this.points[this.cursor + 1];
    if (!b) return a.value;
    const span = b.frame - a.frame;
    if (span <= 0) return b.value;
    return a.value + (b.value - a.value) * ((frame - a.frame) / span);
  }

  get length(): number {
    return this.points.length;
  }
}
