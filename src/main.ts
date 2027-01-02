import './styles/app.css';
import { DawpupApp } from './app/app';
import { openFxWindow, openFxWindowCount } from './ui/fxwindow';
import { menuSelfTest } from './ui/menu';
import { openExportDialog } from './ui/exportdialog';
import { createProject, BUILTIN_SAMPLES, loadProject as parseProject } from './core/project';
import { preloadSamplePack } from './audio/samplePack';
import { TICKS_PER_BAR } from './core/constants';
import { SAMPLE_KITS } from './core/sampleKits';
import { SYNTH_PRESETS } from './core/synthPresets';
import { exportSong, exportStems, type ExportFormat } from './audio/export/encode';
import { encodeMidi } from './core/midi';
import { serializeProject } from './core/project';
import { addChannel, freezeMixerTrack, replaceChannelKind } from './app/actions';
import { openAboutDialog } from './ui/about';
import { buildProfile, applyProfileData } from './app/profile';
import { applyTheme, C } from './ui/theme';
import { DEFAULT_VOICE_PARAMS, Voice } from './audio/dsp/voice';
import { AudioInputRecorder } from './audio/recorder';
import { trimRecording } from './core/recording';
import { remuxWebmOpusToOgg } from './audio/export/webm';
import { offlineStatus, registerServiceWorker } from './app/offline';

declare global {
  interface Window {
    __dawpup?: {
      app: DawpupApp;
      store: DawpupApp['store'];
      engine: DawpupApp['engine'];
      version: string;
      renderRms: () => Promise<{ peak: number; rms: number; seconds: number; sampleRate: number }>;
      exportJson: () => string;
      audit: () => Record<string, unknown>;
    };
  }
}

window.addEventListener('error', (event) => {
  console.error(`DAWpup_ERROR ${event.message} @ ${event.filename}:${event.lineno}:${event.colno}`);
});
window.addEventListener('unhandledrejection', (event) => {
  console.error(`DAWpup_REJECTION ${String(event.reason)}`);
});

const root = document.getElementById('app');
if (!root) throw new Error('Missing #app element');

const app = new DawpupApp(root);
app.start();
registerServiceWorker();
void preloadSamplePack();
// Popout windows are detached panels, not a fresh app start: no About, no clicker.
if (!new URLSearchParams(window.location.search).has('popout')) {
  // Open the About modal on every start; its startup clicker waits one second
  // after the first gesture so audio has woken up before the sound begins.
  openAboutDialog(app.engine, true);
}

// Deep-link a theme for screenshots/QA: ?theme=light|dark|midnight
{
  const requested = new URLSearchParams(window.location.search).get('theme');
  if (requested === 'light' || requested === 'dark' || requested === 'midnight') {
    applyTheme(requested);
    app.store.replaceSettings({ ...app.store.settings, theme: requested });
  }
}

// Self-test hooks and window.__dawpup are development-only: they can replace
// the autosaved project, so they must never ship in the production bundle.
if (import.meta.env.DEV) {
async function renderOfflineStats(): Promise<{ peak: number; rms: number; seconds: number; sampleRate: number }> {
  const buffer = await app.engine.renderOffline(app.store.project);
  const left = buffer.getChannelData(0);
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < left.length; i += 1) {
    const value = left[i]!;
    peak = Math.max(peak, Math.abs(value));
    sum += value * value;
  }
  return {
    peak,
    rms: Math.sqrt(sum / Math.max(1, left.length)),
    seconds: buffer.duration,
    sampleRate: buffer.sampleRate,
  };
}

