import { encodeFlac } from './flac';
import { encodeWav } from '../wav';
import { muxOggOpus, type OpusPacket } from './ogg';
import { remuxWebmOpusToOgg } from './webm';
import { createZip } from './zip';
import { resampleBuffer } from '../dsp/stretch';
import type { AudioEngine } from '../engine';
import type { Project } from '../../core/types';

export type ExportFormat = 'wav' | 'flac' | 'mp3' | 'ogg';

export interface ExportSettings {
  format: ExportFormat;
  /** WAV: 16/24/32 (32 = float). FLAC: 16/24. */
  bitDepth: 16 | 24 | 32;
  sampleRate: number;
  /** MP3 bitrate in kbps. */
  mp3Kbps: number;
  /** Peak-normalise to -0.5 dBFS before encoding. */
  normalize: boolean;
  filename: string;
}

export interface ExportProgress {
  stage: 'render' | 'encode' | 'record';
  /** 0..1, or null for an indeterminate stage (offline render has no progress events). */
  value: number | null;
  message: string;
}

export interface ExportResult {
  blob: Blob;
  filename: string;
  mime: string;
}

export interface ExportTask {
  promise: Promise<ExportResult>;
  cancel: () => void;
}

export class ExportCancelled extends Error {
  constructor() {
    super('Export cancelled');
    this.name = 'ExportCancelled';
  }
}

const MIME: Record<ExportFormat, string> = {
  wav: 'audio/wav',
  flac: 'audio/flac',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
};

const EXTENSION: Record<ExportFormat, string> = {
  wav: 'wav',
  flac: 'flac',
  mp3: 'mp3',
  ogg: 'ogg',
};

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function toInt16(channel: Float32Array, start: number, length: number): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    const value = Math.max(-1, Math.min(1, channel[start + i] ?? 0));
    out[i] = Math.round(value * 32767);
  }
  return out;
}

function normalizePeak(channels: Float32Array[]): void {
  let peak = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      const value = Math.abs(channel[i]!);
      if (value > peak) peak = value;
    }
  }
  if (peak <= 1e-6) return;
  const gain = 0.944 / peak; // -0.5 dBFS
  if (Math.abs(gain - 1) < 0.01) return;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) channel[i] = channel[i]! * gain;
  }
}

async function encodeMp3(
  channels: Float32Array[],
  sampleRate: number,
  kbps: number,
  onProgress: (value: number) => void,
  cancelled: () => boolean,
): Promise<Blob> {
  const { Mp3Encoder } = await import('@breezystack/lamejs');
  const left = channels[0]!;
  const right = channels[1] ?? left;
  const encoder = new Mp3Encoder(2, sampleRate, kbps);
  const block = 1152;
  const chunks: BlobPart[] = [];
  for (let offset = 0; offset < left.length; offset += block) {
    if (cancelled()) throw new ExportCancelled();
    const l = toInt16(left, offset, Math.min(block, left.length - offset));
    const r = toInt16(right, offset, Math.min(block, right.length - offset));
    const data = encoder.encodeBuffer(l, r);
    if (data.length > 0) chunks.push(new Uint8Array(data));
    if ((offset / block) % 12 === 0) {
      onProgress(Math.min(0.99, offset / left.length));
      await tick();
    }
  }
  const tail = encoder.flush();
  if (tail.length > 0) chunks.push(new Uint8Array(tail));
  onProgress(1);
  return new Blob(chunks, { type: MIME.mp3 });
}

async function encodeOggOpus(
  channels: Float32Array[],
  sampleRate: number,
  kbps: number,
  onProgress: (value: number) => void,
  cancelled: () => boolean,
): Promise<Blob> {
  const Encoder = globalThis.AudioEncoder;
  if (!Encoder) throw new Error('WebCodecs AudioEncoder is unavailable');
  const config: AudioEncoderConfig = {
    codec: 'opus',
    sampleRate: 48000,
    numberOfChannels: 2,
    bitrate: kbps * 1000,
  };
  const support = await Encoder.isConfigSupported(config);
  if (!support.supported) throw new Error('Opus encoding is not supported by this browser');
  // Opus always runs at 48 kHz; cubic resample from the render rate first.
  const converted =
    sampleRate === 48000
      ? { channels, sampleRate }
      : resampleBuffer({ channels, sampleRate }, sampleRate / 48000);
  const left = converted.channels[0]!;
  const right = converted.channels[1] ?? left;
  const totalFrames = left.length;
  const packets: OpusPacket[] = [];
  let encoderError: Error | null = null;
  const encoder = new Encoder({
    output: (chunk) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      const microseconds = chunk.duration ?? 20_000;
      packets.push({ data, samples: Math.max(1, Math.round((microseconds * 48000) / 1_000_000)) });
    },
    error: (error) => {
      encoderError = error instanceof Error ? error : new Error(String(error));
    },
  });
  encoder.configure(config);
  const block = 4800; // 100 ms per AudioData
  for (let start = 0; start < totalFrames; start += block) {
    if (cancelled()) {
      encoder.close();
      throw new ExportCancelled();
    }
    const frames = Math.min(block, totalFrames - start);
    const planar = new Float32Array(frames * 2);
    planar.set(left.subarray(start, start + frames), 0);
    planar.set(right.subarray(start, start + frames), frames);
    const audioData = new AudioData({
      format: 'f32-planar',
      sampleRate: 48000,
      numberOfFrames: frames,
      numberOfChannels: 2,
      timestamp: Math.round((start / 48000) * 1_000_000),
      data: planar,
    });
    encoder.encode(audioData);
    audioData.close();
    if (encoderError) break;
    if ((start / block) % 4 === 0) {
      onProgress(Math.min(0.98, start / totalFrames));
      await tick();
    }
  }
  await encoder.flush();
  encoder.close();
  if (encoderError) throw encoderError;
  if (cancelled()) throw new ExportCancelled();
  onProgress(0.99);
  const stream = muxOggOpus(packets, { sampleRate, channels: 2, vendor: 'DAWpup' });
  return new Blob([new Uint8Array(stream)], { type: MIME.ogg });
}

