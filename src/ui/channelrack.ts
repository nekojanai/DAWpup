import { BUILTIN_SAMPLES } from '../core/project';
import { CHANNEL_COLORS, TICKS_PER_STEP } from '../core/constants';
import { notesInStep, patternLengthBars, patternLengthTicks, setStepMute, snapTicksFor } from '../core/notes';
import type { Channel } from '../core/types';
import { copySteps, pasteSteps, type StepsClipboard } from '../core/clipboard';
import { clamp } from '../core/util';
import type { AppCtx } from '../app/actions';
import * as A from '../app/actions';
import { Panel, label, roundRect, truncate } from './canvas';
import { el } from './dom';
import { iconButton } from './icons';
import { openMenu, type MenuItem } from './menu';
import { C, font, mix, rgba } from './theme';
import { promptText } from './dialog';

const RD = {
  headerH: 24,
  rowH: 46,
  muteX: 8,
  panX: 26,
  volX: 54,
  routeX: 82,
  selX: 108,
  btnX: 118,
  btnW: 108,
  stepsX: 234,
};

interface RackLayout {
  stepW: number;
  totalSteps: number;
  rowsAreaH: number;
  maxStepScroll: number;
}

type Region = 'mute' | 'pan' | 'vol' | 'route' | 'selector' | 'button' | 'step' | 'none';

interface Hit {
  region: Region;
  index: number;
  step: number;
}

interface DragState {
  kind: 'pan' | 'vol' | 'route' | 'paint' | 'erase' | 'selector' | 'velocity' | 'reorder';
  index: number;
  startY: number;
  startValue: number;
  lastStep: number;
  moved: boolean;
  /** Starting velocities for a right-drag velocity edit on a step. */
  velocities?: Map<number, number>;
}

export class ChannelRackPanel extends Panel {
  private readonly app: AppCtx;
  private layout: RackLayout = { stepW: 12, totalSteps: 16, rowsAreaH: 400, maxStepScroll: 0 };
  private scrollY = 0;
  private stepScroll = 0;
  private hover: Hit | null = null;
  private drag: DragState | null = null;
  private lastChannelSelection = '';
  private filter = '';
  private filterInput: HTMLInputElement;