/** Render/layout facts used by the smoke test: proves panels have real size and ink. */
function auditLayout(): Record<string, unknown> {
  const box = (selector: string): { w: number; h: number } | null => {
    const node = document.querySelector(selector) as HTMLElement | null;
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { w: Math.round(rect.width), h: Math.round(rect.height) };
  };
  const ink = (selector: string): { w: number; h: number; colors: number } | null => {
    const canvas = document.querySelector(selector) as HTMLCanvasElement | null;
    if (!canvas) return null;
    const context = canvas.getContext('2d');
    if (!context) return null;
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const counts = new Map<string, number>();
    let samples = 0;
    for (let i = 0; i < data.length; i += 4 * 37) {
      const key = `${data[i]},${data[i + 1]},${data[i + 2]}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      samples += 1;
    }
    return { w: canvas.width, h: canvas.height, colors: Math.min(counts.size, samples) };
  };
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    document: {
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      scrollH: document.documentElement.scrollHeight,
      clientH: document.documentElement.clientHeight,
    },
    noteCount: Object.values(app.store.pattern.lanes).reduce(
      (sum, lane) => sum + lane.notes.length,
      0,
    ),
    selectedChannel: app.store.selectedChannel?.name ?? null,
    selectedPatternId: app.store.project.selectedPatternId,
    selectedPattern: app.store.pattern.name,
    bpm: app.store.project.bpm,
    swing: app.store.project.swing,
    masterVolume: app.store.project.masterVolume,
    fxAddRect: box('.fx-add .btn'),
    mutedNotes: Object.values(app.store.pattern.lanes).reduce(
      (sum, lane) => sum + lane.notes.filter((note) => note.mute).length,
      0,
    ),
    activityEvents: app.engine.activityCount,
    selectedNotes: app.store.selectedNoteIds.size,
    pianoRollOpen: app.store.pianoRollOpen,
    pianoRollCanvas: ink('.pianoroll-panel .panel-canvas'),
    clips: app.store.project.clips.length,
    patternCount: app.store.project.patterns.length,
    trackModes: app.store.project.playlist.map((t) => t.mode),
    automationClips: app.store.project.automationClips.length,
    audioClips: app.store.project.audioClips.length,
    sendCount: app.store.project.mixerTracks.reduce((total, track) => total + track.sends.length, 0),
    selectedAutomation: app.store.selectedAutomationIds.size,
    pianoRollDebug: app.pianoRoll.debug(),
    playlistDebug: app.playlist.debug(),
    floatingWindows: app.windows.countFloating(),
    slots: app.windows.slotSummary(),
    fxWindows: openFxWindowCount(),
    insertGains: app.store.project.mixerTracks[app.store.selectedMixerTrack]?.fx.map((fx) => ({ type: fx.type, gain: Math.round(fx.gain * 100) / 100, enabled: fx.enabled })) ?? [],
    insertOrder: app.store.project.mixerTracks[app.store.selectedMixerTrack]?.fx.map((fx) => fx.type).join(',') ?? '',
    floatingRackRect: box('.rack-panel.is-floating'),
    layoutStore: (() => {
      try {
        return localStorage.getItem('dawpup.windows.v1');
      } catch {
        return null;
      }
    })(),
    channelSettings: box('.channel-settings.is-open .cs-window'),
    channelSettingsKnobs: document.querySelectorAll('.channel-settings.is-open .knob').length,
    patternRail: box('.pattern-rail-panel.is-floating'),
    patternRailInk: ink('.pattern-rail-panel .panel-canvas'),
    csSpectrogram: ink('.cs-spectro'),
    wave: app.store.selectedChannel?.synth.wave ?? null,
    cutoff: Math.round(app.store.selectedChannel?.synth.cutoff ?? 0),
    fxSlots: document.querySelectorAll('.fx-slot').length,
    fxTitle: document.querySelector('.fx-title')?.textContent ?? null,
    undoDepth: app.store.history.depth,
    metronome: app.store.project.metronome,
    recording: app.store.transport.recording,
    typingKeyboard: app.store.typingKeyboard,
    midiEnabled: app.store.midiEnabled,
    transport: {
      playing: app.engine.isPlaying,
      position: document.querySelector('.pos-lcd .lcd-value')?.textContent ?? null,
      mode: app.store.transport.mode,
    },
    toolbar: box('.toolbar'),
    rackPanel: box('.rack-panel'),
    rackCanvas: ink('.rack-panel .panel-canvas'),
    playlistPanel: box('.playlist-panel'),
    playlistCanvas: ink('.playlist-panel .panel-canvas'),
    mixerPanel: box('.mixer-panel'),
    mixerFx: app.mixer.debug(),
    routeButtons: document.querySelectorAll('.strip-route').length,
    stripMenuButtons: document.querySelectorAll('.strip-menu-btn').length,
    browserPanel: box('.browser-panel'),
    drawer: box('.drawer'),
    hudChord: document.querySelector('.hud-chord')?.textContent ?? null,
    hudSys: document.querySelector('.hud-sys')?.textContent ?? null,
    hudScopeInk: ink('.hud-scope'),
    hudSpecInk: ink('.hud-spec'),
    overlayInk: ink('.rack-panel .panel-overlay'),
    channels: app.store.project.channels.length,
    patterns: app.store.project.patterns.length,
  };
}

async function runSelfTest(): Promise<void> {
  const results: Record<string, unknown> = {};
  try {
    await app.engine.init(app.store.project);
    results.sampleRate = app.engine.sampleRate;
    results.audioState = app.engine.ctx?.state ?? 'none';
  } catch (error) {
    results.initError = String(error);
  }
  try {
    results.offline = await renderOfflineStats();
  } catch (error) {
    results.renderError = String(error);
  }
  try {
    await app.engine.play(app.store.project, 'pattern', 0);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    results.position = Math.round(app.engine.positionTicks());
    results.playing = app.engine.isPlaying;
    app.engine.stop();
    results.stopped = !app.engine.isPlaying;
  } catch (error) {
    results.playError = String(error);
  }
  results.audit = auditLayout();
  console.log(`DAWpup_SELFTEST ${JSON.stringify(results)}`);
}

window.__dawpup = {
  app,
  store: app.store,
  engine: app.engine,
  version: '0.1.0',
  exportJson: () => serializeProject(app.store.project),
  audit: auditLayout,
  renderRms: renderOfflineStats,
};

const params = new URLSearchParams(window.location.search);
if (params.has('rail')) {
  setTimeout(() => {
    app.openPatternRail();
    setTimeout(() => {
      const element = document.querySelector('.pattern-rail-panel') as HTMLElement | null;
      const rect = element?.getBoundingClientRect();
      const canvas = document.querySelector('.pattern-rail-panel .panel-canvas') as HTMLCanvasElement | null;
      const overlay = document.querySelector('.pattern-rail-panel .panel-overlay') as HTMLCanvasElement | null;
      const context = canvas?.getContext('2d');
      let colours = 0;
      if (canvas && context) {
        const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
        const seen = new Set<string>();
        for (let i = 0; i < data.length; i += 4 * 31) seen.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
        colours = seen.size;
      }
      const patterns = app.store.project.patterns;
      const before = app.store.project.selectedPatternId;
      if (overlay) {
        const box = overlay.getBoundingClientRect();
        overlay.dispatchEvent(
          new WheelEvent('wheel', { deltaY: 1, bubbles: true, cancelable: true, clientX: box.left + 30, clientY: box.top + 12 }),
        );
      }
      const afterWheel = app.store.project.selectedPatternId;
      if (overlay && patterns.length > 0) {
        const box = overlay.getBoundingClientRect();
        overlay.dispatchEvent(
          new PointerEvent('pointerdown', {
            button: 0,
            buttons: 1,
            bubbles: true,
            cancelable: true,
            clientX: box.left + 20,
            clientY: box.top + 4 + 15,
            pointerId: 3,
          }),
        );
      }
      const afterClick = app.store.project.selectedPatternId;
      console.log(
        `DAWpup_RAIL ${JSON.stringify({
          floating: element?.classList.contains('is-floating') ?? false,
          w: Math.round(rect?.width ?? 0),
          h: Math.round(rect?.height ?? 0),
          body: (() => {
            const body = element?.querySelector('.panel-body');
            const r = body?.getBoundingClientRect();
            return r ? `${Math.round(r.width)}x${Math.round(r.height)}` : null;
          })(),
          canvas: canvas ? `${canvas.width}x${canvas.height}` : null,
          colours,
          patterns: patterns.length,
          advancedOnWheel: afterWheel !== before ? 1 : 0,
          selectedOnClick: afterClick === patterns[0]?.id ? 1 : 0,
        })}`,
      );
    }, 250);
  }, 300);
}
if (params.has('audit')) {
  setTimeout(() => console.log(`DAWpup_AUDIT ${JSON.stringify(auditLayout())}`), 1200);
  window.setInterval(() => console.log(`DAWpup_AUDIT ${JSON.stringify(auditLayout())}`), 2500);
}
if (params.get('selftest') === 'erase') {
  const channel = app.store.selectedChannel;
  if (channel) {
    app.store.openPianoRoll(channel.id);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const result = app.pianoRoll.eraseSelfTest();
        console.log(`DAWpup_ERASE_SELFTEST ${JSON.stringify(result)}`);
      }),
    );
  }
}
if (params.get('selftest') === 'drag') {
  const channel = app.store.selectedChannel;
  if (channel) {
    app.store.openPianoRoll(channel.id);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const result = app.pianoRoll.dragSelfTest();
        console.log(`DAWpup_DRAG_SELFTEST ${JSON.stringify(result)}`);
      }),
    );
  }
}
if (params.get('selftest') === 'menu') {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const result = menuSelfTest();
      console.log(`DAWpup_MENU_SELFTEST ${JSON.stringify(result)}`);
    }),
  );
}
if (params.get('selftest') === 'typing') {
  const channel = app.store.selectedChannel;
  if (channel) {
    app.store.openPianoRoll(channel.id);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        app.pianoRoll.setToolForTest('draw');
        app.store.typingKeyboard = true;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true }));
        const armedTool = app.pianoRoll.debug().tool;
        document.dispatchEvent(new KeyboardEvent('keyup', { key: 'd', bubbles: true, cancelable: true }));
        app.store.typingKeyboard = false;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true }));
        const idleTool = app.pianoRoll.debug().tool;
        app.pianoRoll.setToolForTest('draw');
        console.log(`DAWpup_TYPING_SELFTEST ${JSON.stringify({ armedTool, idleTool, ok: armedTool === 'draw' && idleTool === 'delete' ? 1 : 0 })}`);
      }),
    );
  }
}
if (params.get('selftest') === 'wave') {
  const channel = app.store.project.channels.find((c) => c.kind === 'sampler') ?? app.store.project.channels[0];
  setTimeout(() => {
    if (!channel) return;
    app.store.openChannelSettings(channel.id);
    setTimeout(() => {
      const canvas = document.querySelector('.cs-spectro') as HTMLCanvasElement | null;
      const env = document.querySelector('.cs-env') as HTMLCanvasElement | null;
      const colours = (node: HTMLCanvasElement | null): number => {
        const context = node?.getContext('2d');
        if (!node || !context) return 0;
        const data = context.getImageData(0, 0, node.width, node.height).data;
        const seen = new Set<string>();
        for (let i = 0; i < data.length; i += 4 * 17) seen.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
        return seen.size;
      };
      console.log(
        `DAWpup_WAVE ${JSON.stringify({
          sampleView: app.store.sampleView,
          preview: canvas ? `${canvas.width}x${canvas.height}` : null,
          previewColours: colours(canvas),
          envelope: env ? `${env.width}x${env.height}` : null,
          envelopeColours: colours(env),
          kind: channel.kind,
        })}`,
      );
    }, 400);
  }, 300);
}
if (params.get('load')) {
  void fetch(params.get('load')!)
    .then((response) => response.text())
    .then((text) => {
      app.store.loadProject(parseProject(text));
      app.engine.sync(app.store.project);
    })
    .catch((error) => console.log(`DAWpup_LOAD_ERROR ${String(error)}`));
}
if (params.get('selftest') === 'frameperf') {
  const anyApp = app as unknown as Record<string, { frame?: (...args: unknown[]) => void }>;
  const perf: Record<string, { total: number; calls: number; max: number }> = {};
  const record = (label: string, obj: { frame?: (...args: unknown[]) => void } | undefined): void => {
    if (!obj || typeof obj.frame !== 'function') return;
    const original = obj.frame.bind(obj);
    const acc = (perf[label] = { total: 0, calls: 0, max: 0 });
    obj.frame = (...args: unknown[]): void => {
      const t = performance.now();
      original(...args);
      const dt = performance.now() - t;
      acc.total += dt;
      acc.calls += 1;
      if (dt > acc.max) acc.max = dt;
    };
  };
  for (const label of ['toolbar', 'hud', 'rack', 'playlist', 'pianoRoll', 'patternRail', 'historyPanel', 'mixer', 'channelSettings', 'hintbar']) {
    record(label, anyApp[label]);
  }
  if (params.get('hints')) {
    let n = 0;
    window.setInterval(() => {
      app.store.setHint(`perf hint ${n += 1}`);
    }, 50);
  }
  if (params.get('dirty')) {
    window.setInterval(() => {
      (app as unknown as { playlist: { markDirty: () => void } }).playlist.markDirty();
    }, 50);
  }
  if (params.get('syncperf')) {
    window.setTimeout(() => {
      const t = performance.now();
      for (let i = 0; i < 50; i += 1) app.engine.sync(app.store.project);
      console.log(`DAWpup_SYNCPERF ${JSON.stringify({ avgMs: Number(((performance.now() - t) / 50).toFixed(2)) })}`);
    }, 1500);
  }
  setTimeout(() => {
    const summary: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(perf)) {
      summary[k] = {
        avgMs: Number((v.total / Math.max(1, v.calls)).toFixed(2)),
        maxMs: Number(v.max.toFixed(2)),
        calls: v.calls,
      };
    }
    console.log(
      `DAWpup_FRAMEPERF ${JSON.stringify({
        summary,
        hudSys: document.querySelector('.hud-sys')?.textContent ?? null,
        hudLoad: document.querySelector('.hud-load')?.textContent ?? null,
      })}`,
    );
  }, 3000);
}
if (params.get('selftest') === 'playperf') {
  window.addEventListener(
    'pointerdown',
    () => {
      void (async () => {
        try {
          const url = params.get('load');
          if (url) {
            const text = await (await fetch(url)).text();
            app.store.loadProject(parseProject(text));
            app.engine.sync(app.store.project);
          }
          await app.engine.init(app.store.project);
          app.store.setTransport({ mode: 'song', position: 0 });
          await app.engine.play(app.store.project, 'song', 0);
          app.store.setTransport({ playing: true, position: 0 });
          const startWall = performance.now();
          const startCtx = app.engine.ctx?.currentTime ?? 0;
          let frames = 0;
          const count = (): void => {
            frames += 1;
            requestAnimationFrame(count);
          };
          requestAnimationFrame(count);
          setTimeout(() => {
            const wall = (performance.now() - startWall) / 1000;
            const ctxElapsed = (app.engine.ctx?.currentTime ?? 0) - startCtx;
            console.log(
              `DAWpup_PLAYPERF ${JSON.stringify({
                wall: Number(wall.toFixed(2)),
                ctxElapsed: Number(ctxElapsed.toFixed(2)),
                ratio: Number((ctxElapsed / Math.max(0.001, wall)).toFixed(2)),
                fps: Number((frames / Math.max(0.001, wall)).toFixed(1)),
                position: Math.round(app.engine.positionTicks()),
                error: app.engine.error,
                hudSys: document.querySelector('.hud-sys')?.textContent ?? null,
                hudLoad: document.querySelector('.hud-load')?.textContent ?? null,
              })}`,
            );
          }, 5000);
        } catch (error) {
          console.log(`DAWpup_PLAYPERF_ERROR ${String(error)}`);
        }
      })();
    },
    { once: true },
  );
}
if (params.get('selftest') === 'scrollbars') {
  window.addEventListener(
    'pointerdown',
    () => {
      void (async () => {
        const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));
        app.store.openPianoRoll();
        await nextFrame();
        await nextFrame();
        const prCanvas = app.pianoRoll.root.querySelector('.panel-overlay') as HTMLCanvasElement | null;
        const prRect = prCanvas?.getBoundingClientRect();
        const prBefore = Number(app.pianoRoll.debug().scrollX ?? 0);
        let prAfter = prBefore;
        if (prCanvas && prRect) {
          const y = prRect.top + prRect.height - 68 - 7;
          const x = prRect.left + prRect.width - 30;
          const fire = (type: string, px: number): void => {
            prCanvas.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX: px, clientY: y }));
          };
          fire('pointerdown', x);
          fire('pointermove', x - 120);
          fire('pointerup', x - 120);
          prAfter = Number(app.pianoRoll.debug().scrollX ?? 0);
        }
        const plCanvas = app.playlist.root.querySelector('.panel-overlay') as HTMLCanvasElement | null;
        const plRect = plCanvas?.getBoundingClientRect();
        const plBefore = Number(app.playlist.debug().scrollX ?? 0);
        let plAfter = plBefore;
        if (plCanvas && plRect) {
          const y = plRect.top + plRect.height - 7;
          const x = plRect.left + plRect.width - 30;
          const fire = (type: string, px: number): void => {
            plCanvas.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 2, button: 0, clientX: px, clientY: y }));
          };
          fire('pointerdown', x);
          fire('pointermove', x - 10);
          fire('pointerup', x - 10);
          plAfter = Number(app.playlist.debug().scrollX ?? 0);
        }
        console.log(
          `DAWpup_SCROLLBARS ${JSON.stringify({
            prBefore,
            prAfter,
            plBefore,
            plAfter,
            prSize: prRect ? `${Math.round(prRect.width)}x${Math.round(prRect.height)}` : null,
            plSize: plRect ? `${Math.round(plRect.width)}x${Math.round(plRect.height)}` : null,
          })}`,
        );
      })();
    },
    { once: true },
  );
}
if (params.get('selftest') === 'samples') {
  window.addEventListener(
    'pointerdown',
    () => {
      void (async () => {
        await app.engine.init(app.store.project);
        const bank = app.engine.bank;
        const ids = [
          'kick909',
          'snare909',
          'kick707',
          'kick808',
          'snare808',
          'kick606',
          'kickLinn',
          'kickCR78',
          'amenBreak',
          'thinkBreak',
        ];
        const real: Record<string, unknown> = {};
        for (const id of ids) {
          const buffer = bank.get(id);
          real[id] = { real: bank.isBundledReal(id), duration: buffer ? Number(buffer.duration.toFixed(3)) : null };
        }
        const statusEl = document.querySelector('.tb-status') as HTMLElement | null;
        console.log(
          `DAWpup_SAMPLES ${JSON.stringify({
            real,
            statusHidden: statusEl?.hidden ?? null,
            statusText: statusEl?.textContent ?? null,
            fpsEl: Boolean(document.querySelector('.tb-fps')),
            hudSys: document.querySelector('.hud-sys')?.textContent ?? null,
            hudLoad: document.querySelector('.hud-load')?.textContent ?? null,
          })}`,
        );
      })();
    },
    { once: true },
  );
}
if (params.get('selftest') === 'hud') {
  const channel = app.store.project.channels.find((c) => c.kind === 'synth') ?? app.store.project.channels[0];
  if (channel) {
    app.store.soundingKeys = new Set([60, 64, 67, 71]);
    app.store.soundingByChannel = new Map([[channel.id, new Set([60, 64, 67, 71])]]);
    app.store.openPianoRoll(channel.id);
  }
  setTimeout(() => {
    const hud = document.querySelector('.tb-hud') as HTMLElement | null;
    const scope = document.querySelector('.hud-scope') as HTMLCanvasElement | null;
    const spec = document.querySelector('.hud-spec') as HTMLCanvasElement | null;
    const ink = (node: HTMLCanvasElement | null): number => {
      const context = node?.getContext('2d');
      if (!node || !context) return 0;
      const data = context.getImageData(0, 0, node.width, node.height).data;
      const seen = new Set<string>();
      for (let i = 0; i < data.length; i += 4 * 13) seen.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
      return seen.size;
    };
    const rect = hud?.getBoundingClientRect();
    console.log(
      `DAWpup_HUD ${JSON.stringify({
        hud: rect ? `${Math.round(rect.width)}x${Math.round(rect.height)}` : null,
        chord: document.querySelector('.hud-chord')?.textContent ?? null,
        keys: document.querySelector('.hud-keys')?.textContent ?? null,
        sys: document.querySelector('.hud-sys')?.textContent ?? null,
        load: document.querySelector('.hud-load')?.textContent ?? null,
        scope: scope ? `${scope.width}x${scope.height}` : null,
        scopeInk: ink(scope),
        spec: spec ? `${spec.width}x${spec.height}` : null,
        specInk: ink(spec),
        toolbarHeight: Math.round(document.querySelector('.toolbar')?.getBoundingClientRect().height ?? 0),
      })}`,
    );
  }, 800);
}
async function runExportFormats(): Promise<void> {
  const results: Record<string, unknown> = {};
  const temp = createProject('Export test');
  temp.bpm = 200;
  const pattern = temp.patterns[0]!;
  temp.clips = [{ id: 1, patternId: pattern.id, track: 0, start: 0, length: 384 }];
  temp.audioClips = [];
  temp.automationClips = [];
  temp.loop.enabled = false;
  const formats: Array<{ format: ExportFormat; bitDepth: 16 | 24 | 32 }> = [
    { format: 'wav', bitDepth: 16 },
    { format: 'wav', bitDepth: 24 },
    { format: 'wav', bitDepth: 32 },
    { format: 'flac', bitDepth: 16 },
    { format: 'flac', bitDepth: 24 },
    { format: 'mp3', bitDepth: 16 },
    { format: 'ogg', bitDepth: 16 },
  ];
  for (const entry of formats) {
    const key = `${entry.format}${entry.format === 'wav' || entry.format === 'flac' ? entry.bitDepth : ''}`;
    try {
      const task = exportSong(
        app.engine,
        temp,
        { format: entry.format, bitDepth: entry.bitDepth, sampleRate: 44100, mp3Kbps: 192, normalize: false, filename: `test-${key}` },
        () => {},
      );
      const result = await task.promise;
      results[key] = { bytes: result.blob.size, mime: result.mime, file: result.filename };
    } catch (error) {
      results[key] = { error: String(error) };
    }
  }
  console.log(`DAWpup_EXPORT_FORMATS ${JSON.stringify(results)}`);
}

if (params.get('selftest') === 'exportformats') {
  window.addEventListener('pointerdown', () => void runExportFormats(), { once: true });
}

async function runStemExport(): Promise<void> {
  const project = createProject('Stem test');
  project.bpm = 200;
  const pattern = project.patterns[0]!;
  project.clips = [{ id: 1, patternId: pattern.id, track: 0, start: 0, length: 384 }];
  project.audioClips = [];
  project.automationClips = [];
  project.loop.enabled = false;
  app.store.loadProject(project);
  try {
    const result = await exportStems(
      app.engine,
      app.store.project,
      { format: 'wav', bitDepth: 16, sampleRate: 44100, mp3Kbps: 192, normalize: false, filename: 'test' },
      () => {},
      () => false,
    );
    console.log(`DAWpup_STEMS ${JSON.stringify({ stems: result.stems, bytes: result.blob.size, file: result.filename, ok: result.blob.size > 1000 ? 1 : 0 })}`);
  } catch (error) {
    console.log(`DAWpup_STEMS ${JSON.stringify({ error: String(error) })}`);
  }
}

if (params.get('selftest') === 'stems') {
  window.addEventListener('pointerdown', () => void runStemExport(), { once: true });
}

async function runAutomationCleanup(): Promise<void> {
  const project = createProject('Automation cleanup');
  project.bpm = 160;
  const pattern = project.patterns[0]!;
  for (const lane of Object.values(pattern.lanes)) lane.notes = [];
  const channel = project.channels.find((candidate) => candidate.kind === 'synth')!;
  pattern.lanes[String(channel.id)] = { notes: [{ id: 1, key: 60, start: 0, length: 300, velocity: 0.9 }] };
  project.clips = [{ id: 1, patternId: pattern.id, track: 0, start: 0, length: 384 * 4 }];
  project.audioClips = [];
  project.loop.enabled = false;
  project.automationClips = [
    {
      id: 2,
      track: 1,
      start: 0,
      length: 192,
      target: { kind: 'synthParam', channelId: channel.id, paramKey: 'cutoff' },
      points: [
        { tick: 0, value: 0 },
        { tick: 192, value: 1 },
      ],
    },
  ];
  app.store.loadProject(project);
  await app.engine.init(app.store.project);
  app.engine.sync(app.store.project);
  await app.engine.play(app.store.project, 'song', 0);
  let maxOverrides = 0;
  const samples: Array<[number, number]> = [];
  const start = performance.now();
  await new Promise<void>((resolve) => {
    const timer = window.setInterval(() => {
      maxOverrides = Math.max(maxOverrides, app.engine.automationOverrideCount);
      samples.push([Math.round(performance.now() - start), Math.round(app.engine.positionTicks())]);
      if (performance.now() - start > 5000) {
        window.clearInterval(timer);
        resolve();
      }
    }, 400);
  });
  const finalOverrides = app.engine.automationOverrideCount;
  const finalActive = app.engine.automationActiveCount;
  const finalTick = Math.round(app.engine.positionTicks());
  const wasPlaying = app.engine.isPlaying;
  app.engine.stop();
  const afterStop = app.engine.automationOverrideCount;
  console.log(
    `DAWpup_AUTOMATION_CLEANUP ${JSON.stringify({
      maxOverrides,
      finalOverrides,
      finalActive,
      finalTick,
      afterStop,
      wasPlaying: wasPlaying ? 1 : 0,
      samples,
      cleared: maxOverrides > 0 && finalOverrides === 0 && afterStop === 0 ? 1 : 0,
    })}`,
  );
}

if (params.get('selftest') === 'autocleanup') {
  window.addEventListener('pointerdown', () => void runAutomationCleanup(), { once: true });
}

async function runMasterFxTest(): Promise<void> {
  const project = createProject('Master FX');
  project.bpm = 160;
  const pattern = project.patterns[0]!;
  for (const lane of Object.values(pattern.lanes)) lane.notes = [];
  const channel = project.channels.find((candidate) => candidate.kind === 'synth')!;
  pattern.lanes[String(channel.id)] = { notes: [{ id: 1, key: 60, start: 0, length: 768, velocity: 0.9 }] };
  project.clips = [{ id: 1, patternId: pattern.id, track: 0, start: 0, length: 768 }];
  project.audioClips = [];
  project.automationClips = [];
  project.loop.enabled = false;
  project.masterFx = [];
  app.store.loadProject(project);
  const render = async (): Promise<Float32Array> => new Float32Array((await app.engine.renderOffline(app.store.project, 44100)).getChannelData(0));
  const maxDiff = (a: Float32Array, b: Float32Array): number => {
    let diff = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) diff = Math.max(diff, Math.abs(a[i]! - b[i]!));
    return diff;
  };
  const flat = await render();
  let fxId = 0;
  app.store.edit((p) => {
    const fx = { id: p.nextId++, type: 'filter' as const, enabled: true, gain: 1, params: { mode: 0, cutoff: 250, resonance: 0.1 } };
    p.masterFx.push(fx);
    fxId = fx.id;
  });
  const filtered = await render();
  openFxWindow(app.ctx, -1, fxId);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const title = document.querySelector('.fx-win-title')?.textContent ?? '';
  const diff = maxDiff(flat, filtered);
  app.windows.hidePanel('history');
  console.log(
    `DAWpup_MASTER_FX ${JSON.stringify({
      inserts: app.store.project.masterFx.length,
      maxDiff: Math.round(diff * 1000) / 1000,
      changed: diff > 0.002 ? 1 : 0,
      windowTitleHasMaster: title.includes('Master') ? 1 : 0,
      title,
    })}`,
  );
}

if (params.get('selftest') === 'masterfx') {
  window.addEventListener('pointerdown', () => void runMasterFxTest(), { once: true });
}

async function runMasterFxAutomationTest(): Promise<void> {
  const project = createProject('Master FX automation');
  project.bpm = 160;
  const pattern = project.patterns[0]!;
  for (const lane of Object.values(pattern.lanes)) lane.notes = [];
  const channel = project.channels.find((candidate) => candidate.kind === 'synth')!;
  pattern.lanes[String(channel.id)] = { notes: [{ id: 1, key: 60, start: 0, length: 768, velocity: 0.9 }] };
  project.clips = [{ id: 1, patternId: pattern.id, track: 0, start: 0, length: 768 }];
  project.audioClips = [];
  project.automationClips = [];
  project.loop.enabled = false;
  const fx = { id: project.nextId++, type: 'filter' as const, enabled: true, gain: 1, params: { mode: 0, cutoff: 1000, resonance: 0.2 } };
  project.masterFx = [fx];
  app.store.loadProject(project);
  const render = async (): Promise<Float32Array> => new Float32Array((await app.engine.renderOffline(app.store.project, 44100)).getChannelData(0));
  const maxDiff = (a: Float32Array, b: Float32Array): number => {
    let diff = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) diff = Math.max(diff, Math.abs(a[i]! - b[i]!));
    return diff;
  };
  const flat = await render();
  app.store.edit((p) => {
    p.automationClips.push({
      id: 99,
      track: 1,
      start: 0,
      length: 768,
      target: { kind: 'masterFxParam', fxId: fx.id, paramKey: 'cutoff' },
      points: [
        { tick: 0, value: 0 },
        { tick: 384, value: 1 },
        { tick: 768, value: 0.1 },
      ],
    });
  });
  const automated = await render();
  console.log(
    `DAWpup_MASTER_FX_AUTOMATION ${JSON.stringify({
      inserts: app.store.project.masterFx.length,
      maxDiff: Math.round(maxDiff(flat, automated) * 1000) / 1000,
      changed: maxDiff(flat, automated) > 0.002 ? 1 : 0,
    })}`,
  );
}

if (params.get('selftest') === 'masterfxauto') {
  window.addEventListener('pointerdown', () => void runMasterFxAutomationTest(), { once: true });
}

async function runSlicerTest(): Promise<void> {
  const project = createProject('Slicer test');
  project.bpm = 160;
  const pattern = project.patterns[0]!;
  for (const lane of Object.values(pattern.lanes)) lane.notes = [];
  const channel = addChannel(app.ctx, { name: 'Break slicer', kind: 'slicer', sampleId: 'kick' });
  await app.engine.init(app.store.project);
  const slices = [0, 0.25, 0.5, 0.75];
  app.store.edit((p) => {
    const target = p.channels.find((candidate) => candidate.id === channel.id);
    if (target) target.slicer = { slices, mode: 'grid' };
  }, 'Slicer selftest');
  app.store.edit((p) => {
    const targetPattern = p.patterns.find((candidate) => candidate.id === p.selectedPatternId) ?? p.patterns[0];
    if (!targetPattern) return;
    const lane = targetPattern.lanes[String(channel.id)] ?? { notes: [] };
    targetPattern.lanes[String(channel.id)] = lane;
    lane.notes = [0, 1, 2, 3].map((index) => ({ id: p.nextId++, key: 60 + index, start: index * 96, length: 96, velocity: 0.9 }));
  }, 'Slicer notes');
  pClip: {
    app.store.edit((p) => {
      p.clips = [{ id: p.nextId++, patternId: p.selectedPatternId, track: 0, start: 0, length: 384 }];
      p.audioClips = [];
      p.automationClips = [];
      p.loop.enabled = false;
    }, 'Slicer clip');
  }
  app.engine.sync(app.store.project);
  const rendered = await app.engine.renderOffline(app.store.project, 44100);
  const data = rendered.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < data.length; i += 1) peak = Math.max(peak, Math.abs(data[i]!));
  console.log(
    `DAWpup_SLICER ${JSON.stringify({
      slices: app.store.project.channels.find((candidate) => candidate.id === channel.id)?.slicer?.slices.length ?? 0,
      notes: 4,
      peak: Math.round(peak * 1000) / 1000,
      audible: peak > 0.001 ? 1 : 0,
    })}`,
  );
}

if (params.get('selftest') === 'slicer') {
  window.addEventListener('pointerdown', () => void runSlicerTest(), { once: true });
}

async function runRecorderTest(): Promise<void> {
  await app.engine.init(app.store.project);
  const ctx = app.engine.ctx;
  if (!ctx) {
    console.log('DAWpup_RECORDER {"error":"no audio context"}');
    return;
  }
  await ctx.resume();
  const destination = ctx.createMediaStreamDestination();
  const remuxDestination = ctx.createMediaStreamDestination();
  const oscillator = ctx.createOscillator();
  oscillator.frequency.value = 440;
  const gain = ctx.createGain();
  gain.gain.value = 0.4;
  oscillator.connect(gain).connect(destination);
  gain.connect(remuxDestination);
  oscillator.start();
  const recorder = new AudioInputRecorder();
  await recorder.start(ctx, { stream: destination.stream });
  await new Promise((resolve) => setTimeout(resolve, 650));
  const result = await recorder.stop();
  const trimmed = result ? trimRecording(result.left, result.right, 20, result.sampleRate) : null;
  let peak = 0;
  if (result) {
    for (let i = 0; i < result.left.length; i += 1) peak = Math.max(peak, Math.abs(result.left[i]!));
  }

  // Also verify the MediaRecorder WebM to Ogg remux path used without WebCodecs.
  let remux: Record<string, unknown> = { bytes: 0, magic: null };
  if (typeof MediaRecorder !== 'undefined') {
    const recorder2 = new MediaRecorder(remuxDestination.stream, {
      mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm',
    });
    const chunks: BlobPart[] = [];
    recorder2.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    const stopped = new Promise<void>((resolve) => {
      recorder2.onstop = () => resolve();
    });
    recorder2.start(100);
    await new Promise((resolve) => setTimeout(resolve, 350));
    recorder2.stop();
    await stopped;
    try {
      const webm = await new Blob(chunks).arrayBuffer();
      const ogg = remuxWebmOpusToOgg(new Uint8Array(webm));
      remux = {
        bytes: ogg.length,
        magic: String.fromCharCode(...ogg.subarray(0, 4)),
        opusHead: String.fromCharCode(...ogg.subarray(28, 36)),
      };
    } catch (error) {
      const sample = new Uint8Array(await new Blob(chunks).arrayBuffer());
      remux = {
        error: String(error),
        blobBytes: sample.length,
        codec: new TextDecoder('latin1').decode(sample).includes('A_OPUS'),
        opusHead: new TextDecoder('latin1').decode(sample).includes('OpusHead'),
        blocks: Array.from(sample).filter((byte) => byte === 0xa3).length,
        clusters: Array.from(sample).filter((byte, index) => byte === 0x1f && sample[index + 1] === 0x43).length,
        head: Array.from(sample.subarray(0, 48))
          .map((byte) => byte.toString(16).padStart(2, '0'))
          .join(' '),
      };
    }
  }
  oscillator.stop();
  console.log(
    `DAWpup_RECORDER ${JSON.stringify({
      seconds: result ? Math.round(result.seconds * 1000) / 1000 : 0,
      peak: Math.round(peak * 1000) / 1000,
      channels: result?.left.length === result?.right.length ? 2 : 1,
      trimmed: trimmed ? Math.round(trimmed.left.length / (result?.sampleRate ?? 1) * 1000) / 1000 : 0,
      remux,
    })}`,
  );
}

if (params.get('selftest') === 'recorder') {
  window.addEventListener('pointerdown', () => void runRecorderTest(), { once: true });
}

if (params.get('selftest') === 'profile') {
  setTimeout(() => {
    app.store.updateSettings({ snap: '1/8', theme: 'midnight', sampleView: 'spectro', exportFormat: 'flac' });
    const raw = localStorage.getItem('dawpup.settings.v1');
    const saved = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    const profile = buildProfile();
    const applied = applyProfileData(profile);
    applyTheme(applied.settings.theme);
    console.log(
      `DAWpup_PROFILE ${JSON.stringify({
        persisted: saved?.snap === '1/8' && saved?.theme === 'midnight' && saved?.exportFormat === 'flac' ? 1 : 0,
        snap: saved?.snap ?? null,
        theme: saved?.theme ?? null,
        keys: Object.keys(profile.layout).filter((key) => profile.layout[key as keyof typeof profile.layout]).length,
        appliedTheme: applied.settings.theme,
        domTheme: document.documentElement.dataset.theme,
        warnings: applied.warnings.length,
      })}`,
    );
  }, 400);
}

if (params.get('selftest') === 'freeze') {
  window.addEventListener(
    'pointerdown',
    () => {
      void (async () => {
        const project = createProject('Freeze test');
        project.channels[0]!.mixerTrack = 0;
        project.loop.enabled = false;
        app.store.loadProject(project);
        await app.engine.init(app.store.project);
        await freezeMixerTrack(app.ctx, 0);
        const frozen = app.store.project.mixerTracks[0]!;
        const wasFrozen = frozen.frozen === true;
        const bounceId = frozen.bounceSampleId;
        const clip = app.store.project.audioClips.find((candidate) => candidate.sampleId === bounceId);
        const sample = bounceId ? app.engine.bank.get(bounceId) : undefined;
        await freezeMixerTrack(app.ctx, 0);
        const after = app.store.project.mixerTracks[0]!;
        console.log(
          `DAWpup_FREEZE ${JSON.stringify({
            frozen: wasFrozen ? 1 : 0,
            clipRoute: clip?.route ?? null,
            clipTicks: clip?.length ?? 0,
            sampleSeconds: sample ? Math.round(sample.duration * 100) / 100 : 0,
            unfrozen: after.frozen ? 0 : 1,
            clipsRemaining: app.store.project.audioClips.filter((candidate) => candidate.sampleId === bounceId).length,
          })}`,
        );
      })();
    },
    { once: true },
  );
}

if (params.get('selftest') === 'touch') {
  setTimeout(() => {
    const canvases = [...document.querySelectorAll<HTMLCanvasElement>('.playlist-panel canvas')];
    const canvas = canvases[canvases.length - 1];
    if (!canvas) {
      console.log('DAWpup_TOUCH {"error":"no canvas"}');
      return;
    }
    const before = app.playlist.zoomDebug();
    const event = (type: string, pointerId: number, clientX: number): PointerEvent =>
      new PointerEvent(type, { pointerId, pointerType: 'touch', clientX, clientY: 200, bubbles: true });
    canvas.dispatchEvent(event('pointerdown', 1, 100));
    canvas.dispatchEvent(event('pointerdown', 2, 300));
    canvas.dispatchEvent(event('pointermove', 2, 200));
    canvas.dispatchEvent(event('pointerup', 1, 100));
    canvas.dispatchEvent(event('pointerup', 2, 200));
    const after = app.playlist.zoomDebug();
    console.log(
      `DAWpup_TOUCH ${JSON.stringify({
        touchAction: canvas.style.touchAction,
        before: Math.round(before * 1000) / 1000,
        after: Math.round(after * 1000) / 1000,
        zoomed: Math.abs(after - before) > 1e-4 ? 1 : 0,
      })}`,
    );
  }, 500);
}

async function runKindSwitchTest(): Promise<void> {
  const project = createProject('Kind switch');
  app.store.loadProject(project);
  await app.engine.init(app.store.project);
  const channel = addChannel(app.ctx, { name: 'Switcher', kind: 'sampler', sampleId: 'kick' });
  app.engine.sync(app.store.project);
  const synthBefore = Boolean(app.engine.graph?.channelStrips.get(channel.id)?.synth);
  replaceChannelKind(app.ctx, channel.id, 'synth');
  app.engine.sync(app.store.project);
  const synthAfter = Boolean(app.engine.graph?.channelStrips.get(channel.id)?.synth);
  replaceChannelKind(app.ctx, channel.id, 'sampler');
  app.engine.sync(app.store.project);
  const synthRemoved = !app.engine.graph?.channelStrips.get(channel.id)?.synth;
  console.log(
    `DAWpup_KINDSWITCH ${JSON.stringify({
      synthBefore: synthBefore ? 1 : 0,
      synthAfterSwitch: synthAfter ? 1 : 0,
      synthRemovedOnSampler: synthRemoved ? 1 : 0,
      ok: !synthBefore && synthAfter && synthRemoved ? 1 : 0,
    })}`,
  );
}

async function runPresetTest(): Promise<void> {
  const results: Array<{ id: string; peak: number }> = [];
  for (const preset of SYNTH_PRESETS) {
    const project = createProject(`Preset ${preset.id}`);
    project.clips = [{ id: 1, patternId: project.patterns[0]!.id, track: 0, start: 0, length: TICKS_PER_BAR }];
    app.store.loadProject(project);
    await app.engine.init(app.store.project);
    // Exactly the path the Browser uses when a preset row is double-clicked.
    const channel = addChannel(app.ctx, { name: preset.name, kind: 'synth', synth: preset.synth });
    app.engine.sync(app.store.project);
    const lane = project.patterns[0]!.lanes[String(channel.id)] ?? { notes: [] };
    project.patterns[0]!.lanes[String(channel.id)] = lane;
    lane.notes = [{ id: 900, key: 60, start: 0, length: TICKS_PER_BAR / 2, velocity: 0.9 }];
    app.engine.sync(app.store.project);
    const rendered = await app.engine.renderOffline(app.store.project, 22050);
    const data = rendered.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < data.length; i += 1) peak = Math.max(peak, Math.abs(data[i]!));
    results.push({ id: preset.id, peak: Math.round(peak * 1000) / 1000 });
  }
  const silent = results.filter((entry) => entry.peak < 0.005);
  console.log(
    `DAWpup_PRESETS ${JSON.stringify({
      total: results.length,
      silent: silent.length,
      silentIds: silent.map((entry) => entry.id),
      min: Math.min(...results.map((entry) => entry.peak)),
      max: Math.max(...results.map((entry) => entry.peak)),
      dx7: results.filter((entry) => entry.id.startsWith('dx7')),
    })}`,
  );
}

async function runSynthLatencyTest(): Promise<void> {
  const project = createProject('Synth latency');
  app.store.loadProject(project);
  await app.engine.init(app.store.project);
  const ctx = app.engine.ctx;
  if (!ctx) {
    console.log('DAWpup_SYNTHLATENCY {"error":"no audio context"}');
    return;
  }
  // Let the context run first: a worklet node created now is far from frame 0,
  // which is exactly the condition that made notes arrive a minute late.
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const stateBefore = ctx.state;
  const timeBefore = ctx.currentTime;
  const channel = addChannel(app.ctx, { name: 'Late synth', kind: 'synth' });
  app.engine.sync(app.store.project);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const analyser = app.engine.masterAnalyser;
  const data = analyser ? new Float32Array(analyser.fftSize) : null;
  const started = performance.now();
  app.engine.liveNoteOn(channel.id, 60, 0.9);
  let latencyMs = -1;
  if (analyser && data) {
    for (let i = 0; i < 120; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      analyser.getFloatTimeDomainData(data);
      let peak = 0;
      for (const value of data) peak = Math.max(peak, Math.abs(value));
      if (peak > 0.005) {
        latencyMs = Math.round(performance.now() - started);
        break;
      }
    }
  }
  app.engine.liveNoteOff(channel.id, 60);
  const advanced = timeBefore;
  const clockRunning = advanced > 0.5;
  console.log(
    `DAWpup_SYNTHLATENCY ${JSON.stringify({
      state: stateBefore,
      advanced: Math.round(advanced * 100) / 100,
      ctxTime: Math.round(ctx.currentTime * 100) / 100,
      latencyMs,
      // Headless/quiet audio devices may not advance the context clock at all;
      // in that case the latency number is meaningless, so report it as n/a.
      ok: clockRunning ? (latencyMs >= 0 && latencyMs < 400 ? 1 : 0) : 'n/a',
    })}`,
  );
}

if (params.get('selftest') === 'synthlatency') {
  window.addEventListener('pointerdown', () => void runSynthLatencyTest(), { once: true });
}

if (params.get('selftest') === 'presets') {
  window.addEventListener('pointerdown', () => void runPresetTest(), { once: true });
}

if (params.get('selftest') === 'kindswitch') {
  window.addEventListener('pointerdown', () => void runKindSwitchTest(), { once: true });
}

if (params.get('selftest') === 'machines') {
  setTimeout(() => {
    // Make sure the browser is on screen before measuring.
    if (!app.ctx.isWindowVisible?.('browser')) app.ctx.toggleBrowser?.();
    const tabs = [...document.querySelectorAll<HTMLElement>('.browser-toolbar .tab-btn')].map((tab) => tab.textContent ?? '');
    const allTab = [...document.querySelectorAll<HTMLElement>('.browser-toolbar .tab-btn')].find((tab) => tab.textContent === 'ALL');
    allTab?.click();
    setTimeout(() => {
      const items = [...document.querySelectorAll<HTMLElement>('.browser-list .browser-item')];
      const heights = [...new Set(items.map((item) => Math.round(item.getBoundingClientRect().height)))];
      const kit909 = SAMPLE_KITS.find((kit) => kit.id === 'kit-909');
      const breaks = SAMPLE_KITS.find((kit) => kit.id === 'kit-breaks');
      console.log(
        `DAWpup_MACHINES ${JSON.stringify({
          tabs,
          hasPatternsTab: tabs.includes('Patterns') ? 1 : 0,
          samples: BUILTIN_SAMPLES.length,
          kits: SAMPLE_KITS.length,
          presets: SYNTH_PRESETS.length,
          items: items.length,
          heights,
          uniform: heights.length === 1 ? 1 : 0,
          kit909Channels: kit909?.channels.length ?? 0,
          breakSlices: breaks?.channels.find((channel) => channel.slicer)?.slicer?.slices.length ?? 0,
        })}`,
      );
    }, 350);
  }, 400);
}

if (params.get('selftest') === 'offline') {
  setTimeout(() => {
    void (async () => {
      const registrations = navigator.serviceWorker?.getRegistrations
        ? await navigator.serviceWorker.getRegistrations()
        : [];
      const keys = typeof caches !== 'undefined' ? await caches.keys() : [];
      const shell = keys.find((key) => key.includes('shell'));
      const cached = shell ? await (await caches.open(shell)).keys() : [];
      const manifest = document.querySelector('link[rel="manifest"]') as HTMLLinkElement | null;
      let manifestName: string | null = null;
      let manifestIcons = 0;
      if (manifest) {
        try {
          const response = await fetch(manifest.href);
          const data = (await response.json()) as { name?: string; icons?: unknown[] };
          manifestName = data.name ?? null;
          manifestIcons = data.icons?.length ?? 0;
        } catch {
          manifestName = null;
        }
      }
      console.log(
        `DAWpup_OFFLINE ${JSON.stringify({
          status: offlineStatus(),
          registrations: registrations.length,
          controlled: navigator.serviceWorker?.controller ? 1 : 0,
          caches: keys,
          shellEntries: cached.length,
          manifestName,
          manifestIcons,
          onLine: navigator.onLine ? 1 : 0,
          worklets: ['dawpup-synth', 'dawpup-fx'].length,
        })}`,
      );
    })();
  }, 1200);
}

if (params.get('selftest') === 'theme') {
  setTimeout(() => {
    void (async () => {
      const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));
      const style = (selector: string, property: string): string | null => {
        const element = document.querySelector(selector);
        if (!element) return null;
        // getPropertyValue needs the kebab-case CSS property name.
        return getComputedStyle(element).getPropertyValue(property).trim() || null;
      };
      const ink = (selector: string): string | null => {
        const canvas = document.querySelector(selector) as HTMLCanvasElement | null;
        const context = canvas?.getContext('2d');
        if (!canvas || !context) return null;
        const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
        const counts = new Map<string, number>();
        for (let i = 0; i < data.length; i += 4 * 31) {
          const key = `${data[i]},${data[i + 1]},${data[i + 2]}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
        return top ? top[0] : null;
      };
      const report: Record<string, unknown> = {};
      for (const theme of ['dark', 'midnight', 'light'] as const) {
        applyTheme(theme);
        app.store.replaceSettings({ ...app.store.settings, theme });
        // Give the rAF loop time to repaint every canvas layer.
        await nextFrame();
        await nextFrame();
        await nextFrame();
        report[theme] = {
          domTheme: document.documentElement.dataset.theme ?? null,
          paletteBg1: C.bg1,
          paletteText: C.text,
          body: style('body', 'background-color'),
          toolbar: style('.toolbar', 'background-image'),
          panel: style('.panel', 'background-color'),
          stripBtn: style('.strip-btn', 'background-color'),
          rackInk: ink('.rack-panel .panel-canvas'),
          playlistInk: ink('.playlist-panel .panel-canvas'),
          scopeInk: ink('.hud-scope'),
          browserRow: style('.browser-item', 'color'),
        };
      }
      applyTheme(app.store.settings.theme);
      const light = report.light as Record<string, string | null>;
      const dark = report.dark as Record<string, string | null>;
      console.log(
        `DAWpup_THEME ${JSON.stringify({
          dark: report.dark,
          light: report.light,
          // The canvases must actually repaint, not just the CSS variables swap.
          rackRepainted: dark.rackInk !== light.rackInk ? 1 : 0,
          playlistRepainted: dark.playlistInk !== light.playlistInk ? 1 : 0,
          scopeRepainted: dark.scopeInk !== light.scopeInk ? 1 : 0,
          bodyRepainted: dark.body !== light.body ? 1 : 0,
        })}`,
      );
    })();
  }, 700);
}

