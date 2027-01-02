import { FX_DEFS } from '../core/fx';
import type { Fx } from '../core/types';
import { GB_TIME_PRESETS, GB_VOLUME_PRESETS, gbDecode, gbEncode } from '../core/grossbeat';

/**
 * Insert-FX units built from native Web Audio nodes. Native nodes run in the
 * browser's audio engine (C++), which keeps the JS audio thread free for voice
 * synthesis; every unit exposes stable input/output nodes plus an `update()`
 * that only touches AudioParams, so parameter drags never rebuild the graph.
 */
export interface FxParamTarget {
  param: AudioParam;
  /** Map the project-facing value to the AudioParam's natural value. */
  map?: (raw: number) => number;
}

export interface FxUnit {
  readonly input: AudioNode;
  readonly output: AudioNode;
  readonly type: Fx['type'];
  update(fx: Fx): void;
  /** Optional offset-aware ducking gain (compressor only, 0..1). */
  setDuck?(gain: number): void;
  /** Tempo for tempo-synced inserts (Gross Beat), called by the graph on sync. */
  setTempo?(bpm: number): void;
  /** Latest per-band meter values in dB (OTT), for the dedicated editor. */
  meterData?(): { db: number[]; level: number[]; out: number[] };
  /** Latest gain-reduction telemetry in dB (Limiter/Compressor), for the dedicated editor. */
  grData?(): { gr: number; lim: number; comp: number };
  /** Enable/disable audio-thread meter posting (only while the editor is open). */
  setMetersEnabled?(enabled: boolean): void;
  /** Optional second (key/sidechain) input for audio-rate sidechain routing. */
  sidechainInput?: AudioNode;
  /** Optional post-FX analyser for live spectrum displays (Parametric EQ 2). */
  analyser?: AnalyserNode;
  /** Parameters that offline automation can schedule directly. */
  automationTargets?: Record<string, FxParamTarget[]>;
  /** Compressor duck gain, scheduled as a curve in the offline bounce. */
  duckParam?: AudioParam;
  /** Load a user WASM DSP module (custom insert only). */
  loadWasm?(bytes: ArrayBuffer): void;
  dispose(): void;
}

function param(fx: Fx, key: string, fallback = 0): number {
  return fx.params[key] ?? fallback;
}

function makeSmoothed(ctx: BaseAudioContext, tau = 0.008): (paramRef: AudioParam, value: number) => void {
  const prev = new WeakMap<AudioParam, number>();
  return (paramRef: AudioParam, value: number): void => {
    const last = prev.get(paramRef);
    if (last !== undefined && Math.abs(last - value) <= 1e-6) return;
    prev.set(paramRef, value);
    paramRef.setTargetAtTime(value, ctx.currentTime, tau);
  };
}

function createEq3(ctx: BaseAudioContext, _fx: Fx): FxUnit {
  const input = ctx.createGain();
  const lowCut = ctx.createBiquadFilter();
  lowCut.type = 'highpass';
  lowCut.frequency.value = 20;
  lowCut.Q.value = 0.707;
  const low = ctx.createBiquadFilter();
  low.type = 'lowshelf';
  low.frequency.value = 120;
  const lowMid = ctx.createBiquadFilter();
  lowMid.type = 'peaking';
  lowMid.frequency.value = 400;
  lowMid.Q.value = 1;
  const mid = ctx.createBiquadFilter();
  mid.type = 'peaking';
  mid.frequency.value = 1200;
  mid.Q.value = 1.1;
  const highMid = ctx.createBiquadFilter();
  highMid.type = 'peaking';
  highMid.frequency.value = 2600;
  highMid.Q.value = 1;
  const high = ctx.createBiquadFilter();
  high.type = 'highshelf';
  high.frequency.value = 8000;
  const highCut = ctx.createBiquadFilter();
  highCut.type = 'lowpass';
  highCut.frequency.value = 20000;
  highCut.Q.value = 0.707;
  const output = ctx.createGain();
  const smoothed = makeSmoothed(ctx);
  // Post-EQ analyser for the editor's live spectrum. It sits in series (it is a
  // pass-through node) so the graph always pulls it while the EQ is enabled.
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.75;
  input
    .connect(lowCut)
    .connect(low)
    .connect(lowMid)
    .connect(mid)
    .connect(highMid)
    .connect(high)
    .connect(highCut)
    .connect(analyser)
    .connect(output);
  return {
    input,
    output,
    analyser,
    type: 'eq3',
    automationTargets: {
      lowCut: [{ param: lowCut.frequency }],
      low: [{ param: low.gain }],
      lowFreq: [{ param: low.frequency }],
      lowMid: [{ param: lowMid.gain }],
      lowMidFreq: [{ param: lowMid.frequency }],
      lowMidQ: [{ param: lowMid.Q }],
      mid: [{ param: mid.gain }],
      midFreq: [{ param: mid.frequency }],
      midQ: [{ param: mid.Q }],
      highMid: [{ param: highMid.gain }],
      highMidFreq: [{ param: highMid.frequency }],
      highMidQ: [{ param: highMid.Q }],
      high: [{ param: high.gain }],
      highFreq: [{ param: high.frequency }],
      highCut: [{ param: highCut.frequency }],
    },
    update(next) {
      smoothed(lowCut.frequency, param(next, 'lowCut', 20));
      smoothed(low.gain, param(next, 'low'));
      smoothed(low.frequency, param(next, 'lowFreq', 120));
      smoothed(lowMid.gain, param(next, 'lowMid'));
      smoothed(lowMid.frequency, param(next, 'lowMidFreq', 400));
      smoothed(lowMid.Q, param(next, 'lowMidQ', 1));
      smoothed(mid.gain, param(next, 'mid'));
      smoothed(mid.frequency, param(next, 'midFreq', 1200));
      smoothed(mid.Q, param(next, 'midQ', 1.1));
      smoothed(highMid.gain, param(next, 'highMid'));
      smoothed(highMid.frequency, param(next, 'highMidFreq', 2600));
      smoothed(highMid.Q, param(next, 'highMidQ', 1));
      smoothed(high.gain, param(next, 'high'));
      smoothed(high.frequency, param(next, 'highFreq', 8000));
      smoothed(highCut.frequency, param(next, 'highCut', 20000));
    },
    dispose() {
      for (const node of [input, lowCut, low, lowMid, mid, highMid, high, highCut, output, analyser]) node.disconnect();
    },
  };
}

