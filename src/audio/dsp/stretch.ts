/**
 * WSOLA time-stretch / pitch-shift for raw Float32 buffer data.
 *
 * The stretcher is Hann-windowed overlap-add: a 48 ms analysis window
 * (~2048 samples at 44.1 kHz, scaled with the sample rate) is laid down every
 * half window, so the synthesis overlap is exactly 50 %. A frame would
 * naturally start at `frame * hop * rate` in the source; a WSOLA search of
 * +/- 10 ms then picks the nearby start whose first overlap best matches the
 * natural continuation of the previous frame. That keeps the waveform locally
 * in phase, so the output gets the requested length while the pitch stays put.
 * All channels share one search result per frame, which is what keeps a stereo
 * image from smearing.
 *
 * Pure Float32Array math: no DOM, no AudioBuffer, no dependencies, so the
 * functions also run under plain node in vitest.
 */

/** Stereo or N-channel sample data: one equal-length Float32Array per channel. */
export interface StretchBuffer {
  /** One Float32Array per channel, equal lengths. */
  channels: Float32Array[];
  sampleRate: number;
}

/** Analysis window length in seconds (~2048 samples at 44.1 kHz). */
const WINDOW_SECONDS = 0.048;
/** WSOLA search range in seconds. */
const SEEK_SECONDS = 0.01;
/** Decimation of the cross-correlation, which keeps the search cheap. */
const CORRELATION_STRIDE = 4;
const MIN_RATE = 0.25;
const MAX_RATE = 4;
/** Window weight below which the overlap-add result is left at zero. */
const WEIGHT_EPSILON = 1e-6;

function clampRate(rate: number): number {
  return Math.min(MAX_RATE, Math.max(MIN_RATE, rate));
}

function commonLength(input: StretchBuffer): number {
  let length = input.channels.length > 0 ? input.channels[0]!.length : 0;
  for (const channel of input.channels) length = Math.min(length, channel.length);
  return length;
}

function copyBuffer(input: StretchBuffer): StretchBuffer {
  return {
    channels: input.channels.map((channel) => new Float32Array(channel)),
    sampleRate: input.sampleRate,
  };
}

function isUsable(input: StretchBuffer): boolean {
  return Number.isFinite(input.sampleRate) && input.sampleRate > 0 && input.channels.length > 0;
}