if (params.get('selftest') === 'waveforms') {
  setTimeout(() => {
    // Render one note per model/wave through the real Voice DSP and measure the
    // signal difference, proving the waveform selector reaches FM and supersaw.
    const rate = 48000;
    const render = (model: 'fm' | 'supersaw' | 'analog', wave: 'sine' | 'triangle' | 'saw' | 'square'): Float32Array => {
      const params = {
        ...DEFAULT_VOICE_PARAMS,
        model,
        wave,
        sampleRate: rate,
        cutoff: 18000,
        resonance: 0.05,
        envAmount: 0,
        attack: 0.001,
        decay: 4,
        sustain: 1,
        release: 0.2,
      };
      const voice = new Voice();
      voice.start(57, 1, 0);
      voice.updateOscillator(params);
      const outL = new Float32Array(128);
      const outR = new Float32Array(128);
      const total = new Float32Array(32 * 128);
      for (let block = 0; block < 32; block += 1) {
        outL.fill(0);
        outR.fill(0);
        voice.render(params, outL, outR, 0);
        total.set(outL, block * 128);
      }
      return total;
    };
    const diff = (a: Float32Array, b: Float32Array): number => {
      let sum = 0;
      for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i]! - b[i]!);
      return sum / a.length;
    };
    const report: Record<string, number> = {};
    for (const model of ['fm', 'supersaw', 'analog'] as const) {
      const sine = render(model, 'sine');
      for (const wave of ['triangle', 'saw', 'square'] as const) {
        report[`${model}:${wave}`] = Math.round(diff(sine, render(model, wave)) * 10000) / 10000;
      }
    }
    const fmChanged = (report['fm:triangle'] ?? 0) > 0.001 && (report['fm:square'] ?? 0) > 0.001;
    const supersawChanged = (report['supersaw:triangle'] ?? 0) > 0.001 && (report['supersaw:square'] ?? 0) > 0.001;
    console.log(`DAWpup_WAVEFORMS ${JSON.stringify({ ...report, fmChanged: fmChanged ? 1 : 0, supersawChanged: supersawChanged ? 1 : 0 })}`);
  }, 500);
}

