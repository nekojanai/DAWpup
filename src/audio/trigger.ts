import { envelopeAt, normalizeAHDSR } from '../core/envelope';
import type { Channel, SamplerParams } from '../core/types';
import { sliceBounds, sliceIndexForKey } from '../core/slicer';
import { declickFadeSeconds } from './dsp/precompute';
import type { EngineGraph } from './graph';
import type { SampleBank } from './samples';

export interface ActiveSamplerVoice {
  channelId: number;
  cutBy: number;
  source: AudioBufferSourceNode;
  gain: GainNode;
  startedAt: number;
}

/**
 * Tracks live sampler voices per AudioContext so other-DAW-style Cut Groups,
 * Cut Itself, Mono, and Max Polyphony choke voices cleanly at sample accuracy.
 */
export class SamplerVoicePool {
  private readonly voices = new Set<ActiveSamplerVoice>();
  /** Last playback rate per channel, used for portamento glide. */
  readonly lastRate = new Map<number, number>();

  register(voice: ActiveSamplerVoice): void {
    this.voices.add(voice);
  }

  remove(voice: ActiveSamplerVoice): void {
    this.voices.delete(voice);
  }

  chokeByGroup(cutGroup: number, when: number): void {
    if (cutGroup <= 0) return;
    for (const voice of this.voices) {
      if (voice.cutBy === cutGroup) this.chokeVoice(voice, when);
    }
  }

  enforcePolyphony(channelId: number, maxVoices: number, when: number): void {
    if (maxVoices <= 0) return;
    const sameChannel: ActiveSamplerVoice[] = [];
    for (const voice of this.voices) {
      if (voice.channelId === channelId) sameChannel.push(voice);
    }
    if (sameChannel.length < maxVoices) return;
    sameChannel.sort((a, b) => a.startedAt - b.startedAt);
    const toChoke = sameChannel.length - maxVoices + 1;
    for (let i = 0; i < toChoke; i += 1) {
      this.chokeVoice(sameChannel[i]!, when);
    }
  }

  private chokeVoice(voice: ActiveSamplerVoice, when: number): void {
    this.voices.delete(voice);
    try {
      const t = Math.max(when, 0);
      voice.gain.gain.cancelScheduledValues(t);
      voice.gain.gain.setTargetAtTime(0.0001, t, 0.002);
      voice.source.stop(t + 0.012);
    } catch {
      // already stopped
    }
  }

  clear(): void {
    this.voices.clear();
  }

  get size(): number {
    return this.voices.size;
  }
}

export interface TriggerTarget {
  ctx: BaseAudioContext;
  graph: EngineGraph;
  bank: SampleBank;
  voices?: SamplerVoicePool;
}

function playbackRate(key: number, sampler: SamplerParams): number {
  const base = sampler.pitchLock ? 1 : Math.pow(2, (key - sampler.rootKey) / 12);
  const useStretch = sampler.stretchMode === 'stretch' || sampler.stretchMode === 'auto';
  if (useStretch) return base;
  const pitchFactor = Math.pow(2, (sampler.pitchShift ?? 0) / 12);
  const mulFactor = 1 / Math.max(0.25, Math.min(4, sampler.timeMul ?? 1));
  return base * pitchFactor * mulFactor;
}

/**
 * Schedule the sampler amp envelope on a gain node and return the time the
 * source should stop. A short attack and a scheduled release mean sample
 * starts/stops never click, and the AHDSR knobs control the shape.
 */
