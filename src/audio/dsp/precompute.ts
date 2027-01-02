import type { DeclickMode, SamplerParams } from '../../core/types';
import { Svf } from './svf';

export interface RawSample {
  channels: Float32Array[];
  sampleRate: number;
}

export interface DeclickTimes {
  inSec: number;
  outSec: number;
}

/** other DAWs declicking modes mapped to cosine fade-in / fade-out durations. */
export function declickFadeSeconds(mode: DeclickMode | undefined): DeclickTimes {
  switch (mode) {
    case 'none':
      return { inSec: 0, outSec: 0 };
    case 'transient':
      return { inSec: 0.001, outSec: 0.01 };
    case 'generic':
      return { inSec: 0.02, outSec: 0.02 };
    case 'smooth':
      return { inSec: 0.1, outSec: 0.1 };
    case 'crossfade':
      return { inSec: 0.2, outSec: 0.2 };
    case 'out':
    default:
      return { inSec: 0, outSec: 0.01 };
  }
}

/**
 * Canonical cache key for all precomputed sampler transforms.
 * Returns empty string when every precomputed option is neutral so unmodified
 * samples incur zero extra memory or CPU.
 */
export function precomputeKey(sampler: SamplerParams): string {
  const smpStart = sampler.smpStart ?? 0;
  const length = sampler.length ?? 1;
  const fadeIn = sampler.fadeIn ?? 0;
  const fadeOut = sampler.fadeOut ?? 0;
  const crossfade = sampler.crossfade ?? 0;
  const trim = sampler.trim ?? 0;
  const dcOffset = sampler.dcOffset === true;
  const reversePolarity = sampler.reversePolarity === true;
  const normalize = sampler.normalize === true;
  const fadeStereo = sampler.fadeStereo === true;
  const swapStereo = sampler.swapStereo === true;
  const boost = sampler.boost ?? 0;
  const clip = sampler.clip === true;
  const eqTilt = sampler.eqTilt ?? 0;
  const rmMix = sampler.rmMix ?? 0;
  const rmFreq = sampler.rmFreq ?? 440;
  const preCut = sampler.preCut ?? 1;
  const preRes = sampler.preRes ?? 0;
  const pogo = sampler.pogo ?? 0;
  const stereoDelay = sampler.stereoDelay ?? 0;
  const pingPong = sampler.pingPong === true && sampler.loopEnabled === true;

  const isNeutral =
    !sampler.reversed &&
    smpStart <= 1e-4 &&
    length >= 1 - 1e-4 &&
    fadeIn <= 1e-4 &&
    fadeOut <= 1e-4 &&
    crossfade <= 1e-4 &&
    trim <= 1e-4 &&
    !dcOffset &&
    !reversePolarity &&
    !normalize &&
    !fadeStereo &&
    !swapStereo &&
    boost <= 1e-4 &&
    !clip &&
    Math.abs(eqTilt) <= 1e-4 &&
    rmMix <= 1e-4 &&
    preCut >= 1 - 1e-4 &&
    preRes <= 1e-4 &&
    Math.abs(pogo) <= 1e-4 &&
    Math.abs(stereoDelay) <= 1e-4 &&
    !pingPong;

  if (isNeutral) return '';

  return [
    sampler.reversed ? 'R' : '',
    smpStart > 1e-4 ? `s${smpStart.toFixed(4)}` : '',
    length < 1 - 1e-4 ? `l${length.toFixed(4)}` : '',
    fadeIn > 1e-4 ? `fi${fadeIn.toFixed(3)}` : '',
    fadeOut > 1e-4 ? `fo${fadeOut.toFixed(3)}` : '',
    crossfade > 1e-4 ? `cf${crossfade.toFixed(3)}` : '',
    trim > 1e-4 ? `tr${trim.toFixed(3)}` : '',
    dcOffset ? 'dc' : '',
    reversePolarity ? 'pol' : '',
    normalize ? 'nrm' : '',
    fadeStereo ? 'fst' : '',
    swapStereo ? 'swp' : '',
    boost > 1e-4 ? `b${boost.toFixed(3)}${clip ? 'c' : ''}` : clip ? 'c' : '',
    Math.abs(eqTilt) > 1e-4 ? `eq${eqTilt.toFixed(3)}` : '',
    rmMix > 1e-4 ? `rm${rmMix.toFixed(3)}@${Math.round(rmFreq)}` : '',
    preCut < 1 - 1e-4 || preRes > 1e-4 ? `flt${preCut.toFixed(3)}:${preRes.toFixed(3)}` : '',
    Math.abs(pogo) > 1e-4 ? `pg${pogo.toFixed(3)}` : '',
    Math.abs(stereoDelay) > 1e-4 ? `sd${stereoDelay.toFixed(3)}` : '',
    pingPong ? `pp${(sampler.loopStart ?? 0).toFixed(3)}-${(sampler.loopEnd ?? 1).toFixed(3)}` : '',
  ]
    .filter(Boolean)
    .join('|');
}

