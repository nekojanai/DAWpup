/** WAV encoder: 16/24-bit PCM and 32-bit float, used by the offline renderer. */

export interface WavOptions {
  sampleRate: number;
  /** PCM bit depth (16 or 24) or 32 for IEEE float. */
  bitDepth?: 16 | 24 | 32;
  /** Write 32-bit IEEE float instead of integer PCM (implied by bitDepth 32). */
  float?: boolean;
  /** Soft-clip / limiter ceiling applied before quantisation. */
  ceiling?: number;
  /** Add a small amount of TPDF dither before quantisation (16/24-bit only). */
  dither?: boolean;
}

function clampSample(x: number, ceiling: number): number {
  const c = Math.max(0, Math.min(1, ceiling));
  if (x > c) return c;
  if (x < -c) return -c;
  return x;
}

export function encodeWav(channels: Float32Array[], options: WavOptions): ArrayBuffer {
  const numChannels = Math.max(1, channels.length);
  const frames = channels[0]?.length ?? 0;
  const bitDepth = options.float ? 32 : (options.bitDepth ?? 16);
  const isFloat = bitDepth === 32;
  const bytesPerSample = isFloat ? 4 : bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = frames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const ceiling = options.ceiling ?? 0.98;
  const dither = (options.dither ?? true) && !isFloat;

  const writeString = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, isFloat ? 3 : 1, true); // 1 = PCM, 3 = IEEE float
  view.setUint16(22, numChannels, true);
  view.setUint32(24, options.sampleRate, true);
  view.setUint32(28, options.sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeString(36, 'data');
  view.setUint32(40, dataSize, true);

  const scale = isFloat ? 1 : Math.pow(2, bitDepth - 1) - 1;
  let offset = 44;
  for (let i = 0; i < frames; i += 1) {
    for (let ch = 0; ch < numChannels; ch += 1) {
      const src = channels[ch] ?? channels[0]!;
      let sample = clampSample(src[i] ?? 0, ceiling);
      if (isFloat) {
        view.setFloat32(offset, sample, true);
        offset += 4;
        continue;
      }
      if (dither) sample += (Math.random() + Math.random() - 1) / scale;
      const int = Math.max(-scale - 1, Math.min(scale, Math.round(sample * scale)));
      if (bytesPerSample === 3) {
        view.setUint8(offset, int & 0xff);
        view.setUint8(offset + 1, (int >> 8) & 0xff);
        view.setUint8(offset + 2, (int >> 16) & 0xff);
        offset += 3;
      } else {
        view.setInt16(offset, int, true);
        offset += 2;
      }
    }
  }
  return buffer;
}

export function parseWavHeader(buffer: ArrayBuffer): {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  format: number;
  frames: number;
} {
  const view = new DataView(buffer);
  const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (riff !== 'RIFF') throw new Error('Not a RIFF file');
  const format = view.getUint16(20, true);
  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bitsPerSample = view.getUint16(34, true);
  const dataSize = view.getUint32(40, true);
  return {
    channels,
    sampleRate,
    bitsPerSample,
    format,
    frames: Math.floor(dataSize / (channels * (bitsPerSample / 8))),
  };
}