interface Recorded {
  blob: Blob;
  mime: string;
}

function recordOgg(
  buffer: AudioBuffer,
  onProgress: (value: number) => void,
  registerStop: (stop: () => void) => void,
  cancelled: () => boolean,
): Promise<Recorded> {
  const mime = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/ogg'].find(
    (candidate) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate),
  );
  if (!mime) return Promise.reject(new Error('This browser cannot record Ogg/Opus'));
  const ctx = new AudioContext({ sampleRate: buffer.sampleRate });
  const destination = ctx.createMediaStreamDestination();
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(destination);
  const recorder = new MediaRecorder(destination.stream, { mimeType: mime, audioBitsPerSecond: 160_000 });
  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  };
  const stopped = new Promise<Blob>((resolve) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mime.split(';')[0] }));
  });
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    try {
      source.stop();
    } catch {
      // already stopped
    }
    if (recorder.state !== 'inactive') recorder.stop();
  };
  registerStop(finish);
  const startedAt = performance.now();
  return new Promise<Recorded>((resolve, reject) => {
    const timer = window.setInterval(() => {
      if (cancelled()) {
        finish();
        return;
      }
      onProgress(Math.min(0.99, (performance.now() - startedAt) / 1000 / Math.max(0.01, buffer.duration)));
    }, 100);
    source.onended = () => {
      window.clearInterval(timer);
      finish();
    };
    recorder.onerror = () => {
      window.clearInterval(timer);
      finish();
      reject(new Error('Ogg recording failed'));
    };
    void ctx.resume().then(() => {
      recorder.start(200);
      source.start();
    });
    stopped.then(async (blob) => {
      window.clearInterval(timer);
      await ctx.close();
      resolve({ blob, mime });
    });
  });
}

export interface StemExportResult {
  blob: Blob;
  filename: string;
  stems: number;
}

function safeName(value: string): string {
  return value.trim().replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, '_') || 'track';
}

/**
 * Render one WAV per mixer insert (soloed) plus a full mixdown, then pack them
 * into a ZIP. Stems use the dialog's sample rate and WAV bit depth; normalisation
 * is intentionally skipped so the individual tracks keep their mixed balance.
 */
