import { BUILTIN_SAMPLES, defaultSynthParams } from '../core/project';
import { SYNTH_PRESETS } from '../core/synthPresets';
import type { Channel } from '../core/types';
import { formatPan } from '../core/util';
import type { AppCtx } from '../app/actions';
import * as A from '../app/actions';
import { el } from './dom';
import { icon, iconButton, iconTextButton } from './icons';
import { openMenu, type MenuItem } from './menu';
import { Knob } from './knob';
import { bufferSpectrogram, drawSpectrogram, drawWaveform, sampleSpectrogram } from './spectrogram';
import {
  envelopePathOverWindow,
  envelopeSegments,
  envelopeWindow,
  normalizeAHDSR,
} from '../core/envelope';
import type { AutomationTarget } from '../core/automation';
import { automateNow } from './automationmenu';
import { renderDrumSample, type BuiltinSampleId } from '../audio/drums';
import { WAVETABLES, WAVETABLE_NAMES, WT_SIZE } from '../audio/dsp/wavetables';
import { wtWarpPhase } from '../audio/dsp/voice';
import { detectTransients } from '../audio/transients';
import { gridSlices, slicerNotePlan, slicesFromTransients } from '../core/slicer';
import { TICKS_PER_STEP } from '../core/constants';
import { ensureLane } from '../core/notes';
import { C, font, onThemeChange, rgba } from './theme';

type KnobKey = string;

const formatMs = (value: number): string =>
  value < 0.1 ? `${(value * 1000).toFixed(1)}ms` : `${Math.round(value * 1000)}ms`;
const formatSeconds = (value: number): string => (value < 1 ? formatMs(value) : `${value.toFixed(2)}s`);
const formatPercent = (value: number): string => `${(value * 100).toFixed(1)}%`;

/**
 * other DAWs' Channel Settings window: the instrument's own parameters, the AC
 * envelope/filter for the synth, sampler options and the output routing.
 * Built as a floating panel so it can stay open while the rack is edited.
 */
export class ChannelSettingsPanel {
  readonly root: HTMLDivElement;
  private readonly app: AppCtx;
  private readonly windowEl: HTMLDivElement;
  private readonly titleEl: HTMLElement;
  private readonly body: HTMLDivElement;
  private knobs = new Map<KnobKey, Knob>();
  private waveButtons = new Map<string, HTMLButtonElement>();
  private modelButtons = new Map<string, HTMLButtonElement>();
  private sampleSelect: HTMLSelectElement | null = null;
  private routeSelect: HTMLSelectElement | null = null;
  private muteBtn: HTMLButtonElement | null = null;
  private soloBtn: HTMLButtonElement | null = null;
  private lastChannelId: number | null = null;
  private lastSettingsChannelId: number | null = null;
  private lastKind: Channel['kind'] | null = null;
  private lastSampleId: string | null = null;
  private previewMode: 'wave' | 'spectro' = 'wave';
  private samplerTab: 'smp' | 'env' | 'misc' = 'smp';
  private precomputeTab: 'tools' | 'fx' = 'tools';
  private envCanvas: HTMLCanvasElement | null = null;
  private wtCanvas: HTMLCanvasElement | null = null;
  private sweepBtn: HTMLButtonElement | null = null;
  private lastWtFrame = 0;
  private wtPulse = 0;
  private wtSweepStart = 0;
  private wtSweepWasSounding = false;

  private static readonly POSITION_KEY = 'dawpup.channelSettings.window';

