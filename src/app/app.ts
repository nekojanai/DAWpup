import { createProject, loadProject as parseProject, BUILTIN_SAMPLES } from '../core/project';
import { Store } from '../core/store';
import { isTypingKey } from '../core/keyboard';
import type { Project } from '../core/types';
import { AudioEngine } from '../audio/engine';
import { createAutosaver, readAutosave, saveAutosave } from './persist';
import { InputManager } from './input';
import { WindowManager } from './windows';
import { installSplitters } from './splitters';
import * as A from './actions';
import type { GlobalWindowId } from './actions';
import { BrowserPanel } from '../ui/browser';
import { ChannelRackPanel } from '../ui/channelrack';
import { ChannelSettingsPanel } from '../ui/channelsettings';
import { HintBar } from '../ui/hintbar';
import { MixerPanel } from '../ui/mixer';
import { PianoRollPanel } from '../ui/pianoroll';
import { PatternRailPanel } from '../ui/patternrail';
import { Hud } from '../ui/hud';
import { HistoryPanel } from '../ui/historypanel';
import { SampleEditor } from '../ui/sampleeditor';
import { applyTheme } from '../ui/theme';
import { ProjectSync } from './sync';
import { openExportDialog } from '../ui/exportdialog';
import { openShortcutsDialog } from '../ui/shortcuts';
import { notesSoundingAt } from '../audio/sequencer';
import { PlaylistPanel } from '../ui/playlist';
import { Toolbar } from '../ui/toolbar';
import { el } from '../ui/dom';

export class DawpupApp {
  readonly store: Store;
  readonly engine: AudioEngine;
  readonly ctx: A.AppCtx;
  private readonly toolbar: Toolbar;
  private readonly rack: ChannelRackPanel;
  readonly playlist: PlaylistPanel;
  readonly pianoRoll: PianoRollPanel;
  readonly patternRail: PatternRailPanel;
  readonly historyPanel: HistoryPanel;
  private projectSync: ProjectSync | null = null;
  private popoutTarget: string | null = null;
  private pianoRollRaised = false;
  private pianoRollRaisedChannel: number | null = null;
  private readonly sampleEditors = new Map<string, SampleEditor>();
  readonly windows: WindowManager;
  private readonly channelSettings: ChannelSettingsPanel;
  private readonly input: InputManager;
  readonly mixer: MixerPanel;
  private readonly browser: BrowserPanel;
  private readonly hintbar: HintBar;
  private readonly hud: Hud;
  private readonly drawer: HTMLDivElement;
  private readonly workspace: HTMLDivElement;
  private readonly autosave: (project: Project) => void;
  private running = false;
  private soundingSignature = '';
  private lastSounding = 0;

