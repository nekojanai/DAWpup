/**
 * Sidechain ducking curve: a loud control signal pulls the compressor's output
 * gain down by up to `amount` (0..1). Quiet signals leave it at unity.
 */
export function sidechainDuckGain(level: number, amount: number): number {
  if (!Number.isFinite(level) || level <= 0.002) return 1;
  const depth = Math.max(0, Math.min(1, Number.isFinite(amount) ? amount : 0));
  const drive = Math.min(1, Math.max(0, level) * 2.2);
  return Math.max(0, 1 - depth * drive);
}

/** RMS of a time-domain buffer, clipped to 0..1. */
export function rmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i]! * samples[i]!;
  return Math.min(1, Math.sqrt(sum / samples.length));
}

export interface DuckEvent {
  /** Seconds from render start. */
  start: number;
  end: number;
  /** 0..1 send amount. */
  amount: number;
}

/**
 * Build a compressor duck-gain curve for the offline bounce from the sidechain
 * source's note events. A note ducks immediately (5 ms attack) and recovers over
 * `release` seconds after its end; overlapping sources take the deepest duck.
 * This is an event-domain approximation of the live RMS detector, so the bounce
 * gets sidechain pumping without rendering the source bus twice.
 */
export function buildDuckCurve(
  events: DuckEvent[],
  duration: number,
  points = 2048,
  release = 0.12,
): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(Math.max(2, Math.round(points)));
  if (events.length === 0 || duration <= 0) {
    curve.fill(1);
    return curve;
  }
  const step = duration / (curve.length - 1);
  const attack = 0.005;
  let smoothed = 1;
  for (let i = 0; i < curve.length; i += 1) {
    const t = i * step;
    let target = 1;
    for (const event of events) {
      if (t < event.start) continue;
      const depth = Math.max(0, Math.min(1, event.amount));
      const ramp = attack <= 0 ? 1 : Math.min(1, (t - event.start) / attack);
      if (t <= event.end) {
        target = Math.min(target, 1 - depth * ramp);
      } else {
        const elapsed = t - event.end;
        if (elapsed < release) {
          const recovered = 1 - depth * (1 - elapsed / release);
          target = Math.min(target, recovered);
        }
      }
    }
    // One-pole attack smoothing keeps the curve from stepping at note starts.
    const coefficient = target < smoothed ? Math.min(1, step / attack) : Math.min(1, step / Math.max(0.001, release));
    smoothed += (target - smoothed) * coefficient;
    curve[i] = smoothed;
  }
  return curve;
}