if (params.get('selftest') === 'hover') {
  setTimeout(() => {
    const offenders: string[] = [];
    let checked = 0;
    const scan = (rules: CSSRuleList): void => {
      for (const rule of [...rules]) {
        if (rule instanceof CSSStyleRule) {
          const selector = rule.selectorText;
          if (/:hover|:active/.test(selector)) {
            checked += 1;
            const style = rule.style;
            const moving = ['transform', 'translate', 'scale', 'rotate', 'width', 'height', 'margin', 'padding', 'top', 'left', 'right', 'bottom', 'inset'];
            if (moving.some((property) => style.getPropertyValue(property))) offenders.push(selector);
          }
        } else if (rule instanceof CSSMediaRule || rule instanceof CSSSupportsRule) {
          scan(rule.cssRules);
        }
      }
    };
    for (const sheet of document.styleSheets) {
      try {
        scan(sheet.cssRules);
      } catch {
        // cross-origin sheet
      }
    }
    console.log(
      `DAWpup_HOVER ${JSON.stringify({
        checked,
        offenders: offenders.length,
        examples: offenders.slice(0, 5),
      })}`,
    );
  }, 500);
}

if (params.get('selftest') === 'popout') {
  setTimeout(() => {
    const mixer = document.querySelector('.mixer-panel') as HTMLElement | null;
    const toolbar = document.querySelector('.toolbar') as HTMLElement | null;
    console.log(
      `DAWpup_POPOUT ${JSON.stringify({
        bodyClass: document.body.classList.contains('popout-mixer') ? 1 : 0,
        mixer: mixer ? Math.round(mixer.getBoundingClientRect().width) : 0,
        toolbarHidden: toolbar ? getComputedStyle(toolbar).display : null,
        viewport: window.innerWidth,
      })}`,
    );
  }, 600);
}