function createFilter(ctx: BaseAudioContext, _fx: Fx): FxUnit {
  const input = ctx.createGain();
  const filter = ctx.createBiquadFilter();
  const output = ctx.createGain();
  const smoothed = makeSmoothed(ctx);
  input.connect(filter).connect(output);
  return {
    input,
    output,
    type: 'filter',
    automationTargets: {
      cutoff: [{ param: filter.frequency }],
      resonance: [{ param: filter.Q, map: (raw) => 0.5 + raw * raw * 19 }],
    },
    update(next) {
      const mode = Math.round(param(next, 'mode', 0));
      const nextType: BiquadFilterType = mode === 1 ? 'bandpass' : mode === 2 ? 'highpass' : 'lowpass';
      if (filter.type !== nextType) filter.type = nextType;
      const resonance = param(next, 'resonance', 0.2);
      smoothed(filter.frequency, param(next, 'cutoff', 1200));
      smoothed(filter.Q, 0.5 + resonance * resonance * 19);
    },
    dispose() {
      input.disconnect();
      filter.disconnect();
      output.disconnect();
    },
  };
}

const DELAY3_KEYS = [
  'model',
  'timeMs',
  'sync',
  'keepPitch',
  'syncSteps',
  'bpm',
  'offset',
  'spread',
  'feedback',
  'filterType',
  'cutoff',
  'res',
  'satType',
  'satLevel',
  'satKnee',
  'satSym',
  'srDecim',
  'bits',
  'modRate',
  'modTime',
  'modCutoff',
  'diffLevel',
  'diffSpread',
  'wetIn',
  'wetOut',
  'dry',
  'tone',
] as const;

function delay3ParameterData(fx: Fx): Record<string, number> {
  const data: Record<string, number> = {};
  for (const key of DELAY3_KEYS) {
    if (key === 'bpm') continue;
    data[key] = param(fx, key, key === 'bits' ? 16 : key === 'spread' ? 1 : key === 'diffSpread' ? 0.5 : 0);
  }
  return data;
}

/** Delay 3-style single-pass worklet delay (Mono / Stereo / Ping-Pong / Off). */
function createDelay3(ctx: BaseAudioContext, fx: Fx, type: 'delay' | 'pingpong'): FxUnit {
  try {
    const node = new AudioWorkletNode(ctx, 'dawpup-delay3', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      parameterData: delay3ParameterData(fx),
    });
    const smoothed = makeSmoothed(ctx, 0.012);
    const targets: Record<string, FxParamTarget[]> = {};
    const params = new Map<string, AudioParam>();
    for (const key of DELAY3_KEYS) {
      const audioParam = node.parameters.get(key);
      if (!audioParam) continue;
      params.set(key, audioParam);
      if (key !== 'bpm') targets[key] = [{ param: audioParam }];
    }
    const set = (key: string, value: number): void => {
      const audioParam = params.get(key);
      if (audioParam) smoothed(audioParam, value);
    };
    return {
      input: node,
      output: node,
      type,
      automationTargets: targets,
      update(next) {
        set('model', Math.round(param(next, 'model', type === 'pingpong' ? 2 : 1)));
        set('timeMs', param(next, 'timeMs', 250));
        set('sync', param(next, 'sync', 0));
        set('keepPitch', param(next, 'keepPitch', 0));
        set('syncSteps', param(next, 'syncSteps', 1));
        set('offset', param(next, 'offset', 0));
        set('spread', param(next, 'spread', 1));
        set('feedback', param(next, 'feedback', 0.35));
        set('filterType', Math.round(param(next, 'filterType', 0)));
        set('cutoff', param(next, 'cutoff', 8000));
        set('res', param(next, 'res', 0.2));
        set('satType', Math.round(param(next, 'satType', 1)));
        set('satLevel', param(next, 'satLevel', 0.5));
        set('satKnee', param(next, 'satKnee', 0.5));
        set('satSym', param(next, 'satSym', 0.5));
        set('srDecim', param(next, 'srDecim', 0));
        set('bits', param(next, 'bits', 16));
        set('modRate', param(next, 'modRate', 0));
        set('modTime', param(next, 'modTime', 0));
        set('modCutoff', param(next, 'modCutoff', 0));
        set('diffLevel', param(next, 'diffLevel', 0));
        set('diffSpread', param(next, 'diffSpread', 0.5));
        set('wetIn', param(next, 'wetIn', 1));
        set('wetOut', param(next, 'wetOut', 0.5));
        set('dry', param(next, 'dry', 1));
        set('tone', param(next, 'tone', 0));
      },
      setTempo(bpm) {
        set('bpm', bpm);
      },
      dispose() {
        try {
          node.port.postMessage({ type: 'dispose' });
        } catch {
          // port already closed
        }
        node.port.onmessage = null;
        node.disconnect();
      },
    };
  } catch {
    const bypass = ctx.createGain();
    return {
      input: bypass,
      output: bypass,
      type,
      update() {},
      dispose() {
        bypass.disconnect();
      },
    };
  }
}

function createDelay(ctx: BaseAudioContext, fx: Fx): FxUnit {
  return createDelay3(ctx, fx, 'delay');
}

const REVERB2_KEYS = [
  'predelay',
  'lowCut',
  'highCut',
  'size',
  'diffusion',
  'decay',
  'damp',
  'width',
  'dry',
  'early',
  'wet',
  'mode',
] as const;

