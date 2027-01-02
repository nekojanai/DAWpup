import type { BuiltinSampleId } from './drums';
import { DRUM_RECIPES } from './drums';
import { BUILTIN_SAMPLE_URLS, preloadSamplePack, preloadedSamplePack } from './samplePack';
import type { SamplerParams } from '../core/types';
import { applyPrecomputed, precomputeKey } from './dsp/precompute';
import { pitchShift, timeStretchTransientAware, type StretchBuffer } from './dsp/stretch';

const REVERSED_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const PROCESSED_CACHE_MAX_BYTES = 64 * 1024 * 1024;

function bufferBytes(buffer: AudioBuffer): number {
  return buffer.length * buffer.numberOfChannels * 4;
}

/**
 * Holds every AudioBuffer the engine can play: procedurally rendered drums and
 * any samples the user drags in. Reversed & precomputed copies are cached lazily (LRU-bounded).
 */
export class SampleBank {
  private buffers = new Map<string, AudioBuffer>();
  private reversed = new Map<string, { buffer: AudioBuffer; bytes: number }>();
  private reversedBytes = 0;
  private processed = new Map<string, { buffer: AudioBuffer; bytes: number }>();
  private processedBytes = 0;
  private rendered: BuiltinSampleId[] = [];
  /** Built-in ids whose buffer came from the bundled real recording (not procedural). */
  private realSamples = new Set<string>();
  private packPromise: Promise<void> | null = null;
  private packCtx: BaseAudioContext | null = null;

  private deleteReversed(id: string): void {
    const entry = this.reversed.get(id);
    if (entry) {
      this.reversed.delete(id);
      this.reversedBytes -= entry.bytes;
    }
    const prefix = `${id}::`;
    for (const [key, item] of [...this.processed]) {
      if (!key.startsWith(prefix)) continue;
      this.processed.delete(key);
      this.processedBytes -= item.bytes;
    }
  }

  /** Render the built-in kit into the given context. Idempotent per context. */
  init(ctx: BaseAudioContext): void {
    if (this.packCtx !== ctx) {
      this.packCtx = null;
      this.packPromise = null;
    }
    for (const id of Object.keys(DRUM_RECIPES) as BuiltinSampleId[]) {
      if (this.realSamples.has(id)) continue;
      if (this.buffers.has(id) && this.buffers.get(id)!.sampleRate === ctx.sampleRate) continue;
      const data = DRUM_RECIPES[id](ctx.sampleRate);
      const buffer = ctx.createBuffer(1, data.length, ctx.sampleRate);
      buffer.copyToChannel(data as Float32Array<ArrayBuffer>, 0);
      this.buffers.set(id, buffer);
      this.deleteReversed(id);
    }
    this.rendered = Object.keys(DRUM_RECIPES) as BuiltinSampleId[];
  }

  /** Copy any already-decoded bundled buffers (from the startup preload) into the bank. */
  applyPreloadedPack(): void {
    const map = preloadedSamplePack();
    if (!map) return;
    for (const [id, buffer] of map) {
      this.buffers.set(id, buffer);
      this.realSamples.add(id);
      this.deleteReversed(id);
    }
  }

  /**
   * Fetch and decode the bundled real drum-machine recordings (CC0 / public
   * domain), replacing the procedural fallback buffers. Failures are swallowed:
   * a missing or offline asset keeps the procedural sound instead of breaking
   * audio startup. Safe to call repeatedly; the promise is cached per context.
   */
  loadPack(ctx: BaseAudioContext): Promise<void> {
    if (this.packPromise && this.packCtx === ctx) return this.packPromise;
    this.packCtx = ctx;
    this.packPromise = (async () => {
      this.applyPreloadedPack();
      const map = await preloadSamplePack();
      for (const [id, buffer] of map) {
        if (this.realSamples.has(id)) continue;
        this.buffers.set(id, buffer);
        this.realSamples.add(id);
        this.deleteReversed(id);
      }
      // Fallback for environments without OfflineAudioContext: decode on the live ctx.
      const missing = (Object.entries(BUILTIN_SAMPLE_URLS) as Array<[BuiltinSampleId, string]>).filter(
        ([id]) => !this.realSamples.has(id),
      );
      await Promise.all(
        missing.map(async ([id, url]) => {
          try {
            const response = await fetch(url);
            if (!response.ok) return;
            const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
            this.buffers.set(id, buffer);
            this.realSamples.add(id);
            this.deleteReversed(id);
          } catch {
            // Keep the procedural fallback.
          }
        }),
      );
    })();
    return this.packPromise;
  }

  /** Copy user-loaded and real bundled buffers into another bank (offline renders, export bounces). */
  importUser(source: SampleBank): void {
    for (const [id, buffer] of source.buffers) {
      if (this.rendered.includes(id as BuiltinSampleId) && !source.realSamples.has(id)) continue;
      this.buffers.set(id, buffer);
      this.deleteReversed(id);
      if (source.realSamples.has(id)) this.realSamples.add(id);
    }
  }

  /** True when the buffer for `id` is a bundled real recording (not a procedural fallback). */
  isBundledReal(id: string): boolean {
    return this.realSamples.has(id);
  }

  ids(): string[] {
    return [...this.rendered, ...[...this.buffers.keys()].filter((id) => !this.rendered.includes(id as BuiltinSampleId))];
  }

