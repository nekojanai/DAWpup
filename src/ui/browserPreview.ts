// Mini preview painter for browser rows.
//
// Every browser item has the same layout: [type icon][preview canvas][name].
// The preview canvas is the same size for every type; it draws the most
// informative graph for that type - waveform/spectrogram for samples, a step
// grid for kits, the oscillator shape for synth presets, and the response or
// envelope curve for effects.

import type { FxType, SynthParams } from '../core/types';
import { C } from './theme';
import { WAVETABLES, WT_SIZE } from '../audio/dsp/wavetables';

export const PREVIEW_W = 56;
export const PREVIEW_H = 16;

function frame(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = C.bg0;
  ctx.fillRect(0, 0, w, h);
}

function plot(ctx: CanvasRenderingContext2D, w: number, h: number, f: (t: number) => number, colour: string): void {
  ctx.strokeStyle = colour;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x < w; x += 1) {
    const t = x / Math.max(1, w - 1);
    const y = h - 1 - Math.max(0, Math.min(1, f(t))) * (h - 2);
    if (x === 0) ctx.moveTo(x + 0.5, y);
    else ctx.lineTo(x + 0.5, y);
  }
  ctx.stroke();
}

/** Kit: a mini step grid (rows = channels, 16 steps) with deterministic hits. */
export function drawKitPreview(
  ctx: CanvasRenderingContext2D,
  channelCount: number,
  seed: number,
  w = PREVIEW_W,
  h = PREVIEW_H,
): void {
  frame(ctx, w, h);
  const rows = Math.max(1, Math.min(channelCount, 5));
  const steps = 16;
  const rowH = (h - 2) / rows;
  const cellW = (w - 2) / steps;
  for (let r = 0; r < rows; r += 1) {
    for (let s = 0; s < steps; s += 1) {
      let hit = false;
      if (r === 0) hit = s % 4 === 0;
      else if (r === 1) hit = s % 8 === 4;
      else if (r === 2) hit = s % 8 === 3 || s % 8 === 6;
      else if (r === 3) hit = s % 2 === 0;
      else hit = (s * 7 + seed * 3) % 5 === 0;
      if (hit) {
        ctx.fillStyle = r === 0 ? C.accent : r === 1 ? C.accent2 : C.dim;
        ctx.fillRect(1 + s * cellW + 0.5, 1 + r * rowH + 0.5, Math.max(1, cellW - 1.2), Math.max(1, rowH - 1.2));
      }
    }
  }
}

/** Synth preset: two cycles of the preset's oscillator shape. */
export function drawSynthPreview(
  ctx: CanvasRenderingContext2D,
  synth: Partial<SynthParams>,
  w = PREVIEW_W,
  h = PREVIEW_H,
): void {
  frame(ctx, w, h);
  const model = synth.model ?? 'analog';
  const wave = synth.wave ?? 'saw';
  const fmDepth = synth.fmDepth ?? 2;
  const fmRatio = synth.fmRatio ?? 2;
  const shape = (phase: number): number => {
    const p = phase - Math.floor(phase);
    if (model === 'fm') {
      return Math.sin(2 * Math.PI * p + Math.sin(2 * Math.PI * p * fmRatio) * (fmDepth / 8) * 4);
    }
    if (model === 'supersaw') {
      const saw = (q: number): number => 2 * (q - Math.floor(q)) - 1;
      return (saw(p) + saw(p * 1.03) + saw(p * 0.97)) / 3;
    }
    if (model === 'wavetable') {
      const table = WAVETABLES[Math.max(0, Math.min(WAVETABLES.length - 1, Math.round(synth.wtTable ?? 0)))] ?? WAVETABLES[0]!;
      const frames = table.frames;
      const pos = Math.max(0, Math.min(1, synth.wtPos ?? 0.35));
      const fpos = pos * (frames.length - 1);
      const i0 = Math.floor(fpos);
      const i1 = Math.min(frames.length - 1, i0 + 1);
      const ffrac = fpos - i0;
      const a = frames[i0]!;
      const b = frames[i1]!;
      const x = p * WT_SIZE;
      const j0 = Math.floor(x) % WT_SIZE;
      const j1 = (j0 + 1) % WT_SIZE;
      const frac = x - Math.floor(x);
      const v0 = a[j0]! + (a[j1]! - a[j0]!) * frac;
      const v1 = b[j0]! + (b[j1]! - b[j0]!) * frac;
      return v0 + (v1 - v0) * ffrac;
    }
    switch (wave) {
      case 'sine':
        return Math.sin(2 * Math.PI * p);
      case 'triangle':
        return 4 * Math.abs(p - 0.5) - 1;
      case 'square':
        return p < 0.5 ? 1 : -1;
      case 'noise':
        return Math.sin(p * 37.7) * Math.cos(p * 71.3);
      default:
        return 2 * p - 1;
    }
  };
  plot(ctx, w, h, (t) => 0.5 + shape(t * 2) * 0.46, C.accent);
}

/** Effect: characteristic response / envelope / transfer curve per type. */
export function drawFxPreview(ctx: CanvasRenderingContext2D, type: FxType, w = PREVIEW_W, h = PREVIEW_H): void {
  frame(ctx, w, h);
  const colour = C.accent2;
  switch (type) {
    case 'eq3':
      plot(ctx, w, h, (t) => 0.5 + 0.3 * Math.sin(t * Math.PI * 2) * Math.exp(-t * 1.2), colour);
      break;
    case 'filter':
    case 'lovefilter':
      plot(ctx, w, h, (t) => (1 / (1 + Math.pow(t * 3.2, 3))) * (1 + 0.25 * Math.exp(-Math.pow((t - 0.45) * 9, 2))), colour);
      break;
    case 'delay':
    case 'pingpong': {
      ctx.fillStyle = colour;
      for (let k = 0; k < 5; k += 1) {
        const x = 3 + (k * (w - 6)) / 4;
        const hh = (h - 3) * Math.pow(0.62, k);
        ctx.fillRect(x - 0.5, h - 1 - hh, 1.5, hh);
      }
      break;
    }
    case 'reverb':
      plot(ctx, w, h, (t) => Math.exp(-t * 4.5) * (0.7 + 0.3 * Math.sin(t * 55)), colour);
      break;
    case 'chorus':
    case 'flanger':
    case 'phaser':
      plot(ctx, w, h, (t) => 0.5 + 0.35 * Math.sin(t * Math.PI * 4), colour);
      break;
    case 'bitcrush':
      plot(ctx, w, h, (t) => Math.round((0.5 + 0.4 * Math.sin(t * Math.PI * 6)) * 4) / 4, colour);
      break;
    case 'distortion':
      plot(ctx, w, h, (t) => 0.5 + 0.45 * Math.tanh((t - 0.5) * 5), colour);
      break;
    case 'compressor':
    case 'limiter':
    case 'ott':
      plot(ctx, w, h, (t) => Math.min(1, t * 1.1) * 0.96 + 0.02, colour);
      break;
    case 'grossbeat':
      plot(ctx, w, h, (t) => 0.15 + 0.85 * Math.min(1, t * 7), colour);
      break;
    default:
      plot(ctx, w, h, (t) => 0.5 + 0.3 * Math.sin(t * Math.PI * 2), colour);
      break;
  }
}