  constructor(root: HTMLElement) {
    const initial = loadInitialProject();
    this.store = new Store(initial);
    applyTheme(this.store.settings.theme);
    this.engine = new AudioEngine();

    let toastFn: (message: string) => void = () => {};
    this.ctx = {
      store: this.store,
      engine: this.engine,
      toast: (message: string) => toastFn(message),
    };

    this.hintbar = new HintBar(this.ctx);
    toastFn = (message: string) => this.hintbar.setToast(message);

    this.toolbar = new Toolbar(this.ctx);
    this.hud = new Hud(this.ctx);
    this.toolbar.root.append(this.hud.root);
    this.rack = new ChannelRackPanel(this.ctx);
    this.playlist = new PlaylistPanel(this.ctx);
    this.pianoRoll = new PianoRollPanel(this.ctx);
    if (this.store.settings.pianoRollOpen) {
      this.store.openPianoRoll(this.store.settings.pianoRollChannelId ?? undefined);
    }
    this.patternRail = new PatternRailPanel(this.ctx);
    this.historyPanel = new HistoryPanel(this.ctx);
    this.mixer = new MixerPanel(this.ctx);
    this.browser = new BrowserPanel(this.ctx);
    this.channelSettings = new ChannelSettingsPanel(this.ctx);
    this.input = new InputManager(this.ctx);
    this.ctx.input = this.input;
    this.windows = new WindowManager();

    this.autosave = createAutosaver((project) => {
      saveAutosave(project);
      this.store.noteSaved();
    });
    this.engine.sync(this.store.project);

    const leftSlot = el('div', { className: 'dock-slot', attrs: { 'data-slot': 'left' } });
    const centerSlot = el('div', { className: 'dock-slot', attrs: { 'data-slot': 'center' } });
    const rightSlot = el('div', { className: 'dock-slot', attrs: { 'data-slot': 'right' } });
    leftSlot.append(this.browser.root);
    this.rack.mount(centerSlot);
    this.playlist.mount(centerSlot);
    rightSlot.append(this.mixer.root);

    const workspace = el('div', { className: 'workspace' });
    workspace.append(leftSlot, centerSlot, rightSlot);
    this.workspace = workspace;
    this.ctx.toggleBrowser = () => this.toggleBrowser();
    this.ctx.openHistory = () => this.openHistory();
    this.ctx.openSampleEditor = (sampleId) => this.openSampleEditor(sampleId);
    this.ctx.openDetachedMixer = () => this.openDetachedMixer();
    this.ctx.openDetachedPanel = (id) => this.openDetachedPanel(id);

    this.drawer = el('div', { className: 'drawer' });
    this.pianoRoll.mount(this.drawer);

    root.append(this.toolbar.root, workspace, this.drawer, this.hintbar.root, this.channelSettings.root);

    this.windows.attachSlots({ left: leftSlot, center: centerSlot, right: rightSlot });
    installSplitters({
      browser: leftSlot,
      mixer: rightSlot,
      drawer: this.drawer,
    });
    this.windows.register('rack', 'Channel Rack', this.rack.root, 'left');
    this.windows.register('playlist', 'Playlist', this.playlist.root, 'center');
    this.windows.register('pianoroll', 'Piano Roll', this.pianoRoll.root);
    this.windows.register('patterns', 'Patterns', this.patternRail.root, 'left');
    this.windows.register('history', 'History', this.historyPanel.root);
    if (!this.windows.isVisible('history')) {
      this.historyPanel.root.style.display = 'none';
      document.body.append(this.historyPanel.root);
    }
    this.ctx.openPatternRail = () => this.openPatternRail();
    this.ctx.closeHistory = () => this.windows.hidePanel('history');
    this.ctx.toggleWindow = (id) => this.toggleWindow(id);
    this.ctx.isWindowVisible = (id) => this.isWindowVisible(id);
    this.ctx.resetLayout = () => this.resetLayout();
    this.windows.register('mixer', 'Mixer', this.mixer.root, 'center');
    this.windows.register('browser', 'Browser', this.browser.root, 'left');
    this.windows.finalizeSlots();
    // Default layout: piano roll floats at the top-right of the workspace
    // (a saved layout wins once the user has moved it).
    const savedWindows = (() => {
      try {
        return JSON.parse(localStorage.getItem('dawpup.windows.v1') ?? '{}') as Record<string, unknown>;
      } catch {
        return {};
      }
    })();
    if (!savedWindows.pianoroll) {
      this.windows.floatAt('pianoroll', {
        x: Math.max(8, Math.round(window.innerWidth * 0.5)),
        y: 100,
        w: Math.max(320, Math.round(window.innerWidth * 0.46)),
        h: Math.min(370, Math.max(200, window.innerHeight - 160)),
      });
    }
    if (!this.windows.isVisible('history')) this.historyPanel.root.style.display = 'none';
    this.windows.onChange = () => this.updateDrawer();
    this.windows.onPopout = (id) => this.openDetachedPanel(id);
    requestAnimationFrame(() => this.windows.measure());
    window.addEventListener('resize', () => this.windows.measure());

    this.engine.onEnded = () => {
      this.store.setTransport({ playing: false, position: this.engine.positionTicks() });
    };

    this.store.on((topic) => {
      // Hover hints fire 'status' on every pointer move; none of the app-level
      // work (drawer sync, autosave, graph sync) cares about them.
      if (topic === 'status') return;
      // Selection/transport/pattern/playlist changes never alter the audio graph.
      if (topic !== 'selection' && topic !== 'transport' && topic !== 'pattern' && topic !== 'playlist') {
        this.engine.sync(this.store.project);
      }
      this.updateDrawer();
      this.autosave(this.store.project);
      const settings = this.store.settings;
      if (
        settings.pianoRollOpen !== this.store.pianoRollOpen ||
        settings.pianoRollChannelId !== this.store.pianoRollChannelId
      ) {
        this.store.updateSettings({
          pianoRollOpen: this.store.pianoRollOpen,
          pianoRollChannelId: this.store.pianoRollChannelId,
        });
      }
    });

    this.installKeys();
    this.installDropTarget();
    this.installPointerDefaults();
    document.addEventListener('pointerdown', () => {
      if (!this.engine.ready) void A.ensureAudio(this.ctx);
    });
    this.updateDrawer();
  }

