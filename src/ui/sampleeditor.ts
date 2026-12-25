import type { AppCtx } from '../app/actions';
import { PPQ } from '../core/constants';
import { freePlaylistTrack } from '../core/automation';
import { promptText } from './dialog';
import { openMenu, type MenuItem } from './menu';
import { C, onThemeChange, rgba } from './theme';
import { el } from './dom';
import { icon, iconButton, type IconName } from './icons';
import {
  cloneSample,
  copyRegion,
  extractSample,
  fadeSample,
  normalizeSample,
  pasteAt,
  regionPeak,
  reverseSample,
  sampleFrames,
  sampleToBuffer,
  silenceSample,
  sliceSample,
  type EditableSample,
} from '../audio/sampleedit';

const MAX_LOCAL_UNDO = 30;
const MAX_LOCAL_UNDO_BYTES = 64 * 1024 * 1024;

function sampleBytes(sample: EditableSample): number {
  let bytes = 0;
  for (const ch of sample.channels) bytes += ch.byteLength;
  return bytes;
}

function pushBounded(stack: EditableSample[], entry: EditableSample): void {
  stack.push(entry);
  let total = 0;
  for (const item of stack) total += sampleBytes(item);
  while (stack.length > 1 && (stack.length > MAX_LOCAL_UNDO || total > MAX_LOCAL_UNDO_BYTES)) {
    const dropped = stack.shift();
    if (dropped) total -= sampleBytes(dropped);
  }
}

/**
 * Edison-style destructive sample editor: select a region, trim, normalise,
 * reverse, silence, fade, copy/paste, then use the result as the channel sample,
 * place it on the playlist or save it as a new user sample.
 */
export class SampleEditor {
  readonly root: HTMLDivElement;
  private readonly app: AppCtx;
  private readonly sampleId: string;
  private sample: EditableSample;
  private readonly original: EditableSample;
  private readonly undoStack: EditableSample[] = [];
  private readonly redoStack: EditableSample[] = [];
  private clipboard: EditableSample | null = null;
  private selection: { start: number; end: number } | null = null;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx2d: CanvasRenderingContext2D;
  private readonly info: HTMLElement;
  private preview: AudioBufferSourceNode | null = null;
  private dragMode: 'new' | 'move' | 'edge-start' | 'edge-end' | null = null;
  private dragAnchor = 0;
  private dragOriginal: { start: number; end: number } | null = null;
  private hoverEdge: 'start' | 'end' | null = null;
  private hoverInside = false;
  private keyHandler: ((event: KeyboardEvent) => void) | null = null;
  private readonly closeEditor: () => void;

