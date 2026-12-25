import { BUILTIN_SAMPLES } from '../core/project';
import { renderDrumSample, type BuiltinSampleId } from '../audio/drums';
import { C, rgba } from './theme';

/** A column-major, 8-bit spectrogram ready for fast blitting. */
export interface Spectrogram {
  columns: number;
  bins: number;
  /** data[column * bins + bin], 0..255, bin 0 = lowest frequency. */
  data: Uint8Array;
}

const FFT_SIZE = 256;
const MAX_COLUMNS = 220;
const imageCache = new WeakMap<Spectrogram, HTMLCanvasElement>();
const sampleCache = new Map<string, Spectrogram | null>();
const bufferCache = new WeakMap<AudioBuffer, Spectrogram>();

function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      let tmp = re[i]!;
      re[i] = re[j]!;
      re[j] = tmp;
      tmp = im[i]!;
      im[i] = im[j]!;
      im[j] = tmp;
    }
  }
  for (let length = 2; length <= n; length <<= 1) {
    const angle = (-2 * Math.PI) / length;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    for (let start = 0; start < n; start += length) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < length / 2; k += 1) {
        const even = start + k;
        const odd = even + length / 2;
        const oddRe = re[odd]! * curRe - im[odd]! * curIm;
        const oddIm = re[odd]! * curIm + im[odd]! * curRe;
        re[odd] = re[even]! - oddRe;
        im[odd] = im[even]! - oddIm;
        re[even] = re[even]! + oddRe;
        im[even] = im[even]! + oddIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

/**
 * Short-time Fourier transform of a mono signal. Magnitudes are normalised to
 * the clip's peak and mapped to 0..255 over a 60 dB range.
 */
export function computeSpectrogram(
  samples: Float32Array,
  sampleRate: number,
  fftSize = FFT_SIZE,
  maxColumns = MAX_COLUMNS,
): Spectrogram {
  const size = Math.max(32, Math.min(1024, 1 << Math.round(Math.log2(fftSize))));
  const length = Math.max(size, samples.length);
  const hop = Math.max(16, Math.floor((length - size) / Math.max(1, maxColumns - 1)) || size / 2);
  const columns = Math.max(1, Math.min(maxColumns, Math.floor((length - size) / hop) + 1));
  const bins = size / 2;
  const magnitudes = new Float32Array(columns * bins);
  const window = new Float32Array(size);
  for (let i = 0; i < size; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1));
  const re = new Float32Array(size);
  const im = new Float32Array(size);

  let peak = 1e-9;
  for (let col = 0; col < columns; col += 1) {
    const offset = col * hop;
    for (let i = 0; i < size; i += 1) {
      re[i] = (samples[offset + i] ?? 0) * window[i]!;
      im[i] = 0;
    }
    fft(re, im);
    for (let bin = 0; bin < bins; bin += 1) {
      const magnitude = Math.hypot(re[bin]!, im[bin]!);
      magnitudes[col * bins + bin] = magnitude;
      if (magnitude > peak) peak = magnitude;
    }
  }

  const data = new Uint8Array(columns * bins);
  const floorDb = -60;
  for (let i = 0; i < magnitudes.length; i += 1) {
    const db = 20 * Math.log10(Math.max(1e-9, magnitudes[i]! / peak));
    const normalized = Math.max(0, Math.min(1, (db - floorDb) / -floorDb));
    data[i] = Math.round(normalized * 255);
  }
  void sampleRate;
  return { columns, bins, data };
}

/** Spectrogram for a built-in sample, or null for unknown/user ids. */
export function sampleSpectrogram(sampleId: string): Spectrogram | null {
  if (sampleCache.has(sampleId)) return sampleCache.get(sampleId) ?? null;
  if (!BUILTIN_SAMPLES.some((sample) => sample.id === sampleId)) {
    sampleCache.set(sampleId, null);
    return null;
  }
  const samples = renderDrumSample(sampleId as BuiltinSampleId, 12000);
  const spectrogram = computeSpectrogram(samples, 12000);
  sampleCache.set(sampleId, spectrogram);
  return spectrogram;
}

/** Spectrogram from a decoded AudioBuffer (user samples). */
export function bufferSpectrogram(buffer: AudioBuffer): Spectrogram {
  const cached = bufferCache.get(buffer);
  if (cached) return cached;
  const spectrogram = computeSpectrogram(buffer.getChannelData(0), buffer.sampleRate);
  bufferCache.set(buffer, spectrogram);
  return spectrogram;
}

/** Coloured bitmap for a spectrogram, rendered once. */
export function spectrogramImage(spectrogram: Spectrogram): HTMLCanvasElement {
  const cached = imageCache.get(spectrogram);
  if (cached) return cached;
  const canvas = document.createElement('canvas');
  canvas.width = spectrogram.columns;
  canvas.height = spectrogram.bins;
  const ctx = canvas.getContext('2d')!;
  const image = ctx.createImageData(spectrogram.columns, spectrogram.bins);
  for (let col = 0; col < spectrogram.columns; col += 1) {
    for (let bin = 0; bin < spectrogram.bins; bin += 1) {
      const value = spectrogram.data[col * spectrogram.bins + bin]! / 255;
      const y = spectrogram.bins - 1 - bin;
      const index = (y * spectrogram.columns + col) * 4;
      const rgb = palette(value);
      image.data[index] = rgb[0];
      image.data[index + 1] = rgb[1];
      image.data[index + 2] = rgb[2];
      image.data[index + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  imageCache.set(spectrogram, canvas);
  return canvas;
}

function palette(value: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, value));
  if (t < 0.35) {
    const k = t / 0.35;
    return [8 + 10 * k, 16 + 70 * k, 12 + 45 * k];
  }
  if (t < 0.7) {
    const k = (t - 0.35) / 0.35;
    return [18 + 110 * k, 86 + 150 * k, 57 + 70 * k];
  }
  const k = (t - 0.7) / 0.3;
  return [128 + 127 * k, 236 + 19 * k, 127 + 110 * k];
}

/** Blit a spectrogram into any 2D context. */
export function drawSpectrogram(
  ctx: CanvasRenderingContext2D,
  spectrogram: Spectrogram,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const previous = ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(spectrogramImage(spectrogram), x, y, Math.max(1, width), Math.max(1, height));
  ctx.imageSmoothingEnabled = previous;
}


/** Peak waveform (min/max bars) into any 2D context, for the sample preview toggle. */
export function drawWaveform(
  ctx: CanvasRenderingContext2D,
  samples: Float32Array,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const mid = y + h / 2;
  ctx.save();
  ctx.fillStyle = C.waveBg;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = rgba(C.accent, 0.8);
  ctx.lineWidth = 1;
  const bucket = Math.max(1, Math.floor(samples.length / w));
  for (let px = 0; px < w; px += 1) {
    const start = px * bucket;
    const end = Math.min(samples.length, start + bucket);
    let lo = 1;
    let hi = -1;
    for (let i = start; i < end; i += 1) {
      const value = samples[i]!;
      if (value < lo) lo = value;
      if (value > hi) hi = value;
    }
    if (hi < lo) continue;
    ctx.beginPath();
    ctx.moveTo(x + px + 0.5, mid - hi * (h / 2 - 1));
    ctx.lineTo(x + px + 0.5, mid - lo * (h / 2 - 1));
    ctx.stroke();
  }
  ctx.restore();
}