export function scheduleSamplerEnvelope(
  gain: AudioParam,
  sampler: SamplerParams,
  time: number,
  velocity: number,
  remaining: number,
  lengthSeconds: number,
): { peak: number; stopAt: number } {
  const env = normalizeAHDSR(sampler);
  const declick = declickFadeSeconds(sampler.declickMode);
  const peak = sampler.gain * velocity;
  const volEnvOn = sampler.volEnvEnabled !== false;

  // DAW behavior: when Volume Envelope is OFF (or pitchLock one-shot), play the
  // full sample ignoring note-off, applying only the selected declick fades.
  if (!volEnvOn) {
    const fadeIn = Math.min(declick.inSec, remaining * 0.45);
    const fadeOut = Math.min(declick.outSec, remaining * 0.45);
    const safePeak = Math.max(0.0001, peak);
    if (fadeIn > 0.0005) {
      gain.setValueAtTime(0, time);
      gain.linearRampToValueAtTime(safePeak, time + fadeIn);
    } else {
      gain.setValueAtTime(safePeak, time);
    }
    const end = time + remaining;
    if (fadeOut > 0.0005) {
      gain.setValueAtTime(safePeak, Math.max(time + fadeIn, end - fadeOut));
      gain.exponentialRampToValueAtTime(0.0001, end);
    }
    return { peak, stopAt: end + 0.02 };
  }

  const attack = Math.max(env.attack, declick.inSec);
  const attackEnd = time + attack;
  const holdEnd = attackEnd + env.hold;
  const decayEnd = holdEnd + env.decay;
  const sustainLevel = Math.max(0.0001, peak * env.sustain);
  const looping = sampler.loopEnabled === true;

  // One-shots (drums/pads) ignore note length and ring out for the sample;
  // melodic samples (and looped samples) release at note-off.
  const effectiveRemaining = looping ? Math.max(remaining, lengthSeconds + env.release + 0.1) : remaining;
  let gate = Math.min(effectiveRemaining, Math.max(0.01, sampler.pitchLock && !looping ? effectiveRemaining : lengthSeconds));
  if (!looping && gate >= effectiveRemaining - 0.005) {
    gate = Math.max(Math.min(attack, effectiveRemaining * 0.5), effectiveRemaining - env.release);
  }
  const releaseStart = time + Math.max(0.001, gate);
  const releaseDur = Math.max(0.005, env.release, declick.outSec);
  const releaseEnd = releaseStart + releaseDur;

  gain.setValueAtTime(0, time);
  gain.linearRampToValueAtTime(Math.max(0.0001, peak), attackEnd);
  if (env.hold > 0) gain.setValueAtTime(Math.max(0.0001, peak), holdEnd);
  if (env.sustain < 0.9999) gain.exponentialRampToValueAtTime(sustainLevel, Math.max(attackEnd + 0.001, decayEnd));
  else gain.setValueAtTime(Math.max(0.0001, peak), Math.max(attackEnd + 0.001, decayEnd));

  const levelAtRelease = envelopeAt(gate, gate, { ...env }) * peak;
  if (releaseStart < decayEnd) gain.cancelScheduledValues(releaseStart);
  gain.setValueAtTime(Math.max(0.0001, levelAtRelease), releaseStart);
  gain.exponentialRampToValueAtTime(0.0001, releaseEnd);

  const stopAt = looping ? releaseEnd + 0.02 : Math.min(time + effectiveRemaining, releaseEnd) + 0.02;
  return { peak, stopAt };
}

/**
 * Start one note on a channel. Synth channels delegate to their AudioWorklet
 * (sample-accurate note-on and scheduled release); sampler channels fire an
 * AudioBufferSourceNode with DAW precomputed processing, looping, cut groups,
 * polyphony limiting, and a scheduled AHDSR envelope.
 */