  get(id: string | null): AudioBuffer | undefined {
    if (!id) return undefined;
    return this.buffers.get(id);
  }

  has(id: string | null): boolean {
    return id !== null && this.buffers.has(id);
  }

  getReversed(ctx: BaseAudioContext, id: string): AudioBuffer | undefined {
    const cached = this.reversed.get(id);
    if (cached) {
      // Refresh LRU order.
      this.reversed.delete(id);
      this.reversed.set(id, cached);
      return cached.buffer;
    }
    const source = this.buffers.get(id);
    if (!source) return undefined;
    const copy = ctx.createBuffer(source.numberOfChannels, source.length, source.sampleRate);
    for (let ch = 0; ch < source.numberOfChannels; ch += 1) {
      const src = source.getChannelData(ch);
      const dst = copy.getChannelData(ch);
      for (let i = 0; i < src.length; i += 1) dst[i] = src[src.length - 1 - i]!;
    }
    const bytes = bufferBytes(copy);
    this.reversed.set(id, { buffer: copy, bytes });
    this.reversedBytes += bytes;
    while (this.reversed.size > 1 && this.reversedBytes > REVERSED_CACHE_MAX_BYTES) {
      const oldest = this.reversed.entries().next().value;
      if (!oldest) break;
      this.reversed.delete(oldest[0]);
      this.reversedBytes -= oldest[1].bytes;
    }
    return copy;
  }

  /**
   * Resolve a sample with all DAW precomputed Tools/Effects + optional time-stretch
   * applied. Neutral sampler settings return the original buffer directly with zero copy.
   */
  getProcessed(ctx: BaseAudioContext, id: string | null, sampler: SamplerParams): AudioBuffer | undefined {
    if (!id) return undefined;
    const preKey = precomputeKey(sampler);
    const timeMul = Math.max(0.25, Math.min(4, sampler.timeMul ?? 1));
    const stretchPitch = Math.max(-24, Math.min(24, sampler.pitchShift ?? 0));
    const useStretch = sampler.stretchMode === 'stretch' || sampler.stretchMode === 'auto';
    const needsTimeStretch = useStretch && (Math.abs(timeMul - 1) > 1e-3 || Math.abs(stretchPitch) > 1e-3);

    if (!preKey && !needsTimeStretch) {
      return this.buffers.get(id);
    }
    if (preKey === 'R' && !needsTimeStretch) {
      return this.getReversed(ctx, id);
    }

    const stretchKey = needsTimeStretch ? `|tm${timeMul.toFixed(3)}|ps${stretchPitch.toFixed(2)}` : '';
    const cacheKey = `${id}::${preKey}${stretchKey}`;
    const cached = this.processed.get(cacheKey);
    if (cached) {
      this.processed.delete(cacheKey);
      this.processed.set(cacheKey, cached);
      return cached.buffer;
    }

    const source = this.buffers.get(id);
    if (!source) return undefined;
    const rawChannels: Float32Array[] = [];
    for (let ch = 0; ch < source.numberOfChannels; ch += 1) {
      rawChannels.push(source.getChannelData(ch));
    }
    let work: StretchBuffer = preKey
      ? applyPrecomputed({ channels: rawChannels, sampleRate: source.sampleRate }, sampler)
      : { channels: rawChannels, sampleRate: source.sampleRate };

    if (needsTimeStretch) {
      if (Math.abs(timeMul - 1) > 1e-3) work = timeStretchTransientAware(work, 1 / timeMul);
      if (Math.abs(stretchPitch) > 1e-3) work = pitchShift(work, stretchPitch);
    }

    const outChannels = Math.max(1, work.channels.length);
    const frames = Math.max(1, work.channels[0]?.length ?? 1);
    const rendered = ctx.createBuffer(outChannels, frames, work.sampleRate);
    for (let ch = 0; ch < outChannels; ch += 1) {
      rendered.copyToChannel(work.channels[ch]! as Float32Array<ArrayBuffer>, ch);
    }

    const bytes = bufferBytes(rendered);
    this.processed.set(cacheKey, { buffer: rendered, bytes });
    this.processedBytes += bytes;
    while (this.processed.size > 1 && this.processedBytes > PROCESSED_CACHE_MAX_BYTES) {
      const oldest = this.processed.entries().next().value;
      if (!oldest) break;
      this.processed.delete(oldest[0]);
      this.processedBytes -= oldest[1].bytes;
    }
    return rendered;
  }

  /** Register a decoded/recorded buffer under an id. */
  addBuffer(id: string, buffer: AudioBuffer): void {
    this.buffers.set(id, buffer);
    this.deleteReversed(id);
  }

  /** Register a decoded user sample. Returns the id to store on a channel. */
  addUserSample(ctx: BaseAudioContext, name: string, arrayBuffer: ArrayBuffer): Promise<string> {
    return ctx.decodeAudioData(arrayBuffer.slice(0)).then((buffer) => {
      const id = `user:${name}`;
      this.buffers.set(id, buffer);
      this.deleteReversed(id);
      return id;
    });
  }

  async loadUserFile(ctx: BaseAudioContext, file: File): Promise<string> {
    return this.addUserSample(ctx, file.name, await file.arrayBuffer());
  }

  get size(): number {
    return this.buffers.size;
  }
}