export async function exportStems(
  engine: AudioEngine,
  project: Project,
  settings: ExportSettings,
  onProgress: (progress: ExportProgress) => void,
  cancelled: () => boolean,
): Promise<StemExportResult> {
  const tracks = project.mixerTracks
    .map((track, index) => ({ track, index }))
    .filter(
      ({ track, index }) =>
        project.channels.some((channel) => channel.mixerTrack === index) || track.fx.length > 0 || track.sends.length > 0,
    );
  const total = tracks.length + 1;
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  const bitDepth = settings.bitDepth === 32 ? 32 : settings.bitDepth === 24 ? 24 : 16;

  const encodeRendered = (buffer: AudioBuffer): Uint8Array => {
    const channels: Float32Array[] = [buffer.getChannelData(0)];
    if (buffer.numberOfChannels > 1) channels.push(buffer.getChannelData(1));
    return new Uint8Array(
      encodeWav(channels, { sampleRate: buffer.sampleRate, bitDepth, dither: true }),
    );
  };

  onProgress({ stage: 'render', value: 0, message: 'Rendering mixdown…' });
  const mixdown = await engine.renderOffline(project, settings.sampleRate);
  if (cancelled()) throw new ExportCancelled();
  entries.push({ name: '00-Mixdown.wav', data: encodeRendered(mixdown) });

  for (let i = 0; i < tracks.length; i += 1) {
    if (cancelled()) throw new ExportCancelled();
    const { track, index } = tracks[i]!;
    onProgress({
      stage: 'render',
      value: (i + 1) / total,
      message: `Rendering stem ${i + 1}/${tracks.length} - ${track.name}…`,
    });
    const solo = structuredClone(project) as Project;
    solo.mixerTracks.forEach((candidate, candidateIndex) => {
      candidate.mute = candidateIndex !== index;
    });
    const rendered = await engine.renderOffline(solo, settings.sampleRate);
    if (cancelled()) throw new ExportCancelled();
    entries.push({
      name: `${String(index + 1).padStart(2, '0')}-${safeName(track.name)}.wav`,
      data: encodeRendered(rendered),
    });
    await tick();
  }

  onProgress({ stage: 'encode', value: 0.95, message: 'Packing stems…' });
  const zip = createZip(entries);
  onProgress({ stage: 'encode', value: 1, message: `${entries.length} stems ready` });
  const base = settings.filename.trim().replace(/[\\/:*?"<>|]+/g, '-') || 'dawpup-export';
  return { blob: new Blob([new Uint8Array(zip)], { type: 'application/zip' }), filename: `${base}-stems.zip`, stems: entries.length };
}

/**
 * Render the arrangement and encode it. Progress is reported per stage; the
 * offline render itself has no progress events (Web Audio renders in one call),
 * so it reports an indeterminate value until the buffer exists.
 */
export function exportSong(
  engine: AudioEngine,
  project: Project,
  settings: ExportSettings,
  onProgress: (progress: ExportProgress) => void,
): ExportTask {
  let cancelled = false;
  let stopRecording: (() => void) | null = null;
  const isCancelled = (): boolean => cancelled;

  const promise = (async (): Promise<ExportResult> => {
    onProgress({ stage: 'render', value: null, message: 'Rendering arrangement…' });
    const rendered = await engine.renderOffline(project, settings.sampleRate);
    if (cancelled) throw new ExportCancelled();
    const channels: Float32Array[] = [rendered.getChannelData(0)];
    if (rendered.numberOfChannels > 1) channels.push(rendered.getChannelData(1));
    if (settings.normalize) normalizePeak(channels);
    onProgress({ stage: 'encode', value: 0, message: `Encoding ${settings.format.toUpperCase()}…` });

    let blob: Blob;
    let mime = MIME[settings.format];
    if (settings.format === 'wav') {
      const data = encodeWav(channels, {
        sampleRate: rendered.sampleRate,
        bitDepth: settings.bitDepth,
        float: settings.bitDepth === 32,
      });
      blob = new Blob([data], { type: mime });
      onProgress({ stage: 'encode', value: 1, message: 'WAV ready' });
    } else if (settings.format === 'flac') {
      await tick();
      const depth = settings.bitDepth === 32 ? 24 : settings.bitDepth;
      const data = encodeFlac(channels, rendered.sampleRate, depth);
      blob = new Blob([new Uint8Array(data)], { type: mime });
      onProgress({ stage: 'encode', value: 1, message: `FLAC ${depth}-bit ready` });
    } else if (settings.format === 'mp3') {
      blob = await encodeMp3(channels, rendered.sampleRate, settings.mp3Kbps, (value) => {
        onProgress({ stage: 'encode', value, message: `Encoding MP3 (${settings.mp3Kbps} kbps)…` });
      }, isCancelled);
    } else {
      try {
        blob = await encodeOggOpus(
          channels,
          rendered.sampleRate,
          settings.mp3Kbps,
          (value) => onProgress({ stage: 'encode', value, message: `Encoding Ogg/Opus (${settings.mp3Kbps} kbps)…` }),
          isCancelled,
        );
        mime = MIME.ogg;
      } catch (error) {
        if (error instanceof ExportCancelled) throw error;
        // Older browsers without an Opus AudioEncoder fall back to MediaRecorder
        // (usually WebM/Opus; the filename follows the real container).
        const recorded = await recordOgg(
          rendered,
          (value) => onProgress({ stage: 'record', value, message: 'Recording Opus in real time (fallback)…' }),
          (stop) => {
            stopRecording = stop;
          },
          isCancelled,
        );
        blob = recorded.blob;
        mime = recorded.mime;
        if (mime.includes('webm')) {
          try {
            const webm = new Uint8Array(await recorded.blob.arrayBuffer());
            const ogg = remuxWebmOpusToOgg(webm);
            blob = new Blob([new Uint8Array(ogg)], { type: MIME.ogg });
            mime = MIME.ogg;
            onProgress({ stage: 'encode', value: 1, message: 'Remuxed WebM/Opus into Ogg' });
          } catch {
            // Keep the WebM if the demuxer cannot find a usable Opus track.
          }
        }
        if (cancelled) throw new ExportCancelled();
      }
    }
    if (cancelled) throw new ExportCancelled();
    const base = settings.filename.trim().replace(/[\\/:*?"<>|]+/g, '-') || 'dawpup-export';
    const extension = mime.includes('webm') ? 'webm' : EXTENSION[settings.format];
    return { blob, filename: `${base}.${extension}`, mime };
  })();

  return {
    promise,
    cancel: () => {
      cancelled = true;
      stopRecording?.();
    },
  };
}
