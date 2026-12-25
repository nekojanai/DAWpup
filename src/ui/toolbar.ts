import { BUILTIN_SAMPLES, createProject } from '../core/project';
import { patternLengthBars, type SnapValue } from '../core/notes';
import { SNAP_OPTIONS } from '../core/constants';
import type { Store } from '../core/store';
import type { AudioEngine } from '../audio/engine';
import type { AppCtx, GlobalWindowId } from '../app/actions';
import * as A from '../app/actions';
import { button, el } from './dom';
import { iconButton, setButtonIcon } from './icons';
import { Knob } from './knob';
import { openMenu, type MenuItem } from './menu';
import { C } from './theme';
import { formatPosition } from './format';
import { makeMeterBuffer, meterScale, readPeak } from './meters';
import { promptText, showDialog } from './dialog';
import { automateNow } from './automationmenu';
import { openExportDialog } from './exportdialog';
import { openShortcutsDialog } from './shortcuts';
import { bpmFromTaps, tapStartsNewSequence } from '../core/tempo';
import { PROJECT_TEMPLATES } from '../core/templates';
import { brandMark } from './brand';
import { openAboutDialog } from './about';
import { applyTheme, type ThemeName } from './theme';

export class Toolbar {
  readonly root: HTMLElement;
  private readonly store: Store;
  private readonly engine: AudioEngine;
  private readonly ctx: AppCtx;
  private playBtn: HTMLButtonElement;
  private stopBtn: HTMLButtonElement;
  private recBtn: HTMLButtonElement;
  private audioRecBtn: HTMLButtonElement;
  private metroBtn: HTMLButtonElement;
  private keyboardBtn: HTMLButtonElement;
  private modeBtn: HTMLButtonElement;
  private tempoEl: HTMLElement;
  private posEl: HTMLElement;
  private patNumEl: HTMLElement;
  private patNameEl: HTMLElement;
  private statusEl: HTMLElement;
  private fpsEl: HTMLElement;
  private snapSelect: HTMLSelectElement;
  private meterCanvas: HTMLCanvasElement;
  private meterCtx: CanvasRenderingContext2D;
  private meterBufL = makeMeterBuffer();
  private meterBufR = makeMeterBuffer();
  private meterPeakL = 0;
  private meterPeakR = 0;
  private meterLevelL = -1;
  private meterLevelR = -1;
  private meterGradient: CanvasGradient | null = null;
  private lastMeterDraw = 0;
  private lastStatusText = '';
  private lastStatusError = false;
  private tempoDrag: { startY: number; startBpm: number } | null = null;
  private lastPos = '';
  private lastPattern = '';
  private lastProject = '';
  private fpsFrames = 0;
  private fpsTime = 0;
  private taps: number[] = [];