/** Reverb 2-style algorithmic stereo reverb running in an AudioWorklet. */
function createReverb(ctx: BaseAudioContext, fx: Fx): FxUnit {
  try {
    const parameterData: Record<string, number> = {};
    for (const key of REVERB2_KEYS) parameterData[key] = param(fx, key, key === 'mode' ? 0 : 0);
    const node = new AudioWorkletNode(ctx, 'dawpup-reverb2', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      parameterData,
    });
    const smoothed = makeSmoothed(ctx, 0.012);
    const params = new Map<string, AudioParam>();
    const targets: Record<string, FxParamTarget[]> = {};
    for (const key of REVERB2_KEYS) {
      const audioParam = node.parameters.get(key);
      if (!audioParam) continue;
      params.set(key, audioParam);
      targets[key] = [{ param: audioParam }];
    }
    const set = (key: string, value: number): void => {
      const audioParam = params.get(key);
      if (audioParam) smoothed(audioParam, value);
    };
    return {
      input: node,
      output: node,
      type: 'reverb',
      automationTargets: targets,
      update(next) {
        set('predelay', param(next, 'predelay', 0.01));
        set('lowCut', param(next, 'lowCut', 120));
        set('highCut', param(next, 'highCut', 12000));
        set('size', param(next, 'size', 0.75));
        set('diffusion', param(next, 'diffusion', 0.7));
        set('decay', param(next, 'decay', 0.82));
        set('damp', param(next, 'damp', 0.35));
        set('width', param(next, 'width', 0.9));
        set('dry', param(next, 'dry', 1));
        set('early', param(next, 'early', 0.25));
        set('wet', param(next, 'wet', 0.25));
        set('mode', Math.round(param(next, 'mode', 0)));
      },
      dispose() {
        try {
          node.port.postMessage({ type: 'dispose' });
        } catch {
          // port already closed
        }
        node.port.onmessage = null;
        node.disconnect();
      },
    };
  } catch {
    const bypass = ctx.createGain();
    return {
      input: bypass,
      output: bypass,
      type: 'reverb',
      update() {},
      dispose() {
        bypass.disconnect();
      },
    };
  }
}

function createCompressor(ctx: BaseAudioContext, _fx: Fx): FxUnit {
  const input = ctx.createGain();
  const comp = ctx.createDynamicsCompressor();
  const makeup = ctx.createGain();
  const duck = ctx.createGain();
  const output = ctx.createGain();
  const smoothed = makeSmoothed(ctx);
  input.connect(comp).connect(makeup).connect(duck).connect(output);
  return {
    input,
    output,
    type: 'compressor',
    automationTargets: {
      threshold: [{ param: comp.threshold }],
      ratio: [{ param: comp.ratio }],
      attack: [{ param: comp.attack }],
      release: [{ param: comp.release }],
      makeup: [{ param: makeup.gain, map: (raw) => Math.pow(10, raw / 20) }],
    },
    update(next) {
      smoothed(comp.threshold, param(next, 'threshold', -18));
      smoothed(comp.ratio, param(next, 'ratio', 4));
      smoothed(comp.attack, param(next, 'attack', 0.01));
      smoothed(comp.release, param(next, 'release', 0.18));
      smoothed(makeup.gain, Math.pow(10, param(next, 'makeup', 3) / 20));
    },
    setDuck(gain) {
      smoothed(duck.gain, Math.max(0, Math.min(1, gain)));
    },
    duckParam: duck.gain,
    dispose() {
      input.disconnect();
      comp.disconnect();
      makeup.disconnect();
      duck.disconnect();
      output.disconnect();
    },
  };
}

let shaperCurveCache = new Map<number, Float32Array<ArrayBuffer>>();

function distortionCurve(drive: number): Float32Array<ArrayBuffer> {
  const steps = 24;
  const quant = Math.round(drive * steps) / steps;
  const cached = shaperCurveCache.get(quant);
  if (cached) return cached;
  const n = 2048;
  const curve = new Float32Array(n);
  const k = 1 + quant * 40;
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i += 1) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / norm;
  }
  if (shaperCurveCache.size > 200) shaperCurveCache = new Map();
  shaperCurveCache.set(quant, curve);
  return curve;
}

function createDistortion(ctx: BaseAudioContext, _fx: Fx): FxUnit {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const pre = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  shaper.oversample = '2x';
  const tone = ctx.createBiquadFilter();
  tone.type = 'lowpass';
  const wet = ctx.createGain();
  const dry = ctx.createGain();
  const outTrim = ctx.createGain();
  const smoothed = makeSmoothed(ctx);
  let lastCurve: Float32Array<ArrayBuffer> | null = null;

  input.connect(dry).connect(output);
  input.connect(pre).connect(shaper).connect(tone).connect(wet).connect(outTrim).connect(output);

  return {
    input,
    output,
    type: 'distortion',
    automationTargets: {
      tone: [{ param: tone.frequency }],
      mix: [
        { param: wet.gain },
        { param: dry.gain, map: (raw) => 1 - raw },
      ],
      output: [{ param: outTrim.gain, map: (raw) => Math.pow(10, raw / 20) }],
    },
    update(next) {
      const drive = param(next, 'drive', 0.35);
      const curve = distortionCurve(drive);
      if (curve !== lastCurve) {
        lastCurve = curve;
        shaper.curve = curve;
      }
      smoothed(pre.gain, 1 + drive * 6);
      smoothed(tone.frequency, param(next, 'tone', 5000));
      const mix = param(next, 'mix', 0.5);
      smoothed(wet.gain, mix);
      smoothed(dry.gain, 1 - mix);
      smoothed(outTrim.gain, Math.pow(10, param(next, 'output', -2) / 20));
    },
    dispose() {
      input.disconnect();
      output.disconnect();
      pre.disconnect();
      shaper.disconnect();
      tone.disconnect();
      wet.disconnect();
      dry.disconnect();
      outTrim.disconnect();
    },
  };
}