/** Symmetric Hann window; neighbouring frames at a half-window hop sum to 1. */
function hannWindow(size: number): Float32Array {
  const window = new Float32Array(size);
  for (let i = 0; i < size; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  return window;
}

/** Channel mean, used only to pick frame offsets so every channel shares them. */
function monoReference(channels: Float32Array[], length: number): Float32Array {
  if (channels.length === 1) return new Float32Array(channels[0]!.subarray(0, length));
  const mono = new Float32Array(length);
  for (const channel of channels) {
    for (let i = 0; i < length; i += 1) mono[i] = mono[i]! + channel[i]!;
  }
  const scale = 1 / channels.length;
  for (let i = 0; i < length; i += 1) mono[i] = mono[i]! * scale;
  return mono;
}

function segmentEnergy(signal: Float32Array, start: number, length: number): number {
  let sum = 0;
  for (let i = 0; i < length; i += CORRELATION_STRIDE) {
    const value = signal[start + i]!;
    sum += value * value;
  }
  return sum;
}

/** Normalised cross-correlation of a fixed template against one candidate. */
function matchScore(
  signal: Float32Array,
  templateStart: number,
  candidateStart: number,
  length: number,
  templateEnergy: number,
): number {
  let dot = 0;
  let candidateEnergy = 0;
  for (let i = 0; i < length; i += CORRELATION_STRIDE) {
    const template = signal[templateStart + i]!;
    const candidate = signal[candidateStart + i]!;
    dot += template * candidate;
    candidateEnergy += candidate * candidate;
  }
  const denominator = Math.sqrt(templateEnergy * candidateEnergy);
  return denominator > 1e-12 ? dot / denominator : -2;
}

/**
 * Pick the source start in [natural - seek, natural + seek] whose first
 * `overlap` samples best continue `signal[templateStart .. templateStart + overlap)`.
 * Coarse stride-4 lags, then an exact +/- 3 refinement around the winner.
 */
function pickStart(
  signal: Float32Array,
  templateStart: number,
  natural: number,
  seek: number,
  overlap: number,
  maxStart: number,
): number {
  const low = Math.max(0, natural - seek);
  const high = Math.min(maxStart, natural + seek);
  if (high <= low) return Math.min(Math.max(natural, 0), maxStart);

  const templateEnergy = segmentEnergy(signal, templateStart, overlap);
  if (templateEnergy <= 1e-12) return natural;

  let bestStart = natural;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let start = low; start <= high; start += CORRELATION_STRIDE) {
    const score = matchScore(signal, templateStart, start, overlap, templateEnergy);
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  const fineLow = Math.max(low, bestStart - CORRELATION_STRIDE + 1);
  const fineHigh = Math.min(high, bestStart + CORRELATION_STRIDE - 1);
  for (let start = fineLow; start <= fineHigh; start += 1) {
    if (start === bestStart) continue;
    const score = matchScore(signal, templateStart, start, overlap, templateEnergy);
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  return bestStart;
}

/** Undo the Hann taper: the overlap-add sum is divided by its accumulated weight. */
function normalizeOut(outputs: Float32Array[], weights: Float32Array, length: number): void {
  for (let i = 0; i < length; i += 1) {
    const weight = weights[i]!;
    if (weight > WEIGHT_EPSILON) {
      const inverse = 1 / weight;
      for (const output of outputs) output[i] = output[i]! * inverse;
    } else {
      for (const output of outputs) output[i] = 0;
    }
  }
}

/** Catmull-Rom cubic interpolation: smoother than linear, no extra buffer. */
function cubicAt(source: Float32Array, position: number): number {
  const last = source.length - 1;
  const index = Math.floor(position);
  if (index >= last) return source[last] ?? 0;
  if (index < 0) return source[0] ?? 0;
  const f = position - index;
  const p0 = source[Math.max(0, index - 1)] ?? 0;
  const p1 = source[index] ?? 0;
  const p2 = source[index + 1] ?? p1;
  const p3 = source[Math.min(last, index + 2)] ?? p2;
  const a = -0.5 * p0 + 1.5 * p1 - 1.5 * p2 + 0.5 * p3;
  const b = p0 - 2.5 * p1 + 2 * p2 - 0.5 * p3;
  const c = -0.5 * p0 + 0.5 * p2;
  return ((a * f + b) * f + c) * f + p1;
}

/** Cubic (Catmull-Rom) resample of one channel, reading at `step` source samples. */
function resampleChannel(source: Float32Array, step: number, length: number): Float32Array {
  const output = new Float32Array(length);
  if (source.length === 0) return output;
  for (let i = 0; i < length; i += 1) output[i] = cubicAt(source, i * step);
  return output;
}

/**
 * Plain cubic resample: `rate` 2 = twice the pitch, half the length. Used for
 * pitch-shift and available to callers that need a quality resample without
 * touching the WSOLA stretcher.
 */
export function resampleBuffer(input: StretchBuffer, rate: number): StretchBuffer {
  const length = commonLength(input);
  if (!isUsable(input) || length < 2 || !Number.isFinite(rate) || rate <= 0) return copyBuffer(input);
  const outLength = Math.max(1, Math.round(length / rate));
  return {
    channels: input.channels.map((channel) => resampleChannel(channel, rate, outLength)),
    sampleRate: input.sampleRate,
  };
}

/** WSOLA time-stretch: rate 2 = twice as fast (half length), pitch unchanged. */
export function timeStretch(input: StretchBuffer, rate: number): StretchBuffer {
  const length = commonLength(input);
  if (!isUsable(input) || length < 2 || !Number.isFinite(rate)) return copyBuffer(input);

  const clamped = clampRate(rate);
  if (clamped === 1) return copyBuffer(input);

  const sampleRate = input.sampleRate;
  const hop = Math.max(4, Math.round((sampleRate * WINDOW_SECONDS) / 2));
  const windowSize = hop * 2;
  const seek = Math.max(1, Math.round(sampleRate * SEEK_SECONDS));
  const outLength = Math.max(1, Math.round(length / clamped));
  const frameCount = Math.ceil(outLength / hop);
  const maxStart = Math.max(0, length - windowSize);
  const window = hannWindow(windowSize);
  const mono = monoReference(input.channels, length);

  const outputs = input.channels.map(() => new Float32Array(outLength));
  const weights = new Float32Array(outLength);
  let previousStart = -1;

  for (let frame = 0; frame < frameCount; frame += 1) {
    const outPosition = frame * hop;
    const natural = Math.min(maxStart, Math.max(0, Math.round(outPosition * clamped)));
    const start =
      previousStart >= 0 && length >= windowSize
        ? pickStart(mono, previousStart + hop, natural, seek, hop, maxStart)
        : natural;
    const limit = Math.min(windowSize, length - start, outLength - outPosition);
    for (let i = 0; i < limit; i += 1) {
      const weight = window[i]!;
      const index = outPosition + i;
      weights[index] = weights[index]! + weight;
      for (let channel = 0; channel < input.channels.length; channel += 1) {
        const output = outputs[channel]!;
        output[index] = output[index]! + input.channels[channel]![start + i]! * weight;
      }
    }
    previousStart = start;
  }

  normalizeOut(outputs, weights, outLength);
  return { channels: outputs, sampleRate };
}

/**
 * Re-pitch by semitones, keeping duration (time-stretch by 2^(n/12) then
 * resample). Ratios are clamped to the range the stretcher supports.
 */
export function pitchShift(input: StretchBuffer, semitones: number): StretchBuffer {
  if (!isUsable(input) || !Number.isFinite(semitones) || semitones === 0) return copyBuffer(input);
  const length = commonLength(input);
  if (length < 2) return copyBuffer(input);

  const ratio = clampRate(Math.pow(2, semitones / 12));
  const stretched = timeStretch(input, 1 / ratio);
  const outLength = Math.max(1, Math.round(commonLength(stretched) / ratio));
  const shifted: StretchBuffer = {
    channels: stretched.channels.map((channel) => resampleChannel(channel, ratio, outLength)),
    sampleRate: input.sampleRate,
  };
  return fitLength(shifted, length);
}

import { detectTransients } from '../transients';

/** Trim/expand a buffer to exactly `length` samples per channel (edge-padded). */
export function fitLength(input: StretchBuffer, length: number): StretchBuffer {
  if (!Number.isFinite(length)) return copyBuffer(input);
  const target = Math.max(0, Math.round(length));
  const channels = input.channels.map((channel) => {
    const output = new Float32Array(target);
    if (target === 0) return output;
    const copied = Math.min(target, channel.length);
    output.set(channel.subarray(0, copied));
    if (copied < target) {
      const edge = channel.length > 0 ? channel[channel.length - 1]! : 0;
      output.fill(edge, copied);
    }
    return output;
  });
  return { channels, sampleRate: input.sampleRate };
}

/**
 * Transient-aware stretch: split the source at detected onsets, WSOLA each
 * segment independently, then concatenate. Attacks stay at segment boundaries,
 * so drum breaks keep their punch instead of smearing into the sustain.
 */
export function timeStretchTransientAware(input: StretchBuffer, rate: number): StretchBuffer {
  if (!isUsable(input) || !Number.isFinite(rate)) return copyBuffer(input);
  if (Math.abs(rate - 1) < 1e-3) return copyBuffer(input);
  const length = commonLength(input);
  const onsets = detectTransients(input.channels, input.sampleRate, { minGapMs: 40 });
  const bounds = [...new Set(onsets.map((time) => Math.max(0, Math.min(length, Math.round(time * input.sampleRate)))))].sort(
    (a, b) => a - b,
  );
  if (bounds.length <= 1) return timeStretch(input, rate);
  if (bounds[0] !== 0) bounds.unshift(0);
  bounds.push(length);
  const segments: StretchBuffer[] = [];
  for (let index = 0; index < bounds.length - 1; index += 1) {
    const start = bounds[index]!;
    const end = bounds[index + 1]!;
    if (end - start < 32) continue;
    const segment: StretchBuffer = {
      sampleRate: input.sampleRate,
      channels: input.channels.map((channel) => new Float32Array(channel.subarray(start, end))),
    };
    segments.push(timeStretch(segment, rate));
  }
  if (segments.length === 0) return timeStretch(input, rate);
  const channelCount = Math.max(...segments.map((segment) => segment.channels.length));
  const total = segments.reduce((sum, segment) => sum + commonLength(segment), 0);
  const channels: Float32Array[] = [];
  for (let channelIndex = 0; channelIndex < channelCount; channelIndex += 1) {
    const output = new Float32Array(total);
    let offset = 0;
    for (const segment of segments) {
      const channel = segment.channels[channelIndex] ?? segment.channels[0]!;
      output.set(channel, offset);
      offset += channel.length;
    }
    channels.push(output);
  }
  return { channels, sampleRate: input.sampleRate };
}