  constructor(app: AppCtx, sampleId: string, onClose: () => void) {
    this.app = app;
    this.sampleId = sampleId;
    this.closeEditor = onClose;
    const buffer = app.engine.bank.get(sampleId);
    if (!buffer) throw new Error(`Sample ${sampleId} is not loaded`);
    this.sample = extractSample(buffer);
    this.original = cloneSample(this.sample);
    this.selection = null;

    this.root = el('div', { className: 'sample-editor' });
    const head = el('div', { className: 'se-head', attrs: { 'data-window-head': '1' } });
    head.append(
      el('div', { className: 'se-title', text: `SAMPLE EDITOR - ${sampleId.replace('user:', '')}` }),
      el('div', { className: 'se-head-hint' }),
    );
    const close = iconButton('close', { className: 'tiny', title: 'Close sample editor (Esc)' });
    close.addEventListener('click', () => this.close());
    head.append(close);
    this.canvas = el('canvas', { className: 'se-wave' }) as HTMLCanvasElement;
    this.canvas.width = 680;
    this.canvas.height = 200;
    this.ctx2d = this.canvas.getContext('2d')!;
    this.info = el('div', { className: 'se-info' });
    const actions = el('div', { className: 'se-actions' });
    this.root.append(head, this.canvas, this.info, actions);
    document.body.append(this.root);
    const width = Math.min(700, window.innerWidth - 24);
    this.root.style.width = `${width}px`;
    this.root.style.left = `${Math.max(8, (window.innerWidth - width) / 2)}px`;
    this.root.style.top = `${Math.max(70, (window.innerHeight - 380) / 2)}px`;

    const action = (label: string, onClick: () => void, title?: string, iconName?: IconName): HTMLButtonElement => {
      const btn = el('button', { className: 'btn small-btn', type: 'button', title: title ?? label });
      if (iconName) {
        btn.classList.add('icon-text-btn');
        btn.append(icon(iconName, 11), document.createTextNode(` ${label}`));
      }
      else btn.textContent = label;
      btn.addEventListener('click', onClick);
      actions.append(btn);
      return btn;
    };
    action('Selection', () => this.previewSelection(), 'Play the selected region', 'play');
    action('Stop', () => this.stopPreview());
    action('Trim', () => this.commit('Trim sample', sliceSample(this.sample, this.effectiveSelection().start, this.effectiveSelection().end)));
    action('Normalize', () => this.commit('Normalize sample', normalizeSample(this.sample)));
    action('Reverse', () => this.commit('Reverse sample', reverseSample(this.sample)));
    action('Silence', () => this.commit('Silence selection', silenceSample(this.sample, this.effectiveSelection().start, this.effectiveSelection().end)));
    action('Fade in', () => this.commit('Fade in', fadeSample(this.sample, 'in', this.effectiveSelection().start, this.effectiveSelection().end)));
    action('Fade out', () => this.commit('Fade out', fadeSample(this.sample, 'out', this.effectiveSelection().start, this.effectiveSelection().end)));
    action('Copy', () => {
      this.clipboard = copyRegion(this.sample, this.effectiveSelection().start, this.effectiveSelection().end);
      this.app.toast('Selection copied');
    });
    action('Paste', () => {
      if (!this.clipboard) {
        this.app.toast('Nothing copied yet');
        return;
      }
      this.commit('Paste into sample', pasteAt(this.sample, this.clipboard, this.effectiveSelection().start));
    }, 'Paste at the selection start (replaces, grows at the end)');
    action('Undo', () => this.undoEdit(), 'Undo the last sample edit (Ctrl+Z)');
    action('Redo', () => this.redoEdit(), 'Redo the last undone sample edit (Ctrl+Shift+Z / Ctrl+Y)');
    action('New sample…', () => this.saveCopy(), 'Save the edited waveform as a new user sample');
    action('Use in channel', () => this.useInChannel(), 'Assign this sample to the selected sampler channel');
    action('Place at playhead', () => this.placeOnPlaylist(), 'Create an audio clip at the transport position');
    action('Reset', () => {
      this.undoStack.push(cloneSample(this.sample));
      this.redoStack.length = 0;
      this.sample = cloneSample(this.original);
      this.writeSample();
      this.selection = null;
      this.render();
    }, 'Restore the waveform as it was when the editor opened');

    this.canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      try {
        this.canvas.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointers may not support capture.
      }
      const frame = this.eventFrame(event);
      const sel = this.selection;
      if (sel) {
        const edge = this.edgeAt(frame);
        if (edge) {
          this.dragMode = edge === 'start' ? 'edge-start' : 'edge-end';
          this.dragOriginal = { start: sel.start, end: sel.end };
          this.render();
          return;
        }
        if (frame >= sel.start && frame <= sel.end) {
          this.dragMode = 'move';
          this.dragAnchor = frame;
          this.dragOriginal = { start: sel.start, end: sel.end };
          this.canvas.style.cursor = 'grabbing';
          this.render();
          return;
        }
      }
      this.dragMode = 'new';
      this.dragAnchor = frame;
      this.selection = { start: frame, end: frame };
      this.render();
    });
    this.canvas.addEventListener('pointermove', (event) => {
      const frame = this.eventFrame(event);
      if (this.dragMode) {
        if (this.dragMode === 'new') {
          this.selection = { start: Math.min(this.dragAnchor, frame), end: Math.max(this.dragAnchor, frame) };
        } else if (this.dragMode === 'move' && this.dragOriginal) {
          const frames = sampleFrames(this.sample);
          const length = this.dragOriginal.end - this.dragOriginal.start;
          const start = Math.max(
            0,
            Math.min(Math.max(0, frames - length), this.dragOriginal.start + frame - this.dragAnchor),
          );
          this.selection = { start, end: start + length };
        } else if ((this.dragMode === 'edge-start' || this.dragMode === 'edge-end') && this.dragOriginal) {
          const frames = sampleFrames(this.sample);
          if (this.dragMode === 'edge-start') {
            this.selection = {
              start: Math.max(0, Math.min(frame, this.dragOriginal.end - 1)),
              end: this.dragOriginal.end,
            };
          } else {
            this.selection = {
              start: this.dragOriginal.start,
              end: Math.max(this.dragOriginal.start + 1, Math.min(frames, frame)),
            };
          }
        }
        this.render();
        return;
      }
      const edge = this.selection ? this.edgeAt(frame) : null;
      const inside = !edge && !!this.selection && frame >= this.selection.start && frame <= this.selection.end;
      if (edge !== this.hoverEdge || inside !== this.hoverInside) {
        this.hoverEdge = edge;
        this.hoverInside = inside;
        this.render();
      }
      this.canvas.style.cursor = edge ? 'ew-resize' : inside ? 'grab' : 'crosshair';
    });
    const finishPointer = (): void => {
      if (!this.dragMode) return;
      if (this.dragMode === 'new') {
        const sel = this.selection;
        if (!sel || sel.end - sel.start < 2) this.selection = null;
      }
      this.dragMode = null;
      this.dragOriginal = null;
      this.hoverEdge = null;
      this.hoverInside = false;
      this.canvas.style.cursor = 'crosshair';
      this.render();
    };
    this.canvas.addEventListener('pointerup', finishPointer);
    this.canvas.addEventListener('pointercancel', finishPointer);
    this.canvas.addEventListener('pointerleave', () => {
      if (this.dragMode) return;
      if (this.hoverEdge || this.hoverInside) {
        this.hoverEdge = null;
        this.hoverInside = false;
        this.canvas.style.cursor = 'crosshair';
        this.render();
      }
    });
    this.canvas.addEventListener('dblclick', () => this.selectAll());
    this.canvas.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const items: MenuItem[] = [
        {
          label: 'Unselect',
          disabled: !this.selection,
          action: () => {
            this.selection = null;
            this.hoverEdge = null;
            this.hoverInside = false;
            this.canvas.style.cursor = 'crosshair';
            this.render();
          },
        },
        { label: 'Select all', action: () => this.selectAll() },
      ];
      openMenu(items, event.clientX, event.clientY);
    });
    head.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
      const rect = this.root.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const move = (pointer: PointerEvent): void => {
        this.root.style.left = `${Math.max(0, Math.min(window.innerWidth - 120, rect.left + pointer.clientX - startX))}px`;
        this.root.style.top = `${Math.max(0, Math.min(window.innerHeight - 60, rect.top + pointer.clientY - startY))}px`;
      };
      const up = (): void => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    this.keyHandler = (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (document.querySelector('.dialog-backdrop')) return;
      const ctrl = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (ctrl && key === 'z') {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) this.redoEdit();
        else this.undoEdit();
      } else if (ctrl && key === 'y') {
        event.preventDefault();
        event.stopPropagation();
        this.redoEdit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.close();
      }
    };
    document.addEventListener('keydown', this.keyHandler, true);
    this.root.tabIndex = -1;
    const offTheme = onThemeChange(() => {
      if (this.root.isConnected) this.render();
      else offTheme();
    });
    this.render();
    this.root.focus();
  }

  close(): void {
    if (this.keyHandler) {
      document.removeEventListener('keydown', this.keyHandler, true);
      this.keyHandler = null;
    }
    this.selection = null;
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.clipboard = null;
    this.stopPreview();
    this.root.remove();
    this.closeEditor();
  }

  private eventFrame(event: PointerEvent): number {
    const rect = this.canvas.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
    return Math.round(ratio * sampleFrames(this.sample));
  }

  /** Which selection edge (if any) is within ~6 CSS px of the pointer. */
  private edgeAt(frame: number): 'start' | 'end' | null {
    if (!this.selection) return null;
    const rect = this.canvas.getBoundingClientRect();
    const frames = sampleFrames(this.sample);
    const tolerance = Math.max(1, (6 / Math.max(1, rect.width)) * frames);
    const startDist = Math.abs(frame - this.selection.start);
    const endDist = Math.abs(frame - this.selection.end);
    const startHit = startDist <= tolerance;
    const endHit = endDist <= tolerance;
    if (startHit && endHit) return startDist <= endDist ? 'start' : 'end';
    if (startHit) return 'start';
    if (endHit) return 'end';
    return null;
  }

  /** Selection used by destructive commands; no selection means the whole sample. */
  private effectiveSelection(): { start: number; end: number } {
    const frames = sampleFrames(this.sample);
    if (!this.selection) return { start: 0, end: frames };
    const start = Math.max(0, Math.min(frames, Math.round(this.selection.start)));
    const end = Math.max(start, Math.min(frames, Math.round(this.selection.end)));
    return { start, end };
  }

  private clampSelection(): void {
    if (!this.selection) return;
    const frames = sampleFrames(this.sample);
    const start = Math.max(0, Math.min(frames, this.selection.start));
    const end = Math.max(start, Math.min(frames, this.selection.end));
    this.selection = end - start < 2 ? null : { start, end };
  }

  private selectAll(): void {
    this.selection = { start: 0, end: sampleFrames(this.sample) };
    this.render();
  }

  private previewSelection(): void {
    this.stopPreview();
    const selection = this.effectiveSelection();
    const start = selection.start / this.sample.sampleRate;
    const duration = Math.max(0.01, (selection.end - selection.start) / this.sample.sampleRate);
    this.preview = this.app.engine.previewSampleRegion(this.sampleId, start, duration);
  }

  private stopPreview(): void {
    if (!this.preview) return;
    try {
      this.preview.stop();
    } catch {
      // already stopped
    }
    this.preview = null;
  }

  private commit(label: string, next: EditableSample): void {
    pushBounded(this.undoStack, cloneSample(this.sample));
    this.redoStack.length = 0;
    this.sample = next;
    this.writeSample();
    this.clampSelection();
    this.app.toast(label);
    this.render();
  }

  private undoEdit(): void {
    const previous = this.undoStack.pop();
    if (!previous) {
      this.app.toast('Nothing to undo in the sample editor');
      return;
    }
    pushBounded(this.redoStack, cloneSample(this.sample));
    this.sample = previous;
    this.writeSample();
    this.clampSelection();
    this.app.toast('Sample edit undone');
    this.render();
  }

  private redoEdit(): void {
    const next = this.redoStack.pop();
    if (!next) {
      this.app.toast('Nothing to redo in the sample editor');
      return;
    }
    pushBounded(this.undoStack, cloneSample(this.sample));
    this.sample = next;
    this.writeSample();
    this.clampSelection();
    this.app.toast('Sample edit redone');
    this.render();
  }

  private writeSample(): void {
    const ctx = this.app.engine.ctx;
    if (!ctx) return;
    this.app.engine.bank.addBuffer(this.sampleId, sampleToBuffer(ctx, this.sample));
    this.app.engine.invalidateSample(this.sampleId);
  }

  private saveCopy(): void {
    const ctx = this.app.engine.ctx;
    if (!ctx) return;
    promptText({
      title: 'Save edited sample',
      label: 'New sample name',
      value: `${this.sampleId.replace(/^user:/, '')} edit`,
      confirmLabel: 'Save',
      validate: (value) => (value.trim() ? null : 'Enter a name'),
      onAccept: (value) => {
        const id = `user:${value.trim().replace(/\s+/g, '-')}`;
        this.app.engine.bank.addBuffer(id, sampleToBuffer(ctx, this.sample));
        this.app.store.emit('all');
        this.app.toast(`Saved ${value.trim()} as a new user sample`);
      },
    });
  }

  private useInChannel(): void {
    const channel = this.app.store.selectedChannel;
    if (!channel) {
      this.app.toast('Select a sampler or slicer channel first');
      return;
    }
    if (channel.kind === 'synth') {
      this.app.toast('Plugin type is fixed - select a sampler/slicer channel (or replace the channel)');
      return;
    }
    this.app.store.edit(() => {
      channel.sampleId = this.sampleId;
    }, 'Assign edited sample');
    this.app.engine.sync(this.app.store.project);
    this.app.toast(`${channel.name} now uses the edited sample`);
  }

  private placeOnPlaylist(): void {
    const store = this.app.store;
    const project = store.project;
    const seconds = sampleFrames(this.sample) / this.sample.sampleRate;
    const length = Math.max(PPQ / 4, Math.round(seconds * (project.bpm / 60) * PPQ));
    const atTick = Math.max(0, Math.round(store.transport.position));
    let created = 0;
    store.edit((p) => {
      created = p.nextId++;
      p.audioClips.push({
        id: created,
        track: freePlaylistTrack(p, atTick, length),
        start: atTick,
        length,
        sampleId: this.sampleId,
        offset: 0,
        gain: 1,
        reversed: false,
        stretch: 1,
        pitch: 0,
        fadeIn: 0,
        fadeOut: 0,
      });
    }, 'Place sample on playlist');
    store.selectedAudioIds = new Set([created]);
    store.emit('selection');
    this.app.toast('Edited sample placed on the playlist');
  }

  private render(): void {
    const ctx = this.ctx2d;
    const width = this.canvas.width;
    const height = this.canvas.height;
    ctx.fillStyle = C.scopeBg;
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = rgba(C.text, 0.1);
    ctx.beginPath();
    ctx.moveTo(0, height / 2 + 0.5);
    ctx.lineTo(width, height / 2 + 0.5);
    ctx.stroke();
    const frames = sampleFrames(this.sample);
    const perPixel = Math.max(1, frames / width);
    const channel = this.sample.channels[0]!;
    ctx.strokeStyle = C.text;
    ctx.lineWidth = 1;
    for (let x = 0; x < width; x += 1) {
      const start = Math.floor(x * perPixel);
      const end = Math.min(frames, Math.floor((x + 1) * perPixel));
      let minimum = 1;
      let maximum = -1;
      for (let i = start; i < end; i += 1) {
        const value = channel[i] ?? 0;
        minimum = Math.min(minimum, value);
        maximum = Math.max(maximum, value);
      }
      if (end <= start) {
        minimum = maximum = channel[start] ?? 0;
      }
      const mid = height / 2;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, mid - maximum * (height / 2 - 6));
      ctx.lineTo(x + 0.5, mid - minimum * (height / 2 - 6));
      ctx.stroke();
    }
    const sel = this.selection;
    if (sel) {
      const startX = (sel.start / Math.max(1, frames)) * width;
      const endX = (sel.end / Math.max(1, frames)) * width;
      ctx.fillStyle = rgba(C.accent, 0.12);
      ctx.fillRect(startX, 0, Math.max(1, endX - startX), height);
      const drawEdge = (x: number, active: boolean): void => {
        ctx.strokeStyle = active ? C.white : rgba(C.accent, 0.95);
        ctx.lineWidth = active ? 2 : 1.2;
        ctx.beginPath();
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, height);
        ctx.stroke();
        ctx.fillStyle = active ? C.white : C.accent;
        ctx.fillRect(x - 2, 0, 4, 9);
        ctx.fillRect(x - 2, height - 9, 4, 9);
      };
      drawEdge(startX, this.hoverEdge === 'start' || this.dragMode === 'edge-start');
      drawEdge(endX, this.hoverEdge === 'end' || this.dragMode === 'edge-end');
      if (this.hoverInside && !this.hoverEdge && !this.dragMode) {
        ctx.strokeStyle = rgba(C.accent, 0.65);
        ctx.lineWidth = 1;
        ctx.strokeRect(startX + 0.5, 0.5, Math.max(1, endX - startX - 1), height - 1);
      }
    }

    const seconds = frames / this.sample.sampleRate;
    const selection = this.effectiveSelection();
    const peak = regionPeak(this.sample, selection.start, selection.end);
    this.info.dataset.selection = this.selection ? `${Math.round(this.selection.start)},${Math.round(this.selection.end)}` : '';
    this.info.textContent = `${seconds.toFixed(3)} s · ${this.sample.sampleRate} Hz · ${this.sample.channels.length} ch · ${
      this.selection
        ? `selection ${(this.selection.start / this.sample.sampleRate).toFixed(3)}–${(this.selection.end / this.sample.sampleRate).toFixed(3)} s`
        : 'no selection'
    } · peak ${peak.toFixed(3)} · undo ${this.undoStack.length} · redo ${this.redoStack.length}`;
  }
}