function createChorus(ctx: BaseAudioContext, _fx: Fx): FxUnit {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const delayA = ctx.createDelay(0.1);
  const delayB = ctx.createDelay(0.1);
  const wetA = ctx.createGain();
  const wetB = ctx.createGain();
  const lfo = ctx.createOscillator();
  lfo.type = 'sine';
  const depthA = ctx.createGain();
  const depthB = ctx.createGain();
  const smoothed = makeSmoothed(ctx);
  lfo.connect(depthA).connect(delayA.delayTime);
  lfo.connect(depthB).connect(delayB.delayTime);
  lfo.start();
  delayA.delayTime.value = 0.012;
  delayB.delayTime.value = 0.019;
  wetA.gain.value = 0.5;
  wetB.gain.value = 0.5;
  input.connect(dry).connect(output);
  input.connect(delayA).connect(wetA).connect(output);
  input.connect(delayB).connect(wetB).connect(output);
  return {
    input,
    output,
    type: 'chorus',
    automationTargets: {
      rate: [{ param: lfo.frequency }],
      depth: [
        { param: depthA.gain, map: (raw) => raw * 0.006 },
        { param: depthB.gain, map: (raw) => -raw * 0.005 },
      ],
      mix: [
        { param: wetA.gain, map: (raw) => raw * 0.8 },
        { param: wetB.gain, map: (raw) => raw * 0.7 },
        { param: dry.gain, map: (raw) => 1 - raw * 0.4 },
      ],
    },
    update(next) {
      const rate = param(next, 'rate', 0.6);
      const depth = param(next, 'depth', 0.45);
      smoothed(lfo.frequency, rate);
      smoothed(depthA.gain, depth * 0.006);
      smoothed(depthB.gain, -depth * 0.005);
      const mix = param(next, 'mix', 0.4);
      smoothed(wetA.gain, mix * 0.8);
      smoothed(wetB.gain, mix * 0.7);
      smoothed(dry.gain, 1 - mix * 0.4);
    },
    dispose() {
      try {
        lfo.stop();
      } catch {
        // already stopped
      }
      for (const node of [input, output, dry, delayA, delayB, wetA, wetB, depthA, depthB, lfo]) node.disconnect();
    },
  };
}

function createFlanger(ctx: BaseAudioContext, _fx: Fx): FxUnit {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const delay = ctx.createDelay(0.05);
  delay.delayTime.value = 0.003;
  const feedback = ctx.createGain();
  const lfo = ctx.createOscillator();
  lfo.type = 'triangle';
  const depth = ctx.createGain();
  const smoothed = makeSmoothed(ctx);
  lfo.connect(depth).connect(delay.delayTime);
  lfo.start();
  input.connect(dry).connect(output);
  input.connect(delay);
  delay.connect(feedback).connect(delay);
  delay.connect(wet).connect(output);
  return {
    input,
    output,
    type: 'flanger',
    automationTargets: {
      rate: [{ param: lfo.frequency }],
      depth: [{ param: depth.gain, map: (raw) => raw * 0.0035 }],
      feedback: [{ param: feedback.gain }],
      mix: [
        { param: wet.gain },
        { param: dry.gain, map: (raw) => 1 - raw * 0.6 },
      ],
    },
    update(next) {
      smoothed(lfo.frequency, param(next, 'rate', 0.25));
      smoothed(depth.gain, param(next, 'depth', 0.55) * 0.0035);
      smoothed(feedback.gain, Math.min(0.85, param(next, 'feedback', 0.5)));
      const mix = param(next, 'mix', 0.5);
      smoothed(wet.gain, mix);
      smoothed(dry.gain, 1 - mix * 0.6);
    },
    dispose() {
      feedback.gain.value = 0;
      try {
        lfo.stop();
      } catch {
        // already stopped
      }
      for (const node of [input, output, dry, wet, delay, feedback, depth, lfo]) node.disconnect();
    },
  };
}

function createPhaser(ctx: BaseAudioContext, _fx: Fx): FxUnit {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const stages = [0, 1, 2, 3].map(() => {
    const filter = ctx.createBiquadFilter();
    filter.type = 'allpass';
    filter.frequency.value = 700;
    filter.Q.value = 0.7;
    return filter;
  });
  const lfo = ctx.createOscillator();
  lfo.type = 'sine';
  const depth = ctx.createGain();
  const smoothed = makeSmoothed(ctx);
  lfo.connect(depth);
  for (const stage of stages) depth.connect(stage.frequency);
  lfo.start();
  const feedback = ctx.createGain();
  input.connect(dry).connect(output);
  input.connect(stages[0]!);
  for (let i = 0; i < stages.length - 1; i += 1) stages[i]!.connect(stages[i + 1]!);
  stages[stages.length - 1]!.connect(wet).connect(output);
  stages[stages.length - 1]!.connect(feedback).connect(stages[0]!);
  return {
    input,
    output,
    type: 'phaser',
    automationTargets: {
      rate: [{ param: lfo.frequency }],
      depth: [{ param: depth.gain, map: (raw) => raw * 1400 }],
      feedback: [{ param: feedback.gain }],
      mix: [
        { param: wet.gain },
        { param: dry.gain, map: (raw) => 1 - raw * 0.7 },
      ],
    },
    update(next) {
      smoothed(lfo.frequency, param(next, 'rate', 0.35));
      smoothed(depth.gain, param(next, 'depth', 0.6) * 1400);
      smoothed(feedback.gain, Math.min(0.82, param(next, 'feedback', 0.35)));
      const mix = param(next, 'mix', 0.5);
      smoothed(wet.gain, mix);
      smoothed(dry.gain, 1 - mix * 0.7);
    },
    dispose() {
      feedback.gain.value = 0;
      try {
        lfo.stop();
      } catch {
        // already stopped
      }
      for (const node of [input, output, dry, wet, feedback, depth, lfo, ...stages]) node.disconnect();
    },
  };
}

let bitcrushCurveCache = new Map<number, Float32Array<ArrayBuffer>>();

function bitcrushCurve(bits: number): Float32Array<ArrayBuffer> {
  const clamped = Math.max(1, Math.min(16, Math.round(bits)));
  const cached = bitcrushCurveCache.get(clamped);
  if (cached) return cached;
  const steps = Math.pow(2, clamped) - 1;
  const curve = new Float32Array(4096);
  for (let i = 0; i < curve.length; i += 1) {
    const x = (i / (curve.length - 1)) * 2 - 1;
    curve[i] = Math.round(x * steps) / steps;
  }
  if (bitcrushCurveCache.size > 32) bitcrushCurveCache = new Map();
  bitcrushCurveCache.set(clamped, curve);
  return curve;
}

