import type { Fx, FxType } from './types';
import { GB_TIME_PRESETS, GB_VOLUME_PRESETS } from './grossbeat';

export interface ParamDef {
  key: string;
  label: string;
  min: number;
  max: number;
  def: number;
  unit: 'dB' | 'Hz' | '%' | 's' | 'ms' | 'x' | '';
  /** Log scale for frequency/time-style controls. */
  curve?: 'lin' | 'log';
  /** Discrete parameter: index into these labels. */
  options?: string[];
  /** Quantisation step for the value. */
  step?: number;
}

export interface FxDef {
  type: FxType;
  label: string;
  /** Short name shown on the mixer slot. */
  short: string;
  /** Browser/folder grouping for the FX catalog. */
  category: 'EQ & Filter' | 'Dynamics' | 'Time' | 'Modulation' | 'Distortion' | 'Utility';
  /** One-line description shown in the browser catalog. */
  description: string;
  params: ParamDef[];
}

export const FX_DEFS: Record<FxType, FxDef> = {
  eq3: {
    type: 'eq3',
    label: 'Parametric EQ 2',
    short: 'PEQ2',
    category: 'EQ & Filter',
    description: 'Parametric EQ 2-style 7-band EQ: low/high cut, low/high shelf and three sweepable bells with Q.',
    params: [
      { key: 'lowCut', label: 'Low Cut', min: 20, max: 2000, def: 20, unit: 'Hz', curve: 'log' },
      { key: 'low', label: 'Low Shelf', min: -18, max: 18, def: 0, unit: 'dB', step: 0.1 },
      { key: 'lowFreq', label: 'Low Freq', min: 40, max: 1000, def: 120, unit: 'Hz', curve: 'log' },
      { key: 'lowMid', label: 'Low-Mid', min: -18, max: 18, def: 0, unit: 'dB', step: 0.1 },
      { key: 'lowMidFreq', label: 'LM Freq', min: 100, max: 2000, def: 400, unit: 'Hz', curve: 'log' },
      { key: 'lowMidQ', label: 'LM Q', min: 0.3, max: 10, def: 1, unit: 'x', curve: 'log' },
      { key: 'mid', label: 'Mid', min: -18, max: 18, def: 0, unit: 'dB', step: 0.1 },
      { key: 'midFreq', label: 'Mid Freq', min: 200, max: 8000, def: 1200, unit: 'Hz', curve: 'log' },
      { key: 'midQ', label: 'Mid Q', min: 0.3, max: 10, def: 1.1, unit: 'x', curve: 'log' },
      { key: 'highMid', label: 'High-Mid', min: -18, max: 18, def: 0, unit: 'dB', step: 0.1 },
      { key: 'highMidFreq', label: 'HM Freq', min: 1000, max: 8000, def: 2600, unit: 'Hz', curve: 'log' },
      { key: 'highMidQ', label: 'HM Q', min: 0.3, max: 10, def: 1, unit: 'x', curve: 'log' },
      { key: 'high', label: 'High Shelf', min: -18, max: 18, def: 0, unit: 'dB', step: 0.1 },
      { key: 'highFreq', label: 'High Freq', min: 2000, max: 16000, def: 8000, unit: 'Hz', curve: 'log' },
      { key: 'highCut', label: 'High Cut', min: 2000, max: 20000, def: 20000, unit: 'Hz', curve: 'log' },
    ],
  },
  filter: {
    type: 'filter',
    label: 'Filter',
    short: 'FILT',
    category: 'EQ & Filter',
    description: 'State-variable low/band/high-pass with resonance.',
    params: [
      { key: 'mode', label: 'Type', min: 0, max: 2, def: 0, unit: '', options: ['Lowpass', 'Bandpass', 'Highpass'], step: 1 },
      { key: 'cutoff', label: 'Cutoff', min: 40, max: 18000, def: 1200, unit: 'Hz', curve: 'log' },
      { key: 'resonance', label: 'Reso', min: 0, max: 1, def: 0.2, unit: '%' },
    ],
  },
  delay: {
    type: 'delay',
    label: 'Delay 3',
    short: 'DLY3',
    category: 'Time',
    description: 'Delay 3-style analog delay: tempo sync, feedback filter/saturation, diffusion, modulation and Lo-Fi.',
    params: [
      { key: 'model', label: 'Model', min: 0, max: 3, def: 1, unit: '', options: ['Mono', 'Stereo', 'Ping Pong', 'Off'], step: 1 },
      { key: 'timeMs', label: 'Time', min: 1, max: 1000, def: 250, unit: 'ms', curve: 'log' },
      { key: 'sync', label: 'Tempo Sync', min: 0, max: 1, def: 0, unit: '', options: ['Off', 'On'], step: 1 },
      { key: 'keepPitch', label: 'Keep Pitch', min: 0, max: 1, def: 0, unit: '', options: ['Off', 'On'], step: 1 },
      { key: 'syncSteps', label: 'Sync Steps', min: 0.020833, max: 16, def: 1, unit: '', curve: 'log' },
      { key: 'offset', label: 'Offset / Pan', min: -1, max: 1, def: 0, unit: '%', step: 0.01 },
      { key: 'spread', label: 'Spread', min: 0, max: 1, def: 1, unit: '%' },
      { key: 'feedback', label: 'Feedback', min: 0, max: 1.2, def: 0.35, unit: '%' },
      { key: 'filterType', label: 'Filter', min: 0, max: 3, def: 0, unit: '', options: ['LP', 'HP', 'BP', 'Off'], step: 1 },
      { key: 'cutoff', label: 'Cutoff', min: 20, max: 20000, def: 8000, unit: 'Hz', curve: 'log' },
      { key: 'res', label: 'Res', min: 0, max: 1, def: 0.2, unit: '%' },
      { key: 'satType', label: 'Dist Type', min: 0, max: 1, def: 1, unit: '', options: ['Limit', 'Sat'], step: 1 },
      { key: 'satLevel', label: 'Dist Level', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'satKnee', label: 'Knee', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'satSym', label: 'Symmetry', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'srDecim', label: 'Samp Rate', min: 0, max: 48000, def: 0, unit: 'Hz' },
      { key: 'bits', label: 'Bits', min: 1, max: 16, def: 16, unit: '', step: 1 },
      { key: 'modRate', label: 'Mod Rate', min: 0, max: 20, def: 0, unit: 'Hz', curve: 'log' },
      { key: 'modTime', label: 'Mod Time', min: 0, max: 1, def: 0, unit: '%' },
      { key: 'modCutoff', label: 'Mod Cutoff', min: 0, max: 1, def: 0, unit: '%' },
      { key: 'diffLevel', label: 'Diffusion', min: 0, max: 1, def: 0, unit: '%' },
      { key: 'diffSpread', label: 'Diff Spread', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'wetIn', label: 'In Wet', min: 0, max: 1, def: 1, unit: '%' },
      { key: 'wetOut', label: 'Wet', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'dry', label: 'Dry', min: 0, max: 1, def: 1, unit: '%' },
      { key: 'tone', label: 'Tone', min: -1, max: 1, def: 0, unit: '%', step: 0.01 },
    ],
  },
  pingpong: {
    type: 'pingpong',
    label: 'Ping-Pong Delay 3',
    short: 'PPD3',
    category: 'Time',
    description: 'Delay 3 ping-pong model: alternating stereo echoes with feedback filtering and modulation.',
    params: [
      { key: 'model', label: 'Model', min: 0, max: 3, def: 2, unit: '', options: ['Mono', 'Stereo', 'Ping Pong', 'Off'], step: 1 },
      { key: 'timeMs', label: 'Time', min: 1, max: 1000, def: 280, unit: 'ms', curve: 'log' },
      { key: 'sync', label: 'Tempo Sync', min: 0, max: 1, def: 0, unit: '', options: ['Off', 'On'], step: 1 },
      { key: 'keepPitch', label: 'Keep Pitch', min: 0, max: 1, def: 0, unit: '', options: ['Off', 'On'], step: 1 },
      { key: 'syncSteps', label: 'Sync Steps', min: 0.020833, max: 16, def: 1, unit: '', curve: 'log' },
      { key: 'offset', label: 'Offset / Pan', min: -1, max: 1, def: 0, unit: '%', step: 0.01 },
      { key: 'spread', label: 'Spread', min: 0, max: 1, def: 1, unit: '%' },
      { key: 'feedback', label: 'Feedback', min: 0, max: 1.2, def: 0.45, unit: '%' },
      { key: 'filterType', label: 'Filter', min: 0, max: 3, def: 0, unit: '', options: ['LP', 'HP', 'BP', 'Off'], step: 1 },
      { key: 'cutoff', label: 'Cutoff', min: 20, max: 20000, def: 5000, unit: 'Hz', curve: 'log' },
      { key: 'res', label: 'Res', min: 0, max: 1, def: 0.2, unit: '%' },
      { key: 'satType', label: 'Dist Type', min: 0, max: 1, def: 1, unit: '', options: ['Limit', 'Sat'], step: 1 },
      { key: 'satLevel', label: 'Dist Level', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'satKnee', label: 'Knee', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'satSym', label: 'Symmetry', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'srDecim', label: 'Samp Rate', min: 0, max: 48000, def: 0, unit: 'Hz' },
      { key: 'bits', label: 'Bits', min: 1, max: 16, def: 16, unit: '', step: 1 },
      { key: 'modRate', label: 'Mod Rate', min: 0, max: 20, def: 0, unit: 'Hz', curve: 'log' },
      { key: 'modTime', label: 'Mod Time', min: 0, max: 1, def: 0, unit: '%' },
      { key: 'modCutoff', label: 'Mod Cutoff', min: 0, max: 1, def: 0, unit: '%' },
      { key: 'diffLevel', label: 'Diffusion', min: 0, max: 1, def: 0, unit: '%' },
      { key: 'diffSpread', label: 'Diff Spread', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'wetIn', label: 'In Wet', min: 0, max: 1, def: 1, unit: '%' },
      { key: 'wetOut', label: 'Wet', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'dry', label: 'Dry', min: 0, max: 1, def: 1, unit: '%' },
      { key: 'tone', label: 'Tone', min: -1, max: 1, def: 0, unit: '%', step: 0.01 },
    ],
  },
  reverb: {
    type: 'reverb',
    label: 'Reverb 2',
    short: 'REV2',
    category: 'Time',
    description: 'Reverb 2-style algorithmic stereo reverb: pre-delay, low/high cut, decay, damping, diffusion and width.',
    params: [
      { key: 'predelay', label: 'Pre-delay', min: 0, max: 0.25, def: 0.01, unit: 's' },
      { key: 'lowCut', label: 'Low Cut', min: 20, max: 1000, def: 120, unit: 'Hz', curve: 'log' },
      { key: 'highCut', label: 'High Cut', min: 500, max: 20000, def: 12000, unit: 'Hz', curve: 'log' },
      { key: 'size', label: 'Size', min: 0, max: 1, def: 0.75, unit: '%' },
      { key: 'diffusion', label: 'Diffusion', min: 0, max: 1, def: 0.7, unit: '%' },
      { key: 'decay', label: 'Decay', min: 0, max: 1, def: 0.82, unit: '%' },
      { key: 'damp', label: 'Damp', min: 0, max: 1, def: 0.35, unit: '%' },
      { key: 'width', label: 'Width', min: 0, max: 1, def: 0.9, unit: '%' },
      { key: 'dry', label: 'Dry', min: 0, max: 1, def: 1, unit: '%' },
      { key: 'early', label: 'Early Ref', min: 0, max: 1, def: 0.25, unit: '%' },
      { key: 'wet', label: 'Wet', min: 0, max: 1, def: 0.25, unit: '%' },
      { key: 'mode', label: 'Mode', min: 0, max: 1, def: 0, unit: '', options: ['A', 'B'], step: 1 },
    ],
  },
  chorus: {
    type: 'chorus',
    label: 'Chorus',
    short: 'CHOR',
    category: 'Modulation',
    description: 'Dual modulated delays for width and shimmer.',
    params: [
      { key: 'rate', label: 'Rate', min: 0.05, max: 6, def: 0.6, unit: 'Hz', curve: 'log' },
      { key: 'depth', label: 'Depth', min: 0, max: 1, def: 0.45, unit: '%' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, def: 0.4, unit: '%' },
    ],
  },
  flanger: {
    type: 'flanger',
    label: 'Flanger',
    short: 'FLNG',
    category: 'Modulation',
    description: 'Short swept delay with feedback for jet-plane sweeps.',
    params: [
      { key: 'rate', label: 'Rate', min: 0.02, max: 4, def: 0.25, unit: 'Hz', curve: 'log' },
      { key: 'depth', label: 'Depth', min: 0, max: 1, def: 0.55, unit: '%' },
      { key: 'feedback', label: 'Feedback', min: 0, max: 0.9, def: 0.5, unit: '%' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, def: 0.5, unit: '%' },
    ],
  },
  phaser: {
    type: 'phaser',
    label: 'Phaser',
    short: 'PHSR',
    category: 'Modulation',
    description: 'Four swept all-pass stages with feedback.',
    params: [
      { key: 'rate', label: 'Rate', min: 0.02, max: 4, def: 0.35, unit: 'Hz', curve: 'log' },
      { key: 'depth', label: 'Depth', min: 0, max: 1, def: 0.6, unit: '%' },
      { key: 'feedback', label: 'Feedback', min: 0, max: 0.85, def: 0.35, unit: '%' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, def: 0.5, unit: '%' },
    ],
  },
  bitcrush: {
    type: 'bitcrush',
    label: 'Bitcrusher',
    short: 'CRSH',
    category: 'Distortion',
    description: 'Lo-fi bit-depth reduction with a tone filter.',
    params: [
      { key: 'bits', label: 'Bits', min: 1, max: 16, def: 8, unit: '', step: 1 },
      { key: 'tone', label: 'Tone', min: 400, max: 16000, def: 6000, unit: 'Hz', curve: 'log' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, def: 0.75, unit: '%' },
    ],
  },
  distortion: {
    type: 'distortion',
    label: 'Distortion',
    short: 'DIST',
    category: 'Distortion',
    description: 'Tanh saturation with tone and output trim.',
    params: [
      { key: 'drive', label: 'Drive', min: 0, max: 1, def: 0.35, unit: '%' },
      { key: 'tone', label: 'Tone', min: 400, max: 16000, def: 5000, unit: 'Hz', curve: 'log' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'output', label: 'Output', min: -12, max: 12, def: -2, unit: 'dB', step: 0.1 },
    ],
  },
  compressor: {
    type: 'compressor',
    label: 'Compressor',
    short: 'COMP',
    category: 'Dynamics',
    description: 'Limiter-style compressor with sidechain ducking support.',
    params: [
      { key: 'threshold', label: 'Threshold', min: -60, max: 0, def: -18, unit: 'dB', step: 0.5 },
      { key: 'ratio', label: 'Ratio', min: 1, max: 20, def: 4, unit: 'x', step: 0.1 },
      { key: 'attack', label: 'Attack', min: 0.001, max: 0.3, def: 0.01, unit: 's', curve: 'log' },
      { key: 'release', label: 'Release', min: 0.02, max: 1, def: 0.18, unit: 's', curve: 'log' },
      { key: 'makeup', label: 'Output', min: 0, max: 18, def: 3, unit: 'dB', step: 0.1 },
      {
        key: 'sidechainSource',
        label: 'Sidechain',
        min: 0,
        max: 16,
        def: 0,
        unit: '',
        options: ['None', 'Track 1', 'Track 2', 'Track 3', 'Track 4', 'Track 5', 'Track 6', 'Track 7', 'Track 8', 'Track 9', 'Track 10', 'Track 11', 'Track 12', 'Track 13', 'Track 14', 'Track 15', 'Track 16'],
        step: 1,
      },
    ],
  },
  limiter: {
    type: 'limiter',
    label: 'Limiter',
    short: 'LIM',
    category: 'Dynamics',
    description: 'Limiter-style lookahead brickwall limiter + optional compressor and sidechain input.',
    params: [
      { key: 'ceiling', label: 'Ceiling', min: -24, max: 0, def: -0.3, unit: 'dB', step: 0.1 },
      { key: 'gain', label: 'Gain', min: 0, max: 24, def: 0, unit: 'dB', step: 0.1 },
      { key: 'sat', label: 'Sat', min: 0, max: 1, def: 0, unit: '%' },
      { key: 'attack', label: 'Attack', min: 0.0002, max: 0.05, def: 0.001, unit: 's', curve: 'log' },
      { key: 'release', label: 'Release', min: 0.005, max: 1, def: 0.12, unit: 's', curve: 'log' },
      { key: 'ahead', label: 'Ahead', min: 0, max: 0.01, def: 0.002, unit: 's' },
      { key: 'compEnabled', label: 'Comp', min: 0, max: 1, def: 0, unit: '', options: ['Off', 'On'], step: 1 },
      { key: 'compThresh', label: 'Comp Thresh', min: -60, max: 0, def: 0, unit: 'dB', step: 0.5 },
      { key: 'compRatio', label: 'Comp Ratio', min: 1, max: 20, def: 1, unit: 'x', step: 0.1 },
      { key: 'compKnee', label: 'Comp Knee', min: 0, max: 12, def: 0, unit: 'dB', step: 0.1 },
      { key: 'compAttack', label: 'Comp Att', min: 0.0005, max: 0.2, def: 0.01, unit: 's', curve: 'log' },
      { key: 'compRelease', label: 'Comp Rel', min: 0.005, max: 1, def: 0.18, unit: 's', curve: 'log' },
      {
        key: 'sidechainSource',
        label: 'Sidechain',
        min: 0,
        max: 16,
        def: 0,
        unit: '',
        options: ['None', 'Track 1', 'Track 2', 'Track 3', 'Track 4', 'Track 5', 'Track 6', 'Track 7', 'Track 8', 'Track 9', 'Track 10', 'Track 11', 'Track 12', 'Track 13', 'Track 14', 'Track 15', 'Track 16'],
        step: 1,
      },
    ],
  },
  ott: {
    type: 'ott',
    label: 'OTT',
    short: 'OTT',
    category: 'Dynamics',
    description: 'Xfer-style multiband up/down compressor - 3 bands, fixed 88.3 Hz / 2.5 kHz LR4 crossover.',
    params: [
      { key: 'depth', label: 'Depth', min: 0, max: 1, def: 1, unit: '%' },
      { key: 'time', label: 'Time', min: 0, max: 1, def: 0.5, unit: '%' },
      { key: 'inputGain', label: 'In Gain', min: -24, max: 24, def: 0, unit: 'dB', step: 0.1 },
      { key: 'outputGain', label: 'Out Gain', min: -24, max: 24, def: 0, unit: 'dB', step: 0.1 },
      { key: 'upward', label: 'Upward', min: 0, max: 2, def: 1, unit: '%' },
      { key: 'downward', label: 'Downward', min: 0, max: 2, def: 1, unit: '%' },
      { key: 'highGain', label: 'H', min: -24, max: 24, def: 0, unit: 'dB', step: 0.1 },
      { key: 'midGain', label: 'M', min: -24, max: 24, def: 0, unit: 'dB', step: 0.1 },
      { key: 'lowGain', label: 'L', min: -24, max: 24, def: 0, unit: 'dB', step: 0.1 },
      { key: 'highThresh', label: 'H threshold', min: -36, max: 36, def: 0, unit: 'dB', step: 0.1 },
      { key: 'midThresh', label: 'M threshold', min: -36, max: 36, def: 0, unit: 'dB', step: 0.1 },
      { key: 'lowThresh', label: 'L threshold', min: -36, max: 36, def: 0, unit: 'dB', step: 0.1 },
    ],
  },
  grossbeat: {
    type: 'grossbeat',
    label: 'Gross Beat',
    short: 'GB',
    category: 'Time',
    description: 'other-DAW-style time-warp + volume mapping: editable 1-bar envelopes, time/volume slots, ATT/REL/TNS.',
    params: [
      { key: 'timeMix', label: 'Time', min: 0, max: 1, def: 1, unit: '%' },
      { key: 'volumeMix', label: 'Volume', min: 0, max: 1, def: 1, unit: '%' },
      { key: 'att', label: 'ATT', min: 0, max: 0.5, def: 0.002, unit: 's' },
      { key: 'rel', label: 'REL', min: 0, max: 1, def: 0.05, unit: 's' },
      { key: 'tns', label: 'TNS', min: -1, max: 1, def: 0, unit: '%', step: 0.01 },
      {
        key: 'timePreset',
        label: 'Time slot',
        min: 0,
        max: GB_TIME_PRESETS.length - 1,
        def: 0,
        unit: '',
        options: GB_TIME_PRESETS.map((preset) => preset.name),
        step: 1,
      },
      {
        key: 'volumePreset',
        label: 'Volume slot',
        min: 0,
        max: GB_VOLUME_PRESETS.length - 1,
        def: 0,
        unit: '',
        options: GB_VOLUME_PRESETS.map((preset) => preset.name),
        step: 1,
      },
      { key: 'sidechain', label: 'Sidechain', min: 0, max: 1, def: 0, unit: '', options: ['Off', 'On'], step: 1 },
    ],
  },
  lovefilter: {
    type: 'lovefilter',
    label: 'Love Filter',
    short: 'LOVE',
    category: 'EQ & Filter',
    description: 'Resonant LFO-swept filter with drive - the classic love philter sweep.',
    params: [
      { key: 'mode', label: 'Type', min: 0, max: 2, def: 0, unit: '', options: ['Lowpass', 'Bandpass', 'Highpass'], step: 1 },
      { key: 'cutoff', label: 'Cutoff', min: 40, max: 18000, def: 1200, unit: 'Hz', curve: 'log' },
      { key: 'resonance', label: 'Reso', min: 0, max: 1, def: 0.45, unit: '%' },
      { key: 'lfoRate', label: 'LFO Rate', min: 0.05, max: 8, def: 0.4, unit: 'Hz', curve: 'log' },
      { key: 'lfoDepth', label: 'LFO Depth', min: 0, max: 1, def: 0.45, unit: '%' },
      { key: 'drive', label: 'Drive', min: 0, max: 1, def: 0.15, unit: '%' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, def: 0.85, unit: '%' },
    ],
  },
  ringmod: {
    type: 'ringmod',
    label: 'Ring Mod',
    short: 'RING',
    category: 'Modulation',
    description: 'Carrier ring modulator for metallic bells, sci-fi harmonics and growls.',
    params: [
      { key: 'freq', label: 'Freq', min: 20, max: 4000, def: 260, unit: 'Hz', curve: 'log' },
      { key: 'tone', label: 'Tone', min: 400, max: 18000, def: 10000, unit: 'Hz', curve: 'log' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, def: 0.65, unit: '%' },
    ],
  },
  tremolo: {
    type: 'tremolo',
    label: 'Tremolo',
    short: 'TREM',
    category: 'Modulation',
    description: 'Rhythmic LFO amplitude modulation for classic Rhodes shimmer and pumping.',
    params: [
      { key: 'rate', label: 'Rate', min: 0.2, max: 20, def: 4.5, unit: 'Hz', curve: 'log' },
      { key: 'depth', label: 'Depth', min: 0, max: 1, def: 0.65, unit: '%' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, def: 1, unit: '%' },
    ],
  },
  wavefolder: {
    type: 'wavefolder',
    label: 'Wavefolder',
    short: 'FOLD',
    category: 'Distortion',
    description: 'West-coast Buchla-style wavefolder for rich harmonic folding distortion.',
    params: [
      { key: 'folds', label: 'Folds', min: 1, max: 8, def: 3, unit: 'x', step: 0.1 },
      { key: 'tone', label: 'Tone', min: 400, max: 18000, def: 9000, unit: 'Hz', curve: 'log' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, def: 0.75, unit: '%' },
    ],
  },
  custom: {
    type: 'custom',
    label: 'DAWpup Custom (WASM)',
    short: 'DIY',
    category: 'Utility',
    description: 'AudioWorklet insert: soft-clip fallback, load a WASM DSP module from the editor.',
    params: [
      { key: 'drive', label: 'Drive', min: 0, max: 1, def: 0.35, unit: '%' },
      { key: 'tone', label: 'Tone', min: 400, max: 16000, def: 6000, unit: 'Hz', curve: 'log' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, def: 0.6, unit: '%' },
    ],
  },
};