/**
 * Apply other DAWs' precomputed Tools & Effects pipeline to raw sample data.
 * Pure Float32Array math: never mutates the input arrays.
 */
export function applyPrecomputed(input: RawSample, sampler: SamplerParams): RawSample {
  const sr = input.sampleRate;
  const srcCount = Math.max(1, input.channels.length);
  const srcLen = input.channels[0]?.length ?? 0;
  if (srcLen === 0) return { channels: [new Float32Array(0)], sampleRate: sr };

  const stereoDelay = sampler.stereoDelay ?? 0;
  const fadeStereo = sampler.fadeStereo === true;
  const needsStereo = srcCount > 1 || Math.abs(stereoDelay) > 1e-4 || fadeStereo;
  const outChCount = needsStereo ? 2 : 1;

  // 1. Copy & window (smpStart + length)
  const startFrac = Math.max(0, Math.min(0.95, sampler.smpStart ?? 0));
  const lenFrac = Math.max(0.05, Math.min(1, sampler.length ?? 1));
  const startIdx = Math.min(srcLen - 1, Math.floor(startFrac * srcLen));
  const maxAvail = srcLen - startIdx;
  let frames = Math.max(1, Math.min(maxAvail, Math.floor(lenFrac * srcLen)));

  let channels: Float32Array[] = [];
  for (let ch = 0; ch < outChCount; ch += 1) {
    const src = input.channels[Math.min(ch, srcCount - 1)]!;
    const buf = new Float32Array(frames);
    buf.set(src.subarray(startIdx, startIdx + frames));
    channels.push(buf);
  }

  // 2. Trim trailing silence
  const trim = Math.max(0, Math.min(1, sampler.trim ?? 0));
  if (trim > 1e-4 && frames > 64) {
    const threshold = trim * trim * 0.1;
    let lastLoud = frames - 1;
    while (lastLoud > 63) {
      let peak = 0;
      for (let ch = 0; ch < channels.length; ch += 1) {
        const v = Math.abs(channels[ch]![lastLoud]!);
        if (v > peak) peak = v;
      }
      if (peak >= threshold) break;
      lastLoud -= 1;
    }
    const newFrames = lastLoud + 1;
    if (newFrames < frames) {
      frames = newFrames;
      channels = channels.map((c) => new Float32Array(c.subarray(0, frames)));
    }
  }

  // 3. Reverse
  if (sampler.reversed) {
    for (const ch of channels) {
      for (let i = 0, j = frames - 1; i < j; i += 1, j -= 1) {
        const tmp = ch[i]!;
        ch[i] = ch[j]!;
        ch[j] = tmp;
      }
    }
  }

  // 4. Remove DC offset
  if (sampler.dcOffset) {
    for (const ch of channels) {
      let sum = 0;
      for (let i = 0; i < frames; i += 1) sum += ch[i]!;
      const mean = sum / frames;
      if (Math.abs(mean) > 1e-7) {
        for (let i = 0; i < frames; i += 1) ch[i] = ch[i]! - mean;
      }
    }
  }

  // 5. Reverse polarity
  if (sampler.reversePolarity) {
    for (const ch of channels) {
      for (let i = 0; i < frames; i += 1) ch[i] = -ch[i]!;
    }
  }

  // 6. Swap stereo
  if (sampler.swapStereo && channels.length > 1) {
    const tmp = channels[0]!;
    channels[0] = channels[1]!;
    channels[1] = tmp;
  }

  // 7. Pogo pitch bend (-1..+1): warps playback phase across the sample
  const pogo = Math.max(-1, Math.min(1, sampler.pogo ?? 0));
  if (Math.abs(pogo) > 1e-4 && frames > 4) {
    const warped = channels.map(() => new Float32Array(frames));
    const maxShift = pogo * 1.5; // octaves of sweep
    for (let ch = 0; ch < channels.length; ch += 1) {
      const src = channels[ch]!;
      const dst = warped[ch]!;
      let readPos = 0;
      for (let i = 0; i < frames; i += 1) {
        const t = i / (frames - 1);
        // Negative pogo: high pitch at attack dropping down; positive: drops toward tail
        const bend = pogo < 0 ? Math.pow(2, -maxShift * (1 - t)) : Math.pow(2, -maxShift * t);
        const idx = Math.floor(readPos);
        if (idx >= frames - 1) {
          dst[i] = 0;
        } else {
          const frac = readPos - idx;
          dst[i] = src[idx]! + (src[idx + 1]! - src[idx]!) * frac;
        }
        readPos += bend;
      }
    }
    channels = warped;
  }

  // 8. Ring modulation (RM MIX & RM FREQ)
  const rmMix = Math.max(0, Math.min(1, sampler.rmMix ?? 0));
  if (rmMix > 1e-4) {
    const rmFreq = Math.max(20, Math.min(4000, sampler.rmFreq ?? 440));
    const inc = (2 * Math.PI * rmFreq) / sr;
    const dry = 1 - rmMix;
    for (const ch of channels) {
      for (let i = 0; i < frames; i += 1) {
        const mod = Math.sin(i * inc);
        const s = ch[i]!;
        ch[i] = s * dry + s * mod * rmMix;
      }
    }
  }

  // 9. Bipolar Tilt EQ (-1..+1, 650 Hz pivot)
  const eqTilt = Math.max(-1, Math.min(1, sampler.eqTilt ?? 0));
  if (Math.abs(eqTilt) > 1e-4) {
    const alpha = Math.exp((-2 * Math.PI * 650) / sr);
    const lowGain = Math.pow(10, (-eqTilt * 9) / 20);
    const highGain = Math.pow(10, (eqTilt * 9) / 20);
    for (const ch of channels) {
      let lp = 0;
      for (let i = 0; i < frames; i += 1) {
        const x = ch[i]!;
        lp = alpha * lp + (1 - alpha) * x;
        const hp = x - lp;
        ch[i] = lp * lowGain + hp * highGain;
      }
    }
  }

  // 10. Precomputed Lowpass Filter (CUT & RES)
  const preCut = Math.max(0, Math.min(1, sampler.preCut ?? 1));
  const preRes = Math.max(0, Math.min(1, sampler.preRes ?? 0));
  if (preCut < 1 - 1e-4 || preRes > 1e-4) {
    const cutoffHz = 60 * Math.pow(20000 / 60, preCut);
    const q = 0.6 + preRes * preRes * 14;
    for (const ch of channels) {
      const svf = new Svf('lowpass');
      svf.setParams(sr, cutoffHz, q);
      for (let i = 0; i < frames; i += 1) ch[i] = svf.process(ch[i]!);
    }
  }

  // 11. Boost (+0..+18 dB) & Clip
  const boost = Math.max(0, Math.min(1, sampler.boost ?? 0));
  const clip = sampler.clip === true;
  if (boost > 1e-4 || clip) {
    const gain = Math.pow(10, (boost * 18) / 20);
    for (const ch of channels) {
      for (let i = 0; i < frames; i += 1) {
        const v = ch[i]! * gain;
        ch[i] = clip ? Math.max(-1, Math.min(1, v)) : Math.tanh(v);
      }
    }
  }

  // 12. Haas Stereo Delay (-1..+1 to +/- 25 ms)
  if (Math.abs(stereoDelay) > 1e-4 && channels.length >= 2) {
    const delaySamples = Math.round(Math.abs(stereoDelay) * 0.025 * sr);
    if (delaySamples > 0 && delaySamples < frames) {
      const targetIdx = stereoDelay > 0 ? 1 : 0;
      const src = channels[targetIdx]!;
      const delayed = new Float32Array(frames);
      delayed.set(src.subarray(0, frames - delaySamples), delaySamples);
      channels[targetIdx] = delayed;
    }
  }

  // 13. Fade Stereo (L to R sweep across sample)
  if (fadeStereo && channels.length >= 2) {
    const left = channels[0]!;
    const right = channels[1]!;
    for (let i = 0; i < frames; i += 1) {
      const t = frames > 1 ? i / (frames - 1) : 0;
      left[i] = left[i]! * (1 - t);
      right[i] = right[i]! * t;
    }
  }

  // 14. Precomputed Fade In & Fade Out (cosine S-curve)
  const fadeIn = Math.max(0, Math.min(1, sampler.fadeIn ?? 0));
  const fadeOut = Math.max(0, Math.min(1, sampler.fadeOut ?? 0));
  const inFrames = Math.floor(fadeIn * frames);
  const outFrames = Math.floor(fadeOut * frames);
  if (inFrames > 1) {
    for (let i = 0; i < inFrames; i += 1) {
      const g = 0.5 - 0.5 * Math.cos((Math.PI * i) / inFrames);
      for (const ch of channels) ch[i] = ch[i]! * g;
    }
  }
  if (outFrames > 1) {
    const startOut = frames - outFrames;
    for (let i = 0; i < outFrames; i += 1) {
      const g = 0.5 + 0.5 * Math.cos((Math.PI * i) / outFrames);
      for (const ch of channels) ch[startOut + i] = ch[startOut + i]! * g;
    }
  }

  // 15. Crossfade Loop (CRF) - blends tail into head for seamless looping
  const crossfade = Math.max(0, Math.min(1, sampler.crossfade ?? 0));
  if (crossfade > 1e-4 && frames > 16) {
    const xLen = Math.max(8, Math.min(Math.floor(frames * 0.45), Math.floor(frames * crossfade * 0.45)));
    const outLen = frames - xLen;
    const blended = channels.map(() => new Float32Array(outLen));
    for (let ch = 0; ch < channels.length; ch += 1) {
      const src = channels[ch]!;
      const dst = blended[ch]!;
      dst.set(src.subarray(0, outLen));
      for (let i = 0; i < xLen; i += 1) {
        const t = i / xLen;
        const fadeHead = 0.5 - 0.5 * Math.cos(Math.PI * t);
        const fadeTail = 1 - fadeHead;
        dst[i] = src[i]! * fadeHead + src[outLen + i]! * fadeTail;
      }
    }
    channels = blended;
    frames = outLen;
  }

  // 16. Normalize
  if (sampler.normalize) {
    let peak = 0;
    for (const ch of channels) {
      for (let i = 0; i < frames; i += 1) {
        const v = Math.abs(ch[i]!);
        if (v > peak) peak = v;
      }
    }
    if (peak > 1e-6) {
      const scale = 0.999 / peak;
      for (const ch of channels) {
        for (let i = 0; i < frames; i += 1) ch[i] = ch[i]! * scale;
      }
    }
  }

  // 17. Ping-Pong loop baking (appends reversed loop region when loopEnabled + pingPong)
  if (sampler.loopEnabled && sampler.pingPong && frames > 4) {
    const lStart = Math.max(0, Math.min(frames - 2, Math.floor((sampler.loopStart ?? 0) * frames)));
    const lEnd = Math.max(lStart + 2, Math.min(frames, Math.floor((sampler.loopEnd ?? 1) * frames)));
    const loopLen = lEnd - lStart;
    const total = lEnd + loopLen;
    const baked = channels.map(() => new Float32Array(total));
    for (let ch = 0; ch < channels.length; ch += 1) {
      const src = channels[ch]!;
      const dst = baked[ch]!;
      dst.set(src.subarray(0, lEnd), 0);
      for (let i = 0; i < loopLen; i += 1) {
        dst[lEnd + i] = src[lEnd - 1 - i]!;
      }
    }
    channels = baked;
  }

  return { channels, sampleRate: sr };
}