function createBitcrush(ctx: BaseAudioContext, _fx: Fx): FxUnit {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  shaper.oversample = 'none';
  const tone = ctx.createBiquadFilter();
  tone.type = 'lowpass';
  const smoothed = makeSmoothed(ctx);
  let lastCurve: Float32Array<ArrayBuffer> | null = null;
  input.connect(dry).connect(output);
  input.connect(shaper).connect(tone).connect(wet).connect(output);
  return {
    input,
    output,
    type: 'bitcrush',
    automationTargets: {
      tone: [{ param: tone.frequency }],
      mix: [
        { param: wet.gain },
        { param: dry.gain, map: (raw) => 1 - raw },
      ],
    },
    update(next) {
      const curve = bitcrushCurve(param(next, 'bits', 8));
      if (curve !== lastCurve) {
        lastCurve = curve;
        shaper.curve = curve;
      }
      smoothed(tone.frequency, param(next, 'tone', 6000));
      const mix = param(next, 'mix', 0.75);
      smoothed(wet.gain, mix);
      smoothed(dry.gain, 1 - mix);
    },
    dispose() {
      for (const node of [input, output, dry, wet, shaper, tone]) node.disconnect();
    },
  };
}

const LIMITER_KEYS = [
  'ceiling',
  'gain',
  'sat',
  'attack',
  'release',
  'ahead',
  'compEnabled',
  'compThresh',
  'compRatio',
  'compKnee',
  'compAttack',
  'compRelease',
  'duck',
] as const;

/** Limiter-style lookahead brickwall limiter + compressor worklet. */
function createLimiter(ctx: BaseAudioContext, fx: Fx): FxUnit {
  try {
    const parameterData: Record<string, number> = {};
    for (const key of LIMITER_KEYS) {
      parameterData[key] =
        key === 'ceiling'
          ? param(fx, 'ceiling', -0.3)
          : key === 'attack'
            ? param(fx, 'attack', 0.001)
            : key === 'release'
              ? param(fx, 'release', 0.12)
              : key === 'ahead'
                ? param(fx, 'ahead', 0.002)
                : key === 'compRatio'
                  ? param(fx, 'compRatio', 1)
                  : key === 'compAttack'
                    ? param(fx, 'compAttack', 0.01)
                    : key === 'compRelease'
                      ? param(fx, 'compRelease', 0.18)
                      : key === 'duck'
                        ? 1
                        : param(fx, key, 0);
    }
    const node = new AudioWorkletNode(ctx, 'dawpup-limiter', {
      numberOfInputs: 2,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      parameterData,
    });
    const smoothed = makeSmoothed(ctx, 0.012);
    const params = new Map<string, AudioParam>();
    const targets: Record<string, FxParamTarget[]> = {};
    for (const key of LIMITER_KEYS) {
      const audioParam = node.parameters.get(key);
      if (!audioParam) continue;
      params.set(key, audioParam);
      targets[key] = [{ param: audioParam }];
    }
    let gr = { gr: 0, lim: 0, comp: 0 };
    node.port.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; gr?: number; lim?: number; comp?: number } | null;
      if (data?.type !== 'meters') return;
      gr = {
        gr: typeof data.gr === 'number' && Number.isFinite(data.gr) ? data.gr : 0,
        lim: typeof data.lim === 'number' && Number.isFinite(data.lim) ? data.lim : 0,
        comp: typeof data.comp === 'number' && Number.isFinite(data.comp) ? data.comp : 0,
      };
    };
    const set = (key: string, value: number): void => {
      const audioParam = params.get(key);
      if (audioParam) smoothed(audioParam, value);
    };
    return {
      input: node,
      output: node,
      sidechainInput: node,
      type: 'limiter',
      automationTargets: targets,
      duckParam: params.get('duck'),
      grData: () => gr,
      setMetersEnabled(enabled: boolean) {
        try {
          node.port.postMessage({ type: 'metersEnabled', enabled });
        } catch {
          // port already closed
        }
      },
      update(next) {
        set('ceiling', param(next, 'ceiling', -0.3));
        set('gain', param(next, 'gain', 0));
        set('sat', param(next, 'sat', 0));
        set('attack', param(next, 'attack', 0.001));
        set('release', param(next, 'release', 0.12));
        set('ahead', param(next, 'ahead', 0.002));
        set('compEnabled', param(next, 'compEnabled', 0));
        set('compThresh', param(next, 'compThresh', 0));
        set('compRatio', param(next, 'compRatio', 1));
        set('compKnee', param(next, 'compKnee', 0));
        set('compAttack', param(next, 'compAttack', 0.01));
        set('compRelease', param(next, 'compRelease', 0.18));
      },
      setDuck(gain) {
        set('duck', Math.max(0, Math.min(1, gain)));
      },
      dispose() {
        try {
          node.port.postMessage({ type: 'dispose' });
        } catch {
          // port already closed
        }
        node.port.onmessage = null;
        node.disconnect();
      },
    };
  } catch {
    const bypass = ctx.createGain();
    return {
      input: bypass,
      output: bypass,
      type: 'limiter',
      update() {},
      dispose() {
        bypass.disconnect();
      },
    };
  }
}