export const FX_TYPES = Object.keys(FX_DEFS) as FxType[];

export function defaultFxParams(type: FxType): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of FX_DEFS[type].params) out[p.key] = p.def;
  return out;
}

/**
 * Migrate legacy FX parameter keys (pre-Delay 3 / Reverb 2 / Limiter schemas)
 * onto the current parameter keys so old projects keep sounding right.
 */
export function migrateLegacyFxParams(
  type: FxType,
  raw: Record<string, unknown>,
  out: Record<string, number>,
): void {
  const num = (key: string): number | undefined => {
    const value = raw[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  };
  if (type === 'delay' || type === 'pingpong') {
    const time = num('time');
    if (time !== undefined && num('timeMs') === undefined) {
      out.timeMs = Math.max(1, Math.min(1000, time * 1000));
    }
    const mix = num('mix');
    if (mix !== undefined && num('wetOut') === undefined) out.wetOut = mix;
    const tone = num('tone');
    if (tone !== undefined && num('cutoff') === undefined && tone >= 400) out.cutoff = tone;
  }
  if (type === 'reverb') {
    const size = num('size');
    if (size !== undefined && num('decay') === undefined) {
      // Legacy reverb 'size' was seconds (0.2..6): map to 0..1 room size/decay.
      const norm = Math.max(0, Math.min(1, (size - 0.2) / 5.8));
      out.size = norm;
      out.decay = norm;
    }
    const mix = num('mix');
    if (mix !== undefined && num('wet') === undefined) out.wet = mix;
  }
  if (type === 'limiter') {
    const input = num('input');
    if (input !== undefined && num('gain') === undefined) out.gain = input;
  }
}

export function createFx(type: FxType, id: number): Fx {
  return { id, type, enabled: true, gain: 1, params: defaultFxParams(type) };
}

export function paramDef(type: FxType, key: string): ParamDef | undefined {
  return FX_DEFS[type].params.find((p) => p.key === key);
}

/** Format a raw parameter value using its definition. */
export function formatParamValue(def: ParamDef, value: number): string {
  if (def.options) {
    const idx = Math.round(value);
    return def.options[Math.max(0, Math.min(def.options.length - 1, idx))] ?? String(value);
  }
  switch (def.unit) {
    case 'dB':
      return `${value >= 0 ? '+' : ''}${value.toFixed(1)} dB`;
    case 'Hz':
      return value >= 1000 ? `${(value / 1000).toFixed(2)} kHz` : `${Math.round(value)} Hz`;
    case '%':
      return `${Math.round(value * 100)}%`;
    case 's':
      return value >= 1 ? `${value.toFixed(2)} s` : `${Math.round(value * 1000)} ms`;
    case 'ms':
      return `${Math.round(value)} ms`;
    case 'x':
      return `${value.toFixed(1)}:1`;
    default:
      return value.toFixed(2);
  }
}