export function triggerChannelNote(
  target: TriggerTarget,
  channel: Channel,
  key: number,
  velocity: number,
  when: number,
  lengthSeconds: number,
  pan = 0,
): void {
  const strip = target.graph.channelStrips.get(channel.id);
  if (!strip) return;
  const time = Math.max(when, target.ctx.currentTime);

  if (channel.kind === 'synth' && strip.synth) {
    const note = key + channel.synth.octave * 12;
    strip.synth.port.postMessage({ type: 'noteOn', note, velocity, when: time, pan });
    const release = time + Math.max(0.01, lengthSeconds);
    strip.synth.port.postMessage({ type: 'noteOff', note, when: release });
    return;
  }

  const sampler = channel.sampler;
  const buffer = target.bank.getProcessed(target.ctx, channel.sampleId, sampler);
  if (!buffer) return;

  const pool = target.voices ?? target.graph.samplerVoices;
  const cutGroup = sampler.cutGroup ?? 0;
  if (pool) {
    if (cutGroup > 0) pool.chokeByGroup(cutGroup, time);
    const maxPoly = sampler.mono ? 1 : (sampler.polyphony ?? 0);
    if (maxPoly > 0) pool.enforcePolyphony(channel.id, maxPoly, time);
  }

  const source = target.ctx.createBufferSource();
  source.buffer = buffer;
  let rate = playbackRate(key, sampler);
  const slicer = channel.slicer;
  const sliced = slicer && slicer.slices.length > 1;
  let offset = Math.min(buffer.duration * 0.99, Math.max(0, sampler.startOffset * buffer.duration));
  let remaining = Math.max(0.01, (buffer.duration - offset) / rate);
  let envelopeSampler = sampler;
  if (sliced) {
    const index = sliceIndexForKey(key, channel.rootKey, slicer.slices.length);
    const bounds = sliceBounds(slicer.slices, index);
    offset = Math.min(buffer.duration * 0.999, bounds.start * buffer.duration);
    const end = Math.min(buffer.duration, Math.max(offset + 0.002, bounds.end * buffer.duration));
    rate = 1;
    remaining = Math.max(0.002, end - offset);
    envelopeSampler = { ...sampler, pitchLock: true, startOffset: 0, loopEnabled: false };
  } else if (sampler.loopEnabled) {
    source.loop = true;
    const loopStartFrac = Math.max(0, Math.min(0.98, sampler.loopStart ?? 0));
    const loopEndFrac = Math.max(loopStartFrac + 0.01, Math.min(1, sampler.loopEnd ?? 1));
    if (sampler.pingPong) {
      // Precomputed ping-pong baked the reversed loop at the end of the buffer.
      const origEndSec = buffer.duration / (1 + (loopEndFrac - loopStartFrac) / Math.max(0.01, loopEndFrac));
      source.loopStart = loopStartFrac * origEndSec;
      source.loopEnd = buffer.duration;
    } else {
      source.loopStart = loopStartFrac * buffer.duration;
      source.loopEnd = loopEndFrac * buffer.duration;
    }
  }
  // Portamento glide from the previous note rate on this channel.
  const portamento = Math.max(0, Math.min(0.5, sampler.portamento ?? 0));
  const prevRate = pool?.lastRate.get(channel.id);
  pool?.lastRate.set(channel.id, rate);
  if (portamento > 0.001 && prevRate !== undefined && Math.abs(prevRate - rate) > 1e-4) {
    source.playbackRate.setValueAtTime(Math.max(0.05, prevRate), time);
    source.playbackRate.exponentialRampToValueAtTime(Math.max(0.05, rate), time + portamento);
  } else {
    source.playbackRate.value = rate;
  }

  // DAW filter envelope: sweep the channel filter cutoff on note-on.
  const filterEnvAmt = sampler.filterEnvAmt ?? 0;
  if (strip.samplerFilter && Math.abs(filterEnvAmt) > 1e-3 && !sliced) {
    const env = normalizeAHDSR(sampler);
    const baseHz = 40 * Math.pow(20000 / 40, Math.max(0, Math.min(1, sampler.modX ?? 1)));
    const peakHz = Math.max(40, Math.min(20000, baseHz * Math.pow(2, filterEnvAmt * 4)));
    try {
      strip.samplerFilter.frequency.cancelScheduledValues(time);
      strip.samplerFilter.frequency.setValueAtTime(peakHz, time);
      strip.samplerFilter.frequency.exponentialRampToValueAtTime(
        Math.max(40, baseHz),
        time + Math.max(0.02, env.attack + env.hold + env.decay),
      );
    } catch {
      // ignore scheduling errors on detached filters
    }
  }

  // Pitch envelope modulation (semitones)
  const pitchEnvAmt = sampler.pitchEnvAmt ?? 0;
  if (Math.abs(pitchEnvAmt) > 1e-3 && sampler.volEnvEnabled !== false) {
    const env = normalizeAHDSR(sampler);
    const peakRate = Math.max(0.05, rate * Math.pow(2, pitchEnvAmt / 12));
    source.playbackRate.setValueAtTime(rate, time);
    source.playbackRate.linearRampToValueAtTime(peakRate, time + env.attack);
    source.playbackRate.exponentialRampToValueAtTime(Math.max(0.05, rate), time + env.attack + env.hold + env.decay);
  }

  const gain = target.ctx.createGain();
  let panner: StereoPannerNode | null = null;
  if (pan !== 0) {
    panner = target.ctx.createStereoPanner();
    panner.pan.value = Math.max(-1, Math.min(1, pan));
    source.connect(gain).connect(panner).connect(strip.input);
  } else {
    source.connect(gain).connect(strip.input);
  }

  const voiceEntry: ActiveSamplerVoice = {
    channelId: channel.id,
    cutBy: sampler.cutBy ?? 0,
    source,
    gain,
    startedAt: time,
  };
  pool?.register(voiceEntry);

  source.onended = () => {
    pool?.remove(voiceEntry);
    try {
      source.disconnect();
      gain.disconnect();
      panner?.disconnect();
    } catch {
      // node already disconnected
    }
  };

  const { stopAt } = scheduleSamplerEnvelope(gain.gain, envelopeSampler, time, velocity, remaining, lengthSeconds);
  source.start(time, offset);
  source.stop(stopAt);
}