  constructor(ctx: AppCtx) {
    const filterInput = el('input', {
      className: 'rack-filter',
      attrs: { type: 'search', placeholder: 'Filter channels…', 'aria-label': 'Filter channels by name' },
    });
    filterInput.title = 'Filter channels by name (Ctrl+F)';
    const addBtn = el('button', { className: 'btn tiny-btn', text: '+ Add', title: 'Add a channel', type: 'button' });
    const barsLabel = el('span', { className: 'rack-bars', text: '4 bars' });
    const barsMinus = iconButton('minus', { className: 'tiny', title: 'Shorter pattern' });
    const barsPlus = iconButton('plus', { className: 'tiny', title: 'Longer pattern' });
    const rollBtn = el('button', { className: 'btn tiny-btn', text: 'Piano Roll', title: 'Open the piano roll for the selected channel', type: 'button' });
    const chanBtn = el('button', { className: 'btn tiny-btn', text: 'Channel', title: 'Channel settings - instrument, filter, envelope, routing', type: 'button' });
    super({
      title: 'Channel Rack',
      className: 'rack-panel',
      actions: [chanBtn, rollBtn, barsMinus, barsLabel, barsPlus, addBtn],
    });
    this.app = ctx;
    this.filterInput = filterInput;
    this.root.append(filterInput);
    const showFilter = (show: boolean): void => {
      filterInput.classList.toggle('is-open', show);
      if (show) {
        filterInput.focus();
        filterInput.select();
      }
    };
    filterInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        filterInput.value = '';
        this.filter = '';
        showFilter(false);
        this.scrollY = 0;
        this.markDirty();
        this.markOverlay();
        event.stopPropagation();
      }
    });
    filterInput.addEventListener('input', () => {
      this.filter = filterInput.value.trim().toLowerCase();
      this.scrollY = 0;
      this.hover = null;
      this.markDirty();
      this.markOverlay();
    });

    addBtn.addEventListener('click', (event) => openMenu(this.addMenu(), event.clientX, event.clientY));
    rollBtn.addEventListener('click', () => ctx.store.openPianoRoll());
    chanBtn.addEventListener('click', () => ctx.store.openChannelSettings());
    barsMinus.addEventListener('click', () => A.setPatternBars(ctx, patternLengthBars(ctx.store.pattern) - 1));
    barsPlus.addEventListener('click', () => A.setPatternBars(ctx, patternLengthBars(ctx.store.pattern) + 1));

    ctx.store.on((topic) => {
      if (topic === 'status') return;
      if (topic === 'selection') {
        // Only a channel-selection change needs a rack repaint; note/clip
        // selections share the same topic and are irrelevant here.
        const selection = `${ctx.store.selectedChannelId}|${[...ctx.store.selectedChannelIds].join(',')}`;
        if (selection === this.lastChannelSelection) return;
        this.lastChannelSelection = selection;
        this.markDirty();
        return;
      }
      const bars = patternLengthBars(ctx.store.pattern);
      const text = `${bars} bar${bars === 1 ? '' : 's'}`;
      if (barsLabel.textContent !== text) barsLabel.textContent = text;
      barsLabel.title =
        ctx.store.pattern.autoLength === false
          ? 'Fixed pattern length - right-click for Auto (follow notes)'
          : 'Auto pattern length (follows the last note) - +/- pins a fixed length';
      if (topic === 'transport') this.markOverlay();
      else this.markDirty();
    });
    barsLabel.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      openMenu(
        [
          { label: 'Auto length (follow notes)', checked: ctx.store.pattern.autoLength !== false, action: () => A.setPatternAutoLength(ctx) },
        ],
        event.clientX,
        event.clientY,
      );
    });

    this.overlayCanvas.addEventListener('pointerleave', () => {
      this.hover = null;
      ctx.store.setHint('');
      this.markOverlay();
    });
  }

  private addMenu(): MenuItem[] {
    const drums = BUILTIN_SAMPLES.filter((s) => s.category === 'Drums');
    const perc = BUILTIN_SAMPLES.filter((s) => s.category !== 'Drums');
    return [
      { label: 'Filter channels…', shortcut: 'Ctrl+F', action: () => this.openFilter() },
      { separator: true },
      { label: 'Synth channel', action: () => A.addChannel(this.app, { name: 'Synth', kind: 'synth' }) },
      { label: 'Sampler channel', action: () => A.addChannel(this.app, { name: 'Sampler', kind: 'sampler', sampleId: null }) },
      { label: 'Slicer channel', action: () => A.addChannel(this.app, { name: 'Slicer', kind: 'slicer', sampleId: 'amenBreak' }) },
      { separator: true },
      {
        label: 'Drums',
        submenu: drums.map((sample) => ({
          label: sample.label,
          action: () => A.addChannel(this.app, { name: sample.label, kind: 'sampler', sampleId: sample.id }),
        })),
      },
      {
        label: 'Percussion & FX',
        submenu: perc.map((sample) => ({
          label: sample.label,
          action: () => A.addChannel(this.app, { name: sample.label, kind: 'sampler', sampleId: sample.id }),
        })),
      },
    ];
  }

  private computeLayout(width: number, height: number): RackLayout {
    const pattern = this.app.store.pattern;
    const totalSteps = Math.max(16, patternLengthBars(pattern) * 16);
    const usable = Math.max(80, width - RD.stepsX - 10);
    const stepW = clamp(usable / totalSteps, 7, 30);
    const rowsAreaH = Math.max(60, height - RD.headerH);
    const maxStepScroll = Math.max(0, totalSteps * stepW - usable);
    return { stepW, totalSteps, rowsAreaH, maxStepScroll };
  }

  /** Open the channel filter box (Ctrl+F / + Add menu). */
  openFilter(): void {
    this.filterInput.classList.add('is-open');
    this.filterInput.focus();
    this.filterInput.select();
  }

  private visibleChannels(): Channel[] {
    const channels = this.app.store.project.channels;
    if (!this.filter) return channels;
    return channels.filter((channel) => channel.name.toLowerCase().includes(this.filter));
  }

  private rowAt(y: number): number {
    if (y < RD.headerH) return -1;
    const index = Math.floor((y - RD.headerH + this.scrollY) / RD.rowH);
    const rows = this.visibleChannels();
    return index >= 0 && index < rows.length ? index : -1;
  }

  private hitTest(x: number, y: number): Hit {
    const { stepW, totalSteps } = this.layout;
    const index = this.rowAt(y);
    if (index < 0) return { region: 'none', index: -1, step: -1 };
    const rowY = RD.headerH + index * RD.rowH - this.scrollY;
    if (y < rowY + 2 || y > rowY + RD.rowH - 2) return { region: 'none', index, step: -1 };
    if (x >= RD.stepsX) {
      const step = Math.floor((x - RD.stepsX + this.stepScroll) / stepW);
      if (step >= 0 && step < totalSteps) return { region: 'step', index, step };
      return { region: 'none', index, step: -1 };
    }
    if (x < RD.panX) return { region: 'mute', index, step: -1 };
    if (x < RD.volX) return { region: 'pan', index, step: -1 };
    if (x < RD.routeX) return { region: 'vol', index, step: -1 };
    if (x < RD.selX) return { region: 'route', index, step: -1 };
    if (x < RD.btnX + RD.btnW) return { region: 'button', index, step: -1 };
    return { region: 'none', index, step: -1 };
  }

  private channelAt(index: number): Channel | undefined {
    return this.visibleChannels()[index];
  }

  private stepsFor(channel: Channel): Array<{ velocity: number; muted: boolean; count: number } | null> {
    const lane = this.app.store.pattern.lanes[String(channel.id)];
    const out = new Array<{ velocity: number; muted: boolean; count: number } | null>(this.layout.totalSteps).fill(null);
    if (!lane) return out;
    for (const note of lane.notes) {
      const step = Math.floor(note.start / TICKS_PER_STEP);
      if (step < 0 || step >= out.length) continue;
      const existing = out[step];
      if (!existing) out[step] = { velocity: note.velocity, muted: Boolean(note.mute), count: 1 };
      else {
        existing.velocity = Math.max(existing.velocity, note.velocity);
        existing.muted = existing.muted && Boolean(note.mute);
        existing.count += 1;
      }
    }
    return out;
  }

  protected override drawContent(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    this.layout = this.computeLayout(width, height);
    const { stepW, totalSteps, rowsAreaH, maxStepScroll } = this.layout;
    this.stepScroll = clamp(this.stepScroll, 0, maxStepScroll);
    const store = this.app.store;
    const project = store.project;

    ctx.fillStyle = C.bg1;
    ctx.fillRect(0, 0, width, height);

    // Scroll clamp.
    const visible = this.visibleChannels();
    const contentH = visible.length * RD.rowH;
    const maxScroll = Math.max(0, contentH - rowsAreaH);
    this.scrollY = clamp(this.scrollY, 0, maxScroll);

    // Header strip.
    ctx.fillStyle = C.bg2;
    ctx.fillRect(0, 0, width, RD.headerH);
    ctx.fillStyle = C.lineSoft;
    ctx.fillRect(0, RD.headerH - 1, width, 1);
    // Column headers stay aligned to their controls and never overlap: the
    // old single "MUTE PAN VOL MIX" string collided with "CHANNEL".
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, Math.min(width, RD.stepsX - 4), RD.headerH);
    ctx.clip();
    label(ctx, 'M', RD.muteX, RD.headerH / 2, C.faint, 8, 600);
    label(ctx, 'PAN', RD.panX + 2, RD.headerH / 2, C.faint, 8, 600);
    label(ctx, 'VOL', RD.volX + 2, RD.headerH / 2, C.faint, 8, 600);
    label(ctx, 'RTE', RD.routeX + 1, RD.headerH / 2, C.faint, 8, 600);
    label(ctx, 'CHANNEL', RD.btnX + 2, RD.headerH / 2, C.faint, 8, 600);
    ctx.restore();
    ctx.save();
    ctx.beginPath();
    ctx.rect(RD.stepsX, 0, width - RD.stepsX, RD.headerH);
    ctx.clip();
    for (let step = 0; step < totalSteps; step += stepW < 10 ? 8 : 4) {
      const x = RD.stepsX + step * stepW - this.stepScroll;
      if (x > width - 6) break;
      if (x < RD.stepsX - 10) continue;
      const isBar = step % 16 === 0;
      label(ctx, isBar ? String(Math.floor(step / 16) + 1) : String((step % 16) / 4 + 1), x + 2, RD.headerH / 2, isBar ? C.dim : C.faint, 8, isBar ? 600 : 500);
    }
    ctx.restore();
    if (maxStepScroll > 0) {
      const trackW = width - RD.stepsX - 8;
      const thumbW = Math.max(20, (trackW * trackW) / (trackW + maxStepScroll));
      const thumbX = RD.stepsX + (this.stepScroll / maxStepScroll) * (trackW - thumbW);
      ctx.fillStyle = rgba(C.text, 0.12);
      roundRect(ctx, RD.stepsX, RD.headerH - 3, trackW, 2, 1);
      ctx.fill();
      ctx.fillStyle = rgba(C.accent, 0.55);
      roundRect(ctx, thumbX, RD.headerH - 3, thumbW, 2, 1);
      ctx.fill();
    }

    const rows = Math.ceil(rowsAreaH / RD.rowH) + 1;
    const firstRow = Math.floor(this.scrollY / RD.rowH);
    for (let i = firstRow; i < Math.min(visible.length, firstRow + rows); i += 1) {
      this.drawRow(ctx, visible[i]!, i, width);
    }

    if (project.channels.length === 0) {
      label(ctx, 'No channels - use “+ Add” to create one', RD.stepsX, rowsAreaH / 2, C.faint, 12, 500, 'center');
    } else if (visible.length === 0) {
      label(ctx, `No channels match “${this.filterInput.value.trim()}”`, RD.stepsX, rowsAreaH / 2, C.faint, 12, 500, 'center');
    }
  }

  private rowRect(index: number): { y: number } {
    return { y: RD.headerH + index * RD.rowH - this.scrollY };
  }

  private drawRow(ctx: CanvasRenderingContext2D, channel: Channel, index: number, width: number): void {
    const store = this.app.store;
    const { stepW, totalSteps } = this.layout;
    const y = this.rowRect(index).y;
    if (y + RD.rowH < RD.headerH) return;
    const selected = store.selectedChannelIds.has(channel.id) || store.selectedChannelId === channel.id;
    const primary = store.selectedChannelId === channel.id;
    const hovered = this.hover?.index === index;
    const rowH = RD.rowH;

    ctx.fillStyle = index % 2 === 0 ? C.bg1 : C.zebra;
    ctx.fillRect(0, y, width, rowH);
    if (selected) {
      ctx.fillStyle = rgba(C.accent, primary ? 0.08 : 0.035);
      ctx.fillRect(0, y, width, rowH);
      ctx.fillStyle = primary ? C.accent : rgba(C.accent, 0.45);
      ctx.fillRect(0, y, 2, rowH);
    } else if (hovered) {
      ctx.fillStyle = rgba(C.text, 0.04);
      ctx.fillRect(0, y, width, rowH);
    }
    ctx.fillStyle = C.lineSoft;
    ctx.fillRect(0, y + rowH - 1, width, 1);

    const cy = y + rowH / 2;
    const audible = channel.mute ? 0.25 : 1;

    // Mute / solo LED.
    const ledX = RD.muteX + 10;
    ctx.beginPath();
    ctx.arc(ledX, cy, 5.5, 0, Math.PI * 2);
    if (channel.mute) {
      ctx.fillStyle = C.off;
      ctx.fill();
      ctx.strokeStyle = rgba(channel.color, 0.4);
    } else {
      ctx.fillStyle = rgba(channel.color, 0.95);
      ctx.fill();
      ctx.strokeStyle = rgba(C.white, 0.25);
    }
    ctx.lineWidth = 1;
    ctx.stroke();
    if (channel.solo) {
      ctx.beginPath();
      ctx.arc(ledX, cy, 8, 0, Math.PI * 2);
      ctx.strokeStyle = C.accent;
      ctx.stroke();
    }

    drawMiniKnob(ctx, RD.panX + 8, cy, 7, (channel.pan + 1) / 2, channel.pan < -0.02 ? C.blue : channel.pan > 0.02 ? C.teal : C.dim);
    drawMiniKnob(ctx, RD.volX + 8, cy, 7, clamp(channel.volume / 1.5, 0, 1), rgba(C.accent, 0.9));

    // Mixer routing.
    const routeX = RD.routeX + 4;
    roundRect(ctx, routeX, cy - 8, 18, 16, 3);
    ctx.fillStyle = C.bg3;
    ctx.fill();
    ctx.strokeStyle = C.line;
    ctx.stroke();
    label(
      ctx,
      channel.mixerTrack < 0 ? '-' : String(channel.mixerTrack + 1),
      routeX + 9,
      cy + 0.5,
      channel.mixerTrack < 0 ? C.faint : C.text,
      9,
      600,
      'center',
    );

    // Channel selector LED.
    const selX = RD.selX + 2;
    roundRect(ctx, selX, y + 8, 4, rowH - 16, 2);
    ctx.fillStyle = selected ? (primary ? C.accent : rgba(C.accent, 0.6)) : rgba(channel.color, 0.25);
    ctx.fill();

    // Channel button.
    const bx = RD.btnX;
    const bw = Math.min(RD.btnW, width - bx - 8);
    const by = y + 5;
    const bh = rowH - 10;
    const grad = ctx.createLinearGradient(0, by, 0, by + bh);
    grad.addColorStop(0, mix(C.bg4, channel.color, selected ? 0.55 : 0.32));
    grad.addColorStop(1, mix(C.bg2, channel.color, selected ? 0.3 : 0.14));
    roundRect(ctx, bx, by, bw, bh, 4);
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = selected ? C.accent : rgba(channel.color, 0.5);
    ctx.lineWidth = selected ? 1.5 : 1;
    ctx.stroke();

    // Little waveform/speaker glyph.
    ctx.save();
    ctx.globalAlpha = audible;
    ctx.strokeStyle = rgba(C.white, 0.65);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < 7; i += 1) {
      const hx = bx + 10 + i * 3;
      const hh = Math.sin(i * 1.6) * 4 + 3;
      ctx.moveTo(hx, cy - hh / 2);
      ctx.lineTo(hx, cy + hh / 2);
    }
    ctx.stroke();
    ctx.font = font(11, 600);
    ctx.fillStyle = channel.mute ? C.faint : C.text;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(truncate(ctx, channel.name, bw - 42), bx + 32, cy + 0.5);
    ctx.restore();

    // Steps.
    const steps = this.stepsFor(channel);
    ctx.save();
    ctx.beginPath();
    ctx.rect(RD.stepsX, y, width - RD.stepsX, rowH);
    ctx.clip();
    for (let step = 0; step < totalSteps; step += 1) {
      const sx = RD.stepsX + step * stepW - this.stepScroll;
      if (sx > width) break;
      if (sx + stepW < RD.stepsX) continue;
      const cellW = Math.max(2, stepW - 1.5);
      const cellH = rowH - 18;
      const cx = sx + 0.75;
      const cyCell = y + 9;
      const beatStart = step % 4 === 0;
      const barStart = step % 16 === 0;
      const cellPath = (): void => roundRect(ctx, cx, cyCell, cellW, cellH, Math.min(2.5, cellW / 3));
      cellPath();
      if (beatStart) ctx.fillStyle = C.stepOn;
      else ctx.fillStyle = C.stepOff;
      ctx.fill();
      const state = steps[step];
      if (state) {
        cellPath();
        const alpha = 0.55 + state.velocity * 0.45;
        const cellGrad = ctx.createLinearGradient(0, cyCell, 0, cyCell + cellH);
        if (state.muted) {
          // Muted steps used to fill with near-black and read as "set but dead".
          // Keep the channel colour visible, dim it, and mark it with a slash
          // plus an M so "muted" and "empty" can never be confused again.
          ctx.fillStyle = rgba(channel.color, 0.24);
          ctx.fill();
          ctx.strokeStyle = rgba(channel.color, 0.75);
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 2]);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.strokeStyle = rgba(C.white, 0.5);
          ctx.beginPath();
          ctx.moveTo(cx + 2, cyCell + cellH - 3);
          ctx.lineTo(cx + cellW - 2, cyCell + 3);
          ctx.stroke();
          if (cellW >= 11) {
            ctx.fillStyle = rgba(C.white, 0.7);
            ctx.font = font(7, 700);
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('M', cx + cellW / 2, cyCell + cellH / 2);
          }
        } else {
          // Set notes on a bar start read as a slightly darker shade of the same colour.
          const base = barStart ? mix(channel.color, C.bg0, 0.22) : channel.color;
          cellGrad.addColorStop(0, rgba(mix(base, C.white, 0.18), Math.min(1, alpha + 0.18)));
          cellGrad.addColorStop(0.55, rgba(base, alpha));
          cellGrad.addColorStop(1, rgba(mix(base, C.bg0, 0.28), alpha));
          ctx.fillStyle = cellGrad;
          ctx.fill();
          ctx.strokeStyle = rgba(mix(base, C.white, 0.35), 0.85);
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = rgba(C.white, 0.35);
          ctx.fillRect(cx + 1, cyCell + 1, Math.max(1, cellW - 2), 1.5);
          if (state.count > 1) {
            ctx.fillStyle = rgba(C.white, 0.9);
            ctx.beginPath();
            ctx.arc(cx + cellW - 3, cyCell + 3, 1.6, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else if (this.hover?.region === 'step' && this.hover.index === index && this.hover.step === step) {
        ctx.fillStyle = rgba(C.white, 0.07);
        ctx.fill();
      }
      if (this.hover?.region === 'step' && this.hover.index === index && this.hover.step === step) {
        ctx.strokeStyle = rgba(C.accent, 0.9);
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      if (barStart) {
        ctx.strokeStyle = rgba(C.text, 0.07);
        ctx.beginPath();
        ctx.moveTo(sx - 0.5, y + 3);
        ctx.lineTo(sx - 0.5, y + rowH - 3);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  protected override drawOverlay(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const store = this.app.store;
    const engine = this.app.engine;

    if (this.hover && this.hover.index >= 0) {
      const y = this.rowRect(this.hover.index).y;
      ctx.fillStyle = rgba(C.accent, 0.08);
      ctx.fillRect(0, y, width, RD.rowH);
    }

    // Channel activity LEDs - overlay so notes can pulse without repainting the grid.
    const visible = this.visibleChannels();
    const firstVisible = Math.max(0, Math.floor(this.scrollY / RD.rowH));
    const lastVisible = Math.min(visible.length - 1, firstVisible + Math.ceil(this.layout.rowsAreaH / RD.rowH));
    for (let index = firstVisible; index <= lastVisible; index += 1) {
      const channel = visible[index];
      if (!channel) continue;
      const level = engine.channelActivity(channel.id);
      if (level <= 0.01) continue;
      const row = this.rowRect(index);
      const selX = RD.selX + 2;
      // Soft glow drawn as a translucent shape instead of canvas shadowBlur:
      // shadows are very slow on software-composited browsers and several
      // channels are usually lit at once while a song plays.
      ctx.fillStyle = rgba(channel.color, Math.min(0.28, level * 0.28));
      roundRect(ctx, selX - 3, row.y + 5, 10, RD.rowH - 10, 4);
      ctx.fill();
      roundRect(ctx, selX, row.y + 8, 4, RD.rowH - 16, 2);
      ctx.fillStyle = rgba(channel.color, Math.min(1, 0.32 + level * 0.68));
      ctx.fill();
      ctx.beginPath();
      ctx.arc(selX + 2, row.y + RD.rowH / 2, 4 + level * 2.5, 0, Math.PI * 2);
      ctx.fillStyle = rgba(channel.color, level * 0.3);
      ctx.fill();
    }

    // Playhead (pattern mode only - in song mode the rack shows the pattern, not the timeline).
    if (engine.isPlaying && store.transport.mode === 'pattern') {
      const pattern = store.pattern;
      const len = patternLengthTicks(pattern);
      const pos = engine.positionTicks() % len;
      const step = pos / TICKS_PER_STEP;
      const x = RD.stepsX + step * this.layout.stepW - this.stepScroll;
      if (x >= RD.stepsX && x <= width) {
        const grad = ctx.createLinearGradient(x - 6, 0, x + 6, 0);
        grad.addColorStop(0, rgba(C.accent, 0));
        grad.addColorStop(0.5, rgba(C.accent, 0.55));
        grad.addColorStop(1, rgba(C.accent, 0));
        ctx.fillStyle = grad;
        ctx.fillRect(x - 6, RD.headerH, 12, height - RD.headerH);
        ctx.fillStyle = C.accent;
        ctx.fillRect(x - 0.75, RD.headerH, 1.5, height - RD.headerH);
      }
    }

    // Scrollbar hint.
    const contentH = this.visibleChannels().length * RD.rowH;
    if (contentH > this.layout.rowsAreaH) {
      const trackH = height - RD.headerH;
      const thumbH = Math.max(24, (this.layout.rowsAreaH / contentH) * trackH);
      const maxScroll = contentH - this.layout.rowsAreaH;
      const top = RD.headerH + (this.scrollY / Math.max(1, maxScroll)) * (trackH - thumbH);
      ctx.fillStyle = rgba(C.text, 0.1);
      roundRect(ctx, width - 5, top, 3, thumbH, 2);
      ctx.fill();
    }
  }

  protected override wantsOverlayFrame(): boolean {
    return this.app.engine.isPlaying || this.drag !== null || this.app.engine.hasChannelActivity();
  }

  protected override setupInteraction(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('pointerdown', (event) => this.onPointerDown(event));
    canvas.addEventListener('pointermove', (event) => this.onPointerMove(event));
    canvas.addEventListener('pointerup', (event) => this.onPointerUp(event));
    canvas.addEventListener('pointercancel', () => this.finishDrag());
    canvas.addEventListener('dblclick', (event) => this.onDoubleClick(event));
    canvas.addEventListener('contextmenu', (event) => this.onContextMenu(event));
    canvas.addEventListener('wheel', (event) => this.onWheel(event), { passive: false });
  }

  private channelFromHit(hit: Hit): Channel | undefined {
    return this.channelAt(hit.index);
  }

  private onPointerDown(event: PointerEvent): void {
    const point = this.localPoint(event);
    const hit = this.hitTest(point.x, point.y);
    this.hover = hit;
    const store = this.app.store;

    if (event.button === 1) {
      const channel = this.channelFromHit(hit);
      if (channel && hit.region === 'pan') {
        store.edit(() => { channel.pan = 0; });
        return;
      }
      if (channel && hit.region === 'vol') {
        store.edit(() => { channel.volume = 0.8; });
        return;
      }
      if (channel && hit.region === 'route') {
        store.edit(() => { channel.mixerTrack = -1; });
        return;
      }
    }
    if (event.button === 2) {
      const channel = this.channelFromHit(hit);
      if (hit.region === 'selector' && channel) {
        store.selectChannel(channel.id, 'toggle');
        // Hold right and drag down the selector column to add more channels.
        this.beginDrag('selector', hit.index, point.y, 0);
        this.drag!.lastStep = hit.index;
        canvasCapture(canvasFromEvent(event), event);
        this.markDirty();
        return;
      }
      if (hit.region === 'step' && channel) {
        store.selectChannel(channel.id);
        const lane = store.pattern.lanes[String(channel.id)];
        const notes = lane ? notesInStep(lane, hit.step) : [];
        this.beginDrag('velocity', hit.index, point.y, 0);
        this.drag!.lastStep = hit.step;
        this.drag!.velocities = new Map(notes.map((note) => [note.id, note.velocity]));
        canvasCapture(canvasFromEvent(event), event);
        this.markDirty();
      }
      return;
    }
    if (event.button !== 0) return;

    if (hit.region === 'mute') {
      const channel = this.channelFromHit(hit);
      if (!channel) return;
      store.selectChannel(channel.id);
      store.edit(() => {
        if (event.ctrlKey || event.altKey) channel.solo = !channel.solo;
        else channel.mute = !channel.mute;
      });
      this.markDirty();
      return;
    }
    if (hit.region === 'pan' || hit.region === 'vol' || hit.region === 'route') {
      const channel = this.channelFromHit(hit);
      if (!channel) return;
      store.selectChannel(channel.id);
      const startValue =
        hit.region === 'pan' ? channel.pan : hit.region === 'vol' ? channel.volume : channel.mixerTrack;
      this.beginDrag(hit.region, hit.index, point.y, startValue);
      canvasCapture(canvasFromEvent(event), event);
      return;
    }
    if (hit.region === 'button' || hit.region === 'selector') {
      const channel = this.channelFromHit(hit);
      if (!channel) return;
      const mode = event.shiftKey ? 'add' : event.ctrlKey ? 'toggle' : 'replace';
      store.selectChannel(channel.id, mode);
      // Alt-drag reorders the channel in the rack.
      if (event.altKey) {
        this.beginDrag('reorder', hit.index, point.y, 0);
        canvasCapture(canvasFromEvent(event), event);
        this.markDirty();
        return;
      }
      // other-DAW-style: a channel with piano-roll content switches the editor to that
      // channel. A plain click never opens the roll for empty channels, so the
      // rack stays a step sequencer until you actually use the piano roll.
      const lane = store.pattern.lanes[String(channel.id)];
      const hasNotes = (lane?.notes.length ?? 0) > 0;
      if (mode === 'replace' && (store.pianoRollOpen || (hit.region === 'button' && hasNotes))) {
        store.openPianoRoll(channel.id);
      }
      this.markDirty();
      return;
    }
    if (hit.region === 'step') {
      const channel = this.channelFromHit(hit);
      if (!channel) return;
      store.selectChannel(channel.id);
      // other DAWs' two-button steps with left-toggle: clicking an active step turns it
      // off; dragging keeps that direction (erase when started on, paint when not).
      const lane = store.pattern.lanes[String(channel.id)];
      const active = lane ? notesInStep(lane, hit.step).some((note) => !note.mute) : false;
      if (active) {
        this.beginDrag('erase', hit.index, point.y, 0);
        this.applyStepClear(channel, hit.step);
      } else {
        this.beginDrag('paint', hit.index, point.y, 0);
        this.applyStepAdd(channel, hit.step, event);
      }
      canvasCapture(canvasFromEvent(event), event);
      this.markOverlay();
      return;
    }
  }

  private beginDrag(kind: DragState['kind'], index: number, startY: number, startValue: number): void {
    this.app.store.beginGesture();
    this.drag = { kind, index, startY, startValue, lastStep: -1, moved: false };
  }

  private onPointerMove(event: PointerEvent): void {
    const point = this.localPoint(event);
    const hit = this.hitTest(point.x, point.y);
    const previous = this.hover;
    this.hover = hit;
    if (previous?.index !== hit.index || previous?.step !== hit.step || previous?.region !== hit.region) {
      this.markOverlay();
    }
    this.updateHint(hit, point);

    if (!this.drag) {
      if (hit.region === 'pan' || hit.region === 'vol' || hit.region === 'route') this.setCursor('ns-resize');
      else if (hit.region === 'step') this.setCursor('pointer');
      else if (hit.region === 'button') this.setCursor('pointer');
      else if (hit.region === 'mute') this.setCursor('pointer');
      else this.setCursor('default');
      return;
    }

    const drag = this.drag;
    const channel = this.channelAt(drag.index);
    if (!channel) return;
    const dy = drag.startY - point.y;
    if (Math.abs(dy) > 2) drag.moved = true;
    const store = this.app.store;

    if (drag.kind === 'pan') {
      channel.pan = clamp(drag.startValue + dy / 100, -1, 1);
      store.touch('channels');
    } else if (drag.kind === 'vol') {
      channel.volume = clamp(drag.startValue + dy / 140, 0, 1.5);
      store.touch('channels');
    } else if (drag.kind === 'route') {
      channel.mixerTrack = clamp(Math.round(drag.startValue + dy / 14), -1, store.project.mixerTracks.length - 1);
      store.touch('channels');
    } else if (drag.kind === 'selector') {
      if (hit.region === 'selector' && hit.index !== drag.lastStep) {
        drag.lastStep = hit.index;
        const target = this.channelAt(hit.index);
        if (target) store.selectChannel(target.id, 'add');
        this.markDirty();
      }
    } else if (drag.kind === 'velocity') {
      if (drag.moved && drag.velocities) {
        const lane = store.pattern.lanes[String(channel.id)];
        if (lane) {
          for (const note of notesInStep(lane, drag.lastStep)) {
            const start = drag.velocities.get(note.id);
            if (start === undefined) continue;
            note.velocity = clamp(start + dy / 100, 0.01, 1);
          }
          store.touch('pattern');
          this.markDirty();
        }
      }
    } else if (drag.kind === 'reorder') {
      // The drop row is resolved on pointerup; just track movement here.
    } else if ((drag.kind === 'paint' || drag.kind === 'erase') && hit.region === 'step' && hit.step !== drag.lastStep) {
      drag.lastStep = hit.step;
      if (drag.kind === 'paint') this.applyStepAdd(channel!, hit.step, event);
      else this.applyStepClear(channel!, hit.step);
    }
    this.markOverlay();
  }

  private onPointerUp(event: PointerEvent): void {
    const drag = this.drag;
    if (drag?.kind === 'reorder' && drag.moved) {
      const point = this.localPoint(event);
      const targetIndex = this.rowAt(point.y);
      const channel = this.channelAt(drag.index);
      this.drag = null;
      this.app.store.endGesture();
      if (channel && targetIndex >= 0) this.moveChannelTo(channel.id, targetIndex);
      this.markDirty();
      this.markOverlay();
      return;
    }
    this.finishDrag();
  }

  /** Alt-drag reorder: move a channel to the row it was dropped on. */
  private moveChannelTo(channelId: number, targetVisibleIndex: number): void {
    const store = this.app.store;
    const visible = this.visibleChannels();
    const target = visible[Math.max(0, Math.min(visible.length - 1, targetVisibleIndex))];
    if (!target || target.id === channelId) return;
    const from = store.project.channels.findIndex((channel) => channel.id === channelId);
    const to = store.project.channels.findIndex((channel) => channel.id === target.id);
    if (from < 0 || to < 0 || from === to) return;
    store.edit((project) => {
      const [moved] = project.channels.splice(from, 1);
      if (moved) project.channels.splice(to, 0, moved);
    }, 'Reorder channels');
    this.app.engine.sync(store.project);
    this.markDirty();
    this.markOverlay();
  }

  private finishDrag(): void {
    if (!this.drag) return;
    const drag = this.drag;
    const channel = this.channelAt(drag.index);
    this.drag = null;
    if (drag.kind === 'velocity' && !drag.moved && channel) {
      this.applyStepClear(channel, drag.lastStep);
    }
    this.app.store.endGesture();
    if (drag.kind === 'route') this.app.engine.sync(this.app.store.project);
    this.markDirty();
    this.markOverlay();
  }

  private applyStepAdd(channel: Channel, step: number, event: PointerEvent): void {
    const store = this.app.store;
    const lane = store.pattern.lanes[String(channel.id)];
    const notes = lane ? notesInStep(lane, step) : [];
    if (notes.length > 0) {
      const muted = notes.every((n) => n.mute);
      if (muted) {
        setStepMute(store.pattern, channel.id, step, false);
        store.touch('pattern');
        this.app.engine.audition(channel.id, channel.rootKey);
      } else if (!event.shiftKey) {
        this.app.engine.audition(channel.id, notes[0]!.key, 0.25, notes[0]!.velocity);
      }
      this.markDirty();
      return;
    }
    const note = A.addStepNote(store, channel, step);
    if (note) {
      store.touch('pattern');
      this.app.engine.audition(channel.id, note.key, 0.25, note.velocity);
      this.markDirty();
    }
  }

  private applyStepClear(channel: Channel, step: number): void {
    const store = this.app.store;
    A.deleteStepData(store, channel, step);
    store.touch('pattern');
    this.markDirty();
  }

  private onDoubleClick(event: MouseEvent): void {
    const point = this.localPoint(event);
    const hit = this.hitTest(point.x, point.y);
    const channel = this.channelFromHit(hit);
    if (!channel) return;
    if (hit.region === 'step') this.app.store.openPianoRoll(channel.id);
    else if (hit.region === 'selector') this.app.store.selectAllChannels();
    else if (hit.region === 'button') this.app.store.openChannelSettings(channel.id);
  }

  private onContextMenu(event: MouseEvent): void {
    const point = this.localPoint(event);
    const hit = this.hitTest(point.x, point.y);
    event.preventDefault();
    const store = this.app.store;
    const channel = this.channelFromHit(hit);
    // Selector and step right-clicks are editing gestures (select / erase), not menus.
    if (hit.region === 'selector' || hit.region === 'step') return;
    if (channel && (hit.region === 'button' || hit.region === 'mute' || hit.region === 'pan' || hit.region === 'vol' || hit.region === 'route')) {
      if (!store.selectedChannelIds.has(channel.id)) store.selectChannel(channel.id);
      store.selectChannel(channel.id, 'add');
      openMenu(this.channelMenu(channel), event.clientX, event.clientY);
      return;
    }
    openMenu(this.addMenu(), event.clientX, event.clientY);
  }

  private selectionIds(): number[] {
    const store = this.app.store;
    const ids = [...store.selectedChannelIds];
    if (ids.length > 0) return ids;
    return store.selectedChannelId !== null ? [store.selectedChannelId] : [];
  }

  private deleteSelected(ids: number[]): void {
    if (ids.length === 0) return;
    const store = this.app.store;
    const names = ids
      .map((id) => store.project.channels.find((c) => c.id === id)?.name)
      .filter(Boolean)
      .join(', ');
    store.edit((project) => {
      project.channels = project.channels.filter((c) => !ids.includes(c.id));
      for (const pattern of project.patterns) {
        for (const id of ids) delete pattern.lanes[String(id)];
      }
    });
    store.selectChannel(store.project.channels[0]?.id ?? null);
    this.app.engine.sync(store.project);
    this.app.toast(`Deleted ${ids.length} channel${ids.length === 1 ? '' : 's'}: ${names}`);
  }

  private cloneSelected(ids: number[]): void {
    if (ids.length === 0) return;
    const store = this.app.store;
    const created: number[] = [];
    store.edit((project) => {
      for (const id of ids) {
        const source = project.channels.find((c) => c.id === id);
        if (!source) continue;
        const copy: Channel = structuredClone(source);
        copy.id = project.nextId;
        project.nextId += 1;
        copy.name = `${source.name} copy`;
        project.channels.push(copy);
        created.push(copy.id);
      }
    });
    if (created.length > 0) {
      store.selectedChannelIds = new Set(created);
      store.selectedChannelId = created[0]!;
    }
    this.app.engine.sync(store.project);
    this.app.toast(`Cloned ${created.length} channel${created.length === 1 ? '' : 's'}`);
  }

  private setSelectedFlag(ids: number[], field: 'mute' | 'solo', value: boolean): void {
    const store = this.app.store;
    store.edit((project) => {
      for (const id of ids) {
        const channel = project.channels.find((c) => c.id === id);
        if (channel) channel[field] = value;
      }
    });
  }

  private routeSelected(ids: number[], track: number): void {
    const store = this.app.store;
    store.edit((project) => {
      for (const id of ids) {
        const channel = project.channels.find((c) => c.id === id);
        if (channel) channel.mixerTrack = track;
      }
    });
    this.app.engine.sync(store.project);
  }

  private fillSelected(ids: number[]): void {
    const store = this.app.store;
    store.edit(() => {
      for (const id of ids) {
        const channel = store.project.channels.find((c) => c.id === id);
        if (!channel) continue;
        for (let step = 0; step < patternLengthBars(store.pattern) * 16; step += 4) {
          const lane = store.pattern.lanes[String(id)] ?? { notes: [] };
          if (notesInStep(lane, step).length === 0) A.addStepNote(store, channel, step);
        }
      }
    });
  }

  private moveSelected(delta: number): boolean {
    const store = this.app.store;
    if (store.selectedChannelIds.size === 0) return false;
    store.edit((project) => {
      const ids = store.selectedChannelIds;
      const selected = project.channels.filter((c) => ids.has(c.id));
      const others = project.channels.filter((c) => !ids.has(c.id));
      const firstIndex = project.channels.findIndex((c) => ids.has(c.id));
      const target = clamp(firstIndex + delta, 0, others.length);
      project.channels = [...others.slice(0, target), ...selected, ...others.slice(target)];
    });
    return true;
  }

  private assignSelectedToFreeTracks(): boolean {
    const store = this.app.store;
    const ids = this.selectionIds();
    if (ids.length === 0) return false;
    store.edit((project) => {
      const used = new Set<number>();
      for (const channel of project.channels) if (!ids.includes(channel.id) && channel.mixerTrack >= 0) used.add(channel.mixerTrack);
      let cursor = 0;
      for (const id of ids) {
        const channel = project.channels.find((c) => c.id === id);
        if (!channel) continue;
        while (cursor < project.mixerTracks.length && used.has(cursor)) cursor += 1;
        if (cursor >= project.mixerTracks.length) break;
        channel.mixerTrack = cursor;
        used.add(cursor);
        cursor += 1;
      }
    });
    this.app.engine.sync(store.project);
    this.app.toast('Assigned selected channels to free mixer tracks');
    return true;
  }

  /** Keyboard: multi-select, reorder, routing, copy/cut/paste/duplicate steps. */
  handleKey(event: KeyboardEvent): boolean {
    const ctrl = event.ctrlKey || event.metaKey;
    const store = this.app.store;
    const key = event.key.toLowerCase();
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      return this.moveSelected(event.key === 'ArrowUp' ? -1 : 1);
    }
    if (ctrl && event.shiftKey && key === 'l') {
      return this.assignSelectedToFreeTracks();
    }
    if (!ctrl) return false;
    if (key === 'a') {
      store.selectAllChannels();
      return true;
    }
    const ids = this.selectionIds();
    const atTick = this.app.engine.isPlaying ? this.app.engine.positionTicks() : store.transport.position;
    const snap = snapTicksFor(store.snap);
    if (key === 'c' || key === 'x') {
      const clip = copySteps(store.pattern, ids);
      if (!clip) return false;
      store.clipboard = clip;
      if (key === 'x') {
        store.edit(() => {
          for (const id of ids) {
            const lane = store.pattern.lanes[String(id)];
            if (lane) lane.notes = [];
          }
        });
      }
      this.app.toast(key === 'c' ? `Copied steps from ${clip.lanes.length} channel(s)` : 'Cut steps');
      return true;
    }
    if (key === 'v') {
      const clip = store.clipboard;
      if (!clip || clip.kind !== 'steps') return false;
      const target = ids.length === 1 ? ids[0] : undefined;
      store.edit((project) => {
        pasteSteps(project, store.pattern, clip as StepsClipboard, { atTick, snapTicks: snap, targetChannelId: target });
      });
      this.app.toast('Pasted steps');
      return true;
    }
    if (key === 'd') {
      const clip = copySteps(store.pattern, ids);
      if (!clip) return false;
      const spanEnd = Math.max(...clip.lanes.flatMap((lane) => lane.notes.map((n) => n.start + n.length)));
      const target = ids.length === 1 ? ids[0] : undefined;
      store.edit((project) => {
        pasteSteps(project, store.pattern, clip, { atTick: spanEnd, snapTicks: snap, targetChannelId: target });
      });
      this.app.toast('Duplicated steps');
      return true;
    }
    return false;
  }

  private channelMenu(channel: Channel): MenuItem[] {
    const store = this.app.store;
    const ids = this.selectionIds().length > 0 ? this.selectionIds() : [channel.id];
    const labelSuffix = ids.length > 1 ? ` (${ids.length})` : '';
    const anyUnmuted = ids.some((id) => !store.project.channels.find((c) => c.id === id)?.mute);
    const anyUnsoloed = ids.some((id) => !store.project.channels.find((c) => c.id === id)?.solo);
    return [
      { label: 'Open piano roll', action: () => store.openPianoRoll(channel.id) },
      { label: 'Channel settings…', action: () => store.openChannelSettings(channel.id) },
      {
        label: 'Rename…',
        action: () =>
          promptText({
            title: 'Rename channel',
            label: 'Channel name',
            value: channel.name,
            confirmLabel: 'Rename',
            validate: (value) => (value.trim() ? null : 'A channel needs a name'),
            onAccept: (value) => store.edit(() => { channel.name = value.trim(); }),
          }),
      },
      {
        label: 'Color',
        submenu: CHANNEL_COLORS.map((color) => ({
          label: color,
          checked: channel.color === color,
          action: () => store.edit(() => { channel.color = color; }),
        })),
      },
      { label: `Clone selected${labelSuffix}`, action: () => this.cloneSelected(ids) },
      { label: `Delete selected${labelSuffix}`, action: () => this.deleteSelected(ids) },
      { separator: true },
      {
        label: `Route selected${labelSuffix} to`,
        submenu: [
          { label: 'Master', checked: ids.every((id) => store.project.channels.find((c) => c.id === id)?.mixerTrack === -1), action: () => this.routeSelected(ids, -1) },
          ...store.project.mixerTracks.map((track, index) => ({
            label: `${index + 1}. ${track.name}`,
            checked: ids.every((id) => store.project.channels.find((c) => c.id === id)?.mixerTrack === index),
            action: () => this.routeSelected(ids, index),
          })),
        ],
      },
      { label: anyUnmuted ? `Mute selected${labelSuffix}` : `Unmute selected${labelSuffix}`, action: () => this.setSelectedFlag(ids, 'mute', anyUnmuted) },
      { label: anyUnsoloed ? `Solo selected${labelSuffix}` : `Unsolo selected${labelSuffix}`, action: () => this.setSelectedFlag(ids, 'solo', anyUnsoloed) },
      { separator: true },
      { label: `Move up${labelSuffix}`, shortcut: 'Alt+Up', action: () => this.moveSelected(-1) },
      { label: `Move down${labelSuffix}`, shortcut: 'Alt+Down', action: () => this.moveSelected(1) },
      { label: `Assign to free mixer tracks${labelSuffix}`, shortcut: 'Ctrl+Shift+L', action: () => this.assignSelectedToFreeTracks() },
      { label: 'Fill each 4 steps', action: () => this.fillSelected(ids) },
      { label: 'Select all channels', shortcut: 'Ctrl+A', action: () => store.selectAllChannels() },
    ];
  }

  private onWheel(event: WheelEvent): void {
    event.preventDefault();
    const point = this.localPoint(event);
    const hit = this.hitTest(point.x, point.y);
    if (event.shiftKey) {
      // DAW: Shift+wheel over a Channel button reorders it; elsewhere it pans the step grid.
      if ((hit.region === 'button' || hit.region === 'selector') && hit.index >= 0) {
        const channel = this.channelAt(hit.index);
        if (channel) {
          if (!this.app.store.selectedChannelIds.has(channel.id)) this.app.store.selectChannel(channel.id);
          this.moveSelected(event.deltaY > 0 ? 1 : -1);
        }
        return;
      }
      this.stepScroll = clamp(this.stepScroll + Math.sign(event.deltaY) * 60, 0, this.layout.maxStepScroll);
      this.markDirty();
      this.markOverlay();
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && hit.index >= 0 && (hit.region === 'pan' || hit.region === 'vol' || hit.region === 'route')) {
      const channel = this.channelAt(hit.index);
      if (channel) {
        const dir = event.deltaY < 0 ? 1 : -1;
        if (hit.region === 'route') {
          const next = clamp(channel.mixerTrack + dir, -1, this.app.store.project.mixerTracks.length - 1);
          if (next !== channel.mixerTrack) {
            this.app.store.edit(() => {
              channel.mixerTrack = next;
            }, 'Route channel');
          }
        } else if (hit.region === 'pan') {
          this.app.store.edit(() => {
            channel.pan = clamp(channel.pan + dir * 0.05, -1, 1);
          }, 'Channel pan');
        } else {
          this.app.store.edit(() => {
            channel.volume = clamp(channel.volume + dir * 0.05, 0, 1.5);
          }, 'Channel volume');
        }
        this.markDirty();
        this.markOverlay();
        return;
      }
    }
    if (event.ctrlKey || event.metaKey) {
      const patterns = this.app.store.project.patterns;
      const index = patterns.findIndex((p) => p.id === this.app.store.project.selectedPatternId);
      const next = patterns[(index + (event.deltaY > 0 ? 1 : -1) + patterns.length) % patterns.length];
      if (next) {
        this.app.store.setPattern(next.id);
        this.app.store.emit('pattern');
        this.scrollY = 0;
        this.stepScroll = 0;
      }
      return;
    }
    const contentH = this.visibleChannels().length * RD.rowH;
    const maxScroll = Math.max(0, contentH - this.layout.rowsAreaH);
    this.scrollY = clamp(this.scrollY + Math.sign(event.deltaY) * 34, 0, maxScroll);
    this.markDirty();
    this.markOverlay();
  }

  private updateHint(hit: Hit, point: { x: number; y: number }): void {
    const store = this.app.store;
    const channel = this.channelFromHit(hit);
    let hint = '';
    if (hit.region === 'mute') hint = 'Channel mute - Ctrl/Alt+click to solo';
    else if (hit.region === 'pan') hint = `Pan ${channel?.pan.toFixed(2) ?? ''} - drag vertically, Alt+click to reset`;
    else if (hit.region === 'vol') hint = `Channel volume ${Math.round((channel?.volume ?? 0) * 100)}% - pre-mixer level`;
    else if (hit.region === 'route') hint = 'Mixer track routing - drag vertically (- = master)';
    else if (hit.region === 'button' && channel) hint = `${channel.name} - double-click for the piano roll, Alt-drag to reorder, right-click for options`;
    else if (hit.region === 'step' && channel) {
      const lane = store.pattern.lanes[String(channel.id)];
      const notes = lane ? notesInStep(lane, hit.step) : [];
      hint =
        notes.length > 0
          ? `Step ${hit.step + 1} - velocity ${Math.round((notes[0]!.velocity ?? 0) * 100)}% · right-drag vertical for velocity · right-click to erase`
          : `Step ${hit.step + 1} - left-click to activate`;
    }
    void point;
    store.setHint(hint);
  }
}

function canvasFromEvent(event: PointerEvent): HTMLCanvasElement {
  return event.currentTarget as HTMLCanvasElement;
}

function canvasCapture(canvas: HTMLCanvasElement, event: PointerEvent): void {
  try {
    canvas.setPointerCapture(event.pointerId);
  } catch {
    // pointer capture can fail for synthetic events; dragging still works.
  }
}

function drawMiniKnob(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  norm: number,
  color: string,
): void {
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = C.bg3;
  ctx.fill();
  const start = Math.PI * 0.75;
  const end = Math.PI * 2.25;
  ctx.strokeStyle = C.bg5;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, radius - 1, start, end);
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.arc(cx, cy, radius - 1, start, start + (end - start) * clamp(norm, 0, 1));
  ctx.stroke();
  const angle = start + (end - start) * clamp(norm, 0, 1);
  ctx.strokeStyle = rgba(C.white, 0.85);
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cx + Math.cos(angle) * (radius - 5), cy + Math.sin(angle) * (radius - 5));
  ctx.lineTo(cx + Math.cos(angle) * (radius - 2), cy + Math.sin(angle) * (radius - 2));
  ctx.stroke();
}