/** Xfer-style OTT: 3-band up/down compressor running in the dawpup-ott worklet. */
function createOtt(ctx: BaseAudioContext, fx: Fx): FxUnit {
  try {
    const node = new AudioWorkletNode(ctx, 'dawpup-ott', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      parameterData: {
        depth: param(fx, 'depth', 1),
        time: param(fx, 'time', 0.5),
        upward: param(fx, 'upward', 1),
        downward: param(fx, 'downward', 1),
        inputGain: param(fx, 'inputGain', 0),
        outputGain: param(fx, 'outputGain', 0),
        highGain: param(fx, 'highGain', 0),
        midGain: param(fx, 'midGain', 0),
        lowGain: param(fx, 'lowGain', 0),
        highThresh: param(fx, 'highThresh', 0),
        midThresh: param(fx, 'midThresh', 0),
        lowThresh: param(fx, 'lowThresh', 0),
      },
    });
    const targets: Record<string, FxParamTarget[]> = {};
    for (const key of [
      'depth',
      'time',
      'upward',
      'downward',
      'inputGain',
      'outputGain',
      'highGain',
      'midGain',
      'lowGain',
      'highThresh',
      'midThresh',
      'lowThresh',
    ]) {
      const audioParam = node.parameters.get(key);
      if (audioParam) targets[key] = [{ param: audioParam }];
    }
    const meters = { db: [0, 0, 0], level: [-36, -36, -36], out: [-36, -36, -36] };
    node.port.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; db?: number[]; level?: number[]; out?: number[] } | null;
      if (data?.type !== 'meters') return;
      const copy3 = (src: number[] | undefined, dst: number[], fallback: number): void => {
        if (Array.isArray(src) && src.length === 3) {
          for (let i = 0; i < 3; i += 1) {
            const v = src[i];
            dst[i] = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
          }
        } else {
          dst[0] = fallback;
          dst[1] = fallback;
          dst[2] = fallback;
        }
      };
      copy3(data.db, meters.db, 0);
      copy3(data.level, meters.level, -36);
      copy3(data.out, meters.out, -36);
    };
    const smoothed = makeSmoothed(ctx, 0.01);
    const set = (name: string, value: number): void => {
      const audioParam = node.parameters.get(name);
      if (audioParam) smoothed(audioParam, value);
    };
    return {
      input: node,
      output: node,
      type: 'ott',
      automationTargets: targets,
      meterData: () => meters,
      setMetersEnabled(enabled: boolean) {
        try {
          node.port.postMessage({ type: 'metersEnabled', enabled });
        } catch {
          // port already closed
        }
      },
      update(next) {
        set('depth', param(next, 'depth', 1));
        set('time', param(next, 'time', 0.5));
        set('upward', param(next, 'upward', 1));
        set('downward', param(next, 'downward', 1));
        set('inputGain', param(next, 'inputGain', 0));
        set('outputGain', param(next, 'outputGain', 0));
        set('highGain', param(next, 'highGain', 0));
        set('midGain', param(next, 'midGain', 0));
        set('lowGain', param(next, 'lowGain', 0));
        set('highThresh', param(next, 'highThresh', 0));
        set('midThresh', param(next, 'midThresh', 0));
        set('lowThresh', param(next, 'lowThresh', 0));
      },
      dispose() {
        try {
          node.port.postMessage({ type: 'dispose' });
        } catch {
          // port already closed
        }
        node.port.onmessage = null;
        node.disconnect();
      },
    };
  } catch {
    const bypass = ctx.createGain();
    return {
      input: bypass,
      output: bypass,
      type: 'ott',
      update() {},
      dispose() {
        bypass.disconnect();
      },
    };
  }
}

let softDriveCache = new Map<number, Float32Array<ArrayBuffer>>();

function softDriveCurve(drive: number): Float32Array<ArrayBuffer> {
  const quant = Math.round(Math.max(0, Math.min(1, drive)) * 24) / 24;
  const cached = softDriveCache.get(quant);
  if (cached) return cached;
  const n = 1024;
  const curve = new Float32Array(n);
  const k = 1 + quant * 12;
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i += 1) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / norm;
  }
  if (softDriveCache.size > 200) softDriveCache = new Map();
  softDriveCache.set(quant, curve);
  return curve;
}

/** Love Philter-style resonant filter with LFO sweep and drive. */
function createLoveFilter(ctx: BaseAudioContext, _fx: Fx): FxUnit {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const pre = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  shaper.oversample = '2x';
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 1200;
  filter.Q.value = 5;
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.value = 0.4;
  const lfoGain = ctx.createGain();
  lfoGain.gain.value = 0;
  const smoothed = makeSmoothed(ctx);
  let lastCurve: Float32Array<ArrayBuffer> | null = null;
  osc.connect(lfoGain).connect(filter.detune);
  try {
    osc.start();
  } catch {
    // oscillator already started / context unavailable
  }
  input.connect(dry).connect(output);
  input.connect(pre).connect(shaper).connect(filter).connect(wet).connect(output);
  return {
    input,
    output,
    type: 'lovefilter',
    automationTargets: {
      cutoff: [{ param: filter.frequency }],
      resonance: [{ param: filter.Q, map: (raw) => 0.5 + Math.max(0, Math.min(1, raw)) ** 2 * 24 }],
      lfoRate: [{ param: osc.frequency }],
      lfoDepth: [{ param: lfoGain.gain, map: (raw) => Math.max(0, Math.min(1, raw)) * 2400 }],
      drive: [{ param: pre.gain, map: (raw) => 1 + Math.max(0, Math.min(1, raw)) * 4 }],
      mix: [
        { param: wet.gain },
        { param: dry.gain, map: (raw) => 1 - Math.max(0, Math.min(1, raw)) },
      ],
    },
    update(next) {
      const mode = Math.round(param(next, 'mode', 0));
      const nextType: BiquadFilterType = mode === 1 ? 'bandpass' : mode === 2 ? 'highpass' : 'lowpass';
      if (filter.type !== nextType) filter.type = nextType;
      smoothed(filter.frequency, param(next, 'cutoff', 1200));
      const res = Math.max(0, Math.min(1, param(next, 'resonance', 0.45)));
      smoothed(filter.Q, 0.5 + res * res * 24);
      smoothed(osc.frequency, param(next, 'lfoRate', 0.4));
      const depth = Math.max(0, Math.min(1, param(next, 'lfoDepth', 0.45)));
      smoothed(lfoGain.gain, depth * 2400);
      const drive = Math.max(0, Math.min(1, param(next, 'drive', 0.15)));
      const curve = softDriveCurve(drive);
      if (curve !== lastCurve) {
        lastCurve = curve;
        shaper.curve = curve;
      }
      smoothed(pre.gain, 1 + drive * 4);
      const mix = Math.max(0, Math.min(1, param(next, 'mix', 0.85)));
      smoothed(wet.gain, mix);
      smoothed(dry.gain, 1 - mix);
    },
    dispose() {
      try {
        osc.stop();
      } catch {
        // already stopped
      }
      for (const node of [input, output, dry, wet, pre, shaper, filter, osc, lfoGain]) node.disconnect();
    },
  };
}

