import type { SamplerParams } from './types';
import { gridSlices } from './slicer';

export interface SampleKitChannel {
  name: string;
  sampleId: string;
  rootKey: number;
  kind?: 'sampler' | 'slicer';
  pitchLock?: boolean;
  sampler?: Partial<SamplerParams>;
  slicer?: { slices: number[]; mode: 'grid' | 'transient' };
}

export interface SampleKit {
  id: string;
  name: string;
  description: string;
  channels: SampleKitChannel[];
}

/**
 * Ready-made channel-rack kits. Adding a kit creates one sampler channel per
 * entry and assigns consecutive mixer tracks, so a fresh project reaches a
 * playable drum/bass layout in one action.
 */
export const SAMPLE_KITS: SampleKit[] = [
  {
    id: 'kit-808',
    name: '808 Kit',
    description: 'Long 808 kick, snare, clap, hats and a sub-friendly zap',
    channels: [
      { name: '808 Kick', sampleId: 'kick808', rootKey: 36, pitchLock: true, sampler: { decay: 1.2, sustain: 1, release: 0.12 } },
      { name: '808 Snare', sampleId: 'snare808', rootKey: 38, pitchLock: true },
      { name: 'Clap', sampleId: 'clap', rootKey: 39, pitchLock: true },
      { name: 'Hat Closed', sampleId: 'hatClosed', rootKey: 42, pitchLock: true },
      { name: 'Hat Open', sampleId: 'hatOpen', rootKey: 46, pitchLock: true },
    ],
  },
  {
    id: 'kit-trap',
    name: 'Trap Kit',
    description: 'Punchy kick, tight snare, shaker, ride and laser FX',
    channels: [
      { name: 'Kick', sampleId: 'kick', rootKey: 36, pitchLock: true },
      { name: 'Snare', sampleId: 'snare', rootKey: 38, pitchLock: true },
      { name: 'Shaker', sampleId: 'shaker', rootKey: 70, pitchLock: true, sampler: { decay: 0.18 } },
      { name: 'Ride', sampleId: 'ride', rootKey: 51, pitchLock: true, sampler: { decay: 0.6, sustain: 0.4 } },
      { name: 'Zap', sampleId: 'zap', rootKey: 72, pitchLock: true },
    ],
  },
  {
    id: 'kit-perc',
    name: 'Percussion Kit',
    description: 'Conga, rim, tom, cowbell and a noise sweep',
    channels: [
      { name: 'Conga', sampleId: 'conga', rootKey: 62, pitchLock: true },
      { name: 'Rim', sampleId: 'rim', rootKey: 37, pitchLock: true },
      { name: 'Tom', sampleId: 'tom', rootKey: 45, pitchLock: true },
      { name: 'Cowbell', sampleId: 'cowbell', rootKey: 56, pitchLock: true },
      { name: 'Sweep', sampleId: 'sweep', rootKey: 60, pitchLock: true, sampler: { decay: 1.4, sustain: 0.5, release: 0.4 } },
    ],
  },
  {
    id: 'kit-909',
    name: 'TR-909 Kit',
    description: 'The house/techno classic: punchy kick, snappy snare, clap, hats, rim, tom and crash',
    channels: [
      { name: '909 Kick', sampleId: 'kick909', rootKey: 36, pitchLock: true },
      { name: '909 Snare', sampleId: 'snare909', rootKey: 38, pitchLock: true },
      { name: '909 Clap', sampleId: 'clap909', rootKey: 39, pitchLock: true },
      { name: '909 Hat Closed', sampleId: 'hat909Closed', rootKey: 42, pitchLock: true },
      { name: '909 Hat Open', sampleId: 'hat909Open', rootKey: 46, pitchLock: true },
      { name: '909 Rim', sampleId: 'rim909', rootKey: 37, pitchLock: true },
      { name: '909 Tom', sampleId: 'tom909', rootKey: 45, pitchLock: true },
      { name: '909 Crash', sampleId: 'crash909', rootKey: 49, pitchLock: true, sampler: { decay: 1.4, sustain: 0.5, release: 0.5 } },
    ],
  },
  {
    id: 'kit-707',
    name: 'TR-707 Kit',
    description: 'Digital 80s drums for house, freestyle and early techno',
    channels: [
      { name: '707 Kick', sampleId: 'kick707', rootKey: 36, pitchLock: true },
      { name: '707 Snare', sampleId: 'snare707', rootKey: 38, pitchLock: true },
      { name: '707 Hat', sampleId: 'hat707', rootKey: 42, pitchLock: true },
      { name: '707 Clap', sampleId: 'clap707', rootKey: 39, pitchLock: true },
      { name: '707 Rim', sampleId: 'rim707', rootKey: 37, pitchLock: true },
      { name: '707 Tom', sampleId: 'tom707', rootKey: 45, pitchLock: true },
    ],
  },
  {
    id: 'kit-606',
    name: 'TR-606 Kit',
    description: 'Tight, gritty 606 drums for acid, techno and electro',
    channels: [
      { name: '606 Kick', sampleId: 'kick606', rootKey: 36, pitchLock: true },
      { name: '606 Snare', sampleId: 'snare606', rootKey: 38, pitchLock: true },
      { name: '606 Hat', sampleId: 'hat606', rootKey: 42, pitchLock: true },
      { name: '606 Tom', sampleId: 'tom606', rootKey: 45, pitchLock: true },
    ],
  },
  {
    id: 'kit-cr78',
    name: 'CR-78 Kit',
    description: 'Warm analogue latin percussion for disco, house and downtempo',
    channels: [
      { name: 'CR-78 Kick', sampleId: 'kickCR78', rootKey: 36, pitchLock: true },
      { name: 'CR-78 Snare', sampleId: 'snareCR78', rootKey: 38, pitchLock: true },
      { name: 'CR-78 Hat', sampleId: 'hatCR78', rootKey: 42, pitchLock: true },
      { name: 'CR-78 Rim', sampleId: 'rimCR78', rootKey: 37, pitchLock: true },
      { name: 'CR-78 Conga', sampleId: 'congaCR78', rootKey: 62, pitchLock: true },
      { name: 'CR-78 Tambourine', sampleId: 'tambourineCR78', rootKey: 54, pitchLock: true },
    ],
  },
  {
    id: 'kit-linn',
    name: 'LinnDrum Kit',
    description: 'Gated 80s pop drums with a big snare',
    channels: [
      { name: 'Linn Kick', sampleId: 'kickLinn', rootKey: 36, pitchLock: true },
      { name: 'Linn Snare', sampleId: 'snareLinn', rootKey: 38, pitchLock: true },
      { name: 'Linn Hat', sampleId: 'hatLinn', rootKey: 42, pitchLock: true },
      { name: 'Linn Tom', sampleId: 'tomLinn', rootKey: 45, pitchLock: true },
      { name: 'Linn Ride', sampleId: 'rideLinn', rootKey: 51, pitchLock: true },
    ],
  },
  {
    id: 'kit-breaks',
    name: 'Breakcore Breaks',
    description: 'Amen and breakbeat loops, pre-sliced into 16 pads for chopping',
    channels: [
      { name: 'Break Kick', sampleId: 'kick909', rootKey: 36, pitchLock: true },
      {
        name: 'Amen Break',
        sampleId: 'amenBreak',
        rootKey: 48,
        kind: 'slicer',
        pitchLock: true,
        slicer: { slices: gridSlices(16, 1), mode: 'grid' },
        sampler: { decay: 2.5, sustain: 1, release: 0.1 },
      },
      {
        name: 'Breakbeat',
        sampleId: 'thinkBreak',
        rootKey: 48,
        kind: 'slicer',
        pitchLock: true,
        slicer: { slices: gridSlices(16, 1), mode: 'grid' },
        sampler: { decay: 2.5, sustain: 1, release: 0.1 },
      },
    ],
  },
];

export function sampleKitById(id: string): SampleKit | undefined {
  return SAMPLE_KITS.find((kit) => kit.id === id);
}