  private updateDrawer(): void {
    const open = this.store.pianoRollOpen || this.popoutTarget === 'pianoroll';
    const floating = this.windows.isFloating('pianoroll');
    this.drawer.classList.toggle('is-open', open && !floating);
    this.pianoRoll.root.style.display = open ? '' : 'none';
    if (open && floating) {
      // Calling the piano roll up always raises it above the docked panels.
      const channel = this.store.pianoRollChannelId;
      if (!this.pianoRollRaised || channel !== this.pianoRollRaisedChannel) {
        this.windows.front('pianoroll');
        this.pianoRollRaised = true;
        this.pianoRollRaisedChannel = channel;
      }
    } else if (!open) {
      this.pianoRollRaised = false;
      this.pianoRollRaisedChannel = null;
    }
    if (open) this.pianoRoll.markDirty();
  }

  /** Show or hide the browser; below 980px it becomes a left overlay drawer. */
  toggleBrowser(): void {
    if (window.innerWidth <= 980) {
      this.workspace.classList.toggle('browser-open');
      return;
    }
    // Desktop: go through the window manager so the left slot frees its width.
    this.windows.togglePanel('browser');
  }

  /** View menu: toggle a global window. */
  toggleWindow(id: GlobalWindowId): void {
    switch (id) {
      case 'browser':
        this.toggleBrowser();
        return;
      case 'pianoroll':
        if (this.store.pianoRollOpen) this.store.closePianoRoll();
        else this.store.openPianoRoll();
        return;
      case 'patterns':
        if (this.windows.isVisible('patterns')) this.windows.hidePanel('patterns');
        else this.openPatternRail();
        return;
      case 'history':
        if (this.windows.isVisible('history')) this.windows.hidePanel('history');
        else this.openHistory();
        return;
      default:
        this.windows.togglePanel(id);
    }
  }

  /** View menu checkmark state. */
  isWindowVisible(id: GlobalWindowId): boolean {
    if (id === 'browser' && window.innerWidth <= 980) return this.workspace.classList.contains('browser-open');
    if (id === 'pianoroll') return this.store.pianoRollOpen;
    return this.windows.isVisible(id);
  }

  /** View > Reset layout: dock panels to their defaults, close floating extras. */
  resetLayout(): void {
    this.store.closePianoRoll();
    this.windows.resetLayout();
    this.windows.hidePanel('history');
    this.ctx.toast('Layout reset');
  }

