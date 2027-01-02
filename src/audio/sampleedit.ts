/**
 * Pure destructive sample-editing primitives used by the sample editor. All
 * functions work on planar Float32 channel data so they are testable in Node.
 */

export interface EditableSample {
  channels: Float32Array[];
  sampleRate: number;
}

export function cloneSample(sample: EditableSample): EditableSample {
  return { sampleRate: sample.sampleRate, channels: sample.channels.map((channel) => new Float32Array(channel)) };
}

export function extractSample(buffer: AudioBuffer): EditableSample {
  const channels: Float32Array[] = [];
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    channels.push(new Float32Array(buffer.getChannelData(channel)));
  }
  return { channels, sampleRate: buffer.sampleRate };
}

export function sampleToBuffer(ctx: BaseAudioContext, sample: EditableSample): AudioBuffer {
  const length = Math.max(1, sample.channels[0]?.length ?? 1);
  const buffer = ctx.createBuffer(Math.max(1, sample.channels.length), length, sample.sampleRate);
  sample.channels.forEach((channel, index) => {
    const target = buffer.getChannelData(index);
    target.set(channel.subarray(0, Math.min(channel.length, length)));
  });
  return buffer;
}

export function sampleFrames(sample: EditableSample): number {
  return sample.channels[0]?.length ?? 0;
}

export function secondsToFrames(seconds: number, sampleRate: number, totalFrames: number): number {
  return Math.max(0, Math.min(totalFrames, Math.round(seconds * sampleRate)));
}

/** Slice [startFrame, endFrame) from every channel. */
export function sliceSample(sample: EditableSample, startFrame: number, endFrame: number): EditableSample {
  const total = sampleFrames(sample);
  const start = Math.max(0, Math.min(total, Math.round(startFrame)));
  const end = Math.max(start, Math.min(total, Math.round(endFrame)));
  return {
    sampleRate: sample.sampleRate,
    channels: sample.channels.map((channel) => new Float32Array(channel.subarray(start, end))),
  };
}

/** Peak-normalise every channel by the same gain, targeting `peak`. */
export function normalizeSample(sample: EditableSample, peak = 0.98): EditableSample {
  let maximum = 0;
  for (const channel of sample.channels) {
    for (let i = 0; i < channel.length; i += 1) maximum = Math.max(maximum, Math.abs(channel[i]!));
  }
  if (maximum < 1e-6) return cloneSample(sample);
  const gain = Math.max(0.01, Math.min(20, peak / maximum));
  return {
    sampleRate: sample.sampleRate,
    channels: sample.channels.map((channel) => channel.map((value) => Math.max(-1, Math.min(1, value * gain)))),
  };
}

export function reverseSample(sample: EditableSample): EditableSample {
  return {
    sampleRate: sample.sampleRate,
    channels: sample.channels.map((channel) => {
      const out = new Float32Array(channel.length);
      for (let i = 0; i < channel.length; i += 1) out[i] = channel[channel.length - 1 - i]!;
      return out;
    }),
  };
}

export function silenceSample(sample: EditableSample, startFrame = 0, endFrame = sampleFrames(sample)): EditableSample {
  const next = cloneSample(sample);
  const total = sampleFrames(next);
  const start = Math.max(0, Math.min(total, Math.round(startFrame)));
  const end = Math.max(start, Math.min(total, Math.round(endFrame)));
  for (const channel of next.channels) channel.fill(0, start, end);
  return next;
}

export type FadeDirection = 'in' | 'out';

/** Linear fade over [startFrame, endFrame), or over the whole sample. */
export function fadeSample(
  sample: EditableSample,
  direction: FadeDirection,
  startFrame = 0,
  endFrame = sampleFrames(sample),
): EditableSample {
  const next = cloneSample(sample);
  const total = sampleFrames(next);
  const start = Math.max(0, Math.min(total, Math.round(startFrame)));
  const end = Math.max(start, Math.min(total, Math.round(endFrame)));
  const span = Math.max(1, end - start);
  for (const channel of next.channels) {
    for (let i = start; i < end; i += 1) {
      const progress = (i - start) / span;
      const gain = direction === 'in' ? progress : 1 - progress;
      channel[i] = channel[i]! * gain;
    }
  }
  return next;
}

/** Copy the selected region; works as the editor's clipboard. */
export function copyRegion(sample: EditableSample, startFrame: number, endFrame: number): EditableSample {
  return sliceSample(sample, startFrame, endFrame);
}

/** Replace (or append when at the end) a region with clipboard data. */
export function pasteAt(sample: EditableSample, clipboard: EditableSample, atFrame: number): EditableSample {
  const next = cloneSample(sample);
  const start = Math.max(0, Math.round(atFrame));
  const length = sampleFrames(clipboard);
  const needed = start + length;
  if (needed > sampleFrames(next)) {
    next.channels = next.channels.map((channel) => {
      const grown = new Float32Array(needed);
      grown.set(channel);
      return grown;
    });
  }
  const channelCount = Math.min(next.channels.length, clipboard.channels.length);
  for (let channel = 0; channel < channelCount; channel += 1) {
    next.channels[channel]!.set(clipboard.channels[channel]!, start);
  }
  return next;
}

/** Concatenate two samples; the longer channel count wins, missing channels copy channel 0. */
export function concatSamples(a: EditableSample, b: EditableSample): EditableSample {
  const channelCount = Math.max(a.channels.length, b.channels.length);
  const channels: Float32Array[] = [];
  for (let channel = 0; channel < channelCount; channel += 1) {
    const left = a.channels[channel] ?? a.channels[0]!;
    const right = b.channels[channel] ?? b.channels[0]!;
    const out = new Float32Array(left.length + right.length);
    out.set(left, 0);
    out.set(right, left.length);
    channels.push(out);
  }
  return { sampleRate: a.sampleRate, channels };
}

/** Peak in a frame range (for selection readouts). */
export function regionPeak(sample: EditableSample, startFrame: number, endFrame: number): number {
  let peak = 0;
  for (const channel of sample.channels) {
    const start = Math.max(0, Math.min(channel.length, Math.round(startFrame)));
    const end = Math.max(start, Math.min(channel.length, Math.round(endFrame)));
    for (let i = start; i < end; i += 1) peak = Math.max(peak, Math.abs(channel[i]!));
  }
  return peak;
}