if (params.get('selftest') === 'a11y') {
  setTimeout(() => {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')];
    const missingButtons = buttons.filter((button) => {
      const text = (button.textContent ?? '').trim();
      return !text && !button.getAttribute('aria-label') && !button.title;
    });
    const controls = [...document.querySelectorAll<HTMLElement>('input, select, textarea')];
    const missingControls = controls.filter((control) => {
      const id = control.getAttribute('id');
      const labelled = (id && document.querySelector(`label[for="${id}"]`)) || control.closest('label') || control.getAttribute('aria-label') || control.title;
      return !labelled;
    });
    console.log(
      `DAWpup_A11Y ${JSON.stringify({
        buttons: buttons.length,
        missingButtonLabels: missingButtons.length,
        controls: controls.length,
        missingControlLabels: missingControls.length,
        panels: document.querySelectorAll('.panel[role="region"][aria-label]').length,
        dialogs: document.querySelectorAll('[role="dialog"]').length,
        menus: document.querySelectorAll('.menu[role="menu"]').length,
        reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : 0,
        lang: document.documentElement.lang,
      })}`,
    );
  }, 700);
}

if (params.get('selftest') === 'about') {  setTimeout(() => {
    openAboutDialog();
    setTimeout(() => {
      const dialog = document.querySelector('.about');
      const author = document.querySelector('.about-author a') as HTMLAnchorElement | null;
      console.log(
        `DAWpup_ABOUT ${JSON.stringify({
          about: dialog ? 1 : 0,
          brand: document.querySelector('.about .brand-word')?.textContent ?? null,
          sub: document.querySelector('.about .brand-sub')?.textContent ?? null,
          author: author?.textContent ?? null,
          href: author?.getAttribute('href') ?? null,
          chips: document.querySelectorAll('.about-chip').length,
        })}`,
      );
    }, 200);
  }, 300);
}

