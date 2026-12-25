import { PPQ } from './constants';

/**
 * Ticks occupied by a recording of `seconds` at `bpm`, rounded to a 16th note so
 * the resulting audio clip lines up with the grid. Never returns zero.
 */
export function recordingClipTicks(seconds: number, bpm: number, ticksPerStep = PPQ / 4): number {
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const ticks = Math.max(0, seconds) * (safeBpm / 60) * PPQ;
  const step = Math.max(1, ticksPerStep);
  return Math.max(step, Math.ceil(ticks / step) * step);
}

/** Concatenate planar chunks into one channel pair (used by the recorder). */
export function concatRecording(chunks: Float32Array[]): Float32Array<ArrayBuffer> {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Trim input latency from the start of a stereo take (returns copies). */
export function trimRecording(
  left: Float32Array,
  right: Float32Array,
  latencyMs: number,
  sampleRate: number,
): { left: Float32Array<ArrayBuffer>; right: Float32Array<ArrayBuffer> } {
  const frames = Math.max(0, Math.min(left.length, Math.round((latencyMs / 1000) * sampleRate)));
  return {
    left: new Float32Array(left.subarray(frames)),
    right: new Float32Array(right.subarray(Math.min(frames, right.length))),
  };
}