/** Gross Beat: tempo-synced time-warp worklet (stutter / reverse / gate / tape stop / half speed / scratch). */
function grossBeatEnvelopes(fx: Fx): { time: number[]; volume: number[]; signature: string } {
  const timePreset =
    GB_TIME_PRESETS[Math.max(0, Math.min(GB_TIME_PRESETS.length - 1, Math.round(param(fx, 'timePreset', 0))))]!;
  const volumePreset =
    GB_VOLUME_PRESETS[Math.max(0, Math.min(GB_VOLUME_PRESETS.length - 1, Math.round(param(fx, 'volumePreset', 0))))]!;
  const time = gbEncode(gbDecode(fx.data?.time, timePreset.envelope));
  const volume = gbEncode(gbDecode(fx.data?.volume, volumePreset.envelope));
  return { time, volume, signature: `${time.join(',')}|${volume.join(',')}` };
}

function createGrossBeat(ctx: BaseAudioContext, fx: Fx): FxUnit {
  try {
    const node = new AudioWorkletNode(ctx, 'dawpup-grossbeat', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      parameterData: {
        timeMix: param(fx, 'timeMix', 1),
        volumeMix: param(fx, 'volumeMix', 1),
        att: param(fx, 'att', 0.002),
        rel: param(fx, 'rel', 0.05),
        tns: param(fx, 'tns', 0),
        bpm: 120,
        sidechain: param(fx, 'sidechain', 0),
        scLevel: 0,
      },
    });
    const targets: Record<string, FxParamTarget[]> = {};
    for (const key of ['timeMix', 'volumeMix', 'att', 'rel', 'tns', 'sidechain']) {
      const audioParam = node.parameters.get(key);
      if (audioParam) targets[key] = [{ param: audioParam }];
    }
    const smoothed = makeSmoothed(ctx, 0.01);
    const set = (name: string, value: number): void => {
      const audioParam = node.parameters.get(name);
      if (audioParam) smoothed(audioParam, value);
    };
    let lastSignature = '';
    let lastTimeRef: number[] | undefined;
    let lastVolRef: number[] | undefined;
    let lastTimePreset = -1;
    let lastVolPreset = -1;
    let hasSent = false;
    const sendEnvelopes = (next: Fx): void => {
      const tp = Math.round(param(next, 'timePreset', 0));
      const vp = Math.round(param(next, 'volumePreset', 0));
      if (hasSent && next.data?.time === lastTimeRef && next.data?.volume === lastVolRef && tp === lastTimePreset && vp === lastVolPreset) {
        return;
      }
      hasSent = true;
      lastTimeRef = next.data?.time;
      lastVolRef = next.data?.volume;
      lastTimePreset = tp;
      lastVolPreset = vp;
      const envelopes = grossBeatEnvelopes(next);
      if (envelopes.signature === lastSignature) return;
      lastSignature = envelopes.signature;
      node.port.postMessage({ type: 'envelopes', time: envelopes.time, volume: envelopes.volume });
    };
    sendEnvelopes(fx);
    return {
      input: node,
      output: node,
      type: 'grossbeat',
      automationTargets: targets,
      update(next) {
        set('timeMix', param(next, 'timeMix', 1));
        set('volumeMix', param(next, 'volumeMix', 1));
        set('att', param(next, 'att', 0.002));
        set('rel', param(next, 'rel', 0.05));
        set('tns', param(next, 'tns', 0));
        set('sidechain', param(next, 'sidechain', 0));
        sendEnvelopes(next);
      },
      setTempo(bpm) {
        set('bpm', bpm);
      },
      setDuck(value: number) {
        // Gross Beat sidechain mode: level (0..1) drives the volume envelope position.
        set('scLevel', Math.max(0, Math.min(1, value)));
      },
      dispose() {
        try {
          node.port.postMessage({ type: 'dispose' });
        } catch {
          // port already closed
        }
        node.port.onmessage = null;
        node.disconnect();
      },
    };
  } catch {
    const bypass = ctx.createGain();
    return {
      input: bypass,
      output: bypass,
      type: 'grossbeat',
      update() {},
      dispose() {
        bypass.disconnect();
      },
    };
  }
}

function createPingPong(ctx: BaseAudioContext, fx: Fx): FxUnit {
  return createDelay3(ctx, fx, 'pingpong');
}