  constructor(ctx: AppCtx) {
    this.ctx = ctx;
    this.store = ctx.store;
    this.engine = ctx.engine;

    this.root = el('header', { className: 'toolbar' });

    // ---- row 1: menu bar ------------------------------------------------
    const row1 = el('div', { className: 'tb-row tb-top' });
    const logo = el('button', { className: 'tb-logo', type: 'button', title: 'About DAWpup', attrs: { 'aria-label': 'About DAWpup' } });
    logo.append(brandMark());
    logo.addEventListener('click', () => openAboutDialog(this.ctx.engine));
    row1.append(logo);
    const menuBar = el('nav', { className: 'tb-menubar' });
    menuBar.append(
      this.menuButton('File', () => this.fileMenu()),
      this.menuButton('Edit', () => this.editMenu()),
      this.menuButton('Add', () => this.addMenu()),
      this.menuButton('Patterns', () => this.patternMenu()),
      this.menuButton('View', () => this.viewMenu()),
      this.menuButton('Options', () => this.optionsMenu()),
      this.menuButton('Help', () => this.helpMenu()),
    );
    row1.append(menuBar);
    row1.append(el('div', { className: 'tb-project', text: this.store.project.name }));
    row1.append(el('div', { className: 'tb-spacer' }));
    this.statusEl = el('div', { className: 'tb-status', text: 'audio off' });
    row1.append(this.statusEl);

    // ---- row 2: transport ----------------------------------------------
    const row2 = el('div', { className: 'tb-row tb-transport' });
    this.modeBtn = button('PAT', {
      className: 'mode-btn',
      title: 'Pattern / Song mode (L) - right-click for options',
      onClick: () => void A.setMode(ctx, this.store.transport.mode === 'pattern' ? 'song' : 'pattern'),
    });
    this.modeBtn.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      openMenu(
        [
          { label: 'Pattern mode', checked: this.store.transport.mode === 'pattern', action: () => void A.setMode(ctx, 'pattern') },
          { label: 'Song mode', checked: this.store.transport.mode === 'song', action: () => void A.setMode(ctx, 'song') },
        ],
        event.clientX,
        event.clientY,
      );
    });

    this.playBtn = iconButton('play', { className: 'transport-btn play', title: 'Play / Pause (Space)', onClick: () => void A.togglePlay(ctx), size: 14 });
    this.stopBtn = iconButton('stop', {
      className: 'transport-btn',
      title: 'Stop and rewind - double-click or long-press to panic',
      size: 14,
    });
    let stopHoldTimer: number | null = null;
    let stopHeld = false;
    const cancelStopHold = (): void => {
      if (stopHoldTimer !== null) {
        window.clearTimeout(stopHoldTimer);
        stopHoldTimer = null;
      }
    };
    this.stopBtn.addEventListener('pointerdown', () => {
      stopHeld = false;
      cancelStopHold();
      stopHoldTimer = window.setTimeout(() => {
        stopHoldTimer = null;
        stopHeld = true;
        A.panic(ctx);
      }, 650);
    });
    this.stopBtn.addEventListener('pointerup', cancelStopHold);
    this.stopBtn.addEventListener('pointerleave', cancelStopHold);
    this.stopBtn.addEventListener('pointercancel', cancelStopHold);
    this.stopBtn.addEventListener('click', () => {
      if (stopHeld) {
        stopHeld = false;
        return;
      }
      A.stopAndRewind(ctx);
    });
    this.stopBtn.addEventListener('dblclick', () => A.panic(ctx));
    this.recBtn = iconButton('record', {
      className: 'transport-btn rec',
      title: 'Record notes from typing keyboard / MIDI (arms and starts playback)',
      onClick: () => void A.toggleRecord(ctx),
      size: 14,
    });
    this.audioRecBtn = iconButton('mic', {
      className: 'transport-btn audio-rec',
      title: 'Record audio input to a playlist clip (right-click for input settings)',
      onClick: () => void A.toggleAudioRecord(ctx),
      size: 14,
    });
    this.audioRecBtn.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      void this.openInputMenu(event.clientX, event.clientY);
    });

    this.metroBtn = iconButton('metronome', {
      className: 'transport-btn metro',
      title: 'Metronome (Ctrl+M)',
      onClick: () => A.toggleMetronome(ctx),
      size: 14,
    });
    this.keyboardBtn = iconButton('keyboard', {
      className: 'transport-btn',
      title: 'Typing keyboard to piano (Ctrl+T)',
      onClick: () => this.ctx.input?.toggleTyping(),
      size: 14,
    });
    const transportGroup = el('div', { className: 'tb-group transport' }, [
      this.modeBtn,
      this.playBtn,
      this.stopBtn,
      this.recBtn,
      this.audioRecBtn,
      this.metroBtn,
      this.keyboardBtn,
    ]);

    this.tempoEl = el('div', { className: 'lcd tempo-lcd', title: 'Tempo (drag vertically, double-click to type)' }, [
      el('span', { className: 'lcd-value', text: String(this.store.project.bpm) }),
      el('span', { className: 'lcd-unit', text: 'BPM' }),
    ]);
    this.attachTempoDrag();
    this.posEl = el('div', { className: 'lcd pos-lcd', title: 'Song position (bar:beat:step)' }, [
      el('span', { className: 'lcd-value', text: '1:1:01' }),
    ]);

    const patBox = el('div', { className: 'pattern-box', title: 'Pattern selector' });
    const prevBtn = iconButton('chevron-left', { className: 'tiny', title: 'Previous pattern', onClick: () => this.stepPattern(-1) });
    this.patNumEl = el('button', { className: 'pat-num', type: 'button', text: '1' });
    this.patNumEl.title = 'Pattern list';
    this.patNumEl.addEventListener('click', (event) => {
      openMenu(this.patternItems(), event.clientX, event.clientY);
    });
    this.patNameEl = el('button', { className: 'pat-name', type: 'button', text: 'Beat' });
    this.patNameEl.title = 'Double-click to rename';
    this.patNameEl.addEventListener('dblclick', () => this.renameCurrentPattern());
    this.patNameEl.addEventListener('click', (event) => openMenu(this.patternItems(), event.clientX, event.clientY));
    const nextBtn = iconButton('chevron-right', { className: 'tiny', title: 'Next pattern', onClick: () => this.stepPattern(1) });
    patBox.append(prevBtn, this.patNumEl, this.patNameEl, nextBtn);
    // Scroll over the selector steps patterns, like other DAWs' pattern picker.
    patBox.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        this.stepPattern(event.deltaY > 0 ? 1 : -1);
      },
      { passive: false },
    );
    patBox.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openMenu(this.patternMenu(), event.clientX, event.clientY);
    });

    const snapSelect = el('select', { className: 'tb-select', title: 'Global snap (editors follow this)' });
    for (const option of SNAP_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = option.label;
      opt.textContent = `${option.label}`;
      opt.title = option.ticks === 0 ? 'No snapping' : `Snap to ${option.label} note grid`;
      snapSelect.append(opt);
    }
    snapSelect.value = this.store.snap;
    snapSelect.addEventListener('change', () => A.setGlobalSnap(ctx, snapSelect.value as SnapValue));
    this.snapSelect = snapSelect;

    const swingKnob = new Knob({
      label: 'Swing',
      value: this.store.project.swing,
      min: 0,
      max: 1,
      def: 0,
      size: 38,
      format: (v) => `${Math.round(v * 100)}%`,
      onStart: () => this.store.beginGesture(),
      onChange: (v) => {
        this.store.project.swing = v;
        this.store.touch();
      },
      onCommit: () => this.store.endGesture(),
    });

    const masterKnob = new Knob({
      label: 'Master',
      value: this.store.project.masterVolume,
      min: 0,
      max: 1.5,
      def: 0.85,
      size: 38,
      format: (v) => `${Math.round(v * 100)}%`,
      onStart: () => this.store.beginGesture(),
      onChange: (v) => {
        this.store.project.masterVolume = v;
        this.store.touch();
      },
      onCommit: () => this.store.endGesture(),
      onAutomate: () => automateNow(this.ctx, { kind: 'masterVolume' }),
      automateLabel: 'Master volume',
    });
    this.meterCanvas = el('canvas', { className: 'tb-meter' });
    this.meterCanvas.width = 96;
    this.meterCanvas.height = 14;
    this.meterCtx = this.meterCanvas.getContext('2d')!;

    const meterWrap = el('div', { className: 'tb-meter-wrap', title: 'Master output' }, [this.meterCanvas]);

    this.fpsEl = el('div', { className: 'tb-fps', text: '- fps' });

    const tapBtn = el('button', { className: 'tb-tap', text: 'TAP', type: 'button', title: 'Tap tempo - click in time' });
    tapBtn.addEventListener('click', () => {
      const now = performance.now();
      if (tapStartsNewSequence(this.taps[this.taps.length - 1], now)) this.taps = [];
      this.taps.push(now);
      if (this.taps.length > 8) this.taps.shift();
      const bpm = bpmFromTaps(this.taps);
      if (bpm !== null) {
        A.setBpm(this.ctx, bpm);
        tapBtn.title = `Tap tempo - ${bpm.toFixed(1)} BPM (${this.taps.length} taps)`;
      }
    });

    row2.append(
      transportGroup,
      this.tempoEl,
      tapBtn,
      el('div', { className: 'tb-timesig', text: '4/4', title: 'Time signature (fixed 4/4)' }),
      this.posEl,
      patBox,
      el('div', { className: 'tb-group snap-group' }, [el('span', { className: 'tb-label', text: 'Snap' }), snapSelect]),
      swingKnob.el,
      masterKnob.el,
      meterWrap,
      el('div', { className: 'tb-spacer' }),
      this.fpsEl,
    );

    this.root.append(row1, row2);
    this.refreshPattern();
  }

  private menuButton(label: string, items: () => MenuItem[]): HTMLElement {
    const btn = el('button', { className: 'menu-btn', type: 'button', text: label });
    btn.addEventListener('click', (event) => {
      const rect = btn.getBoundingClientRect();
      openMenu(items(), rect.left, rect.bottom + 2);
      event.stopPropagation();
    });
    btn.addEventListener('mouseenter', () => {
      // other-DAW-style menu bar: once a menu is open, hovering another opens it.
      if (document.querySelector('.menu')) openMenu(items(), btn.getBoundingClientRect().left, btn.getBoundingClientRect().bottom + 2);
    });
    return btn;
  }

  private fileMenu(): MenuItem[] {
    return [
      { label: 'New project', action: () => A.newProject(this.ctx) },
      {
        label: 'New from template',
        submenu: PROJECT_TEMPLATES.map((template) => ({
          label: `${template.name} - ${template.description}`,
          action: () => A.loadTemplate(this.ctx, template.id),
        })),
      },
      {
        label: 'Load demo song',
        action: () => {
          if (this.engine.isPlaying) this.engine.stop();
          const project = createProject('DAWpup Demo');
          this.store.loadProject(project);
          this.engine.sync(project);
          this.ctx.toast('Demo song loaded');
        },
      },
      { separator: true },
      { label: 'Save to this browser', shortcut: 'Ctrl+S', action: () => A.saveProject(this.ctx) },
      { label: 'Load from this browser', action: () => A.loadSavedProject(this.ctx) },
      { label: 'Save project file…', action: () => A.writeProjectFile(this.ctx) },
      { label: 'Open project file…', action: () => this.pickFile('.json,.dawpup', (file) => void A.openProjectFile(this.ctx, file)) },
      { separator: true },
      { label: 'Export profile…', action: () => A.exportProfile(this.ctx) },
      { label: 'Import profile…', action: () => this.pickFile('.json', (file) => void A.importProfile(this.ctx, file)) },
      { separator: true },
      { label: 'Open mixer in new window', action: () => this.ctx.openDetachedPanel?.('mixer') },
      { separator: true },
      { label: 'Export audio…', shortcut: 'Ctrl+R', action: () => openExportDialog(this.ctx) },
      { label: 'Export MIDI…', action: () => A.exportMidiFile(this.ctx) },
      { label: 'Import sample…', action: () => this.pickFile('audio/*', (file) => void A.importSample(this.ctx, file)) },
    ];
  }

  private pickFile(accept: string, onFile: (file: File) => void): void {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.display = 'none';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (file) onFile(file);
      input.remove();
    });
    document.body.append(input);
    input.click();
  }

  private editMenu(): MenuItem[] {
    const { history } = this.store;
    return [
      { label: 'Undo', shortcut: 'Ctrl+Z', disabled: !history.canUndo(), action: () => A.undo(this.ctx) },
      { label: 'Redo', shortcut: 'Ctrl+Shift+Z', disabled: !history.canRedo(), action: () => A.redo(this.ctx) },
      { separator: true },
      { label: 'Undo history…', action: () => this.ctx.openHistory?.() },
      {
        label: 'Select all notes in pattern',
        action: () => {
          const channelId = this.store.pianoRollChannelId ?? this.store.selectedChannelId;
          if (channelId === null) return;
          const lane = this.store.pattern.lanes[String(channelId)];
          this.store.selectedNoteIds = new Set((lane?.notes ?? []).map((n) => n.id));
          this.store.openPianoRoll(channelId);
          this.store.emit('selection');
        },
      },
    ];
  }

  private addMenu(): MenuItem[] {
    const drums = BUILTIN_SAMPLES.filter((s) => s.category !== 'FX');
    return [
      { label: 'Synth channel', action: () => A.addChannel(this.ctx, { name: 'Synth', kind: 'synth' }) },
      { label: 'Sampler channel (empty)', action: () => A.addChannel(this.ctx, { name: 'Sampler', kind: 'sampler', sampleId: null }) },
      { label: 'Slicer channel (Amen break)', action: () => A.addChannel(this.ctx, { name: 'Slicer', kind: 'slicer', sampleId: 'amenBreak' }) },
      {
        label: 'Drum / percussion',
        submenu: drums.map((sample) => ({
          label: sample.label,
          action: () => A.addChannel(this.ctx, { name: sample.label, kind: 'sampler', sampleId: sample.id }),
        })),
      },
      { separator: true },
      { label: 'Import sample…', action: () => this.pickFile('audio/*', (file) => void A.importSample(this.ctx, file)) },
    ];
  }

  private patternItems(): MenuItem[] {
    return this.store.project.patterns.map((pattern, index) => ({
      label: `${index + 1}. ${pattern.name}`,
      checked: pattern.id === this.store.project.selectedPatternId,
      action: () => {
        this.store.setPattern(pattern.id);
        this.store.emit('pattern');
      },
    }));
  }

  private patternMenu(): MenuItem[] {
    return [
      { label: 'New pattern', shortcut: 'Ctrl+N', action: () => A.addPattern(this.ctx) },
      { label: 'Clone pattern', action: () => A.clonePattern(this.ctx) },
      { label: 'Rename pattern…', action: () => this.renameCurrentPattern() },
      { label: 'Delete pattern', action: () => A.deletePattern(this.ctx, this.store.project.selectedPatternId) },
      { separator: true },
      { label: 'Open pattern rail…', action: () => this.ctx.openPatternRail?.() },
      { separator: true },
      ...this.patternItems(),
    ];
  }

  private viewMenu(): MenuItem[] {
    const items: Array<{ id: GlobalWindowId; label: string }> = [
      { id: 'browser', label: 'Browser' },
      { id: 'rack', label: 'Channel Rack' },
      { id: 'playlist', label: 'Playlist' },
      { id: 'pianoroll', label: 'Piano Roll' },
      { id: 'mixer', label: 'Mixer' },
      { id: 'patterns', label: 'Pattern Rail' },
      { id: 'history', label: 'Undo History' },
    ];
    return [
      ...items.map((item) => ({
        label: item.label,
        checked: this.ctx.isWindowVisible?.(item.id) ?? false,
        action: () => this.ctx.toggleWindow?.(item.id),
      })),
      { separator: true },
      { label: 'Pop out mixer (detached window)…', action: () => this.ctx.openDetachedPanel?.('mixer') },
      { separator: true },
      { label: 'Reset layout', action: () => this.ctx.resetLayout?.() },
    ];
  }

  private optionsMenu(): MenuItem[] {
    const themes: Array<{ id: ThemeName; label: string }> = [
      { id: 'dark', label: 'Dark (greenline)' },
      { id: 'midnight', label: 'Midnight' },
      { id: 'light', label: 'Light' },
    ];
    return [
      {
        label: 'Theme',
        submenu: themes.map((theme) => ({
          label: theme.label,
          checked: this.store.settings.theme === theme.id,
          action: () => {
            applyTheme(theme.id);
            this.store.updateSettings({ theme: theme.id });
          },
        })),
      },
      { separator: true },
      {
        label: 'Loop song playback',
        checked: this.store.project.loop.enabled,
        action: () => A.toggleSongLoop(this.ctx),
      },
      {
        label: 'Spacebar',
        submenu: [
          {
            label: 'Play / pause',
            checked: this.store.settings.spacebarMode === 'pause',
            action: () => this.store.updateSettings({ spacebarMode: 'pause' }),
          },
          {
            label: 'Play / stop',
            checked: this.store.settings.spacebarMode === 'stop',
            action: () => this.store.updateSettings({ spacebarMode: 'stop' }),
          },
        ],
      },
      { separator: true },
      {
        label: 'Typing keyboard to piano',
        checked: this.store.typingKeyboard,
        shortcut: 'Ctrl+T',
        action: () => this.ctx.input?.toggleTyping(),
      },
      {
        label: 'Record quantize',
        checked: this.store.recordQuantize,
        action: () => {
          this.store.updateSettings({ recordQuantize: !this.store.recordQuantize });
          this.store.emit('transport');
        },
      },
      {
        label: 'Metronome pitch',
        submenu: [660, 880, 1180, 1568, 2093].map((hz) => ({
          label: `${hz} Hz`,
          checked: Math.abs(this.store.project.metronomePitch - hz) < 1,
          action: () => {
            this.store.edit((project) => {
              project.metronomePitch = hz;
            }, 'Metronome pitch');
          },
        })),
      },
      {
        label: 'Count-in before play/record',
        submenu: [0, 1, 2].map((bars) => ({
          label: bars === 0 ? 'Off' : `${bars} bar${bars === 1 ? '' : 's'}`,
          checked: this.store.project.countIn === bars,
          action: () => {
            this.store.edit((project) => {
              project.countIn = bars;
            });
          },
        })),
      },
      {
        label: 'Enable / disable MIDI input',
        checked: this.store.midiEnabled,
        action: () => void this.ctx.input?.enableMidi(),
      },
      { separator: true },
      {
        label: 'Sample view: waveform',
        checked: this.store.sampleView === 'wave',
        action: () => this.store.updateSettings({ sampleView: 'wave' }),
      },
      {
        label: 'Sample view: spectrogram',
        checked: this.store.sampleView === 'spectro',
        action: () => this.store.updateSettings({ sampleView: 'spectro' }),
      },
      { separator: true },
      { label: 'Open pattern rail…', action: () => this.ctx.openPatternRail?.() },
      { label: 'Reset master volume', action: () => A.setMasterVolume(this.ctx, 0.85) },
      { label: 'Regenerate project (reset)', action: () => A.newProject(this.ctx) },
    ];
  }

  private helpMenu(): MenuItem[] {
    return [
      {
        label: 'Keyboard shortcuts',
        shortcut: '?',
        action: () => openShortcutsDialog(this.store.settings.spacebarMode),
      },
      { separator: true },
      { label: 'Audio self-test (offline render)', action: () => void this.runDiagnostics() },
      { label: 'About DAWpup', action: () => openAboutDialog(this.ctx.engine) },
    ];
  }

  private async openInputMenu(x: number, y: number): Promise<void> {
    let devices: MediaDeviceInfo[] = [];
    try {
      devices = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
    } catch {
      devices = [];
    }
    const inputs = devices.filter((device) => device.kind === 'audioinput');
    const settings = this.store.settings;
    const items: MenuItem[] = [
      {
        label: 'Use system default input',
        checked: !settings.inputDeviceId,
        action: () => this.store.updateSettings({ inputDeviceId: '' }),
      },
      ...inputs.map((device, index) => ({
        label: device.label || `Input ${index + 1}`,
        checked: settings.inputDeviceId === device.deviceId,
        action: () => this.store.updateSettings({ inputDeviceId: device.deviceId }),
      })),
      { separator: true },
      {
        label: 'Monitor input while recording (use headphones)',
        checked: settings.inputMonitor,
        action: () => this.store.updateSettings({ inputMonitor: !settings.inputMonitor }),
      },
      {
        label: `Latency trim · ${settings.inputLatencyMs} ms`,
        submenu: [0, 20, 40, 80, 120, 200].map((ms) => ({
          label: `${ms} ms`,
          checked: settings.inputLatencyMs === ms,
          action: () => this.store.updateSettings({ inputLatencyMs: ms }),
        })),
      },
      { label: 'Latency calibration wizard…', action: () => this.openLatencyWizard() },
    ];
    openMenu(items, x, y);
  }

  /** Small calibration helper: browser latency estimate or manual trim entry. */
  private openLatencyWizard(): void {
    const settings = this.store.settings;
    const ctx = this.ctx.engine.ctx;
    const baseMs = ctx ? Math.round((ctx.baseLatency ?? 0) * 1000) : 0;
    const outMs = ctx ? Math.round(((ctx as AudioContext & { outputLatency?: number }).outputLatency ?? 0) * 1000) : 0;
    const estimate = Math.max(0, Math.min(500, baseMs + outMs));
    const body: HTMLElement[] = [
      el('p', {
        className: 'dialog-note',
        text: 'Trim the start of recordings so takes line up with the grid. Use the browser estimate, or measure with a speaker to mic loopback and enter the round-trip delay manually.',
      }),
      el('div', { className: 'dialog-field', text: `Current trim: ${settings.inputLatencyMs} ms` }),
      el('div', {
        className: 'dialog-field',
        text: `Browser estimate: ${estimate} ms (base ${baseMs} ms + output ${outMs} ms)`,
      }),
    ];
    const cancel = el('button', { className: 'btn', text: 'Close', type: 'button' });
    const manual = el('button', { className: 'btn', text: 'Manual…', type: 'button' });
    const applyEstimate = el('button', { className: 'btn primary', text: 'Use browser estimate', type: 'button' });
    const dialog = showDialog('Latency calibration wizard', body, [cancel, manual, applyEstimate]);
    cancel.addEventListener('click', () => dialog.close());
    applyEstimate.addEventListener('click', () => {
      this.store.updateSettings({ inputLatencyMs: estimate });
      this.ctx.toast(`Latency trim set to ${estimate} ms`);
      dialog.close();
    });
    manual.addEventListener('click', () => {
      dialog.close();
      promptText({
        title: 'Latency trim',
        label: 'Round-trip latency in milliseconds (0–500)',
        value: String(settings.inputLatencyMs),
        confirmLabel: 'Set trim',
        validate: (value) => {
          const parsed = Number.parseFloat(value);
          return Number.isFinite(parsed) && parsed >= 0 && parsed <= 500 ? null : 'Enter 0–500 ms';
        },
        onAccept: (value) => {
          const ms = Math.round(Number.parseFloat(value));
          this.store.updateSettings({ inputLatencyMs: ms });
          this.ctx.toast(`Latency trim set to ${ms} ms`);
        },
      });
    });
  }

  private async runDiagnostics(): Promise<void> {
    this.ctx.toast('Rendering diagnostics…');
    try {
      const buffer = await this.ctx.engine.renderOffline(this.ctx.store.project);
      const left = buffer.getChannelData(0);
      let peak = 0;
      let sum = 0;
      for (let i = 0; i < left.length; i += 1) {
        const value = left[i]!;
        peak = Math.max(peak, Math.abs(value));
        sum += value * value;
      }
      const rms = Math.sqrt(sum / Math.max(1, left.length));
      console.log(`DAWpup_DIAGNOSTICS ${JSON.stringify({ duration: buffer.duration, peak, rms })}`);
      this.ctx.toast(`Render OK · ${buffer.duration.toFixed(1)}s · peak ${peak.toFixed(2)} · rms ${rms.toFixed(3)}`);
    } catch (error) {
      console.log(`DAWpup_DIAGNOSTICS_ERROR ${String(error)}`);
      this.ctx.toast(`Render failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private renameCurrentPattern(): void {
    const pattern = this.store.pattern;
    promptText({
      title: 'Rename pattern',
      label: 'Pattern name',
      value: pattern.name,
      confirmLabel: 'Rename',
      validate: (value) => (value.trim() ? null : 'A pattern needs a name'),
      onAccept: (value) => A.renamePattern(this.ctx, pattern.id, value.trim()),
    });
  }

  private stepPattern(direction: number): void {
    const patterns = this.store.project.patterns;
    if (patterns.length === 0) return;
    const index = patterns.findIndex((p) => p.id === this.store.project.selectedPatternId);
    const next = patterns[(index + direction + patterns.length) % patterns.length]!;
    this.store.setPattern(next.id);
    this.store.emit('pattern');
  }

  private attachTempoDrag(): void {
    this.tempoEl.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      this.tempoEl.setPointerCapture(event.pointerId);
      this.tempoDrag = { startY: event.clientY, startBpm: this.store.project.bpm };
    });
    this.tempoEl.addEventListener('pointermove', (event) => {
      if (!this.tempoDrag) return;
      const delta = Math.round((this.tempoDrag.startY - event.clientY) / 5);
      A.setBpm(this.ctx, this.tempoDrag.startBpm + delta);
    });
    const end = (): void => {
      this.tempoDrag = null;
    };
    this.tempoEl.addEventListener('pointerup', end);
    this.tempoEl.addEventListener('pointercancel', end);
    this.tempoEl.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        const step = event.shiftKey ? 0.1 : 1;
        A.setBpm(this.ctx, this.store.project.bpm + (event.deltaY < 0 ? step : -step));
      },
      { passive: false },
    );
    this.tempoEl.addEventListener('dblclick', () => {
      promptText({
        title: 'Set tempo',
        label: 'Tempo (BPM)',
        value: String(this.store.project.bpm),
        confirmLabel: 'Set',
        validate: (value) => {
          const parsed = Number.parseFloat(value);
          return Number.isFinite(parsed) && parsed >= 10 && parsed <= 522 ? null : 'Enter a tempo between 10 and 522 BPM';
        },
        onAccept: (value) => A.setBpm(this.ctx, Number.parseFloat(value)),
      });
    });
  }

  private refreshPattern(): void {
    const patterns = this.store.project.patterns;
    const index = patterns.findIndex((p) => p.id === this.store.project.selectedPatternId);
    const pattern = patterns[index];
    if (!pattern) return;
    const display = `${index + 1}. ${pattern.name}|${patternLengthBars(pattern)}`;
    if (display === this.lastPattern) return;
    this.lastPattern = display;
    this.patNumEl.textContent = String(index + 1);
    this.patNameEl.textContent = pattern.name;
    this.patNameEl.style.color = pattern.color;
  }

  /** Called from the app render loop; cheap, DOM writes only when values change. */
  frame(): void {
    const now = performance.now();
    this.refreshPattern();
    if (this.snapSelect.value !== this.store.snap) this.snapSelect.value = this.store.snap;
    const projectLabel = `${this.store.project.name}${this.store.dirty ? ' •' : ''}`;
    if (projectLabel !== this.lastProject) {
      this.lastProject = projectLabel;
      const projectEl = this.root.querySelector<HTMLElement>('.tb-project');
      if (projectEl) {
        projectEl.textContent = projectLabel;
        projectEl.title = this.store.savedAt > 0 ? `Last saved ${new Date(this.store.savedAt).toLocaleTimeString()}` : 'Not saved yet';
      }
    }
    const playing = this.engine.isPlaying;
    setButtonIcon(this.playBtn, playing ? 'pause' : 'play', 14);
    this.playBtn.classList.toggle('is-playing', this.store.transport.playing);
    this.modeBtn.textContent = this.store.transport.mode === 'pattern' ? 'PAT' : 'SONG';
    this.metroBtn.classList.toggle('is-on', this.store.project.metronome);
    this.keyboardBtn.classList.toggle('is-on', this.store.typingKeyboard);
    this.recBtn.classList.toggle('is-on', this.store.transport.recording);
    this.recBtn.title = this.store.transport.recording ? 'Recording - click to stop' : 'Record notes from typing keyboard / MIDI';
    this.audioRecBtn.classList.toggle('is-on', this.store.audioRecording);
    this.audioRecBtn.title = this.store.audioRecording
      ? 'Recording audio input - click the mic to stop and place the take'
      : 'Record audio input to a playlist clip';
    this.modeBtn.classList.toggle('is-song', this.store.transport.mode === 'song');

    const tempoText = `${this.store.project.bpm}`;
    const tempoValue = this.tempoEl.firstElementChild;
    if (tempoValue && tempoValue.textContent !== tempoText) tempoValue.textContent = tempoText;

    const position = playing ? this.engine.positionTicks() : this.store.transport.position;
    const posText = formatPosition(position);
    if (posText !== this.lastPos) {
      this.lastPos = posText;
      this.posEl.firstElementChild!.textContent = posText;
    }

    const audioState = this.engine.ctx?.state;
    const interrupted = this.engine.isPlaying && audioState !== undefined && audioState !== 'running';
    const rate = Math.round(this.engine.sampleRate);
    const unusualRate = ![44100, 48000, 88200, 96000, 192000].some((standard) => Math.abs(rate - standard) <= 1);
    let statusText: string;
    if (interrupted) {
      statusText = `audio ${audioState} - playback interrupted`;
    } else if (this.engine.error) {
      statusText = `audio error: ${this.engine.error}`;
    } else if (this.engine.ready && unusualRate) {
      statusText = `audio ${Math.round(rate / 1000)} kHz - sample-rate mismatch`;
    } else {
      statusText = this.engine.isPlaying
        ? `audio ${Math.round(this.engine.sampleRate / 1000)} kHz`
        : this.engine.ready
          ? 'audio ready'
          : 'audio off (click to enable)';
    }
    if (statusText !== this.lastStatusText) {
      this.lastStatusText = statusText;
      this.statusEl.textContent = statusText;
    }
    const statusError = Boolean(this.engine.error) || interrupted || (this.engine.ready && unusualRate);
    if (statusError !== this.lastStatusError) {
      this.lastStatusError = statusError;
      this.statusEl.classList.toggle('is-error', statusError);
    }

    this.drawMeter(now);

    this.fpsFrames += 1;
    if (this.fpsTime === 0) this.fpsTime = now;
    if (now - this.fpsTime > 500) {
      const fps = (this.fpsFrames * 1000) / (now - this.fpsTime);
      this.fpsEl.textContent = `${fps.toFixed(0)} fps`;
      this.fpsFrames = 0;
      this.fpsTime = now;
    }
  }

  private drawMeter(now: number): void {
    // 30 fps ceiling + skip unchanged levels: every canvas upload is a
    // compositor layer update (see Chrome trace layer-churn findings).
    if (now - this.lastMeterDraw < 33) return;
    this.lastMeterDraw = now;
    const analyserL = this.engine.masterAnalyserL ?? this.engine.masterAnalyser;
    const analyserR = this.engine.masterAnalyserR ?? this.engine.masterAnalyser;
    const ctx = this.meterCtx;
    const w = this.meterCanvas.width;
    const h = this.meterCanvas.height;
    let levelL = 0;
    let levelR = 0;
    if (analyserL) {
      const peakL = readPeak(analyserL, this.meterBufL);
      this.meterPeakL = Math.max(peakL, this.meterPeakL * 0.9);
      levelL = meterScale(this.meterPeakL);
    }
    if (analyserR) {
      const peakR = readPeak(analyserR, this.meterBufR);
      this.meterPeakR = Math.max(peakR, this.meterPeakR * 0.9);
      levelR = meterScale(this.meterPeakR);
    }
    if (
      Math.abs(levelL - this.meterLevelL) < 0.002 &&
      Math.abs(levelR - this.meterLevelR) < 0.002 &&
      this.meterLevelL >= 0
    ) {
      return;
    }
    this.meterLevelL = levelL;
    this.meterLevelR = levelR;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = C.bg0;
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = C.line;
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);
    if (!analyserL) return;
    if (!this.meterGradient) {
      const grad = ctx.createLinearGradient(0, 0, w, 0);
      grad.addColorStop(0, C.green);
      grad.addColorStop(0.72, C.green);
      grad.addColorStop(0.86, C.accent);
      grad.addColorStop(1, C.red);
      this.meterGradient = grad;
    }
    // Two horizontal bars: left channel on top, right channel below.
    const barH = Math.max(2, Math.floor((h - 6) / 2));
    const topY = 2;
    const bottomY = 2 + barH + 2;
    ctx.fillStyle = this.meterGradient;
    ctx.fillRect(2, topY, Math.max(0, (w - 4) * levelL), barH);
    ctx.fillRect(2, bottomY, Math.max(0, (w - 4) * levelR), barH);
    if (this.meterPeakL >= 0.999) {
      ctx.fillStyle = C.red;
      ctx.fillRect(w - 6, topY, 4, barH);
    }
    if (this.meterPeakR >= 0.999) {
      ctx.fillStyle = C.red;
      ctx.fillRect(w - 6, bottomY, 4, barH);
    }
  }
}