if (params.get('selftest') === 'sampleeditor') {
  window.addEventListener(
    'pointerdown',
    () => {
      app.openSampleEditor('kick');
      setTimeout(() => {
        const root = document.querySelector('.sample-editor') as HTMLElement | null;
        const canvas = document.querySelector('.se-wave') as HTMLCanvasElement | null;
        const context = canvas?.getContext('2d');
        let ink = 0;
        if (canvas && context) {
          const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
          const colors = new Set<string>();
          for (let i = 0; i < data.length; i += 4 * 17) colors.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
          ink = colors.size;
        }
        const infoText = (): string => root?.querySelector('.se-info')?.textContent ?? '';
        let selectionFromStart = 0;
        let moveSelection = 0;
        let edgeResize = 0;
        let undoRedo = 0;
        let clickOutsideUnselects = 0;
        if (canvas) {
          const rect = canvas.getBoundingClientRect();
          const fire = (type: string, x: number, extra: PointerEventInit = {}): void => {
            canvas.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                clientX: rect.left + x,
                clientY: rect.top + 40,
                button: 0,
                pointerId: 7,
                ...extra,
              }),
            );
          };
          const readSelection = (): [number, number] => {
            const raw = root?.querySelector('.se-info')?.getAttribute('data-selection') ?? '';
            const parts = raw.split(',').map((part) => Number(part));
            return [parts[0] ?? 0, parts[1] ?? 0];
          };
          // Drag from the very start of the waveform to 40%.
          fire('pointerdown', 1);
          fire('pointermove', rect.width * 0.4);
          fire('pointerup', rect.width * 0.4);
          selectionFromStart = infoText().includes('selection') && !infoText().includes('no selection') ? 1 : 0;
          const initial = readSelection();
          // Drag inside the selection to move the whole region.
          fire('pointerdown', rect.width * 0.2);
          fire('pointermove', rect.width * 0.3);
          fire('pointerup', rect.width * 0.3);
          const moved = readSelection();
          if (moved[0] > initial[0] && moved[1] > initial[1] && moved[1] - moved[0] === initial[1] - initial[0]) {
            moveSelection = 1;
          }
          // Drag the right edge to resize only that edge.
          const totalFrames = app.engine.bank.get('kick')?.length ?? 0;
          const endPx = totalFrames > 0 ? (moved[1] / totalFrames) * rect.width : rect.width * 0.5;
          fire('pointerdown', endPx);
          fire('pointermove', rect.width * 0.6);
          fire('pointerup', rect.width * 0.6);
          const resized = readSelection();
          if (resized[0] === moved[0] && resized[1] > moved[1]) edgeResize = 1;
          const button = (label: string): HTMLButtonElement | undefined =>
            [...(root?.querySelectorAll('.se-actions .btn') ?? [])].find(
              (candidate) => candidate.textContent === label,
            ) as HTMLButtonElement | undefined;
          button('Reverse')?.click();
          button('Fade in')?.click();
          button('Undo')?.click();
          button('Undo')?.click();
          button('Redo')?.click();
          undoRedo = infoText().includes('undo 1 · redo 1') ? 1 : 0;
          // A click outside the selection (no drag) should unselect.
          fire('pointerdown', rect.width * 0.9);
          fire('pointerup', rect.width * 0.9);
          clickOutsideUnselects = infoText().includes('no selection') ? 1 : 0;
        }
        console.log(
          `DAWpup_SAMPLE_EDITOR ${JSON.stringify({
            open: root ? 1 : 0,
            canvas: canvas ? `${canvas.width}x${canvas.height}` : null,
            ink,
            buttons: root?.querySelectorAll('.se-actions .btn').length ?? 0,
            selectionFromStart,
            moveSelection,
            edgeResize,
            undoRedo,
            clickOutsideUnselects,
            info: infoText(),
          })}`,
        );
      }, 700);
    },
    { once: true },
  );
}