function createCustom(ctx: BaseAudioContext, _fx: Fx): FxUnit {
  try {
    const node = new AudioWorkletNode(ctx, 'dawpup-custom-fx', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    let lastDrive = Number.NaN;
    let lastTone = Number.NaN;
    let lastMix = Number.NaN;
    return {
      input: node,
      output: node,
      type: 'custom',
      update(next) {
        const drive = param(next, 'drive', 0.35);
        const tone = param(next, 'tone', 6000);
        const mix = param(next, 'mix', 0.6);
        if (drive === lastDrive && tone === lastTone && mix === lastMix) return;
        lastDrive = drive;
        lastTone = tone;
        lastMix = mix;
        node.port.postMessage({ type: 'params', drive, tone, mix });
      },
      loadWasm(bytes) {
        node.port.postMessage({ type: 'load-wasm', bytes }, [bytes]);
      },
      dispose() {
        try {
          node.port.postMessage({ type: 'dispose' });
        } catch {
          // port already closed
        }
        node.disconnect();
      },
    };
  } catch {
    // AudioWorklet unavailable: pass audio through rather than breaking the insert.
    const bypass = ctx.createGain();
    return {
      input: bypass,
      output: bypass,
      type: 'custom',
      update() {},
      dispose() {
        bypass.disconnect();
      },
    };
  }
}

function createRingMod(ctx: BaseAudioContext, fx: Fx): FxUnit {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const ring = ctx.createGain();
  ring.gain.value = 0;
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  const tone = ctx.createBiquadFilter();
  tone.type = 'lowpass';

  input.connect(dry);
  dry.connect(output);
  input.connect(ring);
  osc.connect(ring.gain);
  ring.connect(tone);
  tone.connect(wet);
  wet.connect(output);
  osc.start();

  const apply = (next: Fx): void => {
    const t = ctx.currentTime;
    const freq = Math.max(20, Math.min(4000, next.params.freq ?? 260));
    const cutoff = Math.max(400, Math.min(18000, next.params.tone ?? 10000));
    const mix = next.enabled ? Math.max(0, Math.min(1, next.params.mix ?? 0.65)) : 0;
    osc.frequency.setTargetAtTime(freq, t, 0.015);
    tone.frequency.setTargetAtTime(cutoff, t, 0.015);
    dry.gain.setTargetAtTime(1 - mix, t, 0.015);
    wet.gain.setTargetAtTime(mix, t, 0.015);
  };
  apply(fx);
  return {
    input,
    output,
    type: 'ringmod',
    update: apply,
    dispose() {
      try {
        osc.stop();
      } catch {
        // already stopped
      }
      osc.disconnect();
      input.disconnect();
      dry.disconnect();
      ring.disconnect();
      tone.disconnect();
      wet.disconnect();
      output.disconnect();
    },
  };
}

function createTremolo(ctx: BaseAudioContext, fx: Fx): FxUnit {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const modGain = ctx.createGain();
  const lfo = ctx.createOscillator();
  lfo.type = 'sine';
  const lfoDepth = ctx.createGain();

  input.connect(dry);
  dry.connect(output);
  input.connect(modGain);
  lfo.connect(lfoDepth);
  lfoDepth.connect(modGain.gain);
  modGain.connect(wet);
  wet.connect(output);
  lfo.start();

  const apply = (next: Fx): void => {
    const t = ctx.currentTime;
    const rate = Math.max(0.2, Math.min(20, next.params.rate ?? 4.5));
    const depth = Math.max(0, Math.min(1, next.params.depth ?? 0.65));
    const mix = next.enabled ? Math.max(0, Math.min(1, next.params.mix ?? 1)) : 0;
    lfo.frequency.setTargetAtTime(rate, t, 0.015);
    modGain.gain.setTargetAtTime(1 - depth * 0.5, t, 0.015);
    lfoDepth.gain.setTargetAtTime(depth * 0.5, t, 0.015);
    dry.gain.setTargetAtTime(1 - mix, t, 0.015);
    wet.gain.setTargetAtTime(mix, t, 0.015);
  };
  apply(fx);
  return {
    input,
    output,
    type: 'tremolo',
    update: apply,
    dispose() {
      try {
        lfo.stop();
      } catch {
        // already stopped
      }
      lfo.disconnect();
      lfoDepth.disconnect();
      input.disconnect();
      dry.disconnect();
      modGain.disconnect();
      wet.disconnect();
      output.disconnect();
    },
  };
}

function wavefolderCurve(folds: number): Float32Array<ArrayBuffer> {
  const n = 2048;
  const curve = new Float32Array(n);
  const scale = folds * Math.PI * 0.5;
  for (let i = 0; i < n; i += 1) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.sin(x * scale);
  }
  return curve;
}

function createWavefolder(ctx: BaseAudioContext, fx: Fx): FxUnit {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  shaper.oversample = '2x';
  const tone = ctx.createBiquadFilter();
  tone.type = 'lowpass';

  input.connect(dry);
  dry.connect(output);
  input.connect(shaper);
  shaper.connect(tone);
  tone.connect(wet);
  wet.connect(output);

  let lastFolds = -1;
  const apply = (next: Fx): void => {
    const t = ctx.currentTime;
    const folds = Math.max(1, Math.min(8, next.params.folds ?? 3));
    const cutoff = Math.max(400, Math.min(18000, next.params.tone ?? 9000));
    const mix = next.enabled ? Math.max(0, Math.min(1, next.params.mix ?? 0.75)) : 0;
    if (Math.abs(folds - lastFolds) > 0.05) {
      lastFolds = folds;
      shaper.curve = wavefolderCurve(folds);
    }
    tone.frequency.setTargetAtTime(cutoff, t, 0.015);
    dry.gain.setTargetAtTime(1 - mix, t, 0.015);
    wet.gain.setTargetAtTime(mix, t, 0.015);
  };
  apply(fx);
  return {
    input,
    output,
    type: 'wavefolder',
    update: apply,
    dispose() {
      input.disconnect();
      dry.disconnect();
      shaper.disconnect();
      tone.disconnect();
      wet.disconnect();
      output.disconnect();
    },
  };
}

export function createFxUnit(ctx: BaseAudioContext, fx: Fx): FxUnit {
  switch (fx.type) {
    case 'eq3':
      return createEq3(ctx, fx);
    case 'filter':
      return createFilter(ctx, fx);
    case 'delay':
      return createDelay(ctx, fx);
    case 'reverb':
      return createReverb(ctx, fx);
    case 'compressor':
      return createCompressor(ctx, fx);
    case 'distortion':
      return createDistortion(ctx, fx);
    case 'chorus':
      return createChorus(ctx, fx);
    case 'flanger':
      return createFlanger(ctx, fx);
    case 'phaser':
      return createPhaser(ctx, fx);
    case 'bitcrush':
      return createBitcrush(ctx, fx);
    case 'limiter':
      return createLimiter(ctx, fx);
    case 'ott':
      return createOtt(ctx, fx);
    case 'lovefilter':
      return createLoveFilter(ctx, fx);
    case 'grossbeat':
      return createGrossBeat(ctx, fx);
    case 'pingpong':
      return createPingPong(ctx, fx);
    case 'ringmod':
      return createRingMod(ctx, fx);
    case 'tremolo':
      return createTremolo(ctx, fx);
    case 'wavefolder':
      return createWavefolder(ctx, fx);
    case 'custom':
      return createCustom(ctx, fx);
    default: {
      const fallback = ctx.createGain();
      return {
        input: fallback,
        output: fallback,
        type: fx.type,
        update() {},
        dispose() {
          fallback.disconnect();
        },
      };
    }
  }
}

/** Human label used by the mixer slot UI. */
export function fxLabel(fx: Fx): string {
  return FX_DEFS[fx.type]?.short ?? fx.type;
}
