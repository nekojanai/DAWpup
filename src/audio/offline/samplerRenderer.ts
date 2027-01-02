import { envelopeAt, normalizeAHDSR, type AHDSR } from '../../core/envelope';
import { declickFadeSeconds } from '../dsp/precompute';
import { sliceBounds, sliceIndexForKey } from '../../core/slicer';
import type { SamplerParams } from '../../core/types';

export interface SamplerBufferData {
  sampleRate: number;
  channels: Float32Array[];
}

export interface SamplerRenderNote {
  /** Absolute frame at the context sample rate. */
  frame: number;
  key: number;
  velocity: number;
  pan: number;
  lengthSeconds: number;
  params: SamplerParams;
  bufferIndex: number;
}

export interface SamplerRenderJob {
  channelId: number;
  contextSampleRate: number;
  totalFrames: number;
  buffers: SamplerBufferData[];
  notes: SamplerRenderNote[];
  slices: number[] | null;
  shared?: SharedArrayBuffer;
}

export interface SamplerRenderResult {
  channelId: number;
  sampleRate: number;
  left: Float32Array;
  right: Float32Array;
}

interface ActiveVoice {
  note: SamplerRenderNote;
  buffer: SamplerBufferData;
  pos: number;
  rate: number;
  prevRate: number;
  startSec: number;
  remaining: number;
  gate: number;
  releaseStart: number;
  releaseEnd: number;
  attackEnd: number;
  holdEnd: number;
  decayEnd: number;
  peak: number;
  sustain: number;
  sustainLevel: number;
  envMode: 'one-shot' | 'ahdsr';
  fadeIn: number;
  fadeOut: number;
  loop: boolean;
  loopStartFrame: number;
  loopEndFrame: number;
  pitchEnvAmt: number;
  pitchEnvAttack: number;
  pitchEnvHold: number;
  pitchEnvDecay: number;
  portamento: number;
  gainL: number;
  gainR: number;
  cutGroup: number;
  chokeAt: number;
  stopped: boolean;
  env: AHDSR;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function playbackRate(key: number, sampler: SamplerParams): number {
  const base = sampler.pitchLock ? 1 : Math.pow(2, (key - sampler.rootKey) / 12);
  const useStretch = sampler.stretchMode === 'stretch' || sampler.stretchMode === 'auto';
  if (useStretch) return base;
  const pitchFactor = Math.pow(2, (sampler.pitchShift ?? 0) / 12);
  const mulFactor = 1 / Math.max(0.25, Math.min(4, sampler.timeMul ?? 1));
  return base * pitchFactor * mulFactor;
}

function makeVoice(
  note: SamplerRenderNote,
  buffer: SamplerBufferData,
  prevRate: number,
  contextSampleRate: number,
  slices: number[] | null,
): ActiveVoice {
  const sampler = note.params;
  const duration = buffer.channels[0]!.length / buffer.sampleRate;
  let rate = playbackRate(note.key, sampler);
  const sliced = slices !== null && slices.length > 1;
  let offset = Math.min(duration * 0.99, Math.max(0, sampler.startOffset * duration));
  let remaining = Math.max(0.01, (duration - offset) / rate);
  let envelopeSampler = sampler;
  let loop = false;
  let loopStartFrame = 0;
  let loopEndFrame = buffer.channels[0]!.length;
  if (sliced) {
    const index = sliceIndexForKey(note.key, sampler.rootKey, slices!.length);
    const bounds = sliceBounds(slices!, index);
    offset = Math.min(duration * 0.999, bounds.start * duration);
    const end = Math.min(duration, Math.max(offset + 0.002, bounds.end * duration));
    rate = 1;
    remaining = Math.max(0.002, end - offset);
    envelopeSampler = { ...sampler, pitchLock: true, startOffset: 0, loopEnabled: false };
  } else if (sampler.loopEnabled) {
    loop = true;
    const loopStartFrac = Math.max(0, Math.min(0.98, sampler.loopStart ?? 0));
    const loopEndFrac = Math.max(loopStartFrac + 0.01, Math.min(1, sampler.loopEnd ?? 1));
    if (sampler.pingPong) {
      const origEndSec = duration / (1 + (loopEndFrac - loopStartFrac) / Math.max(0.01, loopEndFrac));
      loopStartFrame = loopStartFrac * origEndSec * buffer.sampleRate;
      loopEndFrame = duration * buffer.sampleRate;
    } else {
      loopStartFrame = loopStartFrac * duration * buffer.sampleRate;
      loopEndFrame = loopEndFrac * duration * buffer.sampleRate;
    }
  }
  const env = normalizeAHDSR(envelopeSampler);
  const declick = declickFadeSeconds(envelopeSampler.declickMode);
  const peak = envelopeSampler.gain * note.velocity;
  const volEnvOn = envelopeSampler.volEnvEnabled !== false;
  const startSec = note.frame / contextSampleRate;
  const looping = loop;
  let envMode: 'one-shot' | 'ahdsr' = volEnvOn ? 'ahdsr' : 'one-shot';
  let fadeIn = 0;
  let fadeOut = 0;
  let attackEnd = startSec;
  let holdEnd = startSec;
  let decayEnd = startSec;
  let gate = 0;
  let releaseStart = startSec;
  let releaseEnd = startSec;
  let sustain = env.sustain;
  let sustainLevel = Math.max(0.0001, peak * env.sustain);
  if (!volEnvOn) {
    fadeIn = Math.min(declick.inSec, remaining * 0.45);
    fadeOut = Math.min(declick.outSec, remaining * 0.45);
  } else {
    const attack = Math.max(env.attack, declick.inSec);
    attackEnd = startSec + attack;
    holdEnd = attackEnd + env.hold;
    decayEnd = holdEnd + env.decay;
    const effectiveRemaining = looping ? Math.max(remaining, note.lengthSeconds + env.release + 0.1) : remaining;
    let g = Math.min(effectiveRemaining, Math.max(0.01, envelopeSampler.pitchLock && !looping ? effectiveRemaining : note.lengthSeconds));
    if (!looping && g >= effectiveRemaining - 0.005) {
      g = Math.max(Math.min(attack, effectiveRemaining * 0.5), effectiveRemaining - env.release);
    }
    gate = g;
    releaseStart = startSec + Math.max(0.001, g);
    const releaseDur = Math.max(0.005, env.release, declick.outSec);
    releaseEnd = releaseStart + releaseDur;
    sustain = env.sustain;
    sustainLevel = Math.max(0.0001, peak * env.sustain);
  }
  const pan = clamp(note.pan, -1, 1);
  const gainL = pan === 0 ? 1 : Math.cos(((pan + 1) * Math.PI) / 4);
  const gainR = pan === 0 ? 1 : Math.sin(((pan + 1) * Math.PI) / 4);
  return {
    note,
    buffer,
    pos: offset * buffer.sampleRate,
    rate,
    prevRate,
    startSec,
    remaining,
    gate,
    releaseStart,
    releaseEnd,
    attackEnd,
    holdEnd,
    decayEnd,
    peak,
    sustain,
    sustainLevel,
    envMode,
    fadeIn,
    fadeOut,
    loop,
    loopStartFrame,
    loopEndFrame,
    pitchEnvAmt: envelopeSampler.pitchEnvAmt ?? 0,
    pitchEnvAttack: env.attack,
    pitchEnvHold: env.hold,
    pitchEnvDecay: env.decay,
    portamento: Math.max(0, Math.min(0.5, envelopeSampler.portamento ?? 0)),
    gainL,
    gainR,
    cutGroup: envelopeSampler.cutGroup ?? 0,
    chokeAt: Number.POSITIVE_INFINITY,
    stopped: false,
    env,
  };
}

function voiceRate(voice: ActiveVoice, t: number): number {
  const hasPitchEnv = Math.abs(voice.pitchEnvAmt) > 1e-3 && voice.note.params.volEnvEnabled !== false;
  if (hasPitchEnv) {
    const peakRate = Math.max(0.05, voice.rate * Math.pow(2, voice.pitchEnvAmt / 12));
    const attack = Math.max(0.0005, voice.pitchEnvAttack);
    const hold = Math.max(0, voice.pitchEnvHold);
    const decay = Math.max(0.001, voice.pitchEnvDecay);
    if (t <= attack) return voice.rate + (peakRate - voice.rate) * (t / attack);
    if (t <= attack + hold + decay) {
      const k = (t - attack) / Math.max(0.0001, hold + decay);
      return peakRate * Math.pow(voice.rate / peakRate, k);
    }
    return voice.rate;
  }
  if (voice.portamento > 0.001 && voice.prevRate !== voice.rate && Math.abs(voice.prevRate - voice.rate) > 1e-4 && t < voice.portamento) {
    return voice.prevRate * Math.pow(voice.rate / voice.prevRate, t / voice.portamento);
  }
  return voice.rate;
}

function voiceGain(voice: ActiveVoice, t: number): number {
  if (voice.envMode === 'one-shot') {
    if (t < voice.fadeIn && voice.fadeIn > 0.0005) return voice.peak * (t / voice.fadeIn);
    const outStart = voice.remaining - voice.fadeOut;
    if (voice.fadeOut > 0.0005 && t > outStart) {
      const k = clamp((t - outStart) / voice.fadeOut, 0, 1);
      return voice.peak * Math.pow(0.0001 / voice.peak, k);
    }
    return voice.peak;
  }
  const start = voice.startSec;
  const peak = voice.peak;
  const safePeak = Math.max(0.0001, peak);
  if (t <= start) return 0;
  if (t < voice.releaseStart) {
    if (t <= voice.attackEnd) {
      const attack = voice.attackEnd - start;
      return attack > 1e-9 ? safePeak * ((t - start) / attack) : safePeak;
    }
    if (t <= voice.holdEnd) return safePeak;
    if (voice.sustain >= 0.9999) return safePeak;
    const decayStart = Math.max(voice.attackEnd, voice.holdEnd);
    const decayEnd = Math.max(decayStart + 0.001, voice.decayEnd);
    if (t >= decayEnd) return voice.sustainLevel;
    const k = (t - decayStart) / (decayEnd - decayStart);
    return safePeak * Math.pow(voice.sustainLevel / safePeak, k);
  }
  if (t >= voice.releaseEnd) return 0;
  const levelAtRelease = Math.max(0.0001, envelopeAt(voice.gate, voice.gate, voice.env) * peak);
  const k = clamp((t - voice.releaseStart) / Math.max(0.0001, voice.releaseEnd - voice.releaseStart), 0, 1);
  return levelAtRelease * Math.pow(0.0001 / levelAtRelease, k);
}

/**
 * Render one sampler channel's complete note stream into a stereo stem at the
 * sample's native rate (the offline context resamples the single stem buffer).
 */
export function renderSamplerChannel(job: SamplerRenderJob): SamplerRenderResult {
  const firstBuffer = job.buffers[0];
  const stemSampleRate = firstBuffer?.sampleRate ?? job.contextSampleRate;
  const seconds = job.totalFrames / job.contextSampleRate;
  const stemFrames = Math.max(1, Math.ceil(seconds * stemSampleRate));
  let left: Float32Array;
  let right: Float32Array;
  if (job.shared) {
    left = new Float32Array(job.shared, 0, stemFrames);
    right = new Float32Array(job.shared, stemFrames * 4, stemFrames);
  } else {
    left = new Float32Array(stemFrames);
    right = new Float32Array(stemFrames);
  }
  const notes = [...job.notes].sort((a, b) => a.frame - b.frame);
  const voices: ActiveVoice[] = [];
  const lastRate = new Map<number, number>();
  let noteIndex = 0;
  const scale = stemSampleRate / job.contextSampleRate;

  for (let i = 0; i < stemFrames; i += 1) {
    const contextFrame = i / scale;
    while (noteIndex < notes.length && notes[noteIndex]!.frame * scale <= i) {
      const note = notes[noteIndex]!;
      noteIndex += 1;
      const buffer = job.buffers[note.bufferIndex];
      if (!buffer || buffer.channels.length === 0) continue;
      const sampler = note.params;
      // Choke group / mono / polyphony handling.
      const cutGroup = sampler.cutGroup ?? 0;
      if (cutGroup > 0) {
        for (const v of voices) {
          if (v.cutGroup === cutGroup && !v.stopped) v.chokeAt = Math.min(v.chokeAt, contextFrame / job.contextSampleRate);
        }
      }
      const limit = sampler.mono ? 1 : (sampler.polyphony ?? 0);
      if (limit > 0) {
        let same = 0;
        for (const v of voices) {
          if (v.note.params.pitchLock === sampler.pitchLock && !v.stopped && v.chokeAt === Number.POSITIVE_INFINITY) same += 1;
        }
        if (same >= limit) {
          for (const v of voices) {
            if (!v.stopped && v.chokeAt === Number.POSITIVE_INFINITY) {
              v.chokeAt = contextFrame / job.contextSampleRate;
              same -= 1;
              if (same < limit) break;
            }
          }
        }
      }
      const prevRate = lastRate.get(note.bufferIndex);
      const voice = makeVoice(note, buffer, prevRate ?? playbackRate(note.key, sampler), job.contextSampleRate, job.slices);
      lastRate.set(note.bufferIndex, voice.rate);
      voices.push(voice);
    }

    let sumL = 0;
    let sumR = 0;
    for (let v = voices.length - 1; v >= 0; v -= 1) {
      const voice = voices[v]!;
      const nowSec = contextFrame / job.contextSampleRate;
      const t = nowSec - voice.startSec;
      if (t < 0) continue;
      const removeVoice = (): void => {
        voice.stopped = true;
        voices[v] = voices[voices.length - 1]!;
        voices.pop();
      };
      if (voice.chokeAt !== Number.POSITIVE_INFINITY && nowSec >= voice.chokeAt) {
        // Choke fades the voice out over 12 ms, mirroring the sampler pool.
        if (nowSec - voice.chokeAt > 0.012) {
          removeVoice();
          continue;
        }
      }
      if (voice.envMode === 'ahdsr' && nowSec >= voice.releaseEnd + 0.02) {
        removeVoice();
        continue;
      }
      if (voice.envMode === 'one-shot' && t >= voice.remaining + 0.02) {
        removeVoice();
        continue;
      }
      const rate = voiceRate(voice, t) * scale;
      const ch0 = voice.buffer.channels[0]!;
      const ch1 = voice.buffer.channels[1] ?? ch0;
      if (voice.loop) {
        if (voice.pos >= voice.loopEndFrame) {
          voice.pos = voice.loopStartFrame + (voice.pos - voice.loopEndFrame);
        }
      } else if (voice.pos >= ch0.length) {
        removeVoice();
        continue;
      }
      const idx = Math.floor(voice.pos);
      const frac = voice.pos - idx;
      const sL = idx < ch0.length ? ch0[idx]! + ((ch0[idx + 1] ?? ch0[idx]!) - ch0[idx]!) * frac : 0;
      const sR = idx < ch1.length ? ch1[idx]! + ((ch1[idx + 1] ?? ch1[idx]!) - ch1[idx]!) * frac : 0;
      voice.pos += rate;
      let g = voiceGain(voice, t);
      if (voice.chokeAt !== Number.POSITIVE_INFINITY) {
        const chokeElapsed = nowSec - voice.chokeAt;
        if (chokeElapsed >= 0) g *= Math.pow(0.0001, Math.min(1, chokeElapsed / 0.012));
      }
      sumL += sL * g * voice.gainL;
      sumR += sR * g * voice.gainR;
    }
    left[i] = sumL;
    right[i] = sumR;
  }
  return { channelId: job.channelId, sampleRate: stemSampleRate, left, right };
}
