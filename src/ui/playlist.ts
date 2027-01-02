import { TICKS_PER_BAR, TICKS_PER_BEAT, TICKS_PER_STEP, PLAYLIST_TRACK_COUNT, PPQ, CHANNEL_COLORS } from '../core/constants';
import type { SnapValue } from '../core/notes';
import { SNAP_OPTIONS } from '../core/constants';
import { patternLengthTicks, snapTick } from '../core/notes';
import {
  copyAudioClips,
  copyAutomationClips,
  copyClips,
  pasteAudioClips,
  pasteAutomationClips,
  pasteClips,
} from '../core/clipboard';
import { duplicateClips, makeClipUnique, sliceClipAt } from '../core/clips';
import {
  addPoint,
  automationTargetLabel,
  currentValue,
  freePlaylistTrack,
  normalizeValue,
  removePoint,
  sortPoints,
  type AutomationClip,
} from '../core/automation';
import { automationMenu as buildAutomationMenu } from './automationmenu';
import type { AudioClip, Channel, Clip, Pattern, TrackMode } from '../core/types';
import { BUILTIN_SAMPLES, createPattern } from '../core/project';
import { loopEndTicks } from '../audio/sequencer';
import { renderDrumSample, type BuiltinSampleId } from '../audio/drums';
import { clamp } from '../core/util';
import type { AppCtx } from '../app/actions';
import { Panel, label, roundRect, truncate } from './canvas';
import { el } from './dom';
import { iconButton } from './icons';
import { installPinch } from './gestures';
import { openMenu, type MenuItem } from './menu';
import { bufferSpectrogram, drawSpectrogram, sampleSpectrogram } from './spectrogram';
import { C, mix, rgba } from './theme';
import { promptText } from './dialog';

const LAY = {
  headW: 142,
  rulerH: 22,
  trackH: 52,
};

/** Peak envelopes per built-in sample, rendered once and shared by all clips. */
const waveformCache = new Map<string, Float32Array>();
const waveformBufferCache = new WeakMap<AudioBuffer, Float32Array>();

type DragKind =
  | 'move'
  | 'resize-left'
  | 'resize-right'
  | 'marquee'
  | 'pan'
  | 'loop'
  | 'auto-move'
  | 'auto-resize-left'
  | 'auto-resize-right'
  | 'auto-point'
  | 'audio-move'
  | 'audio-resize-left'
  | 'audio-resize-right'
  | 'audio-fade-in'
  | 'audio-fade-out'
  | 'hscroll'
  | null;

interface AutomationDragOrigin {
  start: number;
  length: number;
  track: number;
  points: Array<{ tick: number; value: number }>;
}

interface AudioClipOrigin {
  start: number;
  length: number;
  track: number;
}

interface DragState {
  kind: DragKind;
  startX: number;
  startY: number;
  originals: Map<number, { start: number; length: number; track: number; offset: number }>;
  anchorId: number | null;
  marquee: { x1: number; y1: number; x2: number; y2: number } | null;
  panStart: { scrollX: number; scrollY: number };
  automationId?: number;
  pointIndex?: number;
  automationOrigin?: AutomationDragOrigin;
  audioId?: number;
  audioOrigin?: AudioClipOrigin;
}

export class PlaylistPanel extends Panel {
  private readonly app: AppCtx;
  private pxPerTick = 0.3;
  private scrollX = 0;
  private scrollY = 0;
  private trackH = 52;
  private selectedTrack = 0;
  private drag: DragState | null = null;
  private hoverClipId: number | null = null;
  private hoverEdge: 'left' | 'right' | null = null;
  /** FL-style: the last clicked/resized clip sets the length/offset for the next placed clip. */
  private lastClipLength: number | null = null;
  private lastClipOffset: number | null = null;
  private snap: SnapValue = '1/16';
  private snapSelect: HTMLSelectElement;
  private zoomInitialised = false;
  private viewSaveTimer: number | null = null;
  private lastSelectionSignature = '';

  private loadView(): void {
    try {
      const raw = localStorage.getItem('dawpup.playlist.view.v1');
      if (!raw) return;
      const view = JSON.parse(raw) as { project?: string; pxPerTick?: number; scrollX?: number; scrollY?: number };
      if (view.project !== this.app.store.project.name) return;
      if (typeof view.pxPerTick === 'number' && Number.isFinite(view.pxPerTick)) {
        this.pxPerTick = clamp(view.pxPerTick, 0.02, 3);
      }
      if (typeof view.scrollX === 'number' && Number.isFinite(view.scrollX)) this.scrollX = Math.max(0, view.scrollX);
      if (typeof view.scrollY === 'number' && Number.isFinite(view.scrollY)) this.scrollY = Math.max(0, view.scrollY);
      this.zoomInitialised = true;
    } catch {
      // View persistence is best-effort.
    }
  }

  private scheduleViewSave(): void {
    if (this.viewSaveTimer !== null) window.clearTimeout(this.viewSaveTimer);
    this.viewSaveTimer = window.setTimeout(() => {
      this.viewSaveTimer = null;
      try {
        localStorage.setItem(
          'dawpup.playlist.view.v1',
          JSON.stringify({
            project: this.app.store.project.name,
            pxPerTick: this.pxPerTick,
            scrollX: this.scrollX,
            scrollY: this.scrollY,
          }),
        );
      } catch {
        // View persistence is best-effort.
      }
    }, 300);
  }

  constructor(app: AppCtx) {
    const snapSelect = el('select', { className: 'pr-select', title: 'Snap' });
    for (const option of SNAP_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = option.label;
      opt.textContent = option.label;
      opt.title = option.ticks === 0 ? 'No snapping' : `Snap to ${option.label} note grid`;
      snapSelect.append(opt);
    }
    snapSelect.value = app.store.settings.playlistSnap;
    const zoomOut = iconButton('minus', { className: 'tiny', title: 'Zoom out' });
    const zoomIn = iconButton('plus', { className: 'tiny', title: 'Zoom in' });
    const fitBtn = iconButton('fit', { className: 'tiny', title: 'Zoom to arrangement' });
    const followBtn = iconButton('follow', { className: 'tiny', title: 'Follow playhead while playing' });
    followBtn.addEventListener('click', () => {
      app.store.updateSettings({ playlistFollow: !app.store.settings.playlistFollow });
    });
    const autoBtn = el('button', {
      className: 'btn tiny-btn',
      text: '+ Auto',
      title: 'Create an automation clip (master, mixer track or channel parameter)',
      type: 'button',
    });
    const audioBtn = el('button', {
      className: 'btn tiny-btn',
      text: '+ Audio',
      title: 'Place a sample on the playlist as an audio clip',
      type: 'button',
    });
    const addClipBtn = el('button', {
      className: 'btn tiny-btn',
      text: '+ Clip',
      title: 'Place the selected pattern on the selected track at the playhead',
      type: 'button',
    });
    super({
      title: 'Playlist',
      className: 'playlist-panel',
      actions: [audioBtn, autoBtn, addClipBtn, snapSelect, zoomOut, zoomIn, fitBtn, followBtn],
    });
    this.app = app;
    this.snap = app.store.settings.playlistSnap;
    this.snapSelect = snapSelect;
    this.trackH = app.store.settings.playlistTrackHeight;
    this.loadView();
    installPinch(this.overlayCanvas, {
      zoom: (factor) => this.zoomBy(factor),
      pan: (dx, dy) => {
        this.scrollX = Math.max(0, this.scrollX - dx / Math.max(0.02, this.pxPerTick));
        this.scrollY = Math.max(0, this.scrollY + dy);
        this.markDirty();
      },
    });
    snapSelect.addEventListener('change', () => {
      this.snap = snapSelect.value as SnapValue;
      app.store.updateSettings({ playlistSnap: this.snap });
      app.store.emit('transport');
    });
    addClipBtn.addEventListener('click', () => this.addClipAtPlayhead());
    autoBtn.addEventListener('click', (event) => openMenu(this.automationMenu(), event.clientX, event.clientY));
    audioBtn.addEventListener('click', (event) => openMenu(this.audioMenu(), event.clientX, event.clientY));
    zoomOut.addEventListener('click', () => this.zoomBy(1 / 1.25));
    zoomIn.addEventListener('click', () => this.zoomBy(1.25));
    fitBtn.addEventListener('click', () => {
      this.zoomInitialised = false;
      this.markDirty();
    });
    app.store.on((topic) => {
      // Hover hints fire a 'status' event on every pointer move; repainting all
      // clips for that made large arrangements crawl.
      if (topic === 'status') return;
      if (topic === 'selection') {
        // Note/channel selections share the 'selection' topic but do not change
        // what the playlist draws; skip the full clip repaint when the clip /
        // audio / automation selection is unchanged.
        const selection = `${[...app.store.selectedClipIds].join(',')}|${[...app.store.selectedAudioIds].join(',')}|${[...app.store.selectedAutomationIds].join(',')}`;
        if (selection === this.lastSelectionSignature) {
          this.markOverlay();
          return;
        }
        this.lastSelectionSignature = selection;
      }
      // The playlist snap persists on its own (independent from the piano roll).
      const savedSnap = app.store.settings.playlistSnap;
      if (savedSnap !== this.snap) {
        this.snap = savedSnap;
        this.snapSelect.value = savedSnap;
      }
      followBtn.classList.toggle('is-on', app.store.settings.playlistFollow);
      if (this.trackH !== app.store.settings.playlistTrackHeight) {
        this.trackH = app.store.settings.playlistTrackHeight;
      }
      if (topic === 'transport') this.markOverlay();
      else this.markDirty();
    });
  }

  /** Keep the playhead in view when Follow is on (called every animation frame). */
  override frame(): void {
    if (this.app.store.settings.playlistFollow && this.app.engine.isPlaying && this.app.engine.playMode === 'song') {
      const width = this.width || 800;
      const viewTicks = Math.max(1, (width - LAY.headW) / this.pxPerTick);
      const tick = this.app.engine.positionTicks();
      if (tick < this.scrollX || tick > this.scrollX + viewTicks * 0.9) {
        this.scrollX = Math.max(0, tick - viewTicks * 0.1);
        this.markDirty();
      }
    }
    super.frame();
  }

  private addClipAtPlayhead(): void {
    const store = this.app.store;
    const pattern = store.pattern;
    const start = Math.max(0, this.applySnap(store.transport.position, false));
    let created = 0;
    store.edit((project) => {
      created = project.nextId;
      project.nextId += 1;
      project.clips.push({
        id: created,
        patternId: pattern.id,
        track: this.selectedTrack,
        start,
        length: this.lastClipLength ?? patternLengthTicks(pattern),
        offset: this.lastClipOffset ?? 0,
      });
    });
    store.selectedClipIds = new Set([created]);
    store.emit('selection');
    this.markDirty();
  }

  private audioMenu(): MenuItem[] {
    return BUILTIN_SAMPLES.map((sample) => ({
      label: sample.label,
      action: () => this.createAudioClip(sample.id),
    }));
  }

  private createAudioClip(sampleId: string, atTick?: number, track?: number): void {
    const store = this.app.store;
    const project = store.project;
    const start = Math.max(0, atTick ?? this.applySnap(store.transport.position, false));
    const seconds = this.sampleSeconds(sampleId);
    const rawTicks = seconds * (project.bpm / 60) * PPQ;
    const length = Math.max(TICKS_PER_STEP, Math.round(rawTicks / TICKS_PER_STEP) * TICKS_PER_STEP);
    let created = 0;
    store.edit((p) => {
      created = p.nextId;
      p.nextId += 1;
      p.audioClips.push({
        id: created,
        track: track ?? freePlaylistTrack(p, start, length),
        start,
        length,
        sampleId,
        offset: 0,
        gain: 1,
        reversed: false,
        stretch: 1,
        pitch: 0,
        fadeIn: 0,
        fadeOut: 0,
      });
    });
    store.selectedAudioIds = new Set([created]);
    store.selectedClipIds.clear();
    store.selectedAutomationIds.clear();
    store.emit('selection');
    this.app.toast(`Audio clip · ${this.sampleLabel(sampleId)}`);
  }