if (params.get('selftest') === 'midi') {
  setTimeout(() => {
    const pattern = encodeMidi(app.store.project, 'pattern');
    const song = encodeMidi(app.store.project, 'song');
    console.log(
      `DAWpup_MIDI ${JSON.stringify({
        pattern: { bytes: pattern.data.length, notes: pattern.notes, tracks: pattern.tracks },
        song: { bytes: song.data.length, notes: song.notes, tracks: song.tracks },
        header: String.fromCharCode(...pattern.data.subarray(0, 4)),
      })}`,
    );
  }, 400);
}
if (params.get('selftest') === 'view') {
  setTimeout(() => {
    const ids = ['browser', 'rack', 'playlist', 'pianoroll', 'mixer', 'patterns', 'history'] as const;
    const results: Record<string, number> = {};
    for (const id of ids) {
      const before = app.isWindowVisible(id);
      app.toggleWindow(id);
      const mid = app.isWindowVisible(id);
      app.toggleWindow(id);
      const after = app.isWindowVisible(id);
      results[id] = before !== mid && after === before ? 1 : 0;
    }
    console.log(`DAWpup_VIEW ${JSON.stringify(results)}`);
  }, 500);
}

if (params.get('selftest') === 'layout') {  setTimeout(() => {
    const workspace = document.querySelector('.workspace') as HTMLElement | null;
    const browser = document.querySelector('.browser-panel') as HTMLElement | null;
    app.openPatternRail();
    const rail = document.querySelector('.pattern-rail-panel') as HTMLElement | null;
    const railBefore = rail ? getComputedStyle(rail).display !== 'none' : false;
    app.windows.hidePanel('patterns');
    const railHidden = rail ? getComputedStyle(rail).display === 'none' : false;
    app.openPatternRail();
    const railReopened = rail ? getComputedStyle(rail).display !== 'none' : false;
    app.ctx.toggleBrowser?.();
    const drawerOpen = workspace?.classList.contains('browser-open') ?? false;
    const browserDisplay = browser ? getComputedStyle(browser).display : null;
    const slotWidth = Math.round((document.querySelector('.dock-slot[data-slot="left"]') as HTMLElement | null)?.getBoundingClientRect().width ?? 0);
    app.ctx.toggleBrowser?.();
    app.ctx.openHistory?.();
    const historyRoot = document.querySelector('.history-panel') as HTMLElement | null;
    const historyOpen = historyRoot ? getComputedStyle(historyRoot).display !== 'none' : false;
    app.windows.hidePanel('history');
    console.log(
      `DAWpup_LAYOUT ${JSON.stringify({
        rail: { before: railBefore ? 1 : 0, hidden: railHidden ? 1 : 0, reopened: railReopened ? 1 : 0 },
        drawerOpen: drawerOpen ? 1 : 0,
        browserDisplay,
        slotWidth,
        closesAgain: !(workspace?.classList.contains('browser-open') ?? true),
        historyOpen: historyOpen ? 1 : 0,
        tapButton: document.querySelector('.tb-tap') ? 1 : 0,
        audioRecButton: document.querySelector('.transport-btn.audio-rec') ? 1 : 0,
        templateMenu: [...document.querySelectorAll('.menu-item')].some((item) => item.textContent?.includes('New from template')) ? 1 : 0,
      })}`,
    );
  }, 500);
}

async function runSidechainTest(): Promise<void> {
  const project = createProject('Sidechain test');
  const kick = project.channels[0]!;
  project.mixerTracks[0]!.fx = [];
  project.mixerTracks[1]!.fx = [{ id: project.nextId++, type: 'compressor', enabled: true, gain: 1, params: { threshold: -24, ratio: 8, attack: 0.005, release: 0.1, makeup: 0 } }];
  kick.mixerTrack = 0;
  project.mixerTracks[0]!.sends = [{ id: project.nextId++, track: 1, amount: 1, sidechain: true }];
  app.store.loadProject(project);
  await app.engine.init(app.store.project);
  app.engine.sync(app.store.project);
  await app.engine.play(app.store.project, 'pattern', 0);
  let minDuck = 1;
  let maxLevel = 0;
  let links = 0;
  const start = performance.now();
  await new Promise<void>((resolve) => {
    const timer = window.setInterval(() => {
      const status = app.engine.sidechainStatus(1);
      links = Math.max(links, status.links);
      maxLevel = Math.max(maxLevel, status.level);
      const duck = status.duck;
      if (duck < minDuck) minDuck = duck;
      if (performance.now() - start > 1800) {
        window.clearInterval(timer);
        resolve();
      }
    }, 40);
  });
  app.engine.stop();
  console.log(
    `DAWpup_SIDECHAIN ${JSON.stringify({
      links,
      level: Math.round(maxLevel * 1000) / 1000,
      ducked: minDuck < 0.97 ? 1 : 0,
      minDuck: Math.round(minDuck * 1000) / 1000,
    })}`,
  );
}

if (params.get('selftest') === 'sidechain') {
  window.addEventListener('pointerdown', () => void runSidechainTest(), { once: true });
}

async function runSidechainUiTest(): Promise<void> {
  const project = createProject('Sidechain UI');
  const compressor = { id: project.nextId++, type: 'compressor' as const, enabled: true, gain: 1, params: { threshold: -24, ratio: 8, attack: 0.005, release: 0.1, makeup: 0 } };
  project.mixerTracks[1]!.fx = [compressor];
  project.mixerTracks[0]!.sends = [{ id: project.nextId++, track: 1, amount: 0.8, sidechain: true }];
  app.store.loadProject(project);
  app.store.selectMixerTrack(1);
  try {
    await app.engine.init(app.store.project);
  } catch {
    // DOM checks do not need audio.
  }
  openFxWindow(app.ctx, 1, compressor.id);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const section = document.querySelector('.sidechain-list');
  const chips = section?.querySelectorAll('.send-chip').length ?? 0;
  const rows = document.querySelectorAll('.fx-sidechain-row').length;
  const hpf = document.querySelectorAll('.fx-sidechain-hpf').length;
  const duck = document.querySelector('.fx-duck-text')?.textContent ?? null;
  const addButton = section?.querySelector('.sidechain-add')?.textContent ?? null;
  console.log(
    `DAWpup_SIDECHAIN_UI ${JSON.stringify({
      mixerSection: section ? 1 : 0,
      chips,
      compressorRows: rows,
      hpfSelects: hpf,
      duck,
      addButton,
      fxWindow: openFxWindowCount(),
    })}`,
  );
}

if (params.get('selftest') === 'sidechainui') {
  window.addEventListener('pointerdown', () => void runSidechainUiTest(), { once: true });
}