  constructor(app: AppCtx) {
    this.app = app;
    this.previewMode = app.store.settings.sampleView;
    this.root = el('div', { className: 'channel-settings' });
    this.windowEl = el('div', { className: 'cs-window' });
    const head = el('div', { className: 'cs-head' });
    this.titleEl = el('div', { className: 'cs-title', text: 'Channel Settings' });
    const closeBtn = iconButton('close', { className: 'tiny', title: 'Close (Esc)' });
    closeBtn.addEventListener('click', () => app.store.closeChannelSettings());
    head.append(this.titleEl, closeBtn);
    this.body = el('div', { className: 'cs-body' });
    this.windowEl.append(head, this.body);
    this.installWindowControls(head);
    this.root.append(this.windowEl);

    this.root.addEventListener('pointerdown', (event) => {
      if (event.target === this.root) app.store.closeChannelSettings();
    });
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && app.store.channelSettingsId !== null) {
        app.store.closeChannelSettings();
      }
    });

    app.store.on((topic) => {
      // Only channel/settings/selection changes affect this panel; note and
      // clip drags emit pattern/playlist/transport events it can ignore.
      if (topic !== 'all' && topic !== 'channels' && topic !== 'project' && topic !== 'selection') return;
      if (topic === 'selection') {
        const id = app.store.channelSettingsId;
        if (id === this.lastSettingsChannelId) return;
        this.lastSettingsChannelId = id;
      }
      this.sync();
      const channel = this.channel();
      if (channel && channel.kind === 'synth' && channel.synth.model === 'wavetable') {
        this.drawWavetable(channel);
      }
    });
    // Canvas previews (waveform, spectrum, envelope) are painted once, so a
    // theme switch has to rebuild them with the new palette.
    onThemeChange(() => {
      const channel = this.channel();
      if (channel) this.rebuild(channel);
    });
    this.sync();
  }

  private channel(): Channel | undefined {
    const id = this.app.store.channelSettingsId;
    return this.app.store.project.channels.find((c) => c.id === id);
  }

  private installWindowControls(head: HTMLElement): void {
    const saved = this.readPosition();
    if (saved) this.applyPosition(saved.x, saved.y, saved.w, saved.h);

    head.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement).closest('button')) return;
      const rect = this.windowEl.getBoundingClientRect();
      this.applyPosition(rect.left, rect.top, rect.width, rect.height);
      const startX = event.clientX;
      const startY = event.clientY;
      const onMove = (move: PointerEvent): void => {
        const x = Math.max(0, Math.min(window.innerWidth - 120, rect.left + (move.clientX - startX)));
        const y = Math.max(0, Math.min(window.innerHeight - 60, rect.top + (move.clientY - startY)));
        this.applyPosition(x, y, rect.width, rect.height);
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        this.savePosition();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
    head.addEventListener('dblclick', (event) => {
      if ((event.target as HTMLElement).closest('button')) return;
      this.resetPosition();
    });

    const resize = el('div', { className: 'win-resize', title: 'Drag to resize' });
    resize.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const rect = this.windowEl.getBoundingClientRect();
      this.applyPosition(rect.left, rect.top, rect.width, rect.height);
      const startX = event.clientX;
      const startY = event.clientY;
      const onMove = (move: PointerEvent): void => {
        const w = Math.max(420, Math.min(window.innerWidth - 16, rect.width + (move.clientX - startX)));
        const h = Math.max(240, Math.min(window.innerHeight - 16, rect.height + (move.clientY - startY)));
        this.applyPosition(rect.left, rect.top, w, h);
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        this.savePosition();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
    this.windowEl.append(resize);
  }

  private applyPosition(x: number, y: number, w: number, h: number): void {
    const style = this.windowEl.style;
    style.position = 'fixed';
    style.left = `${Math.round(x)}px`;
    style.top = `${Math.round(y)}px`;
    style.width = `${Math.round(w)}px`;
    style.height = `${Math.round(h)}px`;
    style.maxHeight = 'none';
    this.windowEl.classList.add('is-positioned');
  }

  private resetPosition(): void {
    const style = this.windowEl.style;
    style.position = '';
    style.left = '';
    style.top = '';
    style.width = '';
    style.height = '';
    style.maxHeight = '';
    this.windowEl.classList.remove('is-positioned');
    try {
      localStorage.removeItem(ChannelSettingsPanel.POSITION_KEY);
    } catch {
      // ignore
    }
  }

  private readPosition(): { x: number; y: number; w: number; h: number } | null {
    try {
      const raw = localStorage.getItem(ChannelSettingsPanel.POSITION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { x: number; y: number; w: number; h: number };
      return typeof parsed.x === 'number' ? parsed : null;
    } catch {
      return null;
    }
  }

  private savePosition(): void {
    try {
      const rect = this.windowEl.getBoundingClientRect();
      localStorage.setItem(
        ChannelSettingsPanel.POSITION_KEY,
        JSON.stringify({ x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) }),
      );
    } catch {
      // ignore
    }
  }

  private sync(): void {
    const channel = this.channel();
    const open = Boolean(channel);
    this.root.classList.toggle('is-open', open);
    if (!channel) {
      this.lastChannelId = null;
      this.lastKind = null;
      return;
    }
    const sampleId = channel.kind === 'sampler' ? (channel.sampleId ?? null) : null;
    if (this.lastChannelId !== channel.id || this.lastKind !== channel.kind || this.lastSampleId !== sampleId) {
      this.lastChannelId = channel.id;
      this.lastKind = channel.kind;
      this.lastSampleId = sampleId;
      this.rebuild(channel);
    } else {
      this.updateValues(channel);
    }
  }

  private rebuild(channel: Channel): void {
    this.knobs.clear();
    this.waveButtons.clear();
    this.modelButtons.clear();
    this.sampleSelect = null;
    this.routeSelect = null;
    this.muteBtn = null;
    this.soloBtn = null;
    this.envCanvas = null;
    this.sweepBtn = null;
    this.body.innerHTML = '';
    this.titleEl.textContent = `Channel Settings - ${channel.name}`;

    // ---- source section -------------------------------------------------
    const source = el('section', { className: 'cs-section' });
    source.append(el('h4', { text: 'Source' }));
    const kindRow = el('div', { className: 'cs-row' });
    const pluginLabel = channel.kind === 'synth' ? 'DAWpup Synth' : channel.kind === 'sampler' ? 'DAWpup Sampler' : 'DAWpup Slicer';
    const replaceBtn = el('button', { className: 'btn small-btn', text: 'Replace…', type: 'button', title: 'Replace this channel with another plugin type' });
    replaceBtn.addEventListener('click', (event) => {
      const options: MenuItem[] = (['synth', 'sampler', 'slicer'] as const)
        .filter((kind) => kind !== channel.kind)
        .map((kind) => ({
          label: `Replace with ${kind === 'synth' ? 'Synth' : kind === 'sampler' ? 'Sampler' : 'Slicer'} (keeps notes + routing)`,
          action: () => {
            A.replaceChannelKind(this.app, channel.id, kind);
            this.rebuild(channel);
          },
        }));
      openMenu(
        [
          { label: 'Plugin type is fixed for this channel', disabled: true },
          { separator: true },
          ...options,
        ],
        event.clientX,
        event.clientY,
      );
    });
    kindRow.append(
      el('span', { className: 'cs-field-label', text: 'Plugin' }),
      el('span', { className: 'cs-plugin-badge', text: pluginLabel }),
      replaceBtn,
    );
    source.append(kindRow);

    if (channel.kind === 'synth') {
      // other-DAW-style preset bar: a category-grouped list plus step arrows.
      const presetRow = el('div', { className: 'cs-row cs-preset-row' });
      const select = el('select', { className: 'cs-input cs-preset-select', title: 'Preset' }) as HTMLSelectElement;
      const groups = new Map<string, HTMLOptionElement[]>();
      for (const entry of SYNTH_PRESETS) {
        const option = document.createElement('option');
        option.value = entry.id;
        option.textContent = entry.name;
        const bucket = groups.get(entry.category) ?? [];
        bucket.push(option);
        groups.set(entry.category, bucket);
      }
      for (const [category, options] of groups) {
        const group = document.createElement('optgroup');
        group.label = category;
        for (const option of options) group.append(option);
        select.append(group);
      }
      const active = SYNTH_PRESETS.find((entry) => entry.name === channel.name);
      if (active) select.value = active.id;
      else {
        const blank = document.createElement('option');
        blank.value = '';
        blank.textContent = '- init -';
        select.prepend(blank);
        select.value = '';
      }
      const applyPreset = (id: string): void => {
        const entry = SYNTH_PRESETS.find((candidate) => candidate.id === id);
        if (!entry) return;
        this.app.store.edit(() => {
          channel.synth = { ...defaultSynthParams(), ...entry.synth };
          channel.name = entry.name;
        }, `Preset ${entry.name}`);
        this.app.engine.sync(this.app.store.project);
        this.app.engine.previewSynth(channel.synth);
        this.rebuild(channel);
      };
      select.addEventListener('change', () => applyPreset(select.value));
      const step = (delta: number): void => {
        const index = SYNTH_PRESETS.findIndex((entry) => entry.id === select.value);
        const next = SYNTH_PRESETS[(index + delta + SYNTH_PRESETS.length) % SYNTH_PRESETS.length];
        if (next) applyPreset(next.id);
      };
      const prev = el('button', { className: 'btn tiny-btn', type: 'button', title: 'Previous preset' }, [icon('chevron-left', 11)]);
      prev.addEventListener('click', () => step(-1));
      const next = el('button', { className: 'btn tiny-btn', type: 'button', title: 'Next preset' }, [icon('chevron-right', 11)]);
      next.addEventListener('click', () => step(1));
      presetRow.append(el('span', { className: 'cs-field-label', text: 'Preset' }), prev, select, next);
      source.append(presetRow);

      const modelRow = el('div', { className: 'cs-row' });
      modelRow.append(el('span', { className: 'cs-field-label', text: 'Engine' }));
      for (const model of ['analog', 'fm', 'supersaw', 'wavetable', 'acid', 'pluck'] as const) {
        const btn = el('button', {
          className: `tab-btn ${channel.synth.model === model ? 'is-active' : ''}`,
          text:
            model === 'fm'
              ? 'FM'
              : model === 'supersaw'
                ? 'Supersaw'
                : model === 'wavetable'
                  ? 'Wavetable'
                  : model === 'acid'
                    ? 'Acid 303'
                    : model === 'pluck'
                      ? 'Pluck'
                      : 'Analog',
          type: 'button',
          title:
            model === 'fm'
              ? 'Two-operator FM: sine carrier, ratio/depth controls below'
              : model === 'supersaw'
                ? 'Six detuned saws for wide trance leads and pads'
                : model === 'wavetable'
                  ? 'Wavetable oscillator: scan frames with WT Pos, warp the cycle, sub + noise'
                  : model === 'acid'
                    ? 'TB-303 style acid bassline: driven saw/square + sub + squelchy resonant filter'
                    : model === 'pluck'
                      ? 'Karplus-Strong physical modeling plucked string'
                      : 'Classic detuned dual-oscillator subtractive voice',
        });
        btn.addEventListener('click', () => {
          this.app.store.edit(() => {
            channel.synth.model = model;
          });
          this.app.engine.audition(channel.id, 60, 0.45);
          this.rebuild(channel);
        });
        this.modelButtons.set(model, btn);
        modelRow.append(btn);
      }
      source.append(modelRow);

      if (channel.synth.model === 'fm') {
        const fmRow = el('div', { className: 'cs-knobs' });
        fmRow.append(
          this.knob(channel, 'synth.fmRatio', 'FM Ratio', channel.synth.fmRatio, 0.5, 8, 2, 'log', (v) => `${v.toFixed(2)}×`, { step: 0.01 }).el,
          this.knob(channel, 'synth.fmDepth', 'FM Depth', channel.synth.fmDepth, 0, 8, 2.5, 'lin', (v) => v.toFixed(2), { step: 0.01 }).el,
        );
        source.append(fmRow);
      }
      if (channel.synth.model === 'wavetable') {
        const wtRow = el('div', { className: 'cs-row' });
        wtRow.append(el('span', { className: 'cs-field-label', text: 'Wavetable' }));
        const tableSelect = el('select', { className: 'cs-input', title: 'Wavetable' });
        WAVETABLE_NAMES.forEach((name, index) => {
          const opt = document.createElement('option');
          opt.value = String(index);
          opt.textContent = name;
          tableSelect.append(opt);
        });
        tableSelect.value = String(channel.synth.wtTable);
        tableSelect.addEventListener('change', () => {
          this.app.store.edit(() => {
            channel.synth.wtTable = Number(tableSelect.value);
          });
          this.app.engine.audition(channel.id, 60, 0.4);
          this.drawWavetable(channel);
        });
        const warpSelect = el('select', { className: 'cs-input', title: 'Wavetable warp mode' });
        ['Bend', 'PWM', 'Sync', 'Mirror'].forEach((label, index) => {
          const opt = document.createElement('option');
          opt.value = String(index);
          opt.textContent = label;
          warpSelect.append(opt);
        });
        warpSelect.value = String(channel.synth.wtWarpMode);
        warpSelect.addEventListener('change', () => {
          this.app.store.edit(() => {
            channel.synth.wtWarpMode = Number(warpSelect.value);
          });
          this.app.engine.audition(channel.id, 60, 0.4);
          this.drawWavetable(channel);
        });
        const sweepBtn = this.toggle(channel.synth.wtSweep === true, 'Sweep', () => {
          this.app.store.edit(() => {
            channel.synth.wtSweep = !channel.synth.wtSweep;
          });
          this.app.engine.sync(this.app.store.project);
          this.app.engine.audition(channel.id, 60, 0.4);
          this.rebuild(channel);
        });
        sweepBtn.title = 'Sweep through the wavetable on trigger, starting at WT Pos and looping';
        this.sweepBtn = sweepBtn;
        wtRow.append(tableSelect, warpSelect, sweepBtn);
        source.append(wtRow);

        const wtCanvas = el('canvas', {
          className: 'cs-spectro',
          title: '3D Wavetable waterfall · Drag vertically to scan WT Pos · Click to preview',
        }) as HTMLCanvasElement;
        wtCanvas.width = 480;
        wtCanvas.height = 108;
        wtCanvas.style.cursor = 'ns-resize';
        this.wtCanvas = wtCanvas;
        let draggingWt = false;
        let movedWt = false;
        let startY = 0;
        let startPos = channel.synth.wtPos;
        wtCanvas.addEventListener('pointerdown', (event) => {
          draggingWt = true;
          movedWt = false;
          startY = event.clientY;
          startPos = channel.synth.wtPos;
          wtCanvas.setPointerCapture(event.pointerId);
          this.app.store.beginGesture('channels', 'WT Pos');
        });
        wtCanvas.addEventListener('pointermove', (event) => {
          if (!draggingWt) return;
          const dy = startY - event.clientY;
          if (Math.abs(dy) > 2) movedWt = true;
          const next = Math.max(0, Math.min(1, startPos + dy / 90));
          channel.synth.wtPos = next;
          this.app.store.touch('channels');
          this.app.engine.sync(this.app.store.project);
          this.drawWavetable(channel);
        });
        const endWtDrag = () => {
          if (!draggingWt) return;
          draggingWt = false;
          this.app.store.endGesture();
          if (!movedWt) this.app.engine.audition(channel.id, 60, 0.45);
        };
        wtCanvas.addEventListener('pointerup', endWtDrag);
        wtCanvas.addEventListener('pointercancel', endWtDrag);
        source.append(wtCanvas);
        this.drawWavetable(channel);

        const wtKnobs = el('div', { className: 'cs-knobs' });
        wtKnobs.append(
          this.knob(channel, 'synth.wtPos', 'WT Pos', channel.synth.wtPos, 0, 1, 0.35, 'lin', formatPercent, { step: 0.001 }).el,
          this.knob(channel, 'synth.wtSweepRate', 'WT Sweep', channel.synth.wtSweepRate, 0.05, 8, 0.5, 'log', (v) => `${v.toFixed(2)} Hz`, { step: 0.01 }).el,
          this.knob(channel, 'synth.wtWarp', 'WT Warp', channel.synth.wtWarp, 0, 1, 0, 'lin', formatPercent, { step: 0.001 }).el,
          this.knob(channel, 'synth.wtSub', 'WT Sub', channel.synth.wtSub, 0, 1, 0, 'lin', formatPercent, { step: 0.001 }).el,
          this.knob(channel, 'synth.wtNoise', 'WT Noise', channel.synth.wtNoise, 0, 1, 0, 'lin', formatPercent, { step: 0.001 }).el,
          this.knob(channel, 'synth.wtUnison', 'WT Unison', channel.synth.wtUnison, 1, 3, 2, 'lin', (v) => `${Math.round(v)}`, { step: 1 }).el,
        );
        source.append(wtKnobs);
      }
      // The wavetable engine's oscillator shape comes from the selected table,
      // so the generic waveform selector does not apply to it.
      if (channel.synth.model !== 'wavetable') {
        const waveRow = el('div', { className: 'cs-row' });
        waveRow.append(el('span', { className: 'cs-field-label', text: 'Waveform' }));
        for (const wave of ['sine', 'triangle', 'saw', 'square', 'noise'] as const) {
          const btn = el('button', {
            className: `tab-btn ${channel.synth.wave === wave ? 'is-active' : ''}`, text: wave, type: 'button',
          });
          btn.addEventListener('click', () => {
            this.app.store.edit(() => { channel.synth.wave = wave; });
            this.app.engine.audition(channel.id, 60, 0.3);
            if (channel.synth.model === 'wavetable') this.drawWavetable(channel);
          });
          this.waveButtons.set(wave, btn);
          waveRow.append(btn);
        }
        source.append(waveRow);
      }
    } else {
      // other-DAW-style Sampler Channel Tabs: SMP | ENV | MISC
      const tabBar = el('div', { className: 'cs-row cs-sampler-tabs' });
      for (const [id, label] of [
        ['smp', 'SMP · Sample'],
        ['env', 'ENV · Filter'],
        ['misc', 'MISC · Cut / Arp'],
      ] as const) {
        const btn = el('button', {
          className: `tab-btn ${this.samplerTab === id ? 'is-active' : ''}`.trim(),
          text: label,
          type: 'button',
        });
        btn.addEventListener('click', () => {
          this.samplerTab = id;
          this.rebuild(channel);
        });
        tabBar.append(btn);
      }
      source.append(tabBar);

      if (this.samplerTab === 'smp') {
        const sampleRow = el('div', { className: 'cs-row' });
        sampleRow.append(el('span', { className: 'cs-field-label', text: 'Sample' }));
        const select = el('select', { className: 'cs-input', title: 'Sample loaded in this channel' });
        for (const sample of BUILTIN_SAMPLES) {
          const opt = document.createElement('option');
          opt.value = sample.id;
          opt.textContent = sample.label;
          select.append(opt);
        }
        if (channel.sampleId && !BUILTIN_SAMPLES.some((s) => s.id === channel.sampleId)) {
          const opt = document.createElement('option');
          opt.value = channel.sampleId;
          opt.textContent = channel.sampleId.replace('user:', '');
          select.append(opt);
        }
        select.value = channel.sampleId ?? 'kick';
        select.addEventListener('change', () => {
          this.app.store.edit(() => {
            channel.sampleId = select.value;
          }, 'Load sample');
          this.app.engine.sync(this.app.store.project);
          this.app.engine.audition(channel.id, channel.rootKey, 0.4);
        });
        this.sampleSelect = select;
        const editSample = el('button', { className: 'btn small-btn', text: 'Edit…', type: 'button', title: 'Open sample editor' });
        editSample.addEventListener('click', () => {
          if (channel.sampleId) this.app.openSampleEditor?.(channel.sampleId);
          else this.app.toast('Load a sample first');
        });
        sampleRow.append(select, editSample);
        source.append(sampleRow);

        const preview = el('canvas', { className: 'cs-spectro', title: 'Click to preview · Drag handles for Sample Start/End & Loop points' });
        preview.width = 480;
        preview.height = 72;
        const previewCtx = preview.getContext('2d');
        const drawPreview = (): void => {
          if (!previewCtx) return;
          previewCtx.fillStyle = C.waveBg;
          previewCtx.fillRect(0, 0, 480, 72);
          const sampleId = channel.sampleId ?? '';
          const buffer = sampleId ? this.app.engine.bank.get(sampleId) : undefined;
          if (this.previewMode === 'spectro') {
            const spectrogram = buffer ? bufferSpectrogram(buffer) : sampleSpectrogram(sampleId);
            if (spectrogram) drawSpectrogram(previewCtx, spectrogram, 0, 0, 480, 72);
          } else if (buffer) {
            drawWaveform(previewCtx, buffer.getChannelData(0), 0, 0, 480, 72);
          } else if (BUILTIN_SAMPLES.some((sample) => sample.id === sampleId)) {
            drawWaveform(previewCtx, renderDrumSample(sampleId as BuiltinSampleId, 6000), 0, 0, 480, 72);
          }
          // Precomputed trim region (SMP START / LENGTH): shade outside, draw handles.
          const smpStart = channel.sampler.smpStart ?? 0;
          const smpLen = channel.sampler.length ?? 1;
          const trimEnd = Math.min(1, smpStart + smpLen);
          if (smpStart > 0.001 || smpLen < 0.999) {
            const sx = Math.round(smpStart * 479) + 0.5;
            const ex = Math.round(trimEnd * 479) + 0.5;
            previewCtx.fillStyle = rgba(C.black, 0.5);
            previewCtx.fillRect(0, 0, sx, 72);
            previewCtx.fillRect(ex, 0, Math.max(0, 480 - ex), 72);
            previewCtx.strokeStyle = C.green;
            previewCtx.lineWidth = 2;
            previewCtx.beginPath();
            previewCtx.moveTo(sx, 0);
            previewCtx.lineTo(sx, 72);
            previewCtx.moveTo(ex, 0);
            previewCtx.lineTo(ex, 72);
            previewCtx.stroke();
          }
          // Start offset marker (orange)
          const offX = Math.round((channel.sampler.startOffset ?? 0) * 479) + 0.5;
          if ((channel.sampler.startOffset ?? 0) > 0.001) {
            previewCtx.fillStyle = rgba(C.black, 0.42);
            previewCtx.fillRect(0, 0, offX, 72);
            previewCtx.strokeStyle = C.accent;
            previewCtx.lineWidth = 1.5;
            previewCtx.beginPath();
            previewCtx.moveTo(offX, 0);
            previewCtx.lineTo(offX, 72);
            previewCtx.stroke();
          }
          // Loop region markers (red)
          if (channel.sampler.loopEnabled) {
            const ls = Math.round((channel.sampler.loopStart ?? 0) * 479) + 0.5;
            const le = Math.round((channel.sampler.loopEnd ?? 1) * 479) + 0.5;
            previewCtx.fillStyle = rgba(C.red, 0.12);
            previewCtx.fillRect(ls, 0, Math.max(1, le - ls), 72);
            previewCtx.strokeStyle = C.red;
            previewCtx.lineWidth = 1.5;
            previewCtx.beginPath();
            previewCtx.moveTo(ls, 0);
            previewCtx.lineTo(ls, 72);
            previewCtx.moveTo(le, 0);
            previewCtx.lineTo(le, 72);
            previewCtx.stroke();
          }
          const slices = channel.slicer?.slices ?? [];
          if (slices.length > 1) {
            previewCtx.strokeStyle = rgba(C.accent, 0.85);
            previewCtx.lineWidth = 1;
            for (const slice of slices) {
              const x = Math.round(slice * 479) + 0.5;
              previewCtx.beginPath();
              previewCtx.moveTo(x, 0);
              previewCtx.lineTo(x, 71);
              previewCtx.stroke();
            }
          }
        };
        drawPreview();

        // Interactive waveform handle dragging + click-to-preview
        preview.addEventListener('pointerdown', (event) => {
          const rect = preview.getBoundingClientRect();
          const norm = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
          const ls = channel.sampler.loopStart ?? 0;
          const le = channel.sampler.loopEnd ?? 1;
          const off = channel.sampler.startOffset ?? 0;
          const smpStart = channel.sampler.smpStart ?? 0;
          const smpEnd = Math.min(1, smpStart + (channel.sampler.length ?? 1));
          let target: 'loopStart' | 'loopEnd' | 'startOffset' | 'smpStart' | 'smpEnd' | null = null;
          if (channel.sampler.loopEnabled && Math.abs(norm - ls) < 0.03) target = 'loopStart';
          else if (channel.sampler.loopEnabled && Math.abs(norm - le) < 0.03) target = 'loopEnd';
          else if (Math.abs(norm - smpStart) < 0.03 && (smpStart > 0.001 || smpEnd < 0.999)) target = 'smpStart';
          else if (Math.abs(norm - smpEnd) < 0.03 && (smpStart > 0.001 || smpEnd < 0.999)) target = 'smpEnd';
          else if (Math.abs(norm - off) < 0.03 && off > 0.001) target = 'startOffset';

          if (!target) {
            this.app.engine.audition(channel.id, channel.rootKey, 0.6);
            return;
          }
          preview.setPointerCapture(event.pointerId);
          this.app.store.beginGesture('channels', `Drag ${target}`);
          const onMove = (move: PointerEvent): void => {
            const p = Math.max(0, Math.min(1, (move.clientX - rect.left) / Math.max(1, rect.width)));
            if (target === 'loopStart') channel.sampler.loopStart = Math.min((channel.sampler.loopEnd ?? 1) - 0.02, p);
            else if (target === 'loopEnd') channel.sampler.loopEnd = Math.max((channel.sampler.loopStart ?? 0) + 0.02, p);
            else if (target === 'smpStart') {
              const nextStart = Math.min(0.95, p);
              const prevEnd = Math.min(1, smpStart + (channel.sampler.length ?? 1));
              channel.sampler.smpStart = nextStart;
              channel.sampler.length = Math.max(0.05, Math.min(1, prevEnd - nextStart));
            } else if (target === 'smpEnd') {
              const nextEnd = Math.min(1, Math.max(smpStart + 0.05, p));
              channel.sampler.length = Math.max(0.05, Math.min(1, nextEnd - smpStart));
            } else channel.sampler.startOffset = Math.min(0.95, p);
            this.app.store.touch('channels');
            drawPreview();
          };
          const onUp = (): void => {
            preview.removeEventListener('pointermove', onMove);
            preview.removeEventListener('pointerup', onUp);
            this.app.store.endGesture();
          };
          preview.addEventListener('pointermove', onMove);
          preview.addEventListener('pointerup', onUp);
        });
        source.append(preview);

        const viewRow = el('div', { className: 'cs-row' });
        viewRow.append(el('span', { className: 'cs-field-label', text: 'View' }));
        for (const mode of ['wave', 'spectro'] as const) {
          const btn = el('button', {
            className: `tab-btn ${this.previewMode === mode ? 'is-active' : ''}`.trim(),
            text: mode === 'wave' ? 'Wave' : 'Spectro',
            type: 'button',
          });
          btn.addEventListener('click', () => {
            this.previewMode = mode;
            this.rebuild(channel);
          });
          viewRow.append(btn);
        }
        viewRow.append(el('span', { className: 'cs-field-label', text: 'Declick' }));
        const declickSelect = el('select', { className: 'cs-input', title: 'Declicking mode' });
        for (const [val, lbl] of [
          ['out', 'Out only (10ms)'],
          ['transient', 'Transient'],
          ['generic', 'Generic (20ms)'],
          ['smooth', 'Smooth (100ms)'],
          ['crossfade', 'Crossfade (200ms)'],
          ['none', 'None'],
        ] as const) {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = lbl;
          declickSelect.append(opt);
        }
        declickSelect.value = channel.sampler.declickMode ?? 'out';
        declickSelect.addEventListener('change', () => {
          this.app.store.edit(() => {
            channel.sampler.declickMode = declickSelect.value as typeof channel.sampler.declickMode;
          }, 'Declick mode');
        });
        viewRow.append(declickSelect);
        source.append(viewRow);

        // Playback + Time Stretching knobs
        const playKnobs = el('div', { className: 'cs-knobs' });
        playKnobs.append(
          this.knob(channel, 'sampler.rootKey', 'Root', channel.sampler.rootKey, 0, 127, 60, 'lin', (v) => `C${Math.floor(v / 12) - 1}`, { step: 1 }).el,
          this.knob(channel, 'sampler.startOffset', 'Offset', channel.sampler.startOffset, 0, 0.95, 0, 'lin', formatPercent, { step: 0.001 }).el,
          this.knob(channel, 'sampler.pitchShift', 'Pitch', channel.sampler.pitchShift ?? 0, -24, 24, 0, 'lin', (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}st`, { step: 0.1 }).el,
          this.knob(channel, 'sampler.timeMul', 'MUL', channel.sampler.timeMul ?? 1, 0.25, 4, 1, 'log', (v) => `${v.toFixed(2)}×`, { step: 0.01 }).el,
          this.knob(channel, 'sampler.loopStart', 'Loop S', channel.sampler.loopStart ?? 0, 0, 0.98, 0, 'lin', formatPercent, { step: 0.005 }).el,
          this.knob(channel, 'sampler.loopEnd', 'Loop E', channel.sampler.loopEnd ?? 1, 0.02, 1, 1, 'lin', formatPercent, { step: 0.005 }).el,
          this.knob(channel, 'sampler.gain', 'Gain', channel.sampler.gain, 0, 2, 0.9, 'lin', formatPercent, { step: 0.001 }).el,
        );
        source.append(playKnobs);

        const stretchRow = el('div', { className: 'cs-row' });
        stretchRow.append(el('span', { className: 'cs-field-label', text: 'Mode' }));
        const modeSelect = el('select', { className: 'cs-input', title: 'Time stretch mode' });
        for (const [val, lbl] of [
          ['resample', 'Resample'],
          ['stretch', 'Stretch (pitch-locked)'],
          ['auto', 'Auto'],
        ] as const) {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = lbl;
          modeSelect.append(opt);
        }
        modeSelect.value = channel.sampler.stretchMode ?? 'resample';
        modeSelect.addEventListener('change', () => {
          this.app.store.edit(() => {
            channel.sampler.stretchMode = modeSelect.value as typeof channel.sampler.stretchMode;
          }, 'Stretch mode');
        });
        stretchRow.append(
          modeSelect,
          this.toggle(channel.sampler.loopEnabled === true, 'Loop', () => {
            this.app.store.edit(() => { channel.sampler.loopEnabled = !channel.sampler.loopEnabled; }, 'Toggle loop');
            this.rebuild(channel);
          }),
          this.toggle(channel.sampler.pingPong === true, 'Ping-Pong', () => {
            this.app.store.edit(() => { channel.sampler.pingPong = !channel.sampler.pingPong; }, 'Toggle ping-pong');
            this.rebuild(channel);
          }),
          this.toggle(channel.sampler.pitchLock, 'Pitch lock', () => {
            this.app.store.edit(() => { channel.sampler.pitchLock = !channel.sampler.pitchLock; }, 'Toggle pitch lock');
            this.rebuild(channel);
          }),
        );
        for (const bars of [1, 2] as const) {
          const fitBtn = el('button', { className: 'btn small-btn', text: `Fit ${bars} Bar${bars > 1 ? 's' : ''}`, type: 'button', title: `Stretch sample to ${bars} bar${bars > 1 ? 's' : ''} at project tempo` });
          fitBtn.addEventListener('click', () => {
            const buffer = channel.sampleId ? this.app.engine.bank.get(channel.sampleId) : undefined;
            if (!buffer) {
              this.app.toast('Load a sample first');
              return;
            }
            const targetSec = (bars * 4 * 60) / Math.max(20, this.app.store.project.bpm);
            const timeMul = Math.max(0.25, Math.min(4, targetSec / Math.max(0.01, buffer.duration)));
            this.app.store.edit(() => {
              channel.sampler.timeMul = Math.round(timeMul * 100) / 100;
              channel.sampler.stretchMode = 'stretch';
            }, `Fit sample to ${bars} bar${bars > 1 ? 's' : ''}`);
            this.rebuild(channel);
            this.app.toast(`Stretched to ${bars} bar${bars > 1 ? 's' : ''} (${timeMul.toFixed(2)}×)`);
          });
          stretchRow.append(fitBtn);
        }
        source.append(stretchRow);

        // Precomputed Processes (Tools / Effects)
        const preHead = el('div', { className: 'cs-row' });
        preHead.append(el('span', { className: 'cs-field-label', text: 'Precomputed' }));
        for (const [id, lbl] of [
          ['tools', 'Tools'],
          ['fx', 'Effects'],
        ] as const) {
          const btn = el('button', {
            className: `tab-btn ${this.precomputeTab === id ? 'is-active' : ''}`.trim(),
            text: lbl,
            type: 'button',
          });
          btn.addEventListener('click', () => {
            this.precomputeTab = id;
            this.rebuild(channel);
          });
          preHead.append(btn);
        }
        source.append(preHead);

        if (this.precomputeTab === 'tools') {
          const toolToggles = el('div', { className: 'cs-row' });
          toolToggles.append(
            this.toggle(channel.sampler.reversed, 'Reverse', () => {
              this.app.store.edit(() => { channel.sampler.reversed = !channel.sampler.reversed; }, 'Reverse sample');
              this.rebuild(channel);
            }),
            this.toggle(channel.sampler.normalize === true, 'Normalize', () => {
              this.app.store.edit(() => { channel.sampler.normalize = !channel.sampler.normalize; }, 'Normalize');
              this.rebuild(channel);
            }),
            this.toggle(channel.sampler.reversePolarity === true, 'Polarity', () => {
              this.app.store.edit(() => { channel.sampler.reversePolarity = !channel.sampler.reversePolarity; }, 'Reverse polarity');
              this.rebuild(channel);
            }),
            this.toggle(channel.sampler.dcOffset === true, 'DC', () => {
              this.app.store.edit(() => { channel.sampler.dcOffset = !channel.sampler.dcOffset; }, 'Remove DC');
              this.rebuild(channel);
            }),
            this.toggle(channel.sampler.swapStereo === true, 'Swap L/R', () => {
              this.app.store.edit(() => { channel.sampler.swapStereo = !channel.sampler.swapStereo; }, 'Swap stereo');
              this.rebuild(channel);
            }),
            this.toggle(channel.sampler.fadeStereo === true, 'Fade St', () => {
              this.app.store.edit(() => { channel.sampler.fadeStereo = !channel.sampler.fadeStereo; }, 'Fade stereo');
              this.rebuild(channel);
            }),
          );
          source.append(toolToggles);
          const toolKnobs = el('div', { className: 'cs-knobs' });
          toolKnobs.append(
            this.knob(channel, 'sampler.smpStart', 'SMP Start', channel.sampler.smpStart ?? 0, 0, 0.9, 0, 'lin', formatPercent, { step: 0.005 }).el,
            this.knob(channel, 'sampler.length', 'Length', channel.sampler.length ?? 1, 0.05, 1, 1, 'lin', formatPercent, { step: 0.005 }).el,
            this.knob(channel, 'sampler.fadeIn', 'IN', channel.sampler.fadeIn ?? 0, 0, 1, 0, 'lin', formatPercent, { step: 0.005 }).el,
            this.knob(channel, 'sampler.fadeOut', 'OUT', channel.sampler.fadeOut ?? 0, 0, 1, 0, 'lin', formatPercent, { step: 0.005 }).el,
            this.knob(channel, 'sampler.crossfade', 'CRF', channel.sampler.crossfade ?? 0, 0, 1, 0, 'lin', formatPercent, { step: 0.005 }).el,
            this.knob(channel, 'sampler.trim', 'TRIM', channel.sampler.trim ?? 0, 0, 1, 0, 'lin', formatPercent, { step: 0.005 }).el,
          );
          source.append(toolKnobs);
        } else {
          const fxKnobs = el('div', { className: 'cs-knobs' });
          fxKnobs.append(
            this.knob(channel, 'sampler.boost', 'Boost', channel.sampler.boost ?? 0, 0, 1, 0, 'lin', (v) => `+${(v * 18).toFixed(1)}dB`, { step: 0.005 }).el,
            this.knob(channel, 'sampler.eqTilt', 'EQ', channel.sampler.eqTilt ?? 0, -1, 1, 0, 'lin', (v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}%`, { step: 0.01 }).el,
            this.knob(channel, 'sampler.rmMix', 'RM Mix', channel.sampler.rmMix ?? 0, 0, 1, 0, 'lin', formatPercent, { step: 0.005 }).el,
            this.knob(channel, 'sampler.rmFreq', 'RM Freq', channel.sampler.rmFreq ?? 440, 20, 4000, 440, 'log', (v) => `${Math.round(v)}Hz`, { step: 1 }).el,
            this.knob(channel, 'sampler.preCut', 'Cut', channel.sampler.preCut ?? 1, 0, 1, 1, 'lin', formatPercent, { step: 0.005 }).el,
            this.knob(channel, 'sampler.preRes', 'Res', channel.sampler.preRes ?? 0, 0, 1, 0, 'lin', formatPercent, { step: 0.005 }).el,
            this.knob(channel, 'sampler.pogo', 'Pogo', channel.sampler.pogo ?? 0, -1, 1, 0, 'lin', (v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}%`, { step: 0.01 }).el,
            this.knob(channel, 'sampler.stereoDelay', 'St Dly', channel.sampler.stereoDelay ?? 0, -1, 1, 0, 'lin', (v) => `${(v * 25).toFixed(1)}ms`, { step: 0.01 }).el,
          );
          source.append(fxKnobs);
          const clipRow = el('div', { className: 'cs-row' });
          clipRow.append(
            this.toggle(channel.sampler.clip === true, 'Clip Boost', () => {
              this.app.store.edit(() => { channel.sampler.clip = !channel.sampler.clip; }, 'Toggle boost clip');
              this.rebuild(channel);
            }),
          );
          source.append(clipRow);
        }
      } else if (this.samplerTab === 'env') {
        const envRowTop = el('div', { className: 'cs-row' });
        envRowTop.append(
          this.toggle(channel.sampler.volEnvEnabled !== false, 'Volume Envelope', () => {
            this.app.store.edit(() => {
              channel.sampler.volEnvEnabled = channel.sampler.volEnvEnabled === false;
            }, 'Toggle volume envelope');
            this.rebuild(channel);
          }),
        );
        source.append(envRowTop);
        const envKnobs = el('div', { className: 'cs-knobs' });
        envKnobs.append(
          this.knob(channel, 'sampler.attack', 'Attack', channel.sampler.attack, 0.001, 2, 0.002, 'log', formatMs, { step: 0.0001 }).el,
          this.knob(channel, 'sampler.hold', 'Hold', channel.sampler.hold, 0, 4, 0, 'lin', formatMs, { step: 0.0001 }).el,
          this.knob(channel, 'sampler.decay', 'Decay', channel.sampler.decay, 0.005, 6, 0.4, 'log', formatMs, { step: 0.0001 }).el,
          this.knob(channel, 'sampler.sustain', 'Sustain', channel.sampler.sustain, 0, 1, 1, 'lin', formatPercent, { step: 0.001 }).el,
          this.knob(channel, 'sampler.release', 'Release', channel.sampler.release, 0.005, 6, 0.06, 'log', formatMs, { step: 0.0001 }).el,
        );
        source.append(envKnobs, this.envelopePreview());

        const fltRow = el('div', { className: 'cs-row' });
        fltRow.append(el('span', { className: 'cs-field-label', text: 'Filter' }));
        for (const [type, lbl] of [
          ['lowpass', 'LP'],
          ['bandpass', 'BP'],
          ['highpass', 'HP'],
        ] as const) {
          const btn = el('button', {
            className: `tab-btn ${(channel.sampler.filterType ?? 'lowpass') === type ? 'is-active' : ''}`.trim(),
            text: lbl,
            type: 'button',
          });
          btn.addEventListener('click', () => {
            this.app.store.edit(() => { channel.sampler.filterType = type; }, 'Sampler filter type');
            this.rebuild(channel);
          });
          fltRow.append(btn);
        }
        source.append(fltRow);
        const modKnobs = el('div', { className: 'cs-knobs' });
        modKnobs.append(
          this.knob(channel, 'sampler.modX', 'Mod X', channel.sampler.modX ?? 1, 0, 1, 1, 'lin', (v) => {
            const hz = 40 * Math.pow(20000 / 40, v);
            return hz >= 1000 ? `${(hz / 1000).toFixed(1)}k` : `${Math.round(hz)}Hz`;
          }, { step: 0.002 }).el,
          this.knob(channel, 'sampler.modY', 'Mod Y', channel.sampler.modY ?? 0, 0, 1, 0, 'lin', formatPercent, { step: 0.002 }).el,
          this.knob(channel, 'sampler.pitchEnvAmt', 'Pitch Env', channel.sampler.pitchEnvAmt ?? 0, -24, 24, 0, 'lin', (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}st`, { step: 0.1 }).el,
          this.knob(channel, 'sampler.filterEnvAmt', 'Filt Env', channel.sampler.filterEnvAmt ?? 0, -1, 1, 0, 'lin', (v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}%`, { step: 0.01 }).el,
        );
        source.append(modKnobs);
      } else {
        // MISC tab: Cut Group / Cut By / Polyphony / Mono / Arpeggiator
        const cutRow = el('div', { className: 'cs-row' });
        const cutSelfBtn = el('button', { className: 'btn small-btn', text: 'Cut itself', type: 'button', title: 'Set Cut and Cut By to the same group' });
        cutSelfBtn.addEventListener('click', () => {
          const group = ((channel.id - 1) % 16) + 1;
          this.app.store.edit(() => {
            channel.sampler.cutGroup = group;
            channel.sampler.cutBy = group;
          }, 'Cut itself');
          this.rebuild(channel);
        });
        cutRow.append(
          cutSelfBtn,
          this.toggle(channel.sampler.mono === true, 'Mono', () => {
            this.app.store.edit(() => { channel.sampler.mono = !channel.sampler.mono; }, 'Toggle mono');
            this.rebuild(channel);
          }),
        );
        source.append(cutRow);

        const miscKnobs = el('div', { className: 'cs-knobs' });
        miscKnobs.append(
          this.knob(channel, 'sampler.cutGroup', 'Cut', channel.sampler.cutGroup ?? 0, 0, 16, 0, 'lin', (v) => (v < 0.5 ? 'Off' : `${Math.round(v)}`), { step: 1 }).el,
          this.knob(channel, 'sampler.cutBy', 'Cut By', channel.sampler.cutBy ?? 0, 0, 16, 0, 'lin', (v) => (v < 0.5 ? 'Off' : `${Math.round(v)}`), { step: 1 }).el,
          this.knob(channel, 'sampler.polyphony', 'Max Poly', channel.sampler.polyphony ?? 0, 0, 16, 0, 'lin', (v) => (v < 0.5 ? '∞' : `${Math.round(v)}`), { step: 1 }).el,
          this.knob(channel, 'sampler.portamento', 'Porta', channel.sampler.portamento ?? 0, 0, 0.5, 0, 'lin', (v) => (v < 0.001 ? 'Off' : formatMs(v)), { step: 0.001 }).el,
          this.knob(channel, 'sampler.arpRange', 'Arp Oct', channel.sampler.arpRange ?? 1, 1, 4, 1, 'lin', (v) => `${Math.round(v)} oct`, { step: 1 }).el,
          this.knob(channel, 'sampler.arpSpeed', 'Arp Step', channel.sampler.arpSpeed ?? 1, 0.25, 4, 1, 'lin', (v) => `${v.toFixed(2)} stp`, { step: 0.25 }).el,
        );
        source.append(miscKnobs);

        const arpRow = el('div', { className: 'cs-row' });
        arpRow.append(el('span', { className: 'cs-field-label', text: 'Arp' }));
        for (const [mode, lbl] of [
          ['off', 'Off'],
          ['up', 'Up'],
          ['down', 'Down'],
          ['updown', 'Up/Dn'],
          ['random', 'Rand'],
        ] as const) {
          const btn = el('button', {
            className: `tab-btn ${(channel.sampler.arpMode ?? 'off') === mode ? 'is-active' : ''}`.trim(),
            text: lbl,
            type: 'button',
          });
          btn.addEventListener('click', () => {
            this.app.store.edit(() => { channel.sampler.arpMode = mode; }, 'Arpeggiator mode');
            this.rebuild(channel);
          });
          arpRow.append(btn);
        }
        source.append(arpRow);
      }

      if (channel.kind === 'slicer') {
        const slicer = el('section', { className: 'cs-section' });
        slicer.append(el('h4', { text: 'Break slicer · channel plugin' }));
      const slicerInfo = el('div', {
        className: 'cs-row cs-slicer-info',
        text: channel.slicer && channel.slicer.slices.length > 1
          ? `${channel.slicer.slices.length} slices · keys ${channel.rootKey}–${channel.rootKey + channel.slicer.slices.length - 1}`
          : 'Off',
      });
      slicer.append(slicerInfo);
      const slicerRow = el('div', { className: 'cs-row' });
      const setSlices = (slices: number[], mode: 'grid' | 'transient', label: string): void => {
        this.app.store.edit(() => {
          channel.slicer = slices.length > 1 ? { slices, mode } : undefined;
        }, label);
        this.rebuild(channel);
      };
      const detect = el('button', { className: 'btn small-btn', text: 'Detect transients', type: 'button' });
      detect.addEventListener('click', () => {
        const buffer = channel.sampleId ? this.app.engine.bank.get(channel.sampleId) : undefined;
        if (!buffer) {
          this.app.toast('Slicer needs a loaded sample');
          return;
        }
        const channels: Float32Array[] = [];
        for (let index = 0; index < buffer.numberOfChannels; index += 1) channels.push(buffer.getChannelData(index));
        const times = detectTransients(channels, buffer.sampleRate, { threshold: 1.35, minGapMs: 45 });
        setSlices(slicesFromTransients(times, buffer.duration), 'transient', 'Detect slices');
      });
      const grid8 = el('button', { className: 'btn small-btn', text: 'Grid 8', type: 'button' });
      grid8.addEventListener('click', () => setSlices(gridSlices(8, 1), 'grid', 'Slice to 8'));
      const grid16 = el('button', { className: 'btn small-btn', text: 'Grid 16', type: 'button' });
      grid16.addEventListener('click', () => setSlices(gridSlices(16, 1), 'grid', 'Slice to 16'));
      const clear = el('button', { className: 'btn small-btn', text: 'Clear', type: 'button' });
      clear.addEventListener('click', () => setSlices([0], 'grid', 'Clear slices'));
      const chop = el('button', { className: 'btn small-btn', text: 'Chop to steps', type: 'button' });
      chop.addEventListener('click', () => {
        const count = channel.slicer?.slices.length ?? 0;
        if (count < 2) {
          this.app.toast('Slice the sample first');
          return;
        }
        const plan = slicerNotePlan(count, channel.rootKey, TICKS_PER_STEP, 0);
        this.app.store.edit((project) => {
          const pattern = project.patterns.find((candidate) => candidate.id === project.selectedPatternId) ?? project.patterns[0];
          if (!pattern) return;
          const lane = ensureLane(pattern, channel.id);
          for (const note of plan) {
            lane.notes.push({ id: project.nextId++, key: note.key, start: note.start, length: note.length, velocity: note.velocity });
          }
        }, 'Chop slices to steps');
        this.app.store.openPianoRoll(channel.id);
        this.app.toast(`${count} slices chopped to steps from key ${channel.rootKey}`);
      });
      slicerRow.append(detect, grid8, grid16, clear, chop);
      slicer.append(slicerRow);
      source.append(slicer);
      }
    }
    this.body.append(source);

    // ---- synth filter + envelope ---------------------------------------
    if (channel.kind === 'synth') {
      const filter = el('section', { className: 'cs-section' });
      filter.append(el('h4', { text: 'Filter (TPT state-variable)' }));
      const filterRow = el('div', { className: 'cs-knobs' });
      filterRow.append(
        this.knob(channel, 'synth.cutoff', 'Cutoff', channel.synth.cutoff, 40, 18000, 4200, 'log', (v) => (v >= 1000 ? `${(v / 1000).toFixed(2)}k` : `${Math.round(v)}Hz`), { step: 1 }).el,
        this.knob(channel, 'synth.resonance', 'Reso', channel.synth.resonance, 0, 1, 0.2, 'lin', formatPercent, { step: 0.001 }).el,
        this.knob(channel, 'synth.envAmount', 'Env to Cut', channel.synth.envAmount, 0, 1, 0.4, 'lin', formatPercent, { step: 0.001 }).el,
        this.knob(channel, 'synth.gain', 'Level', channel.synth.gain, 0, 1.5, 0.7, 'lin', formatPercent, { step: 0.001 }).el,
      );
      filter.append(filterRow);
      this.body.append(filter);

      const env = el('section', { className: 'cs-section' });
      env.append(el('h4', { text: 'Amplitude envelope' }));
      const envRow = el('div', { className: 'cs-knobs' });
      envRow.append(
        this.knob(channel, 'synth.attack', 'Attack', channel.synth.attack, 0.001, 4, 0.005, 'log', formatSeconds, { step: 0.0001 }).el,
        this.knob(channel, 'synth.hold', 'Hold', channel.synth.hold, 0, 4, 0, 'lin', formatMs, { step: 0.0001 }).el,
        this.knob(channel, 'synth.decay', 'Decay', channel.synth.decay, 0.005, 4, 0.2, 'log', formatSeconds, { step: 0.0001 }).el,
        this.knob(channel, 'synth.sustain', 'Sustain', channel.synth.sustain, 0, 1, 0.6, 'lin', formatPercent, { step: 0.001 }).el,
        this.knob(channel, 'synth.release', 'Release', channel.synth.release, 0.005, 8, 0.2, 'log', formatSeconds, { step: 0.0001 }).el,
        this.knob(channel, 'synth.octave', 'Octave', channel.synth.octave, -2, 2, 0, 'lin', (v) => `${v > 0 ? '+' : ''}${Math.round(v)}`, { step: 1 }).el,
        this.knob(channel, 'synth.detune', 'Detune', channel.synth.detune, 0, 40, 8, 'lin', (v) => `${v.toFixed(1)}c`, { step: 0.1 }).el,
      );
      env.append(envRow);
      env.append(this.envelopePreview());
      this.body.append(env);
    }

    // ---- output ---------------------------------------------------------
    const output = el('section', { className: 'cs-section' });
    output.append(el('h4', { text: 'Output' }));
    const outRow = el('div', { className: 'cs-knobs' });
    outRow.append(
      this.knob(channel, 'channel.volume', 'Volume', channel.volume, 0, 1.5, 0.8, 'lin', (v) => `${((v / 1.5) * 100).toFixed(1)}%`, { step: 0.001 }).el,
      this.knob(channel, 'channel.pan', 'Pan', channel.pan, -1, 1, 0, 'lin', (v) => formatPan(v), { step: 0.001 }).el,
      this.knob(channel, 'channel.rootKey', 'Step key', channel.rootKey, 0, 127, 60, 'lin', (v) => `MIDI ${Math.round(v)}`, { step: 1 }).el,
    );
    output.append(outRow);

    const routeRow = el('div', { className: 'cs-row' });
    routeRow.append(el('span', { className: 'cs-field-label', text: 'Mixer track' }));
    const route = el('select', { className: 'cs-input', title: 'Destination mixer track' });
    const masterOpt = document.createElement('option');
    masterOpt.value = '-1';
    masterOpt.textContent = 'Master (-)';
    route.append(masterOpt);
    this.app.store.project.mixerTracks.forEach((track, index) => {
      const opt = document.createElement('option');
      opt.value = String(index);
      opt.textContent = `${index + 1}. ${track.name}`;
      route.append(opt);
    });
    route.value = String(channel.mixerTrack);
    route.addEventListener('change', () => {
      this.app.store.edit(() => { channel.mixerTrack = Number(route.value); });
      this.app.engine.sync(this.app.store.project);
    });
    this.routeSelect = route;
    routeRow.append(route);
    output.append(routeRow);

    const actions = el('div', { className: 'cs-row' });
    const preview = iconTextButton('play', ' Preview note', { className: 'btn', size: 11 });
    preview.addEventListener('click', () => this.app.engine.audition(channel.id, channel.rootKey, 0.6));
    const roll = el('button', { className: 'btn', text: 'Piano roll', type: 'button' });
    roll.addEventListener('click', () => this.app.store.openPianoRoll(channel.id));
    const mute = el('button', { className: `btn ${channel.mute ? 'is-on' : ''}`, text: 'Mute', type: 'button' });
    mute.addEventListener('click', () => {
      this.app.store.edit(() => { channel.mute = !channel.mute; });
    });
    const solo = el('button', { className: `btn ${channel.solo ? 'is-on' : ''}`, text: 'Solo', type: 'button' });
    solo.addEventListener('click', () => {
      this.app.store.edit(() => { channel.solo = !channel.solo; });
    });
    this.muteBtn = mute;
    this.soloBtn = solo;
    actions.append(preview, roll, mute, solo);
    output.append(actions);
    this.body.append(output);

    // ---- danger row -----------------------------------------------------
    const footer = el('div', { className: 'cs-row cs-footer' });
    const clone = el('button', { className: 'btn', text: 'Clone channel', type: 'button' });
    clone.addEventListener('click', () => A.duplicateChannel(this.app, channel.id));
    const remove = el('button', { className: 'btn danger', text: 'Delete channel', type: 'button' });
    remove.addEventListener('click', () => A.deleteChannel(this.app, channel.id));
    footer.append(clone, remove);
    this.body.append(footer);

    this.updateValues(channel);
  }

  private knob(
    channel: Channel,
    key: KnobKey,
    label: string,
    value: number,
    min: number,
    max: number,
    def: number,
    curve: 'lin' | 'log',
    format: (value: number) => string,
    options?: { step?: number },
  ): Knob {
    const [scope, field] = key.split('.');
    let automateTarget: AutomationTarget | undefined;
    if (field && scope === 'synth') automateTarget = { kind: 'synthParam', channelId: channel.id, paramKey: field };
    else if (field && scope === 'sampler') automateTarget = { kind: 'samplerParam', channelId: channel.id, paramKey: field };
    else if (field === 'volume' && scope === 'channel') automateTarget = { kind: 'channelVolume', channelId: channel.id };
    else if (field === 'pan' && scope === 'channel') automateTarget = { kind: 'channelPan', channelId: channel.id };
    const target = automateTarget;
    const knob = new Knob({
      label,
      value,
      min,
      max,
      def,
      curve,
      size: 46,
      step: options?.step,
      dragPixels: 900,
      format,
      onStart: () => this.app.store.beginGesture(),
      onChange: (next) => {
        const target = this.app.store.project.channels.find((c) => c.id === channel.id);
        if (!target) return;
        this.writeParam(target, key, next);
        if (target.synth.model === 'wavetable') this.drawWavetable(target);
        this.app.store.touch('channels');
      },
      onCommit: () => this.app.store.endGesture(),
      onAutomate: target ? () => automateNow(this.app, target) : undefined,
      automateLabel: `${label} · ${channel.name}`,
    });
    this.knobs.set(key, knob);
    return knob;
  }

  private writeParam(channel: Channel, key: KnobKey, value: number): void {
    const [scope, field] = key.split('.');
    if (!field) return;
    if (scope === 'synth') {
      (channel.synth as unknown as Record<string, number>)[field] = value;
    } else if (scope === 'sampler') {
      (channel.sampler as unknown as Record<string, number>)[field] = value;
    } else if (scope === 'channel') {
      (channel as unknown as Record<string, number>)[field] = value;
    }
  }

  private readParam(channel: Channel, key: KnobKey): number {
    const [scope, field] = key.split('.');
    if (!field) return 0;
    if (scope === 'synth') return (channel.synth as unknown as Record<string, number>)[field] ?? 0;
    if (scope === 'sampler') return (channel.sampler as unknown as Record<string, number>)[field] ?? 0;
    if (scope === 'channel') return (channel as unknown as Record<string, number>)[field] ?? 0;
    return 0;
  }

  /** AHDSR curve preview shared by synth and sampler envelopes. */
  private envelopePreview(): HTMLCanvasElement {
    const canvas = el('canvas', { className: 'cs-env', title: 'Amplitude envelope (attack, hold, decay, sustain, release)' }) as HTMLCanvasElement;
    canvas.width = 480;
    canvas.height = 56;
    this.envCanvas = canvas;
    this.drawEnvelope(this.app.store.selectedChannel ?? undefined);
    return canvas;
  }

  private drawEnvelope(channel?: Channel): void {
    const canvas = this.envCanvas;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const width = canvas.width;
    const height = canvas.height;
    ctx.fillStyle = C.waveBg;
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = rgba(C.white, 0.06);
    ctx.lineWidth = 1;
    for (let y = 0.25; y < 1; y += 0.25) {
      ctx.beginPath();
      ctx.moveTo(0, height * y + 0.5);
      ctx.lineTo(width, height * y + 0.5);
      ctx.stroke();
    }
    if (!channel) return;
    const raw = channel.kind === 'synth' ? channel.synth : channel.sampler;
    const env = normalizeAHDSR(raw);
    // Fixed, quantised time axis: each knob lengthens its own segment instead of
    // rescaling the whole picture (which made hold look inert).
    const gate = Math.max(env.attack + env.hold + env.decay, env.attack + 0.02);
    const window = envelopeWindow(env);
    const segments = envelopeSegments(env, gate);
    const path = envelopePathOverWindow(env, gate, window, width);
    const top = 10;
    const bottom = height - 6;
    const xFor = (seconds: number): number => (seconds / window) * width;
    // Segment boundaries (attack / hold / decay / gate) as faint ticks.
    ctx.strokeStyle = rgba(C.white, 0.14);
    ctx.lineWidth = 1;
    for (const seconds of [segments.attackEnd, segments.holdEnd, segments.decayEnd]) {
      const x = Math.round(xFor(seconds)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(0, bottom);
    for (let x = 0; x < path.length; x += 1) {
      ctx.lineTo(x, bottom - path[x]! * (bottom - top));
    }
    ctx.lineTo(width, bottom);
    ctx.closePath();
    const gradient = ctx.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, rgba(C.accent, 0.35));
    gradient.addColorStop(1, rgba(C.accent, 0.04));
    ctx.fillStyle = gradient;
    ctx.fill();
    ctx.beginPath();
    for (let x = 0; x < path.length; x += 1) {
      const y = bottom - path[x]! * (bottom - top);
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = C.accent;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    // Note-off marker at the real gate position on this axis.
    const gateX = Math.round(xFor(gate)) + 0.5;
    ctx.strokeStyle = rgba(C.white, 0.3);
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(gateX, top);
    ctx.lineTo(gateX, bottom);
    ctx.stroke();
    ctx.setLineDash([]);
    // Segment letters, so the picture is readable without prose.
    ctx.font = font(8, 700, true);
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.fillStyle = C.faint;
    const marks: Array<[string, number, number]> = [
      ['A', 0, segments.attackEnd],
      ['H', segments.attackEnd, segments.holdEnd],
      ['D', segments.holdEnd, segments.decayEnd],
      ['S', segments.decayEnd, gate],
      ['R', gate, window],
    ];
    for (const [label, from, to] of marks) {
      if (to - from < window * 0.03) continue;
      ctx.fillText(label, Math.min(width - 8, xFor((from + to) / 2) - 2), 1);
    }
  }

  private toggle(active: boolean, label: string, onClick: () => void): HTMLButtonElement {
    const btn = el('button', { className: `tab-btn ${active ? 'is-active' : ''}`, text: label, type: 'button' });
    btn.addEventListener('click', onClick);
    return btn;
  }

  /** Animate the 3D wavetable visualizer when the panel is open and notes are playing. */
  frame(now: number): void {
    if (!this.wtCanvas || !this.root.isConnected || !this.root.classList.contains('is-open')) return;
    if (now - this.lastWtFrame < 33) return;
    const channelId = this.app.store.channelSettingsId;
    if (channelId === null) return;
    const channel = this.app.store.project.channels.find((c) => c.id === channelId);
    if (!channel || channel.kind !== 'synth' || channel.synth.model !== 'wavetable') return;
    const sounding = (this.app.store.soundingByChannel.get(channel.id)?.size ?? 0) > 0;
    if (sounding && !this.wtSweepWasSounding) this.wtSweepStart = now;
    this.wtSweepWasSounding = sounding;
    const target = sounding ? 1 : 0;
    const next = target > this.wtPulse ? Math.min(1, this.wtPulse + 0.35) : this.wtPulse * 0.84;
    const settled = !sounding && next < 0.01 && this.wtPulse < 0.01;
    this.wtPulse = next < 0.01 ? 0 : next;
    if (settled) return;
    this.lastWtFrame = now;
    let sweepPos: number | undefined;
    if (channel.synth.wtSweep && sounding) {
      const rate = Math.max(0.01, channel.synth.wtSweepRate);
      const elapsed = (now - this.wtSweepStart) / 1000;
      sweepPos = (Math.max(0, Math.min(1, channel.synth.wtPos)) + elapsed * rate) % 1;
    }
    this.drawWavetable(channel, sweepPos);
  }

  /** FL Studio / Serum-style 3D stacked wavetable waterfall with live morphed & warped active slice. */
  private drawWavetable(channel: Channel, posOverride?: number): void {
    const canvas = this.wtCanvas;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = C.waveBg;
    ctx.fillRect(0, 0, w, h);

    const tableIdx = Math.max(0, Math.min(WAVETABLES.length - 1, Math.round(channel.synth.wtTable)));
    const table = WAVETABLES[tableIdx] ?? WAVETABLES[0]!;
    const frames = table.frames;
    const nFrames = frames.length;
    const pos = Math.max(0, Math.min(1, posOverride ?? channel.synth.wtPos));
    const warpMode = Math.round(channel.synth.wtWarpMode);
    const warpAmt = Math.max(0, Math.min(1, channel.synth.wtWarp));
    const pulse = this.wtPulse;

    // Isometric 3D stack parameters (back frame top-right -> front frame bottom-left).
    // Larger depth + amplitude so the stacked frames read clearly as a 3D waterfall
    // instead of a flat squiggly line.
    const samples = 128;
    const padX = 24;
    const padY = 16;
    const depthX = 46;
    const depthY = 62;
    const waveW = w - padX * 2 - depthX;
    const amp = 24 + pulse * 5;

    const project = (frameNorm: number, phase: number, sampleVal: number): [number, number] => {
      const inv = 1 - frameNorm; // 0 = front (pos=0), 1 = back (pos=1)
      const x = padX + inv * depthX + phase * waveW;
      const baseY = h - padY - inv * depthY;
      return [x, baseY - sampleVal * amp];
    };

    // Grid floor: subtle diagonal connectors between frame endpoints anchor the 3D depth.
    ctx.strokeStyle = rgba(C.accent, 0.08);
    ctx.lineWidth = 1;
    for (let f = 0; f < nFrames; f += 2) {
      const fNorm = nFrames > 1 ? f / (nFrames - 1) : 0;
      const [x0, y0] = project(fNorm, 0, 0);
      const [x1, y1] = project(fNorm, 1, 0);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
    for (let g = 0; g <= 4; g += 1) {
      const ph = g / 4;
      const [a0, b0] = project(0, ph, 0);
      const [a1, b1] = project(1, ph, 0);
      ctx.beginPath();
      ctx.moveTo(a0, b0);
      ctx.lineTo(a1, b1);
      ctx.stroke();
    }

    // Draw all table frames back-to-front for 3D depth.
    for (let f = nFrames - 1; f >= 0; f -= 1) {
      const frame = frames[f]!;
      const fNorm = nFrames > 1 ? f / (nFrames - 1) : 0;
      const dist = Math.abs(fNorm - pos);
      const alpha = Math.max(0.2, 0.62 - dist * 0.45);
      ctx.beginPath();
      for (let s = 0; s <= samples; s += 1) {
        const phase = s / samples;
        const idx = Math.min(WT_SIZE - 1, Math.floor(phase * WT_SIZE));
        const [x, y] = project(fNorm, phase, frame[idx]!);
        if (s === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = rgba(C.accent, alpha);
      ctx.lineWidth = f === Math.round(pos * (nFrames - 1)) ? 1.6 : 1;
      ctx.stroke();
    }

    // Draw the active morphed & warped WT Pos slice with filled glow.
    const fpos = pos * (nFrames - 1);
    const i0 = fpos | 0;
    const i1 = i0 + 1 < nFrames ? i0 + 1 : i0;
    const ffrac = fpos - i0;
    const a = frames[i0]!;
    const b = frames[i1]!;

    const [startX, baseY] = project(pos, 0, 0);
    const [endX] = project(pos, 1, 0);
    ctx.beginPath();
    ctx.moveTo(startX, baseY);
    for (let s = 0; s <= samples; s += 1) {
      const phase = s / samples;
      const wp = warpAmt > 0 ? wtWarpPhase(phase, warpMode, warpAmt) : phase;
      const xIdx = wp * WT_SIZE;
      const j0 = xIdx | 0;
      const j1 = (j0 + 1) & (WT_SIZE - 1);
      const frac = xIdx - j0;
      const a0 = a[j0]! + (a[j1]! - a[j0]!) * frac;
      const b0 = b[j0]! + (b[j1]! - b[j0]!) * frac;
      const val = a0 + (b0 - a0) * ffrac;
      const [x, y] = project(pos, phase, val);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(endX, baseY);
    ctx.closePath();
    ctx.fillStyle = rgba(C.accent, 0.16 + pulse * 0.22);
    ctx.fill();

    ctx.beginPath();
    for (let s = 0; s <= samples; s += 1) {
      const phase = s / samples;
      const wp = warpAmt > 0 ? wtWarpPhase(phase, warpMode, warpAmt) : phase;
      const xIdx = wp * WT_SIZE;
      const j0 = xIdx | 0;
      const j1 = (j0 + 1) & (WT_SIZE - 1);
      const frac = xIdx - j0;
      const a0 = a[j0]! + (a[j1]! - a[j0]!) * frac;
      const b0 = b[j0]! + (b[j1]! - b[j0]!) * frac;
      const val = a0 + (b0 - a0) * ffrac;
      const [x, y] = project(pos, phase, val);
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = pulse > 0.05 ? C.white : C.accent;
    ctx.lineWidth = 2 + pulse * 0.8;
    ctx.stroke();

    // Subtle label overlay
    ctx.font = font(9, 700, true);
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.fillStyle = C.faint;
    ctx.fillText(`${table.name} · POS ${Math.round(pos * 100)}%`, 8, 6);
    if (pulse > 0.05) {
      ctx.textAlign = 'right';
      ctx.fillStyle = C.accent;
      ctx.fillText('ACTIVE', w - 8, 6);
    }
  }

  private updateValues(channel: Channel): void {
    this.titleEl.textContent = `Channel Settings - ${channel.name}`;
    this.drawEnvelope(channel);
    if (channel.kind === 'synth' && channel.synth.model === 'wavetable') {
      this.drawWavetable(channel);
    }
    for (const [key, knob] of this.knobs) {
      const value = this.readParam(channel, key);
      if (Math.abs(knob.valueOf - value) > 1e-5) knob.setValue(value, true);
    }
    for (const [wave, btn] of this.waveButtons) btn.classList.toggle('is-active', channel.synth.wave === wave);
    for (const [model, btn] of this.modelButtons) btn.classList.toggle('is-active', channel.synth.model === model);
    this.sweepBtn?.classList.toggle('is-active', channel.synth.wtSweep === true);
    if (this.sampleSelect && channel.sampleId) this.sampleSelect.value = channel.sampleId;
    if (this.routeSelect) this.routeSelect.value = String(channel.mixerTrack);
    this.muteBtn?.classList.toggle('is-on', channel.mute);
    this.soloBtn?.classList.toggle('is-on', channel.solo);
    this.muteBtn && (this.muteBtn.style.borderColor = channel.mute ? C.red : '');
    this.soloBtn && (this.soloBtn.style.borderColor = channel.solo ? C.accent : '');
  }
}