  /**
   * Drop a Browser sample onto the timeline: snap the tick to the grid, use the
   * track under the pointer and create an audio clip there.
   */
  dropSample(sampleId: string, clientX: number, clientY: number): boolean {
    const rect = this.contentCanvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < LAY.headW || y < LAY.rulerH || x > rect.width || y > rect.height) return false;
    const tick = Math.max(0, this.applySnap(this.xToTick(x), false));
    const track = this.yToTrack(y);
    if (track < 0 || track >= this.app.store.project.playlist.length) return false;
    this.createAudioClip(sampleId, tick, track);
    return true;
  }

  private sampleSeconds(sampleId: string): number {
    const buffer = this.app.engine.bank.get(sampleId);
    if (buffer) return buffer.duration;
    if (!BUILTIN_SAMPLES.some((sample) => sample.id === sampleId)) return 0.5;
    return renderDrumSample(sampleId as BuiltinSampleId, 4000).length / 4000;
  }

  private sampleLabel(sampleId: string): string {
    return BUILTIN_SAMPLES.find((sample) => sample.id === sampleId)?.label ?? sampleId.replace('user:', '');
  }

  private audioSpectrogram(sampleId: string) {
    const buffer = this.app.engine.bank.get(sampleId);
    if (buffer) return bufferSpectrogram(buffer);
    return sampleSpectrogram(sampleId);
  }

  private waveform(sampleId: string): Float32Array | number[] | null {
    // Prefer the live AudioBuffer (works for user samples too) with a WeakMap
    // peak cache and stride sampling so huge stems never stall the UI.
    const buffer = this.app.engine.bank.get(sampleId);
    if (buffer) {
      const cachedBufferPeaks = waveformBufferCache.get(buffer);
      if (cachedBufferPeaks) return cachedBufferPeaks;
      const data = buffer.getChannelData(0);
      const buckets = 140;
      const peaks = new Float32Array(buckets);
      const bucketSize = Math.max(1, data.length / buckets);
      const stride = Math.max(1, Math.floor(bucketSize / 64));
      for (let bucket = 0; bucket < buckets; bucket += 1) {
        const start = Math.floor(bucket * bucketSize);
        const end = Math.min(data.length, Math.floor((bucket + 1) * bucketSize));
        let peak = 0;
        for (let i = start; i < end; i += stride) {
          const v = Math.abs(data[i]!);
          if (v > peak) peak = v;
        }
        peaks[bucket] = peak;
      }
      waveformBufferCache.set(buffer, peaks);
      return peaks;
    }
    const cached = waveformCache.get(sampleId);
    if (cached) return cached;
    if (!BUILTIN_SAMPLES.some((sample) => sample.id === sampleId)) return null;
    const data = renderDrumSample(sampleId as BuiltinSampleId, 6000);
    const buckets = 140;
    const peaks = new Float32Array(buckets);
    const bucketSize = Math.max(1, Math.floor(data.length / buckets));
    for (let bucket = 0; bucket < buckets; bucket += 1) {
      let peak = 0;
      const start = bucket * bucketSize;
      const end = Math.min(data.length, start + bucketSize);
      for (let i = start; i < end; i += 1) peak = Math.max(peak, Math.abs(data[i]!));
      peaks[bucket] = peak;
    }
    waveformCache.set(sampleId, peaks);
    return peaks;
  }

  private fitAudioClip(clip: AudioClip, lengthTicks?: number): void {
    const buffer = this.app.engine.bank.get(clip.sampleId);
    if (!buffer) {
      this.app.toast('Sample is not loaded');
      return;
    }
    const project = this.app.store.project;
    const length = Math.max(TICKS_PER_STEP, lengthTicks ?? clip.length);
    const clipSeconds = length * (60 / (project.bpm * PPQ));
    const stretch = Math.max(0.25, Math.min(4, buffer.duration / Math.max(0.01, clipSeconds)));
    this.app.store.edit(() => {
      clip.length = length;
      clip.stretch = stretch;
      clip.offset = 0;
    }, lengthTicks ? 'Stretch sample to bars' : 'Fit sample to clip');
    this.markDirty();
    this.app.toast(
      `Stretch ${stretch.toFixed(2)}× · ${buffer.duration.toFixed(2)} s sample in ${clipSeconds.toFixed(2)} s clip`,
    );
  }

  private audioAt(x: number, y: number): AudioClip | null {
    if (x < LAY.headW || y < LAY.rulerH) return null;
    const tick = this.xToTick(x);
    const track = this.yToTrack(y);
    for (const clip of [...this.app.store.project.audioClips].reverse()) {
      if (clip.track !== track) continue;
      if (tick < clip.start || tick > clip.start + clip.length) continue;
      return clip;
    }
    return null;
  }

  private drawAudioClip(ctx: CanvasRenderingContext2D, clip: AudioClip, width: number): void {
    const y = this.trackToY(clip.track) + 4;
    const h = this.trackH - 8;
    const x = this.tickToX(clip.start);
    const w = Math.max(8, clip.length * this.pxPerTick);
    if (x + w < LAY.headW || x > width) return;
    const selected = this.app.store.selectedAudioIds.has(clip.id);
    roundRect(ctx, x, y, w, h, 4);
    ctx.fillStyle = rgba(C.green, 0.2);
    ctx.fill();
    ctx.strokeStyle = selected ? C.text : rgba(C.green, 0.65);
    ctx.lineWidth = selected ? 1.6 : 1;
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.rect(x + 1, y + 1, Math.max(0, w - 2), h - 2);
    ctx.clip();

    const spectrogram = this.app.store.sampleView === 'spectro' ? this.audioSpectrogram(clip.sampleId) : null;
    const mid = y + 10 + (h - 14) / 2;
    if (spectrogram) {
      drawSpectrogram(ctx, spectrogram, x + 4, y + 12, Math.max(1, w - 8), Math.max(1, h - 15));
    }
    const peaks = spectrogram ? null : this.waveform(clip.sampleId);
    if (peaks && peaks.length > 1) {
      ctx.strokeStyle = rgba(C.green, 0.85);
      ctx.lineWidth = 1;
      const gainScale = Math.min(1, clip.gain) * ((h - 16) / 2);
      const spanW = Math.max(0, w - 10);
      const invCount = 1 / (peaks.length - 1);
      ctx.beginPath();
      for (let i = 0; i < peaks.length; i += 1) {
        const px = x + 5 + i * invCount * spanW;
        const amp = peaks[i]! * gainScale;
        ctx.moveTo(px, mid - amp);
        ctx.lineTo(px, mid + amp);
      }
      ctx.stroke();
    } else {
      ctx.strokeStyle = rgba(C.green, 0.5);
      ctx.beginPath();
      ctx.moveTo(x + 5, mid);
      ctx.lineTo(x + w - 5, mid);
      ctx.stroke();
    }

    ctx.font = '600 8.5px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = C.text;
    ctx.fillText(truncate(ctx, this.sampleLabel(clip.sampleId), Math.max(18, w - 10)), x + 5, y + 2);
    if (clip.reversed) {
      ctx.textAlign = 'right';
      ctx.fillStyle = rgba(C.text, 0.7);
      ctx.fillText('REV', x + w - 5, y + 2);
    }

    // Fade-in / fade-out triangles (seconds converted to ticks at the project tempo).
    const ticksPerSecond = (this.app.store.project.bpm / 60) * PPQ;
    const fadeInPx = Math.min(w, (clip.fadeIn ?? 0) * ticksPerSecond * this.pxPerTick);
    const fadeOutPx = Math.min(w, (clip.fadeOut ?? 0) * ticksPerSecond * this.pxPerTick);
    if (fadeInPx > 1) {
      ctx.fillStyle = rgba(C.black, 0.45);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + fadeInPx, y);
      ctx.lineTo(x, y + h);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = rgba(C.text, 0.55);
      ctx.beginPath();
      ctx.moveTo(x + fadeInPx, y);
      ctx.lineTo(x, y + h);
      ctx.stroke();
    }
    if (fadeOutPx > 1) {
      ctx.fillStyle = rgba(C.black, 0.45);
      ctx.beginPath();
      ctx.moveTo(x + w, y);
      ctx.lineTo(x + w - fadeOutPx, y);
      ctx.lineTo(x + w, y + h);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = rgba(C.text, 0.55);
      ctx.beginPath();
      ctx.moveTo(x + w - fadeOutPx, y);
      ctx.lineTo(x + w, y + h);
      ctx.stroke();
    }
    ctx.restore();
  }

  private automationMenu(): MenuItem[] {
    return buildAutomationMenu(this.app);
  }

  private automationAt(x: number, y: number): { clip: AutomationClip; pointIndex: number } | null {
    const project = this.app.store.project;
    const tick = this.xToTick(x);
    const track = this.yToTrack(y);
    for (const clip of [...project.automationClips].reverse()) {
      if (clip.track !== track) continue;
      if (tick < clip.start || tick > clip.start + clip.length) continue;
      for (let i = 0; i < clip.points.length; i += 1) {
        const point = clip.points[i]!;
        const px = this.tickToX(clip.start + point.tick);
        const py = this.automationValueY(clip, point.value);
        if (Math.hypot(px - x, py - y) <= 6) return { clip, pointIndex: i };
      }
      return { clip, pointIndex: -1 };
    }
    return null;
  }

  private automationValueY(clip: AutomationClip, value: number): number {
    const top = this.trackToY(clip.track) + 18;
    const bottom = this.trackToY(clip.track) + this.trackH - 6;
    return bottom - (bottom - top) * clamp(value, 0, 1);
  }

  private automationValueFromY(clip: AutomationClip, y: number): number {
    const top = this.trackToY(clip.track) + 18;
    const bottom = this.trackToY(clip.track) + this.trackH - 6;
    return clamp((bottom - y) / Math.max(1, bottom - top), 0, 1);
  }

  private drawAutomationClip(ctx: CanvasRenderingContext2D, clip: AutomationClip, width: number): void {
    const y = this.trackToY(clip.track) + 4;
    const h = this.trackH - 8;
    const x = this.tickToX(clip.start);
    const w = Math.max(6, clip.length * this.pxPerTick);
    if (x + w < LAY.headW - 2 || x > width || y + h < LAY.rulerH) return;
    const selected = this.app.store.selectedAutomationIds.has(clip.id);
    roundRect(ctx, x, y, w, h, 4);
    ctx.fillStyle = rgba(C.envelope, 0.1);
    ctx.fill();
    ctx.strokeStyle = selected ? C.text : rgba(C.envelope, 0.55);
    ctx.lineWidth = selected ? 1.6 : 1;
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.rect(x + 1, y + 1, Math.max(0, w - 2), h - 2);
    ctx.clip();

    ctx.font = '600 9px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = C.text;
    ctx.fillText(truncate(ctx, automationTargetLabel(this.app.store.project, clip.target), Math.max(20, w - 12)), x + 6, y + 3);

    // Envelope.
    const points = clip.points.length > 0 ? clip.points : [{ tick: 0, value: 0.5 }];
    ctx.strokeStyle = C.envelope;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    const firstX = x + points[0]!.tick * this.pxPerTick;
    const firstY = this.automationValueY(clip, points[0]!.value);
    ctx.moveTo(firstX, firstY);
    for (let i = 1; i < points.length; i += 1) {
      const previous = points[i - 1]!;
      const point = points[i]!;
      const px = x + point.tick * this.pxPerTick;
      const py = this.automationValueY(clip, point.value);
      const prevY = this.automationValueY(clip, previous.value);
      const mode = previous.curve ?? 'linear';
      if (mode === 'step') {
        ctx.lineTo(px, prevY);
        ctx.lineTo(px, py);
      } else if (mode === 'exp') {
        const steps = 10;
        const prevX = x + previous.tick * this.pxPerTick;
        for (let step = 1; step <= steps; step += 1) {
          const t = step / steps;
          ctx.lineTo(prevX + (px - prevX) * t, this.automationValueY(clip, previous.value + (point.value - previous.value) * t * t));
        }
      } else {
        ctx.lineTo(px, py);
      }
    }
    const last = points[points.length - 1]!;
    if (last.tick < clip.length) ctx.lineTo(x + clip.length * this.pxPerTick, this.automationValueY(clip, last.value));
    ctx.stroke();

    for (const point of points) {
      const px = x + point.tick * this.pxPerTick;
      const py = this.automationValueY(clip, point.value);
      ctx.beginPath();
      ctx.arc(px, py, selected ? 3.2 : 2.4, 0, Math.PI * 2);
      ctx.fillStyle = C.envelopePoint;
      ctx.fill();
      ctx.strokeStyle = C.envelopeEdge;
      ctx.stroke();
    }
    ctx.restore();
  }

  private snapTicks(): number {
    if (this.snap === 'None') return 0;
    return SNAP_OPTIONS.find((o) => o.label === this.snap)?.ticks ?? TICKS_PER_STEP;
  }

  private applySnap(tick: number, bypass: boolean): number {
    return bypass ? Math.round(tick) : snapTick(tick, this.snapTicks());
  }

  private tickToX(tick: number): number {
    return LAY.headW + (tick - this.scrollX) * this.pxPerTick;
  }

  private xToTick(x: number): number {
    return this.scrollX + (x - LAY.headW) / this.pxPerTick;
  }

  private trackToY(track: number): number {
    return LAY.rulerH + track * this.trackH - this.scrollY;
  }

  private yToTrack(y: number): number {
    return Math.floor((y - LAY.rulerH + this.scrollY) / this.trackH);
  }

  private songTicks(): number {
    const project = this.app.store.project;
    let end = 16 * TICKS_PER_BAR;
    for (const clip of project.clips) end = Math.max(end, clip.start + clip.length);
    end = Math.max(end, project.loop.end);
    return end + 4 * TICKS_PER_BAR;
  }

  /**
   * Bottom horizontal scrollbar: thumb mirrors the visible tick window and
   * dragging it scrolls the arrangement horizontally.
   */
  private hScrollbarGeometry(width: number, height: number): {
    x: number;
    y: number;
    w: number;
    h: number;
    thumbX: number;
    thumbW: number;
    maxScrollX: number;
  } {
    const barH = 8;
    const x = LAY.headW + 2;
    const y = height - barH - 3;
    const w = Math.max(10, width - 12 - x);
    const visibleTicks = Math.max(1, (width - LAY.headW) / Math.max(0.001, this.pxPerTick));
    const maxScrollX = Math.max(0, this.songTicks() - visibleTicks);
    const totalTicks = maxScrollX + visibleTicks;
    const thumbW = Math.max(24, Math.min(w, (w * visibleTicks) / totalTicks));
    const travel = Math.max(1, w - thumbW);
    const thumbX = x + (maxScrollX > 0 ? clamp(this.scrollX / maxScrollX, 0, 1) * travel : 0);
    return { x, y, w, h: barH, thumbX, thumbW, maxScrollX };
  }

  private drawHScrollbar(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const geo = this.hScrollbarGeometry(width, height);
    ctx.fillStyle = rgba(C.text, 0.05);
    ctx.fillRect(geo.x, geo.y, geo.w, geo.h);
    ctx.fillStyle = rgba(C.text, 0.06);
    ctx.fillRect(geo.x, geo.y, geo.w, 1);
    ctx.fillStyle = rgba(C.accent, 0.45);
    roundRect(ctx, geo.thumbX, geo.y + 1, geo.thumbW, geo.h - 2, 3);
    ctx.fill();
    ctx.fillStyle = rgba(C.accent, 0.85);
    ctx.fillRect(geo.thumbX + 2, geo.y + 1, 2, geo.h - 2);
    ctx.fillRect(geo.thumbX + geo.thumbW - 4, geo.y + 1, 2, geo.h - 2);
  }

  /** Test hook: current horizontal zoom. */
  zoomDebug(): number {
    return this.pxPerTick;
  }

  private zoomBy(factor: number, anchorX?: number): void {
    // Zoom around the pointer when it is over the timeline, else the view centre.
    const viewX = anchorX !== undefined && anchorX > LAY.headW ? anchorX : LAY.headW + (this.width - LAY.headW) / 2;
    const anchorTick = this.xToTick(viewX);
    this.pxPerTick = clamp(this.pxPerTick * factor, 0.02, 3);
    this.scrollX = Math.max(0, anchorTick - (viewX - LAY.headW) / this.pxPerTick);
    this.scheduleViewSave();
    this.markDirty();
  }

  protected override drawContent(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const store = this.app.store;
    const project = store.project;

    if (!this.zoomInitialised && width > 200) {
      this.pxPerTick = clamp((width - LAY.headW - 24) / (16 * TICKS_PER_BAR), 0.02, 3);
      this.zoomInitialised = true;
    }

    ctx.fillStyle = C.bg1;
    ctx.fillRect(0, 0, width, height);

    const maxScrollX = Math.max(0, this.songTicks() - (width - LAY.headW) / this.pxPerTick);
    this.scrollX = clamp(this.scrollX, 0, maxScrollX);
    const maxScrollY = Math.max(0, PLAYLIST_TRACK_COUNT * this.trackH - (height - LAY.rulerH));
    this.scrollY = clamp(this.scrollY, 0, maxScrollY);

    // ---- track lanes ----------------------------------------------------
    for (let track = 0; track < PLAYLIST_TRACK_COUNT; track += 1) {
      const y = this.trackToY(track);
      if (y + this.trackH < LAY.rulerH || y > height) continue;
      const info = project.playlist[track];
      const selected = this.selectedTrack === track;
      ctx.fillStyle = track % 2 === 0 ? C.zebra : C.bg1;
      ctx.fillRect(LAY.headW, y, width - LAY.headW, this.trackH);
      if (selected) {
        ctx.fillStyle = rgba(C.accent, 0.045);
        ctx.fillRect(LAY.headW, y, width - LAY.headW, this.trackH);
      }
      if (info?.mute) {
        ctx.fillStyle = 'rgba(0,0,0,0.25)';
        ctx.fillRect(LAY.headW, y, width - LAY.headW, this.trackH);
      }
      ctx.fillStyle = rgba(C.text, 0.08);
      ctx.fillRect(LAY.headW, y + this.trackH - 1, width - LAY.headW, 1);
    }

    // ---- grid -----------------------------------------------------------
    const firstBar = Math.max(0, Math.floor(this.scrollX / TICKS_PER_BAR));
    const lastTick = this.xToTick(width);
    for (let bar = firstBar; bar * TICKS_PER_BAR <= lastTick; bar += 1) {
      const tick = bar * TICKS_PER_BAR;
      const x = this.tickToX(tick);
      if (x < LAY.headW - 1) continue;
      ctx.fillStyle = rgba(C.text, 0.18);
      ctx.fillRect(Math.round(x), LAY.rulerH, 1, height - LAY.rulerH);
      if (this.pxPerTick * TICKS_PER_BEAT >= 14) {
        for (let beat = 1; beat < 4; beat += 1) {
          const bx = this.tickToX(tick + beat * TICKS_PER_BEAT);
          ctx.fillStyle = rgba(C.text, 0.06);
          ctx.fillRect(Math.round(bx), LAY.rulerH, 1, height - LAY.rulerH);
        }
      }
    }

    // ---- loop region ----------------------------------------------------
    if (project.loop.enabled && loopEndTicks(project) > project.loop.start) {
      const x1 = this.tickToX(project.loop.start);
      const x2 = this.tickToX(loopEndTicks(project));
      ctx.fillStyle = rgba(C.accent2, 0.1);
      ctx.fillRect(x1, LAY.rulerH, x2 - x1, height - LAY.rulerH);
      ctx.fillStyle = rgba(C.accent2, 0.55);
      ctx.fillRect(x1, LAY.rulerH, 1, height - LAY.rulerH);
      ctx.fillRect(x2 - 1, LAY.rulerH, 1, height - LAY.rulerH);
    }

    // ---- clips ----------------------------------------------------------
    const patternsById = new Map<number, Pattern>();
    const patternIndexById = new Map<number, number>();
    project.patterns.forEach((pattern, index) => {
      patternsById.set(pattern.id, pattern);
      patternIndexById.set(pattern.id, index + 1);
    });
    const channelsById = new Map<number, Channel>();
    for (const channel of project.channels) channelsById.set(channel.id, channel);
    // Many clips share a pattern: build each pattern's note preview once per
    // redraw instead of rebuilding it for every clip (big arrangements have
    // hundreds of clips and thousands of notes).
    type PreviewNote = { tick: number; length: number; key: number; color: string };
    const previewCache = new Map<number, { notes: PreviewNote[]; minKey: number; maxKey: number }>();
    const previewFor = (pattern: Pattern): { notes: PreviewNote[]; minKey: number; maxKey: number } => {
      const cached = previewCache.get(pattern.id);
      if (cached) return cached;
      const notes: PreviewNote[] = [];
      let minKey = 127;
      let maxKey = 0;
      for (const [channelKey, lane] of Object.entries(pattern.lanes)) {
        const laneChannel = channelsById.get(Number(channelKey));
        const laneColor = laneChannel?.color ?? C.text;
        for (const note of lane.notes) {
          if (note.mute) continue;
          notes.push({ tick: note.start, length: note.length, key: note.key, color: laneColor });
          if (note.key < minKey) minKey = note.key;
          if (note.key > maxKey) maxKey = note.key;
        }
      }
      const entry = { notes, minKey, maxKey };
      previewCache.set(pattern.id, entry);
      return entry;
    };
    for (const clip of project.clips) {
      const pattern = patternsById.get(clip.patternId);
      if (!pattern) continue;
      const y = this.trackToY(clip.track) + 4;
      if (y + this.trackH - 8 < LAY.rulerH || y > height) continue;
      const x = this.tickToX(clip.start);
      const w = Math.max(6, clip.length * this.pxPerTick);
      if (x + w < LAY.headW - 2 || x > width) continue;
      const selected = store.selectedClipIds.has(clip.id);
      const hovered = this.hoverClipId === clip.id;
      const trackInfo = project.playlist[clip.track];
      const alpha = trackInfo?.mute ? 0.4 : 1;

      const grad = ctx.createLinearGradient(0, y, 0, y + this.trackH - 8);
      grad.addColorStop(0, rgba(mix(pattern.color, C.white, 0.12), 0.9 * alpha));
      grad.addColorStop(1, rgba(mix(pattern.color, C.black, 0.35), 0.75 * alpha));
      roundRect(ctx, x, y, w, this.trackH - 8, 4);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.strokeStyle = selected ? C.white : hovered ? rgba(C.white, 0.5) : rgba(C.black, 0.55);
      ctx.lineWidth = selected ? 1.6 : 1;
      ctx.stroke();

      // Pattern notes are drawn once: a clip stretched longer than the pattern
      // just has empty space after the notes it actually has (no tiling).
      const clipAnchor = clip.start - (clip.offset ?? 0);

      // other-DAW-style note preview: a mini note map of the pattern's notes.
      if (w > 14) {
        const preview = previewFor(pattern);
        if (preview.notes.length > 0) {
          const minKey = preview.minKey;
          const maxKey = preview.maxKey;
          const areaTop = y + 17;
          const areaBottom = y + this.trackH - 12;
          const areaH = Math.max(6, areaBottom - areaTop);
          const keySpan = Math.max(1, maxKey - minKey);
          const noteH = Math.max(1.5, Math.min(4, areaH / Math.max(8, keySpan + 1)));
          const clipEnd = clip.start + clip.length;
          ctx.save();
          ctx.beginPath();
          ctx.rect(x + 1, y + 1, Math.max(0, w - 2), this.trackH - 10);
          ctx.clip();
          for (const p of preview.notes) {
            const startTick = clipAnchor + p.tick;
            if (startTick >= clipEnd) continue;
            const endTick = Math.min(clipEnd, startTick + p.length);
            if (endTick <= clip.start) continue;
            const px = this.tickToX(startTick);
            const pw = Math.max(1.5, (endTick - startTick) * this.pxPerTick);
            if (px + pw < x || px > x + w) continue;
            const py = areaTop + (1 - (p.key - minKey) / keySpan) * (areaH - noteH);
            ctx.fillStyle = rgba(mix(p.color, C.white, 0.4), 0.9 * alpha);
            ctx.fillRect(px, py, pw, noteH);
          }
          ctx.restore();
        }
      }

      // Label.
      const patternIndex = patternIndexById.get(pattern.id) ?? 0;
      ctx.font = '600 10px Inter, system-ui, sans-serif';
      ctx.fillStyle = selected ? C.white : 'rgba(255,255,255,0.92)';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText(truncate(ctx, `${patternIndex}. ${pattern.name}`, w - 14), x + 6, y + 4);

      // Resize affordances.
      if (w > 18) {
        ctx.fillStyle = 'rgba(255,255,255,0.18)';
        ctx.fillRect(x + w - 4, y + 3, 2, this.trackH - 14);
      }
    }

    // Automation clips render above pattern clips on their lane.
    for (const audio of project.audioClips) this.drawAudioClip(ctx, audio, width);
    for (const automation of project.automationClips) this.drawAutomationClip(ctx, automation, width);

    // ---- track headers --------------------------------------------------
    ctx.fillStyle = C.bg2;
    ctx.fillRect(0, 0, LAY.headW, height);
    ctx.fillStyle = C.lineSoft;
    ctx.fillRect(LAY.headW - 1, 0, 1, height);
    for (let track = 0; track < PLAYLIST_TRACK_COUNT; track += 1) {
      const y = this.trackToY(track);
      if (y + this.trackH < LAY.rulerH || y > height) continue;
      const info = project.playlist[track];
      const selected = this.selectedTrack === track;
      ctx.fillStyle = selected ? mix(C.bg3, C.accent, 0.12) : C.bg2;
      ctx.fillRect(0, y, LAY.headW - 1, this.trackH);
      ctx.fillStyle = rgba(C.text, 0.08);
      ctx.fillRect(0, y + this.trackH - 1, LAY.headW - 1, 1);
      if (info) {
        ctx.fillStyle = info.color;
        ctx.fillRect(0, y, 3, this.trackH);
        label(ctx, String(track + 1), 10, y + this.trackH / 2, C.faint, 9, 600, 'left');
        ctx.font = '600 10px Inter, system-ui, sans-serif';
        ctx.fillStyle = info.mute ? C.faint : C.text;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(truncate(ctx, info.name, LAY.headW - 58), 24, y + this.trackH / 2);
        if (info.mode !== 'unassigned') {
          const linked = info.linkedChannelId != null
            ? project.channels.find((c) => c.id === info.linkedChannelId)?.name
            : undefined;
          const badge = info.mode === 'instrument' ? `INST${linked ? ' · ' + linked : ''}` : 'AUDIO';
          ctx.font = '700 7px Inter, system-ui, sans-serif';
          ctx.fillStyle = rgba(C.accent, 0.75);
          ctx.fillText(truncate(ctx, badge, LAY.headW - 58), 24, y + this.trackH - 10);
        }

        // mute / solo LEDs
        ctx.beginPath();
        ctx.arc(LAY.headW - 32, y + this.trackH / 2 - 6, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = info.mute ? C.off : rgba(info.color, 0.9);
        ctx.fill();
        ctx.strokeStyle = rgba(C.text, 0.3);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(LAY.headW - 32, y + this.trackH / 2 + 6, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = info.solo ? C.accent : C.off;
        ctx.fill();
        ctx.strokeStyle = rgba(C.text, 0.3);
        ctx.stroke();
      }
    }

    // ---- ruler ----------------------------------------------------------
    ctx.fillStyle = C.bg2;
    ctx.fillRect(0, 0, width, LAY.rulerH);
    ctx.fillStyle = C.lineSoft;
    ctx.fillRect(0, LAY.rulerH - 1, width, 1);
    for (let bar = firstBar; bar * TICKS_PER_BAR <= lastTick; bar += 1) {
      const x = this.tickToX(bar * TICKS_PER_BAR);
      if (x < LAY.headW - 12) continue;
      label(ctx, String(bar + 1), x + 3, LAY.rulerH / 2, C.dim, 9, 600);
    }

    // Loop brace on the ruler.
    if (project.loop.enabled && loopEndTicks(project) > project.loop.start) {
      const x1 = this.tickToX(project.loop.start);
      const x2 = this.tickToX(loopEndTicks(project));
      ctx.fillStyle = rgba(C.accent2, 0.8);
      ctx.fillRect(x1, 3, x2 - x1, 3);
      ctx.fillRect(x1 - 1, 3, 5, 8);
      ctx.fillRect(x2 - 4, 3, 5, 8);
    }
  }

  protected override drawOverlay(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const store = this.app.store;
    const engine = this.app.engine;

    // Resize-edge highlight on the hovered clip (left/right trim zones).
    if (this.hoverClipId !== null && this.hoverEdge) {
      const clip = store.project.clips.find((c) => c.id === this.hoverClipId);
      if (clip) {
        const y = this.trackToY(clip.track) + 4;
        const h = this.trackH - 8;
        const x = this.tickToX(clip.start);
        const w = Math.max(6, clip.length * this.pxPerTick);
        const edgeW = 3;
        const edgeX = this.hoverEdge === 'left' ? x : x + w - edgeW;
        ctx.save();
        ctx.shadowColor = C.accent;
        ctx.shadowBlur = 8;
        ctx.fillStyle = rgba(C.accent, 0.95);
        ctx.fillRect(edgeX, y, edgeW, h);
        ctx.restore();
      }
    }

    if (this.drag?.kind === 'marquee' && this.drag.marquee) {
      const m = this.drag.marquee;
      const x = Math.min(m.x1, m.x2);
      const y = Math.min(m.y1, m.y2);
      const w = Math.abs(m.x2 - m.x1);
      const h = Math.abs(m.y2 - m.y1);
      ctx.fillStyle = rgba(C.accent, 0.12);
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = rgba(C.accent, 0.7);
      ctx.strokeRect(x + 0.5, y + 0.5, w, h);
    }

    // The playlist playhead only means something in song mode: in pattern mode
    // the pattern is playing, not the arrangement (the pattern may not even be
    // the one highlighted in the playlist).
    const mode = engine.isPlaying ? engine.playMode : store.transport.mode;
    const playing = (engine.isPlaying || store.transport.playing) && mode === 'song';
    if (playing) {
      const tick = engine.isPlaying ? engine.positionTicks() : store.transport.position;
      const x = this.tickToX(tick);
      if (x >= LAY.headW && x <= width) {
        const grad = ctx.createLinearGradient(x - 5, 0, x + 5, 0);
        grad.addColorStop(0, rgba(C.accent, 0));
        grad.addColorStop(0.5, rgba(C.accent, 0.35));
        grad.addColorStop(1, rgba(C.accent, 0));
        ctx.fillStyle = grad;
        ctx.fillRect(x - 5, LAY.rulerH, 10, height - LAY.rulerH);
        ctx.fillStyle = C.accent;
        ctx.fillRect(x - 0.75, LAY.rulerH, 1.5, height - LAY.rulerH);
        ctx.beginPath();
        ctx.moveTo(x - 5, 0);
        ctx.lineTo(x + 5, 0);
        ctx.lineTo(x, 7);
        ctx.closePath();
        ctx.fill();
      }
    }
    this.drawHScrollbar(ctx, width, height);
  }

  protected override wantsOverlayFrame(): boolean {
    return this.app.engine.isPlaying;
  }

  protected override setupInteraction(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('pointerdown', (event) => this.onPointerDown(event));
    canvas.addEventListener('pointermove', (event) => this.onPointerMove(event));
    canvas.addEventListener('pointerup', () => this.finishDrag());
    canvas.addEventListener('pointercancel', () => this.finishDrag());
    canvas.addEventListener('dblclick', (event) => this.onDoubleClick(event));
    canvas.addEventListener('contextmenu', (event) => this.onContextMenu(event));
    canvas.addEventListener('wheel', (event) => this.onWheel(event), { passive: false });
  }

  private clipAt(x: number, y: number): Clip | null {
    if (x < LAY.headW) return null;
    const tick = this.xToTick(x);
    const track = this.yToTrack(y);
    const clips = this.app.store.project.clips;
    // Iterate backwards (topmost clip wins) without copying/reversing the list:
    // hover moves call this on every pointer event.
    for (let index = clips.length - 1; index >= 0; index -= 1) {
      const clip = clips[index]!;
      if (clip.track !== track) continue;
      if (tick >= clip.start && tick <= clip.start + clip.length) return clip;
    }
    return null;
  }

  private onPointerDown(event: PointerEvent): void {
    const point = this.localPoint(event);
    const store = this.app.store;

    if (event.button === 1) {
      this.drag = { kind: 'pan', startX: point.x, startY: point.y, originals: new Map(), anchorId: null, marquee: null, panStart: { scrollX: this.scrollX, scrollY: this.scrollY } };
      return;
    }
    if (event.button === 2) return;

    // Bottom horizontal scrollbar: thumb drag scrolls, track click jumps.
    const hGeo = this.hScrollbarGeometry(this.width, this.height);
    if (point.y >= hGeo.y - 2 && point.y <= hGeo.y + hGeo.h + 2 && point.x >= hGeo.x - 2 && point.x <= hGeo.x + hGeo.w + 2) {
      const onThumb = point.x >= hGeo.thumbX - 2 && point.x <= hGeo.thumbX + hGeo.thumbW + 2;
      if (!onThumb) {
        const frac = clamp((point.x - hGeo.x - hGeo.thumbW / 2) / Math.max(1, hGeo.w - hGeo.thumbW), 0, 1);
        this.scrollX = clamp(frac * hGeo.maxScrollX, 0, hGeo.maxScrollX);
      }
      this.drag = { kind: 'hscroll', startX: point.x, startY: point.y, originals: new Map(), anchorId: null, marquee: null, panStart: { scrollX: this.scrollX, scrollY: this.scrollY } };
      this.markDirty();
      return;
    }

    // Track headers.
    if (point.x < LAY.headW) {
      if (point.y < LAY.rulerH) return;
      const track = this.yToTrack(point.y);
      if (track < 0 || track >= PLAYLIST_TRACK_COUNT) return;
      this.selectedTrack = track;
      const info = store.project.playlist[track];
      if (info) {
        const nearLed = point.x > LAY.headW - 42;
        if (nearLed) {
          const lower = point.y - this.trackToY(track) > this.trackH / 2;
          store.edit(() => {
            if (lower) info.solo = !info.solo;
            else info.mute = !info.mute;
          });
        } else {
          store.emit('selection');
          if (info.mode === 'instrument' && info.linkedChannelId != null) {
            store.selectChannel(info.linkedChannelId);
          }
        }
      }
      this.markDirty();
      return;
    }

    // Ruler: seek, or Alt-drag a loop region.
    if (point.y < LAY.rulerH) {
      const tick = Math.max(0, this.applySnap(this.xToTick(point.x), event.altKey));
      if (event.altKey) {
        store.beginGesture();
        this.drag = { kind: 'loop', startX: point.x, startY: point.y, originals: new Map(), anchorId: null, marquee: null, panStart: { scrollX: this.scrollX, scrollY: this.scrollY } };
        store.project.loop.enabled = true;
        store.project.loop.start = tick;
        store.project.loop.end = tick + TICKS_PER_BAR;
        store.touch('playlist');
      } else {
        this.app.engine.seek(tick);
        store.setTransport({ position: tick });
        this.markOverlay();
      }
      return;
    }

    const audioHit = this.audioAt(point.x, point.y);
    if (audioHit) {
      if (event.shiftKey) {
        if (store.selectedAudioIds.has(audioHit.id)) store.selectedAudioIds.delete(audioHit.id);
        else store.selectedAudioIds.add(audioHit.id);
      } else {
        store.selectedAudioIds = new Set([audioHit.id]);
      }
      store.selectedClipIds.clear();
      store.selectedAutomationIds.clear();
      store.beginGesture();
      const x0 = this.tickToX(audioHit.start);
      const width = audioHit.length * this.pxPerTick;
      const y0 = this.trackToY(audioHit.track) + 4;
      const onTop = point.y < y0 + 12;
      const kind: DragKind =
        onTop && point.x < x0 + 12
          ? 'audio-fade-in'
          : onTop && point.x > x0 + width - 12
            ? 'audio-fade-out'
            : point.x > x0 + width - 7
              ? 'audio-resize-right'
              : point.x < x0 + 7
                ? 'audio-resize-left'
                : 'audio-move';
      this.drag = {
        kind,
        startX: point.x,
        startY: point.y,
        originals: new Map(),
        anchorId: null,
        marquee: null,
        panStart: { scrollX: this.scrollX, scrollY: this.scrollY },
        audioId: audioHit.id,
        audioOrigin: { start: audioHit.start, length: audioHit.length, track: audioHit.track },
      };
      this.selectedTrack = audioHit.track;
      store.emit('selection');
      this.markDirty();
      return;
    }

    const automationHit = this.automationAt(point.x, point.y);
    if (automationHit) {
      const { clip: automation, pointIndex } = automationHit;
      if (event.shiftKey) {
        if (store.selectedAutomationIds.has(automation.id)) store.selectedAutomationIds.delete(automation.id);
        else store.selectedAutomationIds.add(automation.id);
      } else {
        store.selectedAutomationIds = new Set([automation.id]);
      }
      store.selectedClipIds.clear();
      store.beginGesture();
      const rectX = this.tickToX(automation.start);
      const rectW = automation.length * this.pxPerTick;
      const kind: DragKind =
        pointIndex >= 0
          ? 'auto-point'
          : point.x > rectX + rectW - 7
            ? 'auto-resize-right'
            : point.x < rectX + 7
              ? 'auto-resize-left'
              : 'auto-move';
      this.drag = {
        kind,
        startX: point.x,
        startY: point.y,
        originals: new Map(),
        anchorId: null,
        marquee: null,
        panStart: { scrollX: this.scrollX, scrollY: this.scrollY },
        automationId: automation.id,
        pointIndex,
        automationOrigin: {
          start: automation.start,
          length: automation.length,
          track: automation.track,
          points: automation.points.map((p) => ({ ...p })),
        },
      };
      this.selectedTrack = automation.track;
      store.emit('selection');
      this.markDirty();
      return;
    }

    const clip = this.clipAt(point.x, point.y);
    if (clip) {
      const rectX = this.tickToX(clip.start);
      const rectW = clip.length * this.pxPerTick;
      const onRight = point.x > rectX + rectW - 7;
      const onLeft = point.x < rectX + 7;
      if (!event.shiftKey && !store.selectedClipIds.has(clip.id)) store.selectedClipIds = new Set([clip.id]);
      else if (event.shiftKey) {
        if (store.selectedClipIds.has(clip.id)) store.selectedClipIds.delete(clip.id);
        else store.selectedClipIds.add(clip.id);
      }
      // Selecting a clip also makes its pattern the active one, so the Browser
      // highlight, Channel Rack steps and piano roll follow the click.
      store.setPattern(clip.patternId);
      this.lastClipLength = clip.length;
      this.lastClipOffset = clip.offset ?? 0;
      store.beginGesture();
      this.drag = {
        kind: onRight ? 'resize-right' : onLeft ? 'resize-left' : 'move',
        startX: point.x,
        startY: point.y,
        originals: new Map(),
        anchorId: clip.id,
        marquee: null,
        panStart: { scrollX: this.scrollX, scrollY: this.scrollY },
      };
      for (const selected of store.project.clips) {
        if (store.selectedClipIds.has(selected.id)) {
          this.drag.originals.set(selected.id, { start: selected.start, length: selected.length, track: selected.track, offset: selected.offset ?? 0 });
        }
      }
      this.selectedTrack = clip.track;
      store.emit('selection');
      this.markDirty();
      return;
    }

    // Empty lane: double-click adds a clip; single click starts a marquee.
    store.beginGesture();
    this.drag = {
      kind: 'marquee',
      startX: point.x,
      startY: point.y,
      originals: new Map(),
      anchorId: null,
      marquee: { x1: point.x, y1: point.y, x2: point.x, y2: point.y },
      panStart: { scrollX: this.scrollX, scrollY: this.scrollY },
    };
    if (!event.shiftKey) {
      store.selectedClipIds.clear();
      store.emit('selection');
    }
  }

  private onPointerMove(event: PointerEvent): void {
    const point = this.localPoint(event);
    const store = this.app.store;

    if (!this.drag) {
      const hGeo = this.hScrollbarGeometry(this.width, this.height);
      if (point.y >= hGeo.y - 2 && point.y <= hGeo.y + hGeo.h + 2 && point.x >= hGeo.x - 2 && point.x <= hGeo.x + hGeo.w + 2) {
        const onThumb = point.x >= hGeo.thumbX - 2 && point.x <= hGeo.thumbX + hGeo.thumbW + 2;
        this.hoverClipId = null;
        this.hoverEdge = null;
        this.setCursor(onThumb ? 'ew-resize' : 'pointer');
        return;
      }
      const clip = this.clipAt(point.x, point.y);
      const previous = this.hoverClipId;
      const previousEdge = this.hoverEdge;
      this.hoverClipId = clip?.id ?? null;
      let edge: 'left' | 'right' | null = null;
      if (clip) {
        const rectX = this.tickToX(clip.start);
        const rectW = clip.length * this.pxPerTick;
        edge = point.x > rectX + rectW - 7 ? 'right' : point.x < rectX + 7 ? 'left' : null;
      }
      this.hoverEdge = edge;
      if (previous !== this.hoverClipId || previousEdge !== this.hoverEdge) this.markOverlay();
      if (clip) {
        this.setCursor(edge ? 'ew-resize' : 'grab');
        const pattern = store.project.patterns.find((p) => p.id === clip.patternId);
        store.setHint(
          `Clip ${pattern?.name ?? ''} · ${(clip.length / TICKS_PER_BAR).toFixed(2)} bars - drag to move, edges to resize, right-click for options`,
        );
      } else {
        this.setCursor(point.x < LAY.headW ? 'pointer' : 'default');
        store.setHint('Playlist - double-click an empty lane to place the selected pattern · Alt-drag the ruler sets the loop');
      }
      return;
    }

    const drag = this.drag;
    if (drag.kind === 'hscroll') {
      const geo = this.hScrollbarGeometry(this.width, this.height);
      const travel = Math.max(1, geo.w - geo.thumbW);
      const next = drag.panStart.scrollX + ((point.x - drag.startX) / travel) * geo.maxScrollX;
      this.scrollX = clamp(next, 0, geo.maxScrollX);
      this.markDirty();
      return;
    }
    if (drag.kind === 'pan') {
      this.scrollX = Math.max(0, drag.panStart.scrollX - (point.x - drag.startX) / this.pxPerTick);
      this.scrollY = Math.max(0, drag.panStart.scrollY - (point.y - drag.startY));
      this.markDirty();
      return;
    }
    if (drag.kind === 'loop') {
      const tick = Math.max(store.project.loop.start + TICKS_PER_BEAT, this.applySnap(this.xToTick(point.x), event.altKey));
      store.project.loop.end = tick;
      store.touch('playlist');
      this.markDirty();
      return;
    }
    if (drag.kind === 'marquee' && drag.marquee) {
      drag.marquee.x2 = point.x;
      drag.marquee.y2 = point.y;
      this.markOverlay();
      return;
    }
    if (drag.kind === 'audio-move' || drag.kind === 'audio-resize-left' || drag.kind === 'audio-resize-right') {
      this.applyAudioDrag(drag, point, event);
      return;
    }
    if (drag.kind === 'audio-fade-in' || drag.kind === 'audio-fade-out') {
      this.applyAudioDrag(drag, point, event);
      return;
    }
    if (drag.kind === 'auto-move' || drag.kind === 'auto-resize-left' || drag.kind === 'auto-resize-right' || drag.kind === 'auto-point') {
      this.applyAutomationDrag(drag, point, event);
      return;
    }
    if ((drag.kind === 'move' || drag.kind === 'resize-left' || drag.kind === 'resize-right') && drag.anchorId !== null) {
      const clips = store.project.clips;
      const anchor = clips.find((c) => c.id === drag.anchorId);
      const original = drag.originals.get(drag.anchorId);
      if (!anchor || !original) return;
      const deltaTicks = this.applySnap(this.xToTick(point.x), event.altKey) - this.applySnap(this.xToTick(drag.startX), event.altKey);
      if (drag.kind === 'move') {
        const trackDelta = Math.round((point.y - drag.startY) / this.trackH);
        // Clamp the shared delta so a multi-clip selection stops as a block at
        // tick 0 instead of clips piling up on the leftmost one.
        let minStart = Infinity;
        for (const orig of drag.originals.values()) minStart = Math.min(minStart, orig.start);
        const clampedDelta = Number.isFinite(minStart) ? Math.max(deltaTicks, -minStart) : deltaTicks;
        for (const clip of clips) {
          const orig = drag.originals.get(clip.id);
          if (!orig) continue;
          clip.start = Math.max(0, orig.start + clampedDelta);
          clip.track = clamp(orig.track + trackDelta, 0, PLAYLIST_TRACK_COUNT - 1);
        }
      } else if (drag.kind === 'resize-right') {
        for (const clip of clips) {
          const orig = drag.originals.get(clip.id);
          if (!orig) continue;
          clip.length = Math.max(TICKS_PER_STEP, orig.length + deltaTicks);
          if (clip.id === drag.anchorId) this.lastClipLength = clip.length;
        }
      } else {
        for (const clip of clips) {
          const orig = drag.originals.get(clip.id);
          if (!orig) continue;
          const end = orig.start + orig.length;
          const newStart = clamp(orig.start + deltaTicks, 0, end - TICKS_PER_STEP);
          const trimmed = newStart - orig.start;
          clip.start = newStart;
          clip.length = end - newStart;
          // Trimming the left edge skips the start of the pattern; the pattern
          // timeline stays anchored, so the remaining notes don't move.
          clip.offset = Math.max(0, (orig.offset ?? 0) + trimmed);
          if (clip.id === drag.anchorId) {
            this.lastClipLength = clip.length;
            this.lastClipOffset = clip.offset;
          }
        }
      }
      store.touch('playlist');
      this.markDirty();
      this.markOverlay();
    }
  }

  private applyAudioDrag(drag: DragState, point: { x: number; y: number }, event: PointerEvent): void {
    const store = this.app.store;
    const clip = store.project.audioClips.find((c) => c.id === drag.audioId);
    const origin = drag.audioOrigin;
    if (!clip || !origin) return;
    if (drag.kind === 'audio-fade-in' || drag.kind === 'audio-fade-out') {
      const secPerTick = 60 / (this.app.store.project.bpm * PPQ);
      const tick = this.xToTick(point.x);
      const duration = origin.length * secPerTick;
      if (drag.kind === 'audio-fade-in') {
        clip.fadeIn = clamp((tick - origin.start) * secPerTick, 0, duration);
      } else {
        clip.fadeOut = clamp((origin.start + origin.length - tick) * secPerTick, 0, duration);
      }
      store.touch('playlist');
      this.markDirty();
      return;
    }
    const deltaTicks =
      this.applySnap(this.xToTick(point.x), event.altKey) - this.applySnap(this.xToTick(drag.startX), event.altKey);
    if (drag.kind === 'audio-resize-right') {
      clip.length = Math.max(TICKS_PER_STEP, origin.length + deltaTicks);
    } else if (drag.kind === 'audio-resize-left') {
      const end = origin.start + origin.length;
      clip.start = clamp(origin.start + deltaTicks, 0, end - TICKS_PER_STEP);
      clip.length = end - clip.start;
    } else {
      clip.start = Math.max(0, origin.start + deltaTicks);
      const trackDelta = Math.round((point.y - drag.startY) / this.trackH);
      clip.track = clamp(origin.track + trackDelta, 0, PLAYLIST_TRACK_COUNT - 1);
    }
    store.touch('playlist');
    this.markDirty();
  }

  private deleteSelectedAudio(): void {
    const store = this.app.store;
    if (store.selectedAudioIds.size === 0) return;
    const ids = new Set(store.selectedAudioIds);
    store.edit((project) => {
      project.audioClips = project.audioClips.filter((c) => !ids.has(c.id));
    });
    store.selectedAudioIds.clear();
    store.emit('selection');
    this.markDirty();
  }

  private applyAutomationDrag(drag: DragState, point: { x: number; y: number }, event: PointerEvent): void {
    const store = this.app.store;
    const clip = store.project.automationClips.find((c) => c.id === drag.automationId);
    const origin = drag.automationOrigin;
    if (!clip || !origin) return;
    const deltaTicks =
      this.applySnap(this.xToTick(point.x), event.altKey) - this.applySnap(this.xToTick(drag.startX), event.altKey);

    if (drag.kind === 'auto-point' && drag.pointIndex !== undefined && drag.pointIndex >= 0) {
      const target = clip.points[drag.pointIndex];
      if (!target) return;
      target.tick = clamp(Math.round(this.xToTick(point.x) - clip.start), 0, clip.length);
      target.value = this.automationValueFromY(clip, point.y);
      sortPoints(clip.points);
      drag.pointIndex = clip.points.indexOf(target);
      store.touch('playlist');
      this.markDirty();
      return;
    }

    if (drag.kind === 'auto-resize-right') {
      clip.length = Math.max(TICKS_PER_STEP, origin.length + deltaTicks);
      clip.points = origin.points.map((p) => ({ tick: Math.min(p.tick, clip.length), value: p.value }));
    } else if (drag.kind === 'auto-resize-left') {
      const end = origin.start + origin.length;
      clip.start = clamp(origin.start + deltaTicks, 0, end - TICKS_PER_STEP);
      clip.length = end - clip.start;
      clip.points = origin.points.map((p) => ({
        tick: clamp(p.tick + (origin.start - clip.start), 0, clip.length),
        value: p.value,
      }));
    } else if (drag.kind === 'auto-move') {
      clip.start = Math.max(0, origin.start + deltaTicks);
      const trackDelta = Math.round((point.y - drag.startY) / this.trackH);
      clip.track = clamp(origin.track + trackDelta, 0, PLAYLIST_TRACK_COUNT - 1);
    }
    store.touch('playlist');
    this.markDirty();
    this.markOverlay();
  }

  private deleteSelectedAutomation(): void {
    const store = this.app.store;
    if (store.selectedAutomationIds.size === 0) return;
    const ids = new Set(store.selectedAutomationIds);
    store.edit((project) => {
      project.automationClips = project.automationClips.filter((c) => !ids.has(c.id));
    });
    store.selectedAutomationIds.clear();
    store.emit('selection');
    this.markDirty();
  }

  private resetAutomationToCurrent(clip: AutomationClip): void {
    const store = this.app.store;
    const value = normalizeValue(clip.target, currentValue(store.project, clip.target));
    store.edit(() => {
      clip.points = [
        { tick: 0, value },
        { tick: clip.length, value },
      ];
    });
    this.markDirty();
  }

  private finishDrag(): void {
    if (!this.drag) return;
    const kind = this.drag.kind;
    const marquee = this.drag.marquee;
    this.drag = null;
    const store = this.app.store;
    if (kind === 'marquee' && marquee) {
      const x1 = Math.min(marquee.x1, marquee.x2);
      const x2 = Math.max(marquee.x1, marquee.x2);
      const trackA = this.yToTrack(Math.min(marquee.y1, marquee.y2));
      const trackB = this.yToTrack(Math.max(marquee.y1, marquee.y2));
      for (const clip of store.project.clips) {
        const clipX1 = this.tickToX(clip.start);
        const clipX2 = this.tickToX(clip.start + clip.length);
        if (clip.track >= trackA && clip.track <= trackB && clipX2 >= x1 && clipX1 <= x2) {
          store.selectedClipIds.add(clip.id);
        }
      }
      store.emit('selection');
      store.endGesture();
    } else if (kind !== 'hscroll') {
      store.endGesture();
    }
    this.scheduleViewSave();
    this.markDirty();
  }

  private onDoubleClick(event: MouseEvent): void {
    const point = this.localPoint(event);
    const store = this.app.store;
    if (point.x >= LAY.headW && point.y >= LAY.rulerH) {
      const automation = this.automationAt(point.x, point.y);
      if (automation) {
        store.beginGesture();
        addPoint(
          automation.clip,
          clamp(this.xToTick(point.x) - automation.clip.start, 0, automation.clip.length),
          this.automationValueFromY(automation.clip, point.y),
        );
        store.touch('playlist');
        store.endGesture();
        this.markDirty();
        return;
      }
      if (this.audioAt(point.x, point.y)) return;
    }
    if (point.x < LAY.headW) {
      const track = this.yToTrack(point.y);
      const info = store.project.playlist[track];
      if (!info || point.y < LAY.rulerH) return;
      promptText({
        title: 'Rename playlist track',
        label: 'Track name',
        value: info.name,
        confirmLabel: 'Rename',
        validate: (value) => (value.trim() ? null : 'A track needs a name'),
        onAccept: (value) => store.edit(() => { info.name = value.trim(); }),
      });
      return;
    }
    if (point.y < LAY.rulerH) return;
    const automationHit = this.automationAt(point.x, point.y);
    if (automationHit) {
      const { clip: automation, pointIndex } = automationHit;
      if (event.shiftKey) {
        if (store.selectedAutomationIds.has(automation.id)) store.selectedAutomationIds.delete(automation.id);
        else store.selectedAutomationIds.add(automation.id);
      } else {
        store.selectedAutomationIds = new Set([automation.id]);
      }
      store.selectedClipIds.clear();
      store.beginGesture();
      const rectX = this.tickToX(automation.start);
      const rectW = automation.length * this.pxPerTick;
      const kind: DragKind =
        pointIndex >= 0
          ? 'auto-point'
          : point.x > rectX + rectW - 7
            ? 'auto-resize-right'
            : point.x < rectX + 7
              ? 'auto-resize-left'
              : 'auto-move';
      this.drag = {
        kind,
        startX: point.x,
        startY: point.y,
        originals: new Map(),
        anchorId: null,
        marquee: null,
        panStart: { scrollX: this.scrollX, scrollY: this.scrollY },
        automationId: automation.id,
        pointIndex,
        automationOrigin: {
          start: automation.start,
          length: automation.length,
          track: automation.track,
          points: automation.points.map((p) => ({ ...p })),
        },
      };
      this.selectedTrack = automation.track;
      store.emit('selection');
      this.markDirty();
      return;
    }

    const clip = this.clipAt(point.x, point.y);
    if (clip) {
      store.setPattern(clip.patternId);
      store.emit('pattern');
      return;
    }
    // Place the selected pattern.
    const track = this.yToTrack(point.y);
    if (track < 0 || track >= PLAYLIST_TRACK_COUNT) return;
    const pattern = store.pattern;
    const start = Math.max(0, this.applySnap(this.xToTick(point.x), event.altKey));
    let id = 0;
    store.edit((project) => {
      id = project.nextId;
      project.nextId += 1;
      project.clips.push({
        id,
        patternId: pattern.id,
        track,
        start,
        length: this.lastClipLength ?? patternLengthTicks(pattern),
        offset: this.lastClipOffset ?? 0,
      });
    });
    store.selectedClipIds = new Set([id]);
    store.emit('selection');
    this.markDirty();
  }

  private onContextMenu(event: MouseEvent): void {
    const point = this.localPoint(event);
    event.preventDefault();
    const store = this.app.store;
    if (point.y < LAY.rulerH) {
      openMenu(
        [
          {
            label: 'Set loop start here',
            action: () =>
              store.edit(() => {
                const tick = Math.max(0, this.applySnap(this.xToTick(point.x), false));
                store.project.loop.enabled = true;
                store.project.loop.start = tick;
                store.project.loop.end = Math.max(store.project.loop.end, tick + TICKS_PER_BAR);
              }),
          },
          {
            label: 'Set loop end here',
            action: () =>
              store.edit(() => {
                const tick = Math.max(store.project.loop.start + TICKS_PER_BAR, this.applySnap(this.xToTick(point.x), false));
                store.project.loop.enabled = true;
                store.project.loop.end = tick;
              }),
          },
          {
            label: 'Disable loop',
            checked: !store.project.loop.enabled,
            action: () => store.edit(() => { store.project.loop.enabled = false; }),
          },
        ],
        event.clientX,
        event.clientY,
      );
      return;
    }
    if (point.x < LAY.headW && point.y >= LAY.rulerH) {
      const track = this.yToTrack(point.y);
      const info = store.project.playlist[track];
      if (!info) return;
      openMenu(this.trackHeaderMenu(track), event.clientX, event.clientY);
      return;
    }
    const automation = point.x >= LAY.headW && point.y >= LAY.rulerH ? this.automationAt(point.x, point.y) : null;
    if (automation) {
      store.selectedAutomationIds = new Set([automation.clip.id]);
      store.selectedClipIds.clear();
      const pointIndex = automation.pointIndex;
      openMenu(
        [
          {
            label: 'Reset to current value',
            action: () => this.resetAutomationToCurrent(automation.clip),
          },
          {
            label: 'Point curve',
            disabled: pointIndex < 0,
            submenu: (['linear', 'exp', 'step'] as const).map((mode) => ({
              label: mode === 'exp' ? 'Exponential' : mode === 'step' ? 'Step' : 'Linear',
              checked: (automation.clip.points[pointIndex]?.curve ?? 'linear') === mode,
              action: () => {
                store.edit(() => {
                  const point = automation.clip.points[pointIndex];
                  if (point) point.curve = mode === 'linear' ? undefined : mode;
                }, 'Change automation curve');
                this.markDirty();
              },
            })),
          },
          {
            label: 'Remove breakpoint',
            disabled: pointIndex < 0,
            action: () => {
              store.edit(() => removePoint(automation.clip, pointIndex));
              this.markDirty();
            },
          },
          { separator: true },
          { label: 'Delete automation clip', action: () => this.deleteSelectedAutomation() },
        ],
        event.clientX,
        event.clientY,
      );
      return;
    }

    const audioClip = point.x >= LAY.headW && point.y >= LAY.rulerH ? this.audioAt(point.x, point.y) : null;
    if (audioClip) {
      store.selectedAudioIds = new Set([audioClip.id]);
      store.selectedClipIds.clear();
      store.selectedAutomationIds.clear();
      openMenu(
        [
          {
            label: audioClip.reversed ? 'Play forwards' : 'Reverse sample',
            action: () => {
              store.edit(() => {
                audioClip.reversed = !audioClip.reversed;
              });
              this.markDirty();
            },
          },
          {
            label: 'Reset gain',
            action: () => {
              store.edit(() => {
                audioClip.gain = 1;
              });
              this.markDirty();
            },
          },
          {
            label: `Stretch… (${((audioClip.stretch ?? 1) * 100).toFixed(0)}%)`,
            action: () => {
              promptText({
                title: 'Time-stretch audio clip',
                label: 'Stretch factor (0.25–4): 2 = twice as fast, pitch preserved',
                value: String(audioClip.stretch ?? 1),
                confirmLabel: 'Stretch',
                validate: (value) => {
                  const parsed = Number.parseFloat(value);
                  return Number.isFinite(parsed) && parsed >= 0.25 && parsed <= 4 ? null : 'Enter a factor between 0.25 and 4';
                },
                onAccept: (value) => {
                  store.edit(() => {
                    const raw = Number.parseFloat(value);
                    audioClip.stretch = raw;
                    // Rescale the clip's timeline length so the stretched audio
                    // still fills the same visual window it was stretched for.
                    const baseSeconds = this.sampleSeconds(audioClip.sampleId);
                    const ticks = (baseSeconds / raw) * (store.project.bpm / 60) * PPQ;
                    audioClip.length = Math.max(TICKS_PER_STEP, Math.round(ticks / TICKS_PER_STEP) * TICKS_PER_STEP);
                  });
                  this.markDirty();
                },
              });
            },
          },
          {
            label: `Pitch… (${(audioClip.pitch ?? 0) > 0 ? '+' : ''}${audioClip.pitch ?? 0} st)`,
            action: () => {
              promptText({
                title: 'Pitch-shift audio clip',
                label: 'Semitones (−24…24), duration preserved',
                value: String(audioClip.pitch ?? 0),
                confirmLabel: 'Shift',
                validate: (value) => {
                  const parsed = Number.parseFloat(value);
                  return Number.isFinite(parsed) && parsed >= -24 && parsed <= 24 ? null : 'Enter semitones between −24 and 24';
                },
                onAccept: (value) => {
                  store.edit(() => {
                    audioClip.pitch = Number.parseFloat(value);
                  });
                  this.markDirty();
                },
              });
            },
          },
          {
            label: 'Reset stretch + pitch',
            disabled: Math.abs((audioClip.stretch ?? 1) - 1) < 1e-3 && Math.abs(audioClip.pitch ?? 0) < 1e-3,
            action: () => {
              store.edit(() => {
                audioClip.stretch = 1;
                audioClip.pitch = 0;
              });
              this.markDirty();
            },
          },
          {
            label: 'Fit sample to clip',
            action: () => this.fitAudioClip(audioClip),
          },
          {
            label: 'Stretch to length',
            submenu: [1, 2, 4, 8].map((bars) => ({
              label: `${bars} bar${bars === 1 ? '' : 's'}`,
              action: () => this.fitAudioClip(audioClip, bars * TICKS_PER_BAR),
            })),
          },
          { separator: true },
          {
            label: `Fade in… (${(audioClip.fadeIn ?? 0).toFixed(2)} s)`,
            action: () => {
              const max = audioClip.length * (60 / (store.project.bpm * PPQ));
              promptText({
                title: 'Audio clip fade-in',
                label: `Fade-in length in seconds (0–${max.toFixed(2)})`,
                value: String(audioClip.fadeIn ?? 0),
                confirmLabel: 'Set',
                validate: (value) => {
                  const parsed = Number.parseFloat(value);
                  return Number.isFinite(parsed) && parsed >= 0 && parsed <= max ? null : `Enter 0–${max.toFixed(2)} seconds`;
                },
                onAccept: (value) => {
                  store.edit(() => {
                    audioClip.fadeIn = Number.parseFloat(value);
                  });
                  this.markDirty();
                },
              });
            },
          },
          {
            label: `Fade out… (${(audioClip.fadeOut ?? 0).toFixed(2)} s)`,
            action: () => {
              const max = audioClip.length * (60 / (store.project.bpm * PPQ));
              promptText({
                title: 'Audio clip fade-out',
                label: `Fade-out length in seconds (0–${max.toFixed(2)})`,
                value: String(audioClip.fadeOut ?? 0),
                confirmLabel: 'Set',
                validate: (value) => {
                  const parsed = Number.parseFloat(value);
                  return Number.isFinite(parsed) && parsed >= 0 && parsed <= max ? null : `Enter 0–${max.toFixed(2)} seconds`;
                },
                onAccept: (value) => {
                  store.edit(() => {
                    audioClip.fadeOut = Number.parseFloat(value);
                  });
                  this.markDirty();
                },
              });
            },
          },
          {
            label: 'Clear fades',
            disabled: (audioClip.fadeIn ?? 0) <= 0 && (audioClip.fadeOut ?? 0) <= 0,
            action: () => {
              store.edit(() => {
                audioClip.fadeIn = 0;
                audioClip.fadeOut = 0;
              });
              this.markDirty();
            },
          },
          { separator: true },
          { label: 'Delete audio clip', action: () => this.deleteSelectedAudio() },
        ],
        event.clientX,
        event.clientY,
      );
      return;
    }

    const clip = this.clipAt(point.x, point.y);
    if (!clip) {
      openMenu(
        [
          {
            label: `Place clip: ${store.pattern.name}`,
            action: () => {
              const track = this.yToTrack(point.y);
              if (track < 0) return;
              const start = Math.max(0, this.applySnap(this.xToTick(point.x), false));
              const pattern = store.pattern;
              store.edit((project) => {
                project.clips.push({
                  id: project.nextId,
                  patternId: pattern.id,
                  track,
                  start,
                  length: this.lastClipLength ?? patternLengthTicks(pattern),
                  offset: this.lastClipOffset ?? 0,
                });
                project.nextId += 1;
              });
              this.markDirty();
            },
          },
        ],
        event.clientX,
        event.clientY,
      );
      return;
    }
    store.selectedClipIds = new Set([clip.id]);
    const playhead = this.playheadTick();
    const canSlice = playhead > clip.start + TICKS_PER_STEP && playhead < clip.start + clip.length - TICKS_PER_STEP;
    openMenu(
      [
        {
          label: 'Open piano roll',
          action: () => {
            store.setPattern(clip.patternId);
            const pattern = store.project.patterns.find((p) => p.id === clip.patternId);
            const selected = store.selectedChannelId;
            const hasNotes = (id: number | null): boolean =>
              id !== null && (pattern?.lanes[String(id)]?.notes.length ?? 0) > 0;
            const firstWithNotes = Object.entries(pattern?.lanes ?? {}).find(([, lane]) => lane.notes.length > 0)?.[0];
            const channelId = hasNotes(selected) ? selected : firstWithNotes !== undefined ? Number(firstWithNotes) : selected;
            store.openPianoRoll(channelId ?? undefined);
          },
        },
        {
          label: 'Slice at playhead',
          disabled: !canSlice,
          action: () => this.sliceClipAt(clip.id, playhead),
        },
        {
          label: 'Make unique',
          action: () => this.makeClipUnique(clip.id),
        },
        {
          label: 'Duplicate clip',
          action: () =>
            store.edit((project) => {
              duplicateClips(project, [clip.id]);
            }),
        },
        {
          label: 'Fit length to pattern',
          action: () =>
            store.edit(() => {
              const pattern = store.project.patterns.find((p) => p.id === clip.patternId);
              if (pattern) {
                clip.length = patternLengthTicks(pattern);
                clip.offset = 0;
              }
            }),
        },
        {
          label: 'Pattern color',
          submenu: CHANNEL_COLORS.map((color) => ({
            label: color,
            checked: store.project.patterns.find((p) => p.id === clip.patternId)?.color === color,
            action: () =>
              store.edit((project) => {
                const pattern = project.patterns.find((p) => p.id === clip.patternId);
                if (pattern) pattern.color = color;
              }),
          })),
        },
        { separator: true },
        {
          label: 'Select pattern in pattern row',
          action: () => {
            store.setPattern(clip.patternId);
            store.emit('pattern');
          },
        },
        {
          label: 'Rename pattern…',
          action: () => this.renameClipPattern(clip.patternId),
        },
        {
          label: 'Clone pattern',
          action: () => {
            store.setPattern(clip.patternId);
            this.clonePatternFrom(clip.patternId);
          },
        },
        { separator: true },
        {
          label: 'Delete clip',
          action: () =>
            store.edit((project) => {
              project.clips = project.clips.filter((c) => c.id !== clip.id);
            }),
        },
      ],
      event.clientX,
      event.clientY,
    );
  }

  private trackHeaderMenu(trackIndex: number): MenuItem[] {
    const store = this.app.store;
    const info = store.project.playlist[trackIndex];
    if (!info) return [];
    const channel = store.selectedChannel;
    return [
      {
        label: 'Rename track…',
        action: () =>
          promptText({
            title: 'Rename playlist track',
            label: 'Track name',
            value: info.name,
            confirmLabel: 'Rename',
            validate: (value) => (value.trim() ? null : 'A track needs a name'),
            onAccept: (value) => {
              store.edit(() => {
                info.name = value.trim();
              });
              this.markDirty();
            },
          }),
      },
      { label: info.mute ? 'Unmute track' : 'Mute track', action: () => store.edit(() => { info.mute = !info.mute; }) },
      { label: info.solo ? 'Unsolo track' : 'Solo track', action: () => store.edit(() => { info.solo = !info.solo; }) },
      {
        label: `Track height · ${this.trackH}px`,
        submenu: [36, 52, 72, 96].map((height) => ({
          label: `${height}px`,
          checked: this.trackH === height,
          action: () => {
            this.trackH = height;
            store.updateSettings({ playlistTrackHeight: height });
            this.markDirty();
          },
        })),
      },
      { separator: true },
      {
        label: 'Track mode',
        submenu: [
          { label: 'Unassigned', checked: info.mode === 'unassigned', action: () => this.setTrackMode(trackIndex, 'unassigned') },
          {
            label: `Instrument${channel ? ` · ${channel.name}` : ' (select a channel)'}`,
            checked: info.mode === 'instrument',
            disabled: !channel,
            action: () => this.setTrackMode(trackIndex, 'instrument', channel?.id),
          },
          { label: 'Audio', checked: info.mode === 'audio', action: () => this.setTrackMode(trackIndex, 'audio') },
        ],
      },
    ];
  }

  private setTrackMode(trackIndex: number, mode: TrackMode, channelId?: number): void {
    const store = this.app.store;
    store.edit((project) => {
      const info = project.playlist[trackIndex];
      if (!info) return;
      info.mode = mode;
      if (mode === 'instrument' && channelId != null) {
        info.linkedChannelId = channelId;
        const channel = project.channels.find((candidate) => candidate.id === channelId);
        if (channel) {
          channel.mixerTrack = Math.max(0, Math.min(project.mixerTracks.length - 1, trackIndex));
        }
      } else if (mode !== 'instrument') {
        info.linkedChannelId = null;
      }
    });
    if (mode === 'instrument' && channelId != null) store.selectChannel(channelId);
    this.app.toast(
      mode === 'instrument'
        ? `Track ${trackIndex + 1} to instrument (${store.selectedChannel?.name ?? 'channel'})`
        : `Track ${trackIndex + 1} to ${mode}`,
    );
    this.markDirty();
  }

  private playheadTick(): number {
    return this.app.engine.isPlaying ? this.app.engine.positionTicks() : this.app.store.transport.position;
  }

  private sliceClipAt(clipId: number, tick: number): void {
    const store = this.app.store;
    let created: number | null = null;
    store.edit((project) => {
      created = sliceClipAt(project, clipId, this.applySnap(tick, false));
    });
    if (created === null) {
      this.app.toast('Slice needs the playhead inside the clip');
      return;
    }
    store.selectedClipIds = new Set([created]);
    store.emit('selection');
    this.app.toast('Clip sliced');
    this.markDirty();
  }

  private makeClipUnique(clipId: number): void {
    const store = this.app.store;
    let created: number | null = null;
    store.edit((project) => {
      created = makeClipUnique(project, clipId);
    });
    if (created !== null) {
      this.app.toast('Clip now has its own pattern');
      store.emit('pattern');
      this.markDirty();
    }
  }

  private renameClipPattern(patternId: number): void {
    const store = this.app.store;
    const pattern = store.project.patterns.find((p) => p.id === patternId);
    if (!pattern) return;
    promptText({
      title: 'Rename pattern',
      label: 'Pattern name',
      value: pattern.name,
      confirmLabel: 'Rename',
      validate: (value) => (value.trim() ? null : 'A pattern needs a name'),
      onAccept: (value) => {
        store.edit(() => {
          pattern.name = value.trim();
        });
        this.markDirty();
      },
    });
  }

  private clonePatternFrom(patternId: number): void {
    const store = this.app.store;
    const source = store.project.patterns.find((p) => p.id === patternId);
    if (!source) return;
    let created = 0;
    store.edit((project) => {
      const pattern = createPattern(project, `${source.name} copy`);
      pattern.bars = source.bars;
      pattern.autoLength = source.autoLength;
      pattern.lanes = structuredClone(source.lanes);
      for (const lane of Object.values(pattern.lanes)) {
        for (const note of lane.notes) note.id = project.nextId++;
      }
      created = pattern.id;
    });
    if (created) {
      store.setPattern(created);
      this.app.toast('Pattern cloned');
    }
  }

  private onWheel(event: WheelEvent): void {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const rect = this.overlayCanvas.getBoundingClientRect();
      this.zoomBy(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - rect.left);
      return;
    }
    if (event.shiftKey) {
      this.scrollX = Math.max(0, this.scrollX + (event.deltaY > 0 ? 1 : -1) * TICKS_PER_BAR);
    } else {
      const maxScrollY = Math.max(0, PLAYLIST_TRACK_COUNT * this.trackH - (this.height - LAY.rulerH));
      this.scrollY = clamp(this.scrollY + Math.sign(event.deltaY) * 30, 0, maxScrollY);
    }
    this.scheduleViewSave();
    this.markDirty();
  }

  /** Delete selected clips / clear selection - called from the global key handler. */
  handleKey(event: KeyboardEvent): boolean {
    const store = this.app.store;
    const ctrl = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (ctrl && key === 'a') {
      store.selectedClipIds = new Set(store.project.clips.map((c) => c.id));
      store.selectedAutomationIds = new Set(store.project.automationClips.map((c) => c.id));
      store.selectedAudioIds = new Set(store.project.audioClips.map((c) => c.id));
      store.emit('selection');
      this.markDirty();
      return true;
    }
    if (ctrl && (key === 'c' || key === 'x') && store.selectedClipIds.size > 0) {
      const clip = copyClips(store.project, store.selectedClipIds);
      if (!clip) return false;
      store.clipboard = clip;
      if (key === 'x') {
        const ids = new Set(store.selectedClipIds);
        store.edit((project) => {
          project.clips = project.clips.filter((c) => !ids.has(c.id));
        });
        store.selectedClipIds.clear();
        store.emit('selection');
      }
      this.app.toast(key === 'c' ? `Copied ${clip.clips.length} clip(s)` : 'Cut clips');
      this.markDirty();
      return true;
    }
    if (ctrl && (key === 'c' || key === 'x') && store.selectedClipIds.size === 0) {
      const audio = copyAudioClips(store.project, store.selectedAudioIds);
      const automation = audio ? null : copyAutomationClips(store.project, store.selectedAutomationIds);
      const payload = audio ?? automation;
      if (!payload) return false;
      store.clipboard = payload;
      if (key === 'x') {
        const ids = new Set(store.selectedAudioIds);
        const autoIds = new Set(store.selectedAutomationIds);
        store.edit((project) => {
          project.audioClips = project.audioClips.filter((clip) => !ids.has(clip.id));
          project.automationClips = project.automationClips.filter((clip) => !autoIds.has(clip.id));
        });
        store.selectedAudioIds.clear();
        store.selectedAutomationIds.clear();
        store.emit('selection');
      }
      this.app.toast(key === 'c' ? `Copied ${payload.clips.length} clip(s)` : 'Cut clips');
      this.markDirty();
      return true;
    }
    if (ctrl && key === 'v') {
      const clip = store.clipboard;
      if (clip?.kind === 'audioClips' || clip?.kind === 'automationClips') {
        const atTick = this.app.engine.isPlaying ? this.app.engine.positionTicks() : store.transport.position;
        let created: number[] = [];
        store.edit((project) => {
          created = clip.kind === 'audioClips' ? pasteAudioClips(project, clip, atTick) : pasteAutomationClips(project, clip, atTick);
        });
        if (clip.kind === 'audioClips') store.selectedAudioIds = new Set(created);
        else store.selectedAutomationIds = new Set(created);
        store.emit('selection');
        this.app.toast(`Pasted ${created.length} clip(s)`);
        this.markDirty();
        return true;
      }
      if (!clip || clip.kind !== 'clips') return false;
      const atTick = this.app.engine.isPlaying ? this.app.engine.positionTicks() : store.transport.position;
      let created: number[] = [];
      store.edit((project) => {
        created = pasteClips(project, clip, { atTick });
      });
      store.selectedClipIds = new Set(created);
      store.emit('selection');
      this.app.toast(`Pasted ${created.length} clip(s)`);
      this.markDirty();
      return true;
    }
    if (ctrl && key === 'd' && store.selectedClipIds.size === 0) {
      const audio = store.project.audioClips.filter((clip) => store.selectedAudioIds.has(clip.id));
      const automation = store.project.automationClips.filter((clip) => store.selectedAutomationIds.has(clip.id));
      if (audio.length === 0 && automation.length === 0) return false;
      const starts = [...audio.map((clip) => clip.start), ...automation.map((clip) => clip.start)];
      const ends = [...audio.map((clip) => clip.start + clip.length), ...automation.map((clip) => clip.start + clip.length)];
      const delta = Math.max(...ends) - Math.min(...starts);
      const createdAudio: number[] = [];
      const createdAutomation: number[] = [];
      store.edit((project) => {
        for (const clip of audio) {
          const id = project.nextId++;
          project.audioClips.push({ ...structuredClone(clip), id, start: clip.start + delta });
          createdAudio.push(id);
        }
        for (const clip of automation) {
          const id = project.nextId++;
          project.automationClips.push({ ...structuredClone(clip), id, start: clip.start + delta });
          createdAutomation.push(id);
        }
      });
      store.selectedAudioIds = new Set(createdAudio);
      store.selectedAutomationIds = new Set(createdAutomation);
      store.emit('selection');
      this.app.toast(`Duplicated ${createdAudio.length + createdAutomation.length} clip(s)`);
      this.markDirty();
      return true;
    }
    if (ctrl && key === 'd' && store.selectedClipIds.size > 0) {
      const clip = copyClips(store.project, store.selectedClipIds);
      if (!clip) return false;
      const spanEnd = Math.max(...clip.clips.map((c) => c.start + c.length));
      let created: number[] = [];
      store.edit((project) => {
        created = pasteClips(project, clip, { atTick: spanEnd });
      });
      store.selectedClipIds = new Set(created);
      store.emit('selection');
      this.app.toast(`Duplicated ${created.length} clip(s)`);
      this.markDirty();
      return true;
    }
    if (!ctrl && !event.altKey && store.selectedClipIds.size > 0) {
      if (key === 's') {
        const playhead = this.applySnap(this.playheadTick(), false);
        for (const id of [...store.selectedClipIds]) this.sliceClipAt(id, playhead);
        return true;
      }
      if (key === 'u') {
        for (const id of [...store.selectedClipIds]) this.makeClipUnique(id);
        return true;
      }
    }
    if (event.key === 'Escape') {
      if (
        store.selectedClipIds.size === 0 &&
        store.selectedAutomationIds.size === 0 &&
        store.selectedAudioIds.size === 0
      ) {
        return false;
      }
      store.selectedClipIds.clear();
      store.selectedAutomationIds.clear();
      store.selectedAudioIds.clear();
      store.emit('selection');
      this.markDirty();
      return true;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      let changed = false;
      if (store.selectedClipIds.size > 0) {
        const ids = new Set(store.selectedClipIds);
        store.edit((project) => {
          project.clips = project.clips.filter((c) => !ids.has(c.id));
        });
        store.selectedClipIds.clear();
        changed = true;
      }
      if (store.selectedAutomationIds.size > 0) {
        this.deleteSelectedAutomation();
        changed = true;
      }
      if (store.selectedAudioIds.size > 0) {
        this.deleteSelectedAudio();
        changed = true;
      }
      if (changed) {
        store.emit('selection');
        this.markDirty();
      }
      return changed;
    }
    return false;
  }

  debug(): Record<string, unknown> {
    return {
      pxPerTick: this.pxPerTick,
      scrollX: this.scrollX,
      scrollY: this.scrollY,
      clipRects: this.app.store.project.clips.map((clip) => ({
        id: clip.id,
        patternId: clip.patternId,
        track: clip.track,
        x: Math.round(this.tickToX(clip.start)),
        y: Math.round(this.trackToY(clip.track)),
        w: Math.round(clip.length * this.pxPerTick),
      })),
    };
  }
}
