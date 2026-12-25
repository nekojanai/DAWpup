/**
 * Energy-flux transient detector used by the sample slicer and transient-aware
 * stretching. It works on planar channel data and is deterministic.
 */

export interface TransientOptions {
  /** Flux must exceed (local mean * threshold) to count as an onset. */
  threshold?: number;
  /** Ignore onsets closer together than this. */
  minGapMs?: number;
  /** Analysis hop in milliseconds. */
  hopMs?: number;
  /** Absolute flux floor after normalisation (0..1). */
  floor?: number;
}

/** Onset times in seconds, always starting with 0 when the sample is non-empty. */
export function detectTransients(
  channels: Float32Array[],
  sampleRate: number,
  options: TransientOptions = {},
): number[] {
  const total = channels[0]?.length ?? 0;
  if (total === 0) return [];
  const hop = Math.max(1, Math.round((sampleRate * (options.hopMs ?? 8)) / 1000));
  const windows = Math.ceil(total / hop);
  const energy = new Float32Array(windows);
  for (let window = 0; window < windows; window += 1) {
    const start = window * hop;
    const end = Math.min(total, start + hop * 2);
    let sum = 0;
    let count = 0;
    for (const channel of channels) {
      for (let i = start; i < end; i += 1) {
        const value = channel[i] ?? 0;
        sum += value * value;
        count += 1;
      }
    }
    energy[window] = count > 0 ? Math.sqrt(sum / count) : 0;
  }
  const flux = new Float32Array(windows);
  let maxFlux = 0;
  for (let window = 1; window < windows; window += 1) {
    const delta = Math.max(0, energy[window]! - energy[window - 1]!);
    flux[window] = delta;
    maxFlux = Math.max(maxFlux, delta);
  }
  if (maxFlux < 1e-6) return [0];
  const threshold = options.threshold ?? 1.4;
  const floor = (options.floor ?? 0.04) * maxFlux;
  const onsets: number[] = [0];
  let lastFrame = 0;
  const minGapFrames = Math.round((options.minGapMs ?? 35) * (sampleRate / 1000));
  for (let window = 2; window < windows; window += 1) {
    const value = flux[window]!;
    if (value < floor) continue;
    let localSum = 0;
    let localCount = 0;
    for (let previous = Math.max(0, window - 10); previous < window; previous += 1) {
      localSum += flux[previous]!;
      localCount += 1;
    }
    const localMean = localCount > 0 ? localSum / localCount : 0;
    if (value < localMean * threshold) continue;
    const frame = window * hop;
    if (frame - lastFrame < minGapFrames) continue;
    onsets.push(frame / sampleRate);
    lastFrame = frame;
  }
  const duration = total / sampleRate;
  return onsets.filter((time) => time >= 0 && time < duration);
}
