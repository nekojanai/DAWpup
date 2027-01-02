import type { AppCtx } from '../app/actions';
import { chordLabel, noteNames } from '../core/chords';
import { el } from './dom';
import { C, onThemeChange, rgba } from './theme';

/**
 * Compact monitor strip under the transport: what is sounding (chord + note
 * names), a live master scope, a scrolling spectrogram and app system usage.
 * It deliberately reads the store's sounding sets instead of scanning notes, so
 * the per-frame cost stays a couple of canvas blits.
 */
export class Hud {
  readonly root: HTMLElement;
  private readonly app: AppCtx;
  private readonly scopeCanvas: HTMLCanvasElement;
  private readonly scopeCtx: CanvasRenderingContext2D;
  private readonly waveCanvas: HTMLCanvasElement;
  private readonly waveCtx: CanvasRenderingContext2D;
  private readonly waveBars = new Float32Array(32);
  private readonly specCanvas: HTMLCanvasElement;
  private readonly specCtx: CanvasRenderingContext2D;
  private readonly chordEl: HTMLElement;
  private readonly keysEl: HTMLElement;
  private readonly sysEl: HTMLElement;
  private readonly loadEl: HTMLElement;
  private timeData: Float32Array<ArrayBuffer> | null = null;
  private freqData: Uint8Array<ArrayBuffer> | null = null;
  private lastSpec = 0;
  private lastScope = 0;
  private lastIdleScope = 0;
  private lastText = 0;
  private lastChord = '';
  private lastKeys = '';
  private frames = 0;
  private fpsStart = 0;
  private fps = 0;
  private lastFrame = 0;
  private frameMs = 0;

  constructor(app: AppCtx) {
    this.app = app;
    this.root = el('div', { className: 'tb-row tb-hud' });
    const notes = el('div', { className: 'hud-notes' }, [
      el('span', { className: 'hud-label', text: 'PLAYING' }),
      el('span', { className: 'hud-chord', text: '-' }),
      el('span', { className: 'hud-keys', text: '' }),
    ]);
    this.chordEl = notes.querySelector('.hud-chord') as HTMLElement;
    this.keysEl = notes.querySelector('.hud-keys') as HTMLElement;

    const scopeWrap = el('div', { className: 'hud-widget', title: 'Master scope' });
    this.scopeCanvas = el('canvas', { className: 'hud-scope' }) as HTMLCanvasElement;
    this.scopeCanvas.width = 132;
    this.scopeCanvas.height = 30;
    this.scopeCtx = this.scopeCanvas.getContext('2d')!;
    scopeWrap.append(el('span', { className: 'hud-chip', text: 'SCOPE' }), this.scopeCanvas);

    const waveWrap = el('div', { className: 'hud-widget', title: 'Master waveform bars (Feishin-style)' });
    this.waveCanvas = el('canvas', { className: 'hud-scope' }) as HTMLCanvasElement;
    this.waveCanvas.width = 132;
    this.waveCanvas.height = 30;
    this.waveCtx = this.waveCanvas.getContext('2d')!;
    waveWrap.append(el('span', { className: 'hud-chip', text: 'WAVE' }), this.waveCanvas);

    const specWrap = el('div', { className: 'hud-widget', title: 'Master spectrogram' });
    this.specCanvas = el('canvas', { className: 'hud-spec' }) as HTMLCanvasElement;
    this.specCanvas.width = 132;
    this.specCanvas.height = 30;
    this.specCtx = this.specCanvas.getContext('2d')!;
    specWrap.append(el('span', { className: 'hud-chip', text: 'SPEC' }), this.specCanvas);

    this.loadEl = el('span', { className: 'hud-load', text: '-' });
    this.sysEl = el('span', { className: 'hud-sys', text: '- fps' });
    this.root.append(notes, scopeWrap, waveWrap, specWrap, el('span', { className: 'hud-spacer' }), this.loadEl, this.sysEl);
    this.fpsStart = performance.now();
    this.drawScope();
    this.drawWaveBars();
    this.drawSpectrogramColumn(new Uint8Array(0));
    onThemeChange(() => this.redraw());
  }

  /** Repaint all canvases from scratch with the current palette. */
  redraw(): void {
    this.drawScope();
    this.drawWaveBars();
    this.specCtx.clearRect(0, 0, this.specCanvas.width, this.specCanvas.height);
    this.lastIdleScope = 0;
  }

  frame(now: number): void {
    if (!this.root.isConnected) return;
    this.frames += 1;
    if (this.lastFrame > 0) this.frameMs = this.frameMs * 0.9 + (now - this.lastFrame) * 0.1;
    this.lastFrame = now;
    if (now - this.fpsStart >= 500) {
      this.fps = (this.frames * 1000) / (now - this.fpsStart);
      this.frames = 0;
      this.fpsStart = now;
    }

    const analyser = this.app.engine.masterAnalyser;
    if (analyser) {
      if (!this.timeData || this.timeData.length !== analyser.fftSize) this.timeData = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(this.timeData);
      let silent = true;
      for (let i = 0; i < this.timeData.length; i += 8) {
        if (Math.abs(this.timeData[i]!) > 1e-5) {
          silent = false;
          break;
        }
      }
      if (!silent || this.app.engine.isPlaying || now - this.lastIdleScope > 250) {
        if (silent) this.lastIdleScope = now;
        // Throttle the scope canvas to ~30 fps: every canvas upload is a
        // compositor layer update, and 60 fps scope redraws stalled software-
        // composited browsers (see Chrome trace: 54 layers updated per frame).
        if (now - this.lastScope >= 33) {
          this.lastScope = now;
          this.drawScope();
          this.drawWaveBars();
        }
      }
      if ((!silent || this.app.engine.isPlaying) && now - this.lastSpec > 55) {
        this.lastSpec = now;
        if (!this.freqData || this.freqData.length !== analyser.frequencyBinCount) {
          this.freqData = new Uint8Array(analyser.frequencyBinCount);
        }
        analyser.getByteFrequencyData(this.freqData);
        this.drawSpectrogramColumn(this.freqData);
      }
    } else if (now - this.lastIdleScope > 200) {
      // No audio context yet: still repaint the idle scope periodically so a
      // theme switch is reflected without waiting for the first note.
      this.lastIdleScope = now;
      this.drawScope();
      this.drawWaveBars();
    }

    if (now - this.lastText > 220) {
      this.lastText = now;
      this.updateText();
    }
  }