  openSampleEditor(sampleId: string): void {
    const existing = this.sampleEditors.get(sampleId);
    if (existing) {
      existing.root.style.zIndex = String(1200 + this.sampleEditors.size);
      existing.root.focus();
      return;
    }
    void A.ensureAudio(this.ctx).then(() => {
      if (!this.engine.bank.get(sampleId)) {
        this.ctx.toast('Sample is not loaded yet');
        return;
      }
      try {
        const editor = new SampleEditor(this.ctx, sampleId, () => this.sampleEditors.delete(sampleId));
        this.sampleEditors.set(sampleId, editor);
      } catch (error) {
        this.ctx.toast(`Sample editor failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  openDetachedMixer(): void {
    this.openDetachedPanel('mixer');
  }

  /** Open any panel in its own synced browser window. */
  openDetachedPanel(id: string): void {
    const url = new URL(window.location.href);
    url.searchParams.set('popout', id);
    url.searchParams.set('sync', '1');
    const sizes: Record<string, [number, number]> = {
      mixer: [960, 640],
      rack: [900, 520],
      playlist: [1100, 560],
      pianoroll: [1100, 520],
      browser: [420, 720],
      patterns: [360, 640],
      history: [360, 640],
    };
    const [w, h] = sizes[id] ?? [900, 600];
    const popup = window.open(url.toString(), `dawpup-${id}`, `popup,width=${w},height=${h}`);
    if (!popup) {
      this.ctx.toast('Popup blocked - allow popups for this site');
      return;
    }
    if (!this.projectSync) this.projectSync = new ProjectSync(this.store, this.engine);
    window.setTimeout(() => this.projectSync?.handshake(), 350);
  }

  private installPopout(): void {
    const params = new URLSearchParams(window.location.search);
    const popout = params.get('popout');
    if (popout) {
      this.popoutTarget = popout;
      document.body.classList.add('popout', `popout-${popout}`);
      const roots: Record<string, HTMLElement | undefined> = {
        rack: this.rack.root,
        playlist: this.playlist.root,
        mixer: this.mixer.root,
        browser: this.browser.root,
        patterns: this.patternRail.root,
        history: this.historyPanel.root,
        pianoroll: this.pianoRoll.root,
      };
      const target = Object.hasOwn(roots, popout) ? roots[popout] : undefined;
      if (target) {
        // The detached panel fills the window and only resizes with it.
        document.body.append(target);
        target.classList.add('popout-target');
        target.style.display = '';
        for (const control of target.querySelectorAll('.win-toggle, .win-resize')) control.remove();
      }
    }
    if (params.get('sync') === '1') {
      this.projectSync = new ProjectSync(this.store, this.engine);
      window.addEventListener('beforeunload', () => this.projectSync?.dispose());
    }
  }

  openHistory(): void {
    this.historyPanel.root.style.display = '';
    const width = Math.min(320, window.innerWidth - 24);
    this.windows.floatAt('history', {
      x: Math.max(8, window.innerWidth - width - 16),
      y: 120,
      w: width,
      h: Math.min(360, window.innerHeight - 180),
    });
    this.historyPanel.render();
  }

  /** Show (or bring forward) the floating pattern rail. */
  openPatternRail(): void {
    this.patternRail.root.style.display = '';
    if (this.windows.slotOf('patterns') === null) {
      const lastSlot = this.windows.lastSlotOf('patterns');
      if (lastSlot) {
        // It was attached to a slot before being closed - put it back there.
        this.windows.attach('patterns', lastSlot);
      } else {
        const width = Math.min(300, window.innerWidth - 24);
        const height = Math.min(380, window.innerHeight - 120);
        this.windows.floatAt('patterns', {
          x: Math.max(8, Math.min(window.innerWidth - width - 8, 360)),
          y: 110,
          w: width,
          h: height,
        });
      }
    }
    this.windows.front('patterns');
    this.patternRail.focusRail();
    this.patternRail.markDirty();
  }

  /** Right-click belongs to DAWpup's control grammar, never to the browser. */
  private installPointerDefaults(): void {
    document.addEventListener('contextmenu', (event) => {
      event.preventDefault();
    });
    document.addEventListener(
      'wheel',
      (event) => {
        const target = event.target as HTMLElement | null;
        const input = target?.closest('input');
        if (!(input instanceof HTMLInputElement)) return;
        const raw = input.value.trim();
        if (input.type !== 'number' && !/^-?\d+(\.\d+)?$/.test(raw)) return;
        const value = Number.parseFloat(raw);
        if (!Number.isFinite(value)) return;
        event.preventDefault();
        const step = Number.parseFloat(input.step) || 1;
        const next = value + (event.deltaY < 0 ? step : -step);
        input.value = String(Number(next.toFixed(6)));
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      },
      { passive: false },
    );
    document.addEventListener('mousedown', (event) => {
      if (event.button === 1) event.preventDefault();
    });
    document.addEventListener('auxclick', (event) => {
      if (event.button === 1) event.preventDefault();
    });
    document.addEventListener('dragstart', (event) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('[draggable="true"]')) event.preventDefault();
    });
  }

  private installDropTarget(): void {
    window.addEventListener('dragover', (event) => event.preventDefault());
    window.addEventListener('drop', (event) => {
      event.preventDefault();
      const sampleId = event.dataTransfer?.getData('application/x-dawpup-sample');
      if (sampleId) {
        if (event.target instanceof Element && event.target.closest('.playlist-panel')) {
          if (this.playlist.dropSample(sampleId, event.clientX, event.clientY)) return;
        }
        const builtin = BUILTIN_SAMPLES.find((s) => s.id === sampleId);
        A.addChannel(this.ctx, { name: builtin?.label ?? sampleId, kind: 'sampler', sampleId });
        return;
      }
      const file = event.dataTransfer?.files?.[0];
      if (file) {
        if (file.type.startsWith('audio/') || /\.(wav|mp3|ogg|flac)$/i.test(file.name)) {
          void A.importSample(this.ctx, file);
        } else if (file.name.endsWith('.json')) {
          void A.openProjectFile(this.ctx, file);
        }
      }
    });
  }

  private installKeys(): void {
    document.addEventListener('keydown', (event) => {
      const target = event.target as HTMLElement | null;
      if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (document.querySelector('.dialog-backdrop')) return;
      const key = event.key.toLowerCase();

      // Typing-keyboard notes win over editor shortcuts while it is armed.
      if (this.store.typingKeyboard && !event.ctrlKey && !event.metaKey && !event.altKey && isTypingKey(event.key)) {
        return;
      }

      if (event.code === 'Space') {
        event.preventDefault();
        if (event.ctrlKey || event.metaKey) void A.pauseResume(this.ctx);
        else if (this.store.settings.spacebarMode === 'stop' && this.engine.isPlaying) A.stopAndRewind(this.ctx);
        else void A.togglePlay(this.ctx);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'z') {
        event.preventDefault();
        if (event.shiftKey) A.redo(this.ctx);
        else A.undo(this.ctx);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'y') {
        event.preventDefault();
        A.redo(this.ctx);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 's') {
        event.preventDefault();
        A.saveProject(this.ctx);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'n') {
        event.preventDefault();
        A.addPattern(this.ctx);
        this.patternRail.markDirty();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'r') {
        event.preventDefault();
        openExportDialog(this.ctx);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'f') {
        event.preventDefault();
        this.rack.openFilter();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'a' && this.store.pianoRollOpen) {
        event.preventDefault();
        this.pianoRoll.handleKey(event);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'm') {
        event.preventDefault();
        A.toggleMetronome(this.ctx);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 't') {
        event.preventDefault();
        this.input.toggleTyping();
        return;
      }
      if (!event.ctrlKey && !event.metaKey && key === 'l') {
        void A.setMode(this.ctx, this.store.transport.mode === 'pattern' ? 'song' : 'pattern');
        return;
      }
      if (event.key === 'F7') {
        event.preventDefault();
        this.store.openPianoRoll();
        return;
      }
      if (event.key === 'F9') {
        event.preventDefault();
        this.toggleWindow('patterns');
        return;
      }
      if (event.altKey && key === 's') {
        event.preventDefault();
        A.toggleSelectedChannelSolo(this.ctx);
        return;
      }
      if (event.altKey && key === 'b') {
        event.preventDefault();
        A.toggleMasterFxBypass(this.ctx);
        return;
      }
      if (event.key === '?' || event.key === 'F1') {
        event.preventDefault();
        openShortcutsDialog(this.store.settings.spacebarMode);
        return;
      }
      if (event.altKey && event.key === 'F8') {
        event.preventDefault();
        this.toggleBrowser();
        return;
      }
      if (event.key === 'Escape') {
        if (this.workspace.classList.contains('browser-open')) {
          event.preventDefault();
          this.workspace.classList.remove('browser-open');
          return;
        }
        if (this.store.pianoRollOpen) {
          event.preventDefault();
          this.store.closePianoRoll();
          return;
        }
        if (this.store.selectedClipIds.size > 0) {
          event.preventDefault();
          this.playlist.handleKey(event);
          return;
        }
      }
      if (this.store.pianoRollOpen && this.pianoRoll.handleKey(event)) {
        event.preventDefault();
        return;
      }
      if (this.playlist.handleKey(event)) {
        event.preventDefault();
        return;
      }
      if (this.rack.handleKey(event)) {
        event.preventDefault();
        return;
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && this.store.selectedNoteIds.size > 0 && !this.store.pianoRollOpen) {
        // Notes are only editable with the roll open; opening it makes Delete meaningful.
        this.store.openPianoRoll();
      }
    });
  }

  /** Publish the notes that are sounding right now for the HUD and piano roll. */
  private updateSounding(now: number): void {
    void now;
    const store = this.store;
    const playing = this.engine.isPlaying || store.transport.playing;
    const held = this.input.heldNoteKeys;
    if (!playing && held.length === 0) {
      if (this.soundingSignature === '') return;
      this.soundingSignature = '';
      store.soundingKeys = new Set();
      store.soundingByChannel = new Map();
      this.pianoRoll.markOverlay();
      return;
    }
    const tick = this.engine.isPlaying ? this.engine.positionTicks() : store.transport.position;
    const events = playing ? notesSoundingAt(store.project, store.transport.mode, tick) : [];
    const byChannel = new Map<number, Set<number>>();
    const keys = new Set<number>();
    const add = (channelId: number, key: number): void => {
      keys.add(key);
      let set = byChannel.get(channelId);
      if (!set) {
        set = new Set();
        byChannel.set(channelId, set);
      }
      set.add(key);
    };
    for (const event of events) add(event.channelId, event.key);
    if (held.length > 0) {
      const channelId = store.pianoRollChannelId ?? store.selectedChannelId;
      for (const key of held) {
        if (channelId === null) keys.add(key);
        else add(channelId, key);
      }
    }
    const signature = [...byChannel.entries()]
      .map(([id, set]) => `${id}:${[...set].sort((a, b) => a - b).join(',')}`)
      .sort()
      .join('|');
    if (signature === this.soundingSignature) return;
    this.soundingSignature = signature;
    store.soundingKeys = keys;
    store.soundingByChannel = byChannel;
    this.pianoRoll.markOverlay();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const safe = (label: string, fn: () => void): void => {
      try {
        fn();
      } catch (error) {
        console.error(`DAWpup_RENDER_ERROR ${label}`, error);
      }
    };
    const loop = (now: number): void => {
      // A hidden tab still schedules audio from its timer; skip all canvas/DOM
      // work so background playbacks do not burn CPU.
      if (document.hidden) {
        requestAnimationFrame(loop);
        return;
      }
      safe('toolbar', () => this.toolbar.frame());
      if (now - this.lastSounding > 40) {
        this.lastSounding = now;
        safe('sounding', () => this.updateSounding(now));
      }
      safe('hud', () => this.hud.frame(now));
      safe('rack', () => this.rack.frame());
      safe('playlist', () => this.playlist.frame());
      if (this.store.pianoRollOpen) safe('pianoroll', () => this.pianoRoll.frame());
      if (this.patternRail.root.style.display !== 'none') safe('patterns', () => this.patternRail.frame());
      if (this.historyPanel.root.style.display !== 'none') safe('history', () => this.historyPanel.frame());
      safe('mixer', () => this.mixer.frame(now));
      safe('channelSettings', () => this.channelSettings.frame(now));
      safe('sidechain', () => this.engine.graph?.updateSidechains());
      safe('hintbar', () => this.hintbar.frame(now));
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    this.installPopout();
  }
}

function loadInitialProject(): Project {
  const raw = readAutosave();
  if (raw) {
    try {
      return parseProject(raw);
    } catch {
      // Corrupt or older autosave: fall back to the demo project.
    }
  }
  return createProject();
}
