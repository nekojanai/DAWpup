/**
 * Dog-training clicker: two very short, bright clicks (the press and release of
 * the mechanism) about 165 ms apart, with a warehouse-style hall tail.
 * Everything is synthesized on the fly (no assets).
 */

import type { AudioEngine } from './engine';

const impulseCache = new WeakMap<BaseAudioContext, AudioBuffer>();
const clickCache = new WeakMap<BaseAudioContext, AudioBuffer>();

function clickerImpulse(ctx: BaseAudioContext): AudioBuffer {
  const cached = impulseCache.get(ctx);
  if (cached) return cached;
  const seconds = 3.2;
  const length = Math.max(1, Math.round(ctx.sampleRate * seconds));
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let channel = 0; channel < 2; channel += 1) {
    const data = buffer.getChannelData(channel);
    let lowpassed = 0;
    let seed = 0x1234567 + channel * 7919;
    for (let i = 0; i < length; i += 1) {
      // deterministic xorshift noise so the tail is stable between renders
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const noise = ((seed >>> 0) / 0xffffffff) * 2 - 1;
      const t = i / length;
      const buildUp = Math.min(1, i / (ctx.sampleRate * 0.012));
      const decay = Math.pow(1 - t, 2.4);
      lowpassed += (noise - lowpassed) * 0.32;
      data[i] = lowpassed * decay * buildUp * 0.15;
    }
  }
  impulseCache.set(ctx, buffer);
  return buffer;
}

/** One click: ~8 ms bright transient centred around 5 kHz, like a real clicker. */
function clickBuffer(ctx: BaseAudioContext): AudioBuffer {
  const cached = clickCache.get(ctx);
  if (cached) return cached;
  const sr = ctx.sampleRate;
  const length = Math.max(1, Math.round(sr * 0.05));
  const buffer = ctx.createBuffer(1, length, sr);
  const data = buffer.getChannelData(0);
  let seed = 0x51ed270b;
  let lowpassed = 0;
  for (let i = 0; i < length; i += 1) {
    const t = i / sr;
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const noise = ((seed >>> 0) / 0xffffffff) * 2 - 1;
    const attack = 1 - Math.exp(-t / 0.0004);
    const decay = Math.exp(-t / 0.0024);
    const freq = 5200 - 900 * Math.min(1, t / 0.01);
    const tone = Math.sin(2 * Math.PI * freq * t);
    lowpassed += (noise - lowpassed) * 0.55;
    const high = noise - lowpassed;
    data[i] = (tone * 0.8 + high * 0.55) * attack * decay;
  }
  clickCache.set(ctx, buffer);
  return buffer;
}

function scheduleClick(ctx: AudioContext, when: number, gainValue: number): void {
  const out = ctx.createGain();
  out.gain.value = 1.35;
  const dry = ctx.createGain();
  dry.gain.value = 1;
  const wet = ctx.createGain();
  wet.gain.value = 0.1;
  const convolver = ctx.createConvolver();
  convolver.normalize = false;
  convolver.buffer = clickerImpulse(ctx);
  const buffer = clickBuffer(ctx);
  const fire = (time: number, gain: number): void => {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const level = ctx.createGain();
    level.gain.value = gain * gainValue;
    source.connect(level);
    level.connect(dry).connect(out);
    level.connect(convolver).connect(wet).connect(out);
    source.start(time);
  };
  out.connect(ctx.destination);
  // Press and release: two clicks, like a hand clicker.
  fire(when, 1);
  fire(when + 0.165, 0.95);
  window.setTimeout(() => {
    try {
      out.disconnect();
    } catch {
      // context already closed
    }
  }, 6000);
}

export interface ClickerOptions {
  /**
   * Extra seconds to wait after the audio context starts running before the
   * clicker fires. Used for the startup sound so the audio output has time to
   * wake up instead of starting partway through the first click.
   */
  delaySeconds?: number;
}

/**
 * Play the clicker once the audio context is running. Audio stays locked until
 * the browser grants permission (first gesture), so a locked clicker is simply
 * deferred until then.
 */
export function playClicker(engine: AudioEngine, options: ClickerOptions = {}): void {
  const delay = Math.max(0, options.delaySeconds ?? 0);
  const attempt = (): boolean => {
    const ctx = engine.ctx;
    if (!ctx || ctx.state !== 'running') return false;
    try {
      scheduleClick(ctx, ctx.currentTime + 0.01 + delay, 1);
    } catch {
      // audio unavailable: the clicker is best-effort
    }
    return true;
  };
  if (attempt()) return;
  const timer = window.setInterval(() => {
    if (attempt()) window.clearInterval(timer);
  }, 150);
}

/** Loading clicker: deferred until audio permission is granted, then one second more. */
export function clickerWhenReady(engine: AudioEngine): void {
  playClicker(engine, { delaySeconds: 1 });
}