  private updateText(): void {
    const store = this.app.store;
    const keys = [...store.soundingKeys].sort((a, b) => a - b);
    const chord = chordLabel(keys) || '-';
    const names = noteNames(keys).join(' ') || 'nothing';
    if (chord !== this.lastChord) {
      this.lastChord = chord;
      this.chordEl.textContent = chord;
      this.chordEl.classList.toggle('is-active', keys.length > 0);
    }
    if (names !== this.lastKeys) {
      this.lastKeys = names;
      this.keysEl.textContent = names;
    }
    const engine = this.app.engine;
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    const heapMb = heap ? heap.usedJSHeapSize / 1048576 : null;
    const sampleRate = engine.ready ? `${Math.round(engine.sampleRate / 1000)}k` : 'off';
    const state = engine.ctx?.state ?? 'off';
    const fxCount = engine.graph?.activeFxCount ?? 0;
    this.sysEl.textContent = `${this.fps.toFixed(0)} fps · ${this.frameMs.toFixed(1)} ms · ${heapMb === null ? '-' : `${heapMb.toFixed(0)} MB`} · ${fxCount} FX`;
    this.loadEl.textContent = `audio ${state} · ${sampleRate}`;
    this.loadEl.classList.toggle('is-warn', state !== 'running' && state !== 'off');
  }

  private drawScope(): void {
    const ctx = this.scopeCtx;
    const width = this.scopeCanvas.width;
    const height = this.scopeCanvas.height;
    ctx.fillStyle = C.scopeBg;
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = rgba(C.accent, 0.1);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height / 2 + 0.5);
    ctx.lineTo(width, height / 2 + 0.5);
    ctx.stroke();
    const data = this.timeData;
    if (!data || data.length === 0) {
      ctx.strokeStyle = rgba(C.accent, 0.35);
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      ctx.stroke();
      return;
    }
    ctx.strokeStyle = C.accent;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const step = data.length / width;
    for (let x = 0; x < width; x += 1) {
      const sample = data[Math.floor(x * step)] ?? 0;
      const y = height / 2 - sample * (height / 2 - 2);
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  /** Feishin-style mirrored vertical-bar waveform visualizer with smooth peak falloff. */
  private drawWaveBars(): void {
    const ctx = this.waveCtx;
    const width = this.waveCanvas.width;
    const height = this.waveCanvas.height;
    const mid = height / 2;
    ctx.fillStyle = C.scopeBg;
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = rgba(C.accent, 0.12);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid + 0.5);
    ctx.lineTo(width, mid + 0.5);
    ctx.stroke();

    const data = this.timeData;
    const count = this.waveBars.length;
    const step = data && data.length > 0 ? Math.max(1, Math.floor(data.length / count)) : 0;
    const barGap = 1.5;
    const barW = (width - barGap * (count + 1)) / count;
    const maxHalf = mid - 2;

    for (let i = 0; i < count; i += 1) {
      let peak = 0;
      if (data && step > 0) {
        const start = i * step;
        const end = Math.min(data.length, start + step);
        for (let j = start; j < end; j += 2) {
          const a = Math.abs(data[j]!);
          if (a > peak) peak = a;
        }
      }
      const prev = this.waveBars[i]!;
      const level = peak > prev ? peak : prev * 0.82;
      this.waveBars[i] = level < 0.004 ? 0 : level;
      const halfH = Math.max(1, Math.min(maxHalf, Math.pow(this.waveBars[i]!, 0.75) * maxHalf));
      const x = barGap + i * (barW + barGap);
      ctx.fillStyle = this.waveBars[i]! > 0.02 ? rgba(C.accent, 0.35 + Math.min(0.65, this.waveBars[i]! * 0.9)) : rgba(C.accent, 0.2);
      ctx.fillRect(x, mid - halfH, Math.max(1, barW), halfH * 2);
    }
  }

  private drawSpectrogramColumn(bins: Uint8Array): void {
    const ctx = this.specCtx;
    const width = this.specCanvas.width;
    const height = this.specCanvas.height;
    // Scroll history left by one pixel, then paint the newest column.
    ctx.drawImage(this.specCanvas, -1, 0);
    for (let y = 0; y < height; y += 1) {
      const normalized = 1 - y / height;
      const bin = Math.min(bins.length - 1, Math.floor(Math.pow(normalized, 1.6) * bins.length));
      const magnitude = bins.length > 0 ? (bins[Math.max(0, bin)] ?? 0) / 255 : 0;
      const alpha = 0.08 + magnitude * 0.9;
      ctx.fillStyle = `rgba(${Math.round(40 + magnitude * 84)}, ${Math.round(120 + magnitude * 135)}, ${Math.round(60 + magnitude * 19)}, ${alpha.toFixed(3)})`;
      ctx.fillRect(width - 1, y, 1, 1);
    }
  }
}