async function runAutomationBounce(): Promise<void> {
  const project = createProject('Automation bounce');
  project.bpm = 160;
  const pattern = project.patterns[0]!;
  // One sustained note so the filter and gain automation have material to act on.
  for (const lane of Object.values(pattern.lanes)) lane.notes = [];
  const channel = project.channels[0]!;
  pattern.lanes[String(channel.id)] = { notes: [{ id: 1, key: 60, start: 0, length: 1536, velocity: 0.9 }] };
  for (const other of project.channels.slice(1)) {
    pattern.lanes[String(other.id)] = { notes: [] };
  }
  project.clips = [{ id: 1, patternId: pattern.id, track: 0, start: 0, length: 1536 }];
  project.audioClips = [];
  project.automationClips = [];
  project.loop.enabled = false;
  channel.mixerTrack = 0;
  const fx = { id: project.nextId++, type: 'filter' as const, enabled: true, gain: 1, params: { mode: 0, cutoff: 1000, resonance: 0.2 } };
  project.mixerTracks[0]!.fx = [fx];
  const measure = async (label: string): Promise<{ peak: number; rms: number; data: Float32Array }> => {
    const buffer = await app.engine.renderOffline(app.store.project, 44100);
    const data = buffer.getChannelData(0);
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < data.length; i += 1) {
      peak = Math.max(peak, Math.abs(data[i]!));
      sum += data[i]! * data[i]!;
    }
    void label;
    return { peak, rms: Math.sqrt(sum / data.length), data: new Float32Array(data) };
  };
  const maxDifference = (a: Float32Array, b: Float32Array): number => {
    let diff = 0;
    const length = Math.min(a.length, b.length);
    for (let i = 0; i < length; i += 1) diff = Math.max(diff, Math.abs(a[i]! - b[i]!));
    return diff;
  };
  app.store.loadProject(project);
  const flat = await measure('flat');
  app.store.edit((p) => {
    const clip = {
      id: 2,
      track: 1,
      start: 0,
      length: 1536,
      target: { kind: 'fxParam' as const, track: 0, fxId: fx.id, paramKey: 'cutoff' },
      points: [
        { tick: 0, value: 0 },
        { tick: 768, value: 1 },
        { tick: 1536, value: 0 },
      ],
    };
    p.automationClips.push(clip);
  });
  const swept = await measure('swept');
  app.store.edit((p) => {
    p.automationClips = [
      {
        id: 3,
        track: 1,
        start: 0,
        length: 1536,
        target: { kind: 'fxGain' as const, track: 0, fxId: fx.id },
        points: [
          { tick: 0, value: 0 },
          { tick: 1536, value: 1 },
        ],
      },
    ];
  });
  const gained = await measure('gained');
  console.log(
    `DAWpup_AUTOMATION_BOUNCE ${JSON.stringify({
      flat: { peak: Math.round(flat.peak * 1000) / 1000, rms: Math.round(flat.rms * 1000) / 1000 },
      swept: { peak: Math.round(swept.peak * 1000) / 1000, rms: Math.round(swept.rms * 1000) / 1000 },
      gained: { peak: Math.round(gained.peak * 1000) / 1000, rms: Math.round(gained.rms * 1000) / 1000 },
      filterChanged: maxDifference(flat.data, swept.data) > 0.002 ? 1 : 0,
      filterMaxDiff: Math.round(maxDifference(flat.data, swept.data) * 1000) / 1000,
      gainChanged: gained.rms < flat.rms * 0.8 ? 1 : 0,
    })}`,
  );
}

if (params.get('selftest') === 'automation') {
  window.addEventListener('pointerdown', () => void runAutomationBounce(), { once: true });
}

async function runSynthAutomationBounce(): Promise<void> {
  const project = createProject('Synth automation');
  project.bpm = 160;
  const pattern = project.patterns[0]!;
  for (const lane of Object.values(pattern.lanes)) lane.notes = [];
  const channel = project.channels.find((candidate) => candidate.kind === 'synth')!;
  channel.synth.cutoff = 400;
  channel.mixerTrack = 0;
  pattern.lanes[String(channel.id)] = {
    notes: [
      { id: 1, key: 60, start: 0, length: 700, velocity: 0.9 },
      { id: 2, key: 67, start: 700, length: 700, velocity: 0.9 },
    ],
  };
  project.clips = [{ id: 1, patternId: pattern.id, track: 0, start: 0, length: 1536 }];
  project.audioClips = [];
  project.automationClips = [];
  project.loop.enabled = false;
  project.mixerTracks[0]!.fx = [];
  const render = async (): Promise<Float32Array> => {
    const buffer = await app.engine.renderOffline(app.store.project, 44100);
    return new Float32Array(buffer.getChannelData(0));
  };
  const maxDifference = (a: Float32Array, b: Float32Array): number => {
    let diff = 0;
    const length = Math.min(a.length, b.length);
    for (let i = 0; i < length; i += 1) diff = Math.max(diff, Math.abs(a[i]! - b[i]!));
    return diff;
  };
  const rms = (data: Float32Array): number => {
    let sum = 0;
    for (let i = 0; i < data.length; i += 1) sum += data[i]! * data[i]!;
    return Math.sqrt(sum / Math.max(1, data.length));
  };
  app.store.loadProject(project);
  const flat = await render();
  app.store.edit((p) => {
    p.automationClips.push({
      id: 9,
      track: 1,
      start: 0,
      length: 1536,
      target: { kind: 'synthParam', channelId: channel.id, paramKey: 'cutoff' },
      points: [
        { tick: 0, value: 0 },
        { tick: 768, value: 1 },
        { tick: 1536, value: 0.1 },
      ],
    });
  });
  const automated = await render();
  console.log(
    `DAWpup_SYNTH_AUTOMATION ${JSON.stringify({
      flatRms: Math.round(rms(flat) * 1000) / 1000,
      automatedRms: Math.round(rms(automated) * 1000) / 1000,
      maxDiff: Math.round(maxDifference(flat, automated) * 1000) / 1000,
      changed: maxDifference(flat, automated) > 0.002 ? 1 : 0,
    })}`,
  );
}

if (params.get('selftest') === 'synthauto') {
  window.addEventListener('pointerdown', () => void runSynthAutomationBounce(), { once: true });
}

async function runSidechainBounce(): Promise<void> {
  const project = createProject('Sidechain bounce');
  project.bpm = 160;
  const pattern = project.patterns[0]!;
  for (const lane of Object.values(pattern.lanes)) lane.notes = [];
  const kick = project.channels[0]!;
  const synth = project.channels.find((candidate) => candidate.kind === 'synth')!;
  for (const channel of project.channels) channel.mute = channel.id !== kick.id && channel.id !== synth.id;
  kick.mixerTrack = 0;
  synth.mixerTrack = 1;
  synth.synth.cutoff = 4000;
  pattern.lanes[String(kick.id)] = {
    notes: [0, 240, 480, 720, 960, 1200].map((start, index) => ({
      id: 200 + index,
      key: 36,
      start,
      length: 24,
      velocity: 0.9,
    })),
  };
  pattern.lanes[String(synth.id)] = { notes: [{ id: 300, key: 60, start: 0, length: 1536, velocity: 0.9 }] };
  project.clips = [{ id: 1, patternId: pattern.id, track: 0, start: 0, length: 1536 }];
  project.audioClips = [];
  project.automationClips = [];
  project.loop.enabled = false;
  project.mixerTracks[0]!.fx = [];
  project.mixerTracks[1]!.fx = [
    { id: project.nextId++, type: 'compressor', enabled: true, gain: 1, params: { threshold: -24, ratio: 8, attack: 0.005, release: 0.1, makeup: 0 } },
  ];
  const send = { id: project.nextId++, track: 1, amount: 1, sidechain: true };
  project.mixerTracks[0]!.sends = [send];
  const render = async (): Promise<Float32Array> => {
    const buffer = await app.engine.renderOffline(app.store.project, 44100);
    return new Float32Array(buffer.getChannelData(0));
  };
  const maxDiff = (a: Float32Array, b: Float32Array): number => {
    let diff = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) diff = Math.max(diff, Math.abs(a[i]! - b[i]!));
    return diff;
  };
  app.store.loadProject(project);
  const ducked = await render();
  app.store.edit((p) => {
    p.mixerTracks[0]!.sends = p.mixerTracks[0]!.sends.map((candidate) => ({ ...candidate, amount: 0 }));
  });
  const open = await render();
  console.log(
    `DAWpup_SIDECHAIN_BOUNCE ${JSON.stringify({
      maxDiff: Math.round(maxDiff(ducked, open) * 1000) / 1000,
      changed: maxDiff(ducked, open) > 0.002 ? 1 : 0,
    })}`,
  );
}

if (params.get('selftest') === 'sidechainbounce') {
  window.addEventListener('pointerdown', () => void runSidechainBounce(), { once: true });
}
if (params.get('selftest') === 'exportrun') {
  setTimeout(() => {
    openExportDialog(app.ctx);
    setTimeout(() => {
      const start = document.querySelector('.dialog-foot .btn.primary') as HTMLButtonElement | null;
      start?.click();
      setTimeout(() => {
        const status = document.querySelector('.export-status')?.textContent ?? null;
        const bar = document.querySelector('.export-bar i') as HTMLElement | null;
        const time = document.querySelector('.export-time')?.textContent ?? null;
        console.log(
          `DAWpup_EXPORT_RUN ${JSON.stringify({
            clicked: start ? 1 : 0,
            status,
            barWidth: bar ? Math.round(bar.getBoundingClientRect().width) : null,
            time,
            buttons: [...document.querySelectorAll('.dialog-foot .btn')].map((btn) => btn.textContent),
          })}`,
        );
      }, 5000);
    }, 400);
  }, 300);
}
if (params.get('selftest') === 'export') {
  setTimeout(() => {
    openExportDialog(app.ctx);
    setTimeout(() => {
      const fields = [...document.querySelectorAll('.dialog .dialog-field')].map((field) => ({
        label: field.querySelector('.dialog-label')?.textContent ?? '',
        options: field.querySelectorAll('select option').length,
      }));
      const buttons = [...document.querySelectorAll('.dialog-foot .btn')].map((btn) => btn.textContent);
      const status = document.querySelector('.export-status')?.textContent ?? null;
      console.log(`DAWpup_EXPORT_UI ${JSON.stringify({ fields, buttons, status, width: document.querySelector('.dialog')?.getBoundingClientRect().width })}`);
    }, 300);
  }, 300);
}
if (params.has('selftest') && !['sidechain', 'sidechainui', 'sidechainbounce', 'automation', 'synthauto', 'exportformats', 'stems', 'autocleanup', 'masterfx', 'masterfxauto', 'layout', 'midi', 'about', 'sampleeditor', 'slicer', 'recorder', 'oggremux', 'freeze', 'touch', 'profile', 'a11y', 'hover', 'machines', 'popout', 'kindswitch', 'offline', 'presets', 'theme', 'waveforms', 'synthlatency', 'view', 'samples', 'scrollbars', 'frameperf', 'playperf'].includes(params.get('selftest') ?? '')) {
  // Audio needs a user gesture, so the self-test waits for the first click.
  window.addEventListener('pointerdown', () => void runSelfTest(), { once: true });
}
}
