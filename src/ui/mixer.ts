import { FX_DEFS, FX_TYPES, createFx } from '../core/fx';
import type { FxType } from '../core/types';
import { clamp, formatPan } from '../core/util';
import type { AppCtx } from '../app/actions';
import { freezeMixerTrack } from '../app/actions';
import { button, el } from './dom';
import { icon } from './icons';
import { openFxWindow } from './fxwindow';
import { moveItem } from '../core/reorder';
import { cycleFxPlacement, fxPlacementLabel, resolveFxPlacement, type FxPlacement, type FxPlacementMode } from '../core/placement';
import { Knob } from './knob';
import { openMenu, type MenuItem } from './menu';
import { makeMeterBuffer, meterScale, readPeak } from './meters';
import { C, rgba } from './theme';
import {
  automationTargetLabel,
  createAutomationClip,
  freePlaylistTrack,
  type AutomationTarget,
} from '../core/automation';
import { MIXER_TRACK_COUNT, TICKS_PER_BAR } from '../core/constants';
import {
  routeToTrack,
  routeToTrackOnly,
  sendCreatesCycle,
  sidechainToTrack,
  sidechainToTrackOnly,
  unrouteTrack,
} from '../core/routing';
import { promptText } from './dialog';

interface StripView {
  root: HTMLDivElement;
  name: HTMLDivElement;
  fader: HTMLDivElement;
  handle: HTMLDivElement;
  /** Meter well element (fill + peak are drawn on one shared canvas). */
  meter: HTMLDivElement;
  mute: HTMLButtonElement;
  solo: HTMLButtonElement;
  /** Sidechain routing toggle. */
  sc?: HTMLButtonElement;
  /** other-DAW-style bottom routing arrow switch (routes selected track to this strip). */
  flRoute?: HTMLButtonElement;
  /** other-DAW-style send-level knob (shown when the selected track sends here). */
  flSendWrap?: HTMLDivElement;
  flSend?: Knob;
  fxCount: HTMLDivElement;
  pan: Knob;
  analyserIndex: number;
  lastLevel?: number;
  lastClipped?: boolean;
  lastDucked?: boolean;
}

export class MixerPanel {
  readonly root: HTMLElement;
  private readonly app: AppCtx;
  private readonly stripHost: HTMLDivElement;
  private readonly fxHost: HTMLDivElement;
  private readonly fxTitle: HTMLDivElement;
  private readonly strips: StripView[] = [];
  private meterBuf = makeMeterBuffer();
  private meterPeaks = new Float32Array(MIXER_TRACK_COUNT + 1);
  private lastMeterTime = 0;
  private fxEditing = false;
  private fxDragFrom: number | null = null;
  private fxDropAt: number | null = null;
  private fxPlacement: FxPlacementMode = 'auto';
  private effectivePlacement: FxPlacement = 'below';
  private fxToggle: HTMLButtonElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private sidechainDuckEl: HTMLElement | null = null;
  private lastDuckWidth = -1;
  private readonly cableSvg: SVGSVGElement;
  /** Single canvas that draws all strip meters (avoids 66 per-strip compositor layers). */
  private readonly meterCanvas: HTMLCanvasElement;
  private meterCtx: CanvasRenderingContext2D | null = null;
  private meterRects: Array<{ x: number; y: number; w: number; h: number } | null> = [];
  private meterRectsDirty = true;
  private lastMixerSelection = '';

  constructor(app: AppCtx) {
    this.app = app;
    this.fxPlacement = app.store.settings.fxPlacement;
    this.root = el('aside', { className: 'panel mixer-panel' });
    const fxToggle = el('button', {
      className: 'btn tiny-btn fx-placement-btn',
      text: `FX: ${fxPlacementLabel(this.fxPlacement)}`,
      type: 'button',
      title: 'Insert panel placement - Auto, Right, Below',
    });
    fxToggle.addEventListener('click', () => {
      this.fxPlacement = cycleFxPlacement(this.fxPlacement);
      // Persisted with the rest of the settings so profiles keep the choice.
      this.app.store.updateSettings({ fxPlacement: this.fxPlacement });
      this.applyFxPlacement();
    });
    this.fxToggle = fxToggle;
    const head = el('div', { className: 'panel-head' }, [
      el('div', { className: 'panel-title', text: 'Mixer' }),
      el('div', { className: 'panel-actions' }, [fxToggle]),
    ]);
    const body = el('div', { className: 'mixer-body' });
    this.stripHost = el('div', { className: 'mixer-strips' });
    body.append(this.stripHost);

    // Master sits at the far left of the strip rack, before the numbered tracks.
    this.buildMasterStrip();
    for (let i = 0; i < app.store.project.mixerTracks.length; i += 1) {
      this.strips.push(this.buildStrip(i));
    }
    this.cableSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.cableSvg.setAttribute('class', 'mixer-cables');
    this.cableSvg.setAttribute('aria-hidden', 'true');
    this.stripHost.append(this.cableSvg);
    this.meterCanvas = document.createElement('canvas');
    this.meterCanvas.className = 'mixer-meter-canvas';
    this.meterCanvas.setAttribute('aria-hidden', 'true');
    this.meterCtx = this.meterCanvas.getContext('2d');
    this.stripHost.append(this.meterCanvas);

    this.fxHost = el('div', { className: 'mixer-fx' });
    this.fxTitle = el('div', { className: 'fx-title', text: 'FX · Master' });
    this.fxHost.append(this.fxTitle);
    body.append(this.fxHost);
    this.root.append(head, body);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.applyFxPlacement();
        this.drawCables();
        this.meterRectsDirty = true;
      });
      this.resizeObserver.observe(this.root);
    }
    this.stripHost.addEventListener('scroll', () => {
      this.drawCables();
      this.meterRectsDirty = true;
    });
    requestAnimationFrame(() => this.applyFxPlacement());

    app.store.on((topic) => {
      // Mixer state only changes with channels, mixer/project edits, selection
      // (selected strip) and full syncs. Pattern/playlist drags and hover hints
      // do not touch it.
      if (topic !== 'all' && topic !== 'channels' && topic !== 'mixer' && topic !== 'project' && topic !== 'selection') return;
      if (topic === 'selection') {
        const selection = `${app.store.selectedMixerTrack}|${app.store.selectedChannelId}`;
        if (selection === this.lastMixerSelection) return;
        this.lastMixerSelection = selection;
      }
      if (this.fxPlacement !== app.store.settings.fxPlacement) {
        this.fxPlacement = app.store.settings.fxPlacement;
        this.applyFxPlacement();
      }
      this.syncStrips();
      this.renderFx();
      this.renderMaster();
    });
    this.syncStrips();
    this.renderFx();
  }

  private buildStrip(index: number): StripView {
    const root = el('div', { className: 'strip' });
    const number = el('div', { className: 'strip-number', text: String(index + 1) });
    const name = el('div', { className: 'strip-name', text: '', title: 'Double-click to rename track' });
    name.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      this.renameTrack(index);
    });
    const meter = el('div', { className: 'strip-meter' });

    const fader = el('div', { className: 'strip-fader' });
    const handle = el('div', { className: 'strip-fader-handle' });
    fader.append(handle);

    const mute = el('button', { className: 'strip-led mute', text: 'M', type: 'button', title: 'Mute (Ctrl/Alt+click solos)' });
    const solo = el('button', { className: 'strip-led solo', text: 'S', type: 'button', title: 'Solo' });
    const fxCount = el('div', { className: 'strip-fxcount', text: '0 FX' });
    const pan = new Knob({
      label: '',
      size: 30,
      value: 0,
      min: -1,
      max: 1,
      def: 0,
      format: (v) => formatPan(v),
      onStart: () => this.app.store.beginGesture(),
      onChange: (v) => {
        const track = this.app.store.project.mixerTracks[index];
        if (track) track.pan = v;
        this.app.store.touch('mixer');
      },
      onCommit: () => this.app.store.endGesture(),
      onAutomate: () => this.createAutomation({ kind: 'trackPan', track: index }),
      automateLabel: `Pan · ${index + 1}`,
    });

    const routeBtn = el('button', {
      className: 'btn strip-btn strip-route',
      type: 'button',
      title: 'Routing - click for send menu, drag onto another strip to route (Shift-drag = sidechain)',
    }, [icon('route', 12)]);
    const menuBtn = el('button', { className: 'btn strip-btn strip-menu-btn', type: 'button', title: 'Channel management' }, [icon('more', 12)]);
    // Sidechain routing toggle: left-click routes a sidechain to the selected
    // track, right-click opens the full toggleable destination list.
    const scBtn = button('SC', {
      className: 'strip-btn strip-sc',
      title: 'Sidechain - click to route to the selected track, right-click for the list',
    });
    scBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const target = this.app.store.selectedMixerTrack;
      if (target === index || target < 0) {
        const rect = scBtn.getBoundingClientRect();
        openMenu(this.sidechainMenu(index), rect.left, rect.bottom + 2);
        return;
      }
      this.toggleSend(index, target, true);
    });
    scBtn.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openMenu(this.sidechainMenu(index), event.clientX, event.clientY);
    });
    let suppressRouteClick = false;
    routeBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (suppressRouteClick) {
        suppressRouteClick = false;
        return;
      }
      const rect = routeBtn.getBoundingClientRect();
      openMenu(this.routingMenu(index), rect.left, rect.bottom + 2);
    });
    routeBtn.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const startX = event.clientX;
      const startY = event.clientY;
      let dragging = false;
      let hoverTarget: HTMLElement | null = null;
      const setHoverTarget = (target: HTMLElement | null): void => {
        if (hoverTarget === target) return;
        hoverTarget?.classList.remove('is-route-target');
        hoverTarget = target;
        hoverTarget?.classList.add('is-route-target');
      };
      const move = (pointer: PointerEvent): void => {
        if (!dragging && Math.hypot(pointer.clientX - startX, pointer.clientY - startY) > 7) dragging = true;
        if (!dragging) return;
        const element = document.elementFromPoint(pointer.clientX, pointer.clientY);
        const target = element?.closest<HTMLElement>('.strip[data-track]');
        const destination = target ? Number(target.dataset.track) : NaN;
        setHoverTarget(target && Number.isFinite(destination) && destination !== index ? target : null);
      };
      const up = (pointer: PointerEvent): void => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        setHoverTarget(null);
        if (!dragging) return;
        suppressRouteClick = true;
        const element = document.elementFromPoint(pointer.clientX, pointer.clientY);
        const target = element?.closest<HTMLElement>('.strip[data-track]');
        const destination = target ? Number(target.dataset.track) : NaN;
        if (Number.isFinite(destination) && destination !== index) {
          this.createSend(index, destination, pointer.shiftKey);
        }
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    menuBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const rect = menuBtn.getBoundingClientRect();
      openMenu(this.trackMenu(index), rect.left, rect.bottom + 2);
    });
    const flRoute = el('button', {
      className: 'strip-fl-route',
      type: 'button',
      title: 'Routing: Click to route selected track here · Right-click for Route Only / Sidechain',
    }, [icon('triangle-up', 10)]);
    flRoute.addEventListener('click', (event) => {
      event.stopPropagation();
      const srcIdx = this.app.store.selectedMixerTrack;
      if (srcIdx === index) return;
      const tracks = this.app.store.project.mixerTracks;
      const src = tracks[srcIdx];
      if (!src) return;
      const hasAudio = src.sends.some((s) => s.track === index && !s.sidechain);
      if (hasAudio) {
        this.app.store.edit((p) => unrouteTrack(p.mixerTracks, srcIdx, index, false), 'Unroute track');
      } else {
        if (sendCreatesCycle(tracks, srcIdx, index)) {
          this.app.toast('Cannot route: would create a feedback loop');
          return;
        }
        this.app.store.edit((p) => {
          routeToTrack(p.mixerTracks, srcIdx, index, 1, p.nextId++);
        }, 'Route to track');
      }
      this.app.engine.sync(this.app.store.project);
      this.syncStrips();
      this.renderFx();
    });
    flRoute.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const srcIdx = this.app.store.selectedMixerTrack;
      if (srcIdx === index) return;
      const tracks = this.app.store.project.mixerTracks;
      const src = tracks[srcIdx];
      if (!src) return;
      const blocked = sendCreatesCycle(tracks, srcIdx, index);
      const existingSend = src.sends.find((s) => s.track === index);
      const run = (label: string, fn: (p: typeof this.app.store.project) => void): void => {
        this.app.store.edit(fn, label);
        this.app.engine.sync(this.app.store.project);
        this.syncStrips();
        this.renderFx();
      };
      openMenu(
        [
          {
            label: 'Route to this track',
            disabled: blocked,
            action: () => run('Route to track', (p) => { routeToTrack(p.mixerTracks, srcIdx, index, 1, p.nextId++); }),
          },
          {
            label: 'Route to this track only',
            disabled: blocked,
            action: () => run('Route to track only', (p) => { routeToTrackOnly(p.mixerTracks, srcIdx, index, 1, p.nextId++); }),
          },
          { separator: true },
          {
            label: 'Sidechain to this track',
            action: () => run('Sidechain to track', (p) => { sidechainToTrack(p.mixerTracks, srcIdx, index, 1, p.nextId++); }),
          },
          {
            label: 'Sidechain to this track only',
            action: () => run('Sidechain to track only', (p) => { sidechainToTrackOnly(p.mixerTracks, srcIdx, index, 1, p.nextId++); }),
          },
          ...(existingSend
            ? [
                { separator: true } as MenuItem,
                {
                  label: 'Pre-fader send',
                  checked: existingSend.preFader === true,
                  action: () =>
                    run('Toggle pre-fader', (p) => {
                      const s = p.mixerTracks[srcIdx]?.sends.find((cand) => cand.track === index);
                      if (s) s.preFader = !s.preFader;
                    }),
                },
                {
                  label: 'Disconnect',
                  action: () => run('Disconnect route', (p) => unrouteTrack(p.mixerTracks, srcIdx, index)),
                },
              ]
            : []),
        ],
        event.clientX,
        event.clientY,
      );
    });
    // other-DAW-style send-level knob for the currently selected source track.
    const flSendWrap = el('div', { className: 'strip-fl-send', title: 'Send level from the selected track' });
    flSendWrap.style.display = 'none';
    const flSend = new Knob({
      label: '',
      size: 22,
      value: 0.5,
      min: 0,
      max: 1,
      def: 0.5,
      format: (v) => `${Math.round(v * 100)}%`,
      onStart: () => this.app.store.beginGesture('mixer', 'Send level'),
      onChange: (v) => {
        const srcIdx = this.app.store.selectedMixerTrack;
        const src = this.app.store.project.mixerTracks[srcIdx];
        const send = src?.sends.find((s) => s.track === index);
        if (!send) return;
        send.amount = v;
        this.app.store.touch('mixer');
      },
      onCommit: () => this.app.store.endGesture(),
    });
    flSendWrap.append(flSend.el);

    root.dataset.track = String(index);
    root.append(number, name, meter, fader, pan.el, mute, solo, scBtn, routeBtn, menuBtn, fxCount, flSendWrap, flRoute);
    root.addEventListener('pointerdown', (event) => {
      if ((event.target as HTMLElement).closest('.knob')) return;
      this.app.store.selectMixerTrack(index);
    });

    const setFader = (clientY: number): void => {
      const rect = fader.getBoundingClientRect();
      const norm = clamp(1 - (clientY - rect.top) / rect.height, 0, 1);
      const value = norm * 1.5;
      const track = this.app.store.project.mixerTracks[index];
      if (!track) return;
      track.volume = value;
      this.app.store.touch('mixer');
      this.applyFader(index, value);
    };
    fader.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      if (event.button === 1) {
        this.app.store.edit(() => {
          const track = this.app.store.project.mixerTracks[index];
          if (track) track.volume = 0.8;
        });
        this.applyFader(index, 0.8);
        return;
      }
      fader.setPointerCapture(event.pointerId);
      this.app.store.beginGesture();
      setFader(event.clientY);
    });
    fader.addEventListener('pointermove', (event) => {
      if (!fader.hasPointerCapture(event.pointerId)) return;
      setFader(event.clientY);
    });
    const endFader = (event: PointerEvent): void => {
      if (fader.hasPointerCapture(event.pointerId)) fader.releasePointerCapture(event.pointerId);
      this.app.store.endGesture();
    };
    fader.addEventListener('pointerup', endFader);
    fader.addEventListener('pointercancel', endFader);

    mute.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const track = this.app.store.project.mixerTracks[index];
      if (!track) return;
      openMenu(
        [
          { label: 'Mute', checked: track.mute, action: () => this.app.store.edit(() => { track.mute = !track.mute; }) },
          { label: 'Solo', checked: track.solo, action: () => this.app.store.edit(() => { track.solo = !track.solo; }) },
          { separator: true },
          { label: 'Reset volume', action: () => this.app.store.edit(() => { track.volume = 0.8; }) },
        ],
        event.clientX,
        event.clientY,
      );
    });
    mute.addEventListener('click', (event) => {
      const track = this.app.store.project.mixerTracks[index];
      if (!track) return;
      this.app.store.edit(() => {
        if (event.ctrlKey || event.altKey) track.solo = !track.solo;
        else track.mute = !track.mute;
      });
    });
    solo.addEventListener('click', () => {
      this.app.store.edit(() => {
        const track = this.app.store.project.mixerTracks[index];
        if (track) track.solo = !track.solo;
      });
    });
    root.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const track = this.app.store.project.mixerTracks[index];
      if (!track) return;
      this.app.store.selectMixerTrack(index);
      openMenu(
        [
          { label: 'Rename track…', action: () => this.renameTrack(index) },
          { label: 'Mute', checked: track.mute, action: () => this.app.store.edit(() => { track.mute = !track.mute; }) },
          { label: 'Solo', checked: track.solo, action: () => this.app.store.edit(() => { track.solo = !track.solo; }) },
          { separator: true },
          {
            label: track.frozen ? 'Unfreeze track' : 'Freeze / bounce track to audio',
            action: () => void freezeMixerTrack(this.app, index),
          },
          { separator: true },
          {
            label: 'Create automation clip',
            submenu: [
              { label: 'Volume', action: () => this.createAutomation({ kind: 'trackVolume', track: index }) },
              { label: 'Pan', action: () => this.createAutomation({ kind: 'trackPan', track: index }) },
              { label: 'Stereo separation', action: () => this.createAutomation({ kind: 'trackStereoSep', track: index }) },
            ],
          },
          {
            label: 'Send to track',
            submenu: this.app.store.project.mixerTracks
              .map((other, destination) => ({ other, destination }))
              .filter(({ destination }) => destination !== index)
              .map(({ other, destination }) => ({
                label: `${destination + 1}. ${other.name}`,
                disabled:
                  sendCreatesCycle(this.app.store.project.mixerTracks, index, destination) ||
                  track.sends.some((send) => send.track === destination && !send.sidechain),
                action: () => this.createSend(index, destination),
              })),
          },
          {
            label: 'Sidechain to compressor',
            submenu: this.app.store.project.mixerTracks
              .map((other, destination) => ({ other, destination }))
              .filter(({ destination }) => destination !== index)
              .map(({ other, destination }) => ({
                label: `${destination + 1}. ${other.name}`,
                disabled: track.sends.some((send) => send.track === destination && send.sidechain === true),
                action: () => this.createSend(index, destination, true),
              })),
          },
          {
            label: 'Reset volume',
            action: () => this.app.store.edit(() => { track.volume = 0.8; }),
          },
        ],
        event.clientX,
        event.clientY,
      );
    });

    this.stripHost.append(root);
    return { root, name, fader, handle, meter, mute, solo, sc: scBtn, flRoute, flSendWrap, flSend, fxCount, pan, analyserIndex: index };
  }

  private masterStrip: StripView | null = null;

  private buildMasterStrip(): void {
    const root = el('div', { className: 'strip strip-master' });
    const number = el('div', { className: 'strip-number', text: 'M' });
    const name = el('div', { className: 'strip-name', text: 'Master' });
    const meter = el('div', { className: 'strip-meter' });
    const fader = el('div', { className: 'strip-fader' });
    const handle = el('div', { className: 'strip-fader-handle' });
    fader.append(handle);
    const mute = button('M', { className: 'strip-led mute', title: 'Master mute (not wired)' });
    mute.disabled = true;
    const solo = button('S', { className: 'strip-led solo', title: 'Master solo (not wired)' });
    solo.disabled = true;
    const fxCount = el('div', { className: 'strip-fxcount', text: 'OUT' });
    const pan = new Knob({ label: '', size: 30, value: 0, min: -1, max: 1, def: 0, format: (v) => formatPan(v) });
    void pan;
    root.append(number, name, meter, fader, mute, solo, fxCount);
    root.style.opacity = '0.95';
    root.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const project = this.app.store.project;
      const insertMenu: MenuItem[] = project.masterFx.map((fx) => ({
        label: `${FX_DEFS[fx.type].label}${fx.enabled ? '' : ' (bypassed)'}`,
        submenu: [
          { label: 'Edit insert…', action: () => openFxWindow(this.app, -1, fx.id) },
          {
            label: 'Bypass',
            checked: !fx.enabled,
            action: () => {
              this.app.store.edit((p) => {
                const target = p.masterFx.find((candidate) => candidate.id === fx.id);
                if (target) target.enabled = !target.enabled;
              });
            },
          },
          {
            label: 'Remove insert',
            action: () => {
              this.app.store.edit((p) => {
                p.masterFx = p.masterFx.filter((candidate) => candidate.id !== fx.id);
              });
            },
          },
        ],
      }));
      const addItems = FX_TYPES.map((type) => ({
        label: FX_DEFS[type].label,
        action: () => {
          this.app.store.edit((p) => {
            const fx = createFx(type, p.nextId);
            p.nextId += 1;
            p.masterFx.push(fx);
          });
        },
      }));
      openMenu(
        [
          { label: 'Add master insert', submenu: addItems },
          ...(insertMenu.length > 0 ? [{ separator: true } as MenuItem, ...insertMenu] : []),
          { separator: true },
          { label: 'Create automation clip · Master volume', action: () => this.createAutomation({ kind: 'masterVolume' }) },
          { label: 'Reset master volume', action: () => this.app.store.edit((project) => { project.masterVolume = 0.85; }) },
        ],
        event.clientX,
        event.clientY,
      );
    });

    const setMaster = (clientY: number): void => {
      const rect = fader.getBoundingClientRect();
      const norm = clamp(1 - (clientY - rect.top) / rect.height, 0, 1);
      const value = norm * 1.5;
      this.app.store.edit((project) => {
        project.masterVolume = value;
      });
      if (this.masterStrip) this.applyFaderRaw(this.masterStrip, value);
    };
    fader.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      if (event.button === 1) {
        this.app.store.edit((project) => { project.masterVolume = 0.85; });
        if (this.masterStrip) this.applyFaderRaw(this.masterStrip, 0.85);
        return;
      }
      fader.setPointerCapture(event.pointerId);
      setMaster(event.clientY);
    });
    fader.addEventListener('pointermove', (event) => {
      if (!fader.hasPointerCapture(event.pointerId)) return;
      setMaster(event.clientY);
    });
    this.stripHost.append(root);
    this.masterStrip = {
      root,
      name,
      fader,
      handle,
      meter,
      mute,
      solo,
      fxCount,
      pan,
      analyserIndex: -1,
    };
  }

  private createAutomation(target: AutomationTarget): void {
    const store = this.app.store;
    const start = Math.max(0, Math.round(store.transport.position));
    const length = TICKS_PER_BAR * 4;
    let created = 0;
    store.edit((project) => {
      const clip = createAutomationClip(project, {
        target,
        track: freePlaylistTrack(project, start, length),
        start,
        length,
      });
      created = clip.id;
    });
    store.selectedAutomationIds = new Set([created]);
    store.selectedClipIds.clear();
    store.emit('selection');
    this.app.toast(`Automation clip · ${automationTargetLabel(store.project, target)}`);
  }

  private renameTrack(index: number): void {
    const track = this.app.store.project.mixerTracks[index];
    if (!track) return;
    promptText({
      title: 'Rename mixer track',
      label: 'Track name',
      value: track.name,
      confirmLabel: 'Rename',
      validate: (value) => (value.trim() ? null : 'A track needs a name'),
      onAccept: (value) => this.app.store.edit(() => { track.name = value.trim(); }),
    });
  }

  private toggleSend(from: number, to: number, sidechain: boolean): void {
    const store = this.app.store;
    const track = store.project.mixerTracks[from];
    const existing = track?.sends.find((send) => send.track === to && Boolean(send.sidechain) === sidechain);
    if (existing) {
      store.edit((project) => {
        const source = project.mixerTracks[from];
        if (source) source.sends = source.sends.filter((send) => send.id !== existing.id);
      }, 'Remove send');
      this.app.engine.sync(store.project);
      this.app.toast(`Removed ${sidechain ? 'sidechain' : 'send'} ${from + 1} to ${to + 1}`);
      this.renderFx();
      return;
    }
    this.createSend(from, to, sidechain);
  }

  /** Many-to-many mixer routing: any track can send to/from many others. */
  private routingMenu(index: number): MenuItem[] {
    const project = this.app.store.project;
    const track = project.mixerTracks[index];
    if (!track) return [];
    const options = (sidechain: boolean): MenuItem[] =>
      project.mixerTracks.map((other, destination) => ({
        label: `${destination + 1}. ${other.name}`,
        checked: track.sends.some((send) => send.track === destination && Boolean(send.sidechain) === sidechain),
        disabled: destination === index || (!sidechain && sendCreatesCycle(project.mixerTracks, index, destination)),
        action: () => this.toggleSend(index, destination, sidechain),
      }));
    return [
      { label: 'Post-fader send to…', hint: 'Many-to-many - tick as many destinations as you like', submenu: options(false) },
      { label: 'Sidechain send to…', hint: 'Many sources can feed one compressor; one source can feed many', submenu: options(true) },
      { separator: true },
      {
        label: `Remove all sends (${track.sends.length})`,
        disabled: track.sends.length === 0,
        action: () => {
          this.app.store.edit((p) => {
            const source = p.mixerTracks[index];
            if (source) source.sends = [];
          }, 'Clear sends');
          this.app.engine.sync(this.app.store.project);
          this.renderFx();
        },
      },
      { label: 'Mixer routing…', action: () => this.app.store.selectMixerTrack(index) },
    ];
  }

  private trackMenu(index: number): MenuItem[] {
    const track = this.app.store.project.mixerTracks[index];
    if (!track) return [];
    return [
      { label: `Rename ${track.name}…`, action: () => this.renameTrack(index) },
      { label: 'Mute', checked: track.mute, action: () => this.app.store.edit(() => { track.mute = !track.mute; }) },
      { label: 'Solo', checked: track.solo, action: () => this.app.store.edit(() => { track.solo = !track.solo; }) },
      { label: track.frozen ? 'Unfreeze track' : 'Freeze / bounce track to audio', action: () => void freezeMixerTrack(this.app, index) },
      { separator: true },
      { label: 'Routing & sends', submenu: this.routingMenu(index) },
      {
        label: 'Create automation clip',
        submenu: [
          { label: 'Volume', action: () => this.createAutomation({ kind: 'trackVolume', track: index }) },
          { label: 'Pan', action: () => this.createAutomation({ kind: 'trackPan', track: index }) },
        ],
      },
      { separator: true },
      { label: 'Reset volume', action: () => this.app.store.edit(() => { track.volume = 0.8; }) },
    ];
  }

  private createSend(from: number, to: number, sidechain = false): void {
    const store = this.app.store;
    if (!sidechain && sendCreatesCycle(store.project.mixerTracks, from, to)) {
      this.app.toast('That send would create a feedback loop');
      return;
    }
    let id = 0;
    store.edit((project) => {
      const track = project.mixerTracks[from];
      if (!track) return;
      if (track.sends.some((send) => send.track === to && Boolean(send.sidechain) === sidechain)) return;
      id = project.nextId;
      project.nextId += 1;
      track.sends.push(sidechain ? { id, track: to, amount: 0.5, sidechain: true } : { id, track: to, amount: 0.5 });
    });
    if (id !== 0) this.app.toast(sidechain ? `Sidechain ${from + 1} to ${to + 1}` : `Send ${from + 1} to ${to + 1} · 50%`);
    this.renderFx();
  }

  private removeSend(trackIndex: number, sendId: number): void {
    this.app.store.edit((project) => {
      const track = project.mixerTracks[trackIndex];
      if (track) track.sends = track.sends.filter((send) => send.id !== sendId);
    });
    this.renderFx();
  }

  private applyFader(index: number, volume: number): void {
    const strip = this.strips[index];
    if (strip) this.applyFaderRaw(strip, volume);
  }

  private applyFaderRaw(strip: StripView, volume: number): void {
    const norm = clamp(volume / 1.5, 0, 1);
    strip.handle.style.bottom = `${norm * 100}%`;
  }

  private syncStrips(): void {
    const tracks = this.app.store.project.mixerTracks;
    const selectedIdx = this.app.store.selectedMixerTrack;
    const selectedTrack = tracks[selectedIdx];
    tracks.forEach((track, index) => {
      const strip = this.strips[index];
      if (!strip) return;
      const label = track.name;
      if (strip.name.textContent !== label) strip.name.textContent = label;
      strip.root.classList.toggle('is-selected', selectedIdx === index);
      strip.root.classList.toggle('is-muted', track.mute);
      strip.root.classList.toggle('is-frozen', track.frozen === true);
      strip.mute.classList.toggle('is-on', track.mute);
      strip.solo.classList.toggle('is-on', track.solo);
      const sidechainOut = track.sends.some((send) => send.sidechain === true);
      strip.sc?.classList.toggle('is-on', sidechainOut);
      if (strip.sc) strip.sc.title = sidechainOut
        ? `Sidechain out: ${track.sends.filter((send) => send.sidechain).map((send) => send.track + 1).join(', ')}`
        : 'Sidechain - click to route to the selected track, right-click for the list';
      const sidechainIn = tracks.some((candidate) =>
        candidate.sends.some((send) => send.track === index && send.sidechain === true),
      );
      strip.root.classList.toggle('has-sc-in', sidechainIn);
      if (strip.flRoute) {
        const isSelf = selectedIdx === index;
        const audioRoute = !isSelf && selectedTrack?.sends.some((s) => s.track === index && !s.sidechain);
        const scRoute = !isSelf && selectedTrack?.sends.some((s) => s.track === index && s.sidechain === true);
        const blocked = !isSelf && sendCreatesCycle(tracks, selectedIdx, index);
        strip.flRoute.classList.toggle('is-self', isSelf);
        strip.flRoute.classList.toggle('is-routed', Boolean(audioRoute));
        strip.flRoute.classList.toggle('is-sidechain', Boolean(scRoute && !audioRoute));
        strip.flRoute.classList.toggle('is-blocked', Boolean(blocked && !audioRoute));
        strip.flRoute.disabled = isSelf;
      }
      if (strip.flSendWrap && strip.flSend) {
        const send = selectedIdx !== index ? selectedTrack?.sends.find((s) => s.track === index) : undefined;
        strip.flSendWrap.style.display = send ? '' : 'none';
        if (send) {
          strip.flSendWrap.title = `${send.sidechain ? 'Sidechain' : 'Send'} ${Math.round(send.amount * 100)}% from ${selectedIdx + 1}. ${selectedTrack?.name ?? ''} to ${index + 1}. ${track.name}`;
          if (Math.abs(strip.flSend.valueOf - send.amount) > 0.001) strip.flSend.setValue(send.amount, true);
        }
      }
      strip.fxCount.textContent = `${track.fx.length} FX${track.sends.length > 0 ? ` · ${track.sends.length}S` : ''}`;
      strip.fxCount.classList.toggle('has-fx', track.fx.length > 0 || track.sends.length > 0);
      this.applyFaderRaw(strip, track.volume);
      if (Math.abs(strip.pan.valueOf - track.pan) > 0.001) strip.pan.setValue(track.pan, true);
      strip.pan.el.title = `Pan ${formatPan(track.pan)}`;
    });
    if (!this.fxEditing) this.drawCables();
    this.meterRectsDirty = true;
  }

  /** Cache meter well rectangles relative to the scrollable strip host. */
  private updateMeterRects(): void {
    const host = this.stripHost;
    const hostRect = host.getBoundingClientRect();
    const width = Math.max(1, host.scrollWidth);
    const height = Math.max(1, host.scrollHeight);
    if (this.meterCanvas.width !== width || this.meterCanvas.height !== height) {
      this.meterCanvas.width = width;
      this.meterCanvas.height = height;
    }
    this.meterCanvas.style.width = `${width}px`;
    this.meterCanvas.style.height = `${height}px`;
    const rects: Array<{ x: number; y: number; w: number; h: number } | null> = [];
    for (const strip of this.strips) {
      const r = strip.meter.getBoundingClientRect();
      rects.push(r.width > 0 ? { x: r.left - hostRect.left, y: r.top - hostRect.top, w: r.width, h: r.height } : null);
    }
    if (this.masterStrip) {
      const r = this.masterStrip.meter.getBoundingClientRect();
      rects.push(r.width > 0 ? { x: r.left - hostRect.left, y: r.top - hostRect.top, w: r.width, h: r.height } : null);
    } else {
      rects.push(null);
    }
    this.meterRects = rects;
    this.meterRectsDirty = false;
  }

  /** Draw every strip meter on the shared canvas in one pass. */
  private drawMeters(): void {
    const ctx = this.meterCtx;
    if (!ctx) return;
    if (this.meterRectsDirty) this.updateMeterRects();
    const rects = this.meterRects;
    ctx.clearRect(0, 0, this.meterCanvas.width, this.meterCanvas.height);
    const count = this.strips.length;
    for (let i = 0; i <= count; i += 1) {
      const strip = i < count ? this.strips[i]! : this.masterStrip;
      const rect = rects[i];
      if (!strip || !rect) continue;
      const level = strip.lastLevel ?? 0;
      if (level <= 0.001) continue;
      const { x, y, w, h } = rect;
      const clamped = Math.max(0, Math.min(1, level));
      const g1 = Math.min(clamped, 0.72) * h;
      if (g1 > 0) {
        ctx.fillStyle = C.green;
        ctx.fillRect(x, y + h - g1, w, g1);
      }
      if (clamped > 0.72) {
        const g2 = (Math.min(clamped, 0.88) - 0.72) * h;
        if (g2 > 0) {
          ctx.fillStyle = C.accent;
          ctx.fillRect(x, y + h - (0.72 * h + g2), w, g2);
        }
      }
      if (clamped > 0.88) {
        const g3 = (clamped - 0.88) * h;
        if (g3 > 0) {
          ctx.fillStyle = C.red;
          ctx.fillRect(x, y + h - (0.88 * h + g3), w, g3);
        }
      }
      if (strip.lastClipped) {
        ctx.fillStyle = C.red;
        ctx.fillRect(x, y, w, 2);
      }
      // Peak cap line.
      const py = y + h - clamped * h - 2;
      ctx.fillStyle = rgba(C.text, 0.75);
      ctx.fillRect(x, Math.max(y, py), w, 2);
    }
  }

  /** Draw other-DAW-style routing cables from the selected track to its send destinations. */
  private drawCables(): void {
    const svg = this.cableSvg;
    if (!svg) return;
    const host = this.stripHost;
    const hostRect = host.getBoundingClientRect();
    const width = host.scrollWidth;
    const height = host.scrollHeight;
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (width <= 0 || height <= 0) return;
    const selected = this.app.store.selectedMixerTrack;
    const tracks = this.app.store.project.mixerTracks;
    const srcTrack = tracks[selected];
    const srcStrip = this.strips[selected];
    if (!srcTrack || !srcStrip) return;
    const srcRect = srcStrip.root.getBoundingClientRect();
    const x1 = srcRect.left - hostRect.left + srcRect.width / 2;
    const y1 = srcRect.bottom - hostRect.top - 6;
    for (const send of srcTrack.sends) {
      const destStrip = this.strips[send.track];
      if (!destStrip) continue;
      const destRect = destStrip.root.getBoundingClientRect();
      const x2 = destRect.left - hostRect.left + destRect.width / 2;
      const y2 = destRect.bottom - hostRect.top - 6;
      const bend = Math.max(14, Math.abs(x2 - x1) * 0.25);
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute(
        'd',
        `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 + bend}, ${x2} ${y2}`,
      );
      path.setAttribute('class', send.sidechain ? 'mixer-cable is-sidechain' : 'mixer-cable');
      path.setAttribute('stroke-width', String(1 + send.amount * 2.5));
      svg.append(path);
    }
  }

  private renderMaster(): void {
    if (!this.masterStrip) return;
    this.applyFaderRaw(this.masterStrip, this.app.store.project.masterVolume);
    const count = this.app.store.project.masterFx.length;
    this.masterStrip.fxCount.textContent = count > 0 ? `${count} FX` : 'OUT';
    this.masterStrip.fxCount.title = 'Right-click the master strip for inserts';
  }

  // ---- FX rack ------------------------------------------------------------

  private applyFxPlacement(): void {
    const rect = this.root.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const effective = resolveFxPlacement(this.fxPlacement, rect.width, rect.height);
    this.effectivePlacement = effective;
    this.root.classList.toggle('fx-right', effective === 'right');
    this.root.classList.toggle('fx-below', effective === 'below');
    if (this.fxToggle) {
      this.fxToggle.textContent = `FX: ${fxPlacementLabel(this.fxPlacement)}`;
      this.fxToggle.title = `Insert panel placement: ${fxPlacementLabel(this.fxPlacement)} (currently ${effective})`;
    }
  }

  debug(): Record<string, unknown> {
    const rect = this.fxToggle?.getBoundingClientRect();
    return {
      mode: this.fxPlacement,
      effective: this.effectivePlacement,
      toggle: rect
        ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
        : null,
    };
  }

  private fxSignature = '';

  private renderFx(): void {
    if (this.fxEditing) return;
    const trackIndex = this.app.store.selectedMixerTrack;
    const track = this.app.store.project.mixerTracks[trackIndex];
    if (!track) return;
    this.fxTitle.textContent = `${trackIndex + 1} · ${track.name} - inserts`;
    // Only rebuild the FX/send DOM when its structure actually changes. Store
    // emits fire on every touch() (knob drags, meter updates, automation), and
    // rebuilding the whole rack per emit was a major main-thread churn source.
    const signature =
      `${trackIndex}:${track.name}:${track.routeToMaster !== false ? 1 : 0}:${track.reversePolarity ? 1 : 0}:${track.swapStereo ? 1 : 0}|` +
      track.fx.map((fx) => `${fx.id}:${fx.type}:${fx.enabled ? 1 : 0}`).join(',') +
      '|' +
      track.sends.map((s) => `${s.id}:${s.track}:${s.sidechain ? 1 : 0}:${s.preFader ? 1 : 0}`).join(',');
    if (signature === this.fxSignature) return;
    this.fxSignature = signature;
    this.fxHost.querySelectorAll('.fx-list, .fx-empty, .fx-add, .send-list, .mixer-track-props').forEach((node) => node.remove());
    this.sidechainDuckEl = null;

    // DAW Track Properties bar: Master Route, Stereo Separation, Polarity, Swap L/R
    const propsBar = el('div', { className: 'mixer-track-props' });
    const masterBtn = el('button', {
      className: `btn tiny-btn ${track.routeToMaster !== false ? 'is-on' : ''}`.trim(),
      text: track.routeToMaster !== false ? 'Master' : 'Bus Only',
      type: 'button',
      title: 'Toggle routing to Master bus (off = submix/bus routing only)',
    });
    masterBtn.addEventListener('click', () => {
      this.app.store.edit(() => {
        track.routeToMaster = track.routeToMaster === false;
      }, 'Toggle Master route');
      this.app.engine.sync(this.app.store.project);
      this.renderFx();
    });
    const sepKnob = new Knob({
      label: 'Sep',
      size: 26,
      value: track.stereoSep ?? 0,
      min: -1,
      max: 1,
      def: 0,
      format: (v) => (Math.abs(v) < 0.01 ? '0%' : v < 0 ? `${Math.round(-v * 100)}% M` : `${Math.round(v * 100)}% W`),
      onStart: () => {
        this.fxEditing = true;
        this.app.store.beginGesture('mixer', 'Stereo separation');
      },
      onChange: (v) => {
        track.stereoSep = v;
        this.app.store.touch('mixer');
      },
      onCommit: () => {
        this.fxEditing = false;
        this.app.store.endGesture();
      },
    });
    const polBtn = el('button', {
      className: `btn tiny-btn ${track.reversePolarity ? 'is-on' : ''}`.trim(),
      text: 'Ø',
      type: 'button',
      title: 'Reverse polarity (phase invert)',
    });
    polBtn.addEventListener('click', () => {
      this.app.store.edit(() => { track.reversePolarity = !track.reversePolarity; }, 'Reverse polarity');
      this.app.engine.sync(this.app.store.project);
      this.renderFx();
    });
    const swapBtn = el('button', {
      className: `btn tiny-btn ${track.swapStereo ? 'is-on' : ''}`.trim(),
      type: 'button',
      title: 'Swap left and right channels',
    }, [icon('swap', 12)]);
    swapBtn.addEventListener('click', () => {
      this.app.store.edit(() => { track.swapStereo = !track.swapStereo; }, 'Swap stereo');
      this.app.engine.sync(this.app.store.project);
      this.renderFx();
    });
    propsBar.append(masterBtn, sepKnob.el, polBtn, swapBtn);
    this.fxHost.append(propsBar);

    const list = el('div', { className: 'fx-list' });
    if (track.fx.length === 0) {
      list.append(el('div', { className: 'fx-empty', text: '-' }));
    }
    track.fx.forEach((fx, index) => {
      const def = FX_DEFS[fx.type];
      const row = el('div', { className: `fx-row ${fx.enabled ? '' : 'is-bypassed'}`.trim() });
      const power = el('button', {
        className: `fx-power ${fx.enabled ? 'is-on' : ''}`.trim(),
        text: fx.enabled ? 'ON' : 'OFF',
        type: 'button',
        title: 'Bypass / enable insert',
      });
      power.addEventListener('click', (event) => {
        event.stopPropagation();
        this.app.store.edit(() => {
          fx.enabled = !fx.enabled;
        });
      });
      const name = el('button', {
        className: 'fx-row-name',
        text: def.label,
        type: 'button',
        title: 'Open insert editor (double-click)',
      });
      name.addEventListener('click', (event) => {
        event.stopPropagation();
        openFxWindow(this.app, trackIndex, fx.id);
      });
      const volume = new Knob({
        label: '',
        size: 26,
        value: fx.gain,
        min: 0,
        max: 1.5,
        def: 1,
        format: (value) => `${Math.round(value * 100)}%`,
        onStart: () => {
          this.fxEditing = true;
          this.app.store.beginGesture();
        },
        onChange: (value) => {
          const target = this.app.store.project.mixerTracks[trackIndex]?.fx.find((candidate) => candidate.id === fx.id);
          if (!target) return;
          target.gain = value;
          this.app.store.touch('mixer');
        },
        onCommit: () => {
          this.fxEditing = false;
          this.app.store.endGesture();
        },
        onAutomate: () => this.createAutomation({ kind: 'fxGain', track: trackIndex, fxId: fx.id }),
        automateLabel: `${FX_DEFS[fx.type].label} gain · ${trackIndex + 1}`,
      });
      const remove = el('button', { className: 'fx-remove', text: '×', type: 'button', title: 'Remove insert' });
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        this.removeFx(trackIndex, fx.id);
      });
      row.append(power, name, volume.el, remove);
      row.addEventListener('dblclick', () => openFxWindow(this.app, trackIndex, fx.id));
      row.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const chainTargets: MenuItem[] = [];
        this.app.store.project.mixerTracks.forEach((target, targetIndex) => {
          if (targetIndex === trackIndex) return;
          chainTargets.push({
            label: `${targetIndex + 1} · ${target.name}`,
            action: () => this.copyFxChain(trackIndex, targetIndex),
          });
        });
        openMenu(
          [
            { label: 'Open editor', action: () => openFxWindow(this.app, trackIndex, fx.id) },
            {
              label: fx.enabled ? 'Bypass insert' : 'Enable insert',
              action: () => this.app.store.edit(() => { fx.enabled = !fx.enabled; }),
            },
            { separator: true },
            { label: 'Reset volume', action: () => this.app.store.edit(() => { fx.gain = 1; }) },
            { label: 'Copy insert chain to…', submenu: chainTargets },
            { label: 'Remove insert', action: () => this.removeFx(trackIndex, fx.id) },
          ],
          event.clientX,
          event.clientY,
        );
      });
      row.draggable = true;
      row.dataset.fxIndex = String(index);
      row.addEventListener('dragstart', (event) => {
        if ((event.target as HTMLElement).closest('button, .knob, input, select, canvas')) {
          event.preventDefault();
          return;
        }
        this.fxDragFrom = index;
        this.fxDropAt = null;
        event.dataTransfer?.setData('text/plain', String(index));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
        row.classList.add('is-dragging');
      });
      row.addEventListener('dragend', () => {
        row.classList.remove('is-dragging');
        this.clearFxDrop();
      });
      row.addEventListener('dragover', (event) => {
        if (this.fxDragFrom === null) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        const rect = row.getBoundingClientRect();
        const before = event.clientY < rect.top + rect.height / 2;
        this.fxDropAt = index + (before ? 0 : 1);
        this.markFxDrop(index, before);
      });
      row.addEventListener('drop', (event) => {
        if (this.fxDragFrom === null) return;
        event.preventDefault();
        this.commitFxDrop();
      });
      list.append(row);
    });
    list.addEventListener('dragover', (event) => {
      if (this.fxDragFrom === null || event.target !== list) return;
      event.preventDefault();
      this.fxDropAt = track.fx.length;
      this.clearFxDropClasses();
    });
    list.addEventListener('drop', (event) => {
      if (this.fxDragFrom === null || event.target !== list) return;
      event.preventDefault();
      this.commitFxDrop();
    });
    this.fxHost.append(list);

    const addBtn = button('+ Add FX', { className: 'btn small-btn' });
    addBtn.addEventListener('click', (event) => this.openFxMenu(event, trackIndex));
    this.fxHost.append(el('div', { className: 'fx-add' }, [addBtn]));

    const sends = el('div', { className: 'send-list' });
    sends.append(el('div', { className: 'send-title', text: `Sends${track.sends.length > 0 ? ` · ${track.sends.length}` : ''}` }));
    for (const send of track.sends) {
      const destination = this.app.store.project.mixerTracks[send.track];
      const chip = el('div', { className: 'send-chip' });
      chip.title = send.sidechain
        ? `Sidechain send to ${destination?.name ?? send.track + 1} (feeds compressors, not audible)`
        : `Post-fader send to ${destination?.name ?? send.track + 1}`;
      chip.classList.toggle('is-sidechain', send.sidechain === true);
      const knob = new Knob({
        label: `${send.track + 1}${send.sidechain ? ' SC' : ''}`,
        size: 32,
        value: send.amount,
        min: 0,
        max: 1,
        def: 0.5,
        format: (value) => `${Math.round(value * 100)}%`,
        onStart: () => {
          this.fxEditing = true;
          this.app.store.beginGesture();
        },
        onChange: (value) => {
          const target = this.app.store.project.mixerTracks[trackIndex]?.sends.find((candidate) => candidate.id === send.id);
          if (!target) return;
          target.amount = value;
          this.app.store.touch('mixer');
        },
        onCommit: () => {
          this.fxEditing = false;
          this.app.store.endGesture();
        },
        onAutomate: () => this.createAutomation({ kind: 'sendAmount', track: trackIndex, sendId: send.id }),
        automateLabel: `Send to ${send.track + 1}${send.sidechain ? ' SC' : ''}`,
      });
      const remove = el('button', { className: 'fx-remove', text: '×', type: 'button', title: 'Remove send' });
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        this.removeSend(trackIndex, send.id);
      });
      chip.append(knob.el, remove);
      sends.append(chip);
    }
    this.fxHost.append(sends);
    this.buildSidechainRouting(trackIndex);
  }

  /**
   * Sidechain input routing for the selected track: every source that feeds
   * this track's compressor, with its send level, plus an add-source menu.
   * This is the mixer-side counterpart to the compressor's detector.
   */
  private buildSidechainRouting(trackIndex: number): void {
    const project = this.app.store.project;
    const destination = project.mixerTracks[trackIndex];
    if (!destination) return;
    const inputs: Array<{ source: number; sendId: number; amount: number }> = [];
    project.mixerTracks.forEach((track, source) => {
      for (const send of track.sends) {
        if (send.track !== trackIndex || !send.sidechain) continue;
        inputs.push({ source, sendId: send.id, amount: send.amount });
      }
    });
    const section = el('div', { className: 'send-list sidechain-list' });
    const head = el('div', { className: 'send-title sidechain-title' });
    head.append(el('span', { text: `Sidechain in${inputs.length ? ` · ${inputs.length}` : ''}` }));
    const duckWrap = el('div', { className: 'sc-duck', title: 'Detector duck amount' });
    const duckFill = el('i');
    duckWrap.append(duckFill);
    head.append(duckWrap);
    section.append(head);
    this.sidechainDuckEl = duckFill;
    for (const input of inputs) {
      const source = project.mixerTracks[input.source];
      const chip = el('div', { className: 'send-chip is-sidechain' });
      chip.title = `${source?.name ?? `Track ${input.source + 1}`} to compressor on ${destination.name}`;
      const knob = new Knob({
        label: `${input.source + 1} SC`,
        size: 30,
        value: input.amount,
        min: 0,
        max: 1,
        def: 0.5,
        format: (value) => `${Math.round(value * 100)}%`,
        onStart: () => {
          this.fxEditing = true;
          this.app.store.beginGesture();
        },
        onChange: (value) => {
          const send = this.app.store.project.mixerTracks[input.source]?.sends.find((candidate) => candidate.id === input.sendId);
          if (!send) return;
          send.amount = value;
          this.app.store.touch('mixer');
        },
        onCommit: () => {
          this.fxEditing = false;
          this.app.store.endGesture();
        },
      });
      const remove = el('button', { className: 'fx-remove', text: '×', type: 'button', title: 'Remove sidechain source' });
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        this.app.store.edit((p) => {
          const track = p.mixerTracks[input.source];
          if (track) track.sends = track.sends.filter((candidate) => candidate.id !== input.sendId);
        });
        this.renderFx();
      });
      chip.append(knob.el, remove);
      section.append(chip);
    }
    const add = el('button', { className: 'btn small-btn sidechain-add', text: '+', type: 'button', title: 'Add sidechain source' });
    add.addEventListener('click', (event) => {
      event.stopPropagation();
      openMenu(this.sidechainSourceMenu(trackIndex), event.clientX, event.clientY);
    });
    section.append(add);
    this.fxHost.append(section);
  }

  /** Toggleable list of every track that can feed this track's sidechain. */
  private sidechainSourceMenu(trackIndex: number): MenuItem[] {
    const project = this.app.store.project;
    return project.mixerTracks
      .map((track, source) => ({ track, source }))
      .filter(({ source }) => source !== trackIndex)
      .map(({ track, source }) => ({
        label: `${source + 1}. ${track.name}`,
        checked: track.sends.some((send) => send.track === trackIndex && send.sidechain),
        action: () => this.toggleSend(source, trackIndex, true),
      }));
  }

  /** Toggleable list of sidechain destinations for this track. */
  private sidechainMenu(from: number): MenuItem[] {
    const project = this.app.store.project;
    const track = project.mixerTracks[from];
    if (!track) return [];
    const anySidechain = project.mixerTracks.some((candidate) =>
      candidate.sends.some((send) => send.sidechain === true),
    );
    return [
      ...project.mixerTracks
        .map((other, destination) => ({ other, destination }))
        .filter(({ destination }) => destination !== from)
        .map(({ other, destination }) => ({
          label: `${destination + 1}. ${other.name}`,
          checked: track.sends.some((send) => send.track === destination && send.sidechain === true),
          action: () => this.toggleSend(from, destination, true),
        })),
      ...(anySidechain
        ? ([
            { separator: true },
            {
              label: 'Clear all sidechains',
              action: () => {
                this.app.store.edit((p) => {
                  for (const candidate of p.mixerTracks) candidate.sends = candidate.sends.filter((send) => !send.sidechain);
                }, 'Clear sidechains');
                this.app.engine.sync(this.app.store.project);
                this.renderFx();
              },
            },
          ] satisfies MenuItem[])
        : []),
    ];
  }

  private clearFxDropClasses(): void {
    this.fxHost.querySelectorAll('.fx-row').forEach((row) => {
      row.classList.remove('drop-before', 'drop-after');
    });
  }

  private markFxDrop(index: number, before: boolean): void {
    this.clearFxDropClasses();
    const row = this.fxHost.querySelectorAll<HTMLElement>('.fx-row')[index];
    if (!row) return;
    row.classList.toggle('drop-before', before);
    row.classList.toggle('drop-after', !before);
  }

  private clearFxDrop(): void {
    this.fxDragFrom = null;
    this.fxDropAt = null;
    this.clearFxDropClasses();
  }

  private commitFxDrop(): void {
    const from = this.fxDragFrom;
    const to = this.fxDropAt;
    this.clearFxDrop();
    if (from === null || to === null) return;
    const trackIndex = this.app.store.selectedMixerTrack;
    let moved = false;
    this.app.store.edit((project) => {
      const track = project.mixerTracks[trackIndex];
      if (!track) return;
      const next = moveItem(track.fx, from, to);
      moved = next.some((fx, index) => fx !== track.fx[index]);
      if (moved) track.fx = next;
    });
    if (moved) {
      this.app.toast('Insert order updated');
      this.renderFx();
    }
  }

  private removeFx(trackIndex: number, fxId: number): void {
    this.app.store.edit((project) => {
      const track = project.mixerTracks[trackIndex];
      if (track) track.fx = track.fx.filter((candidate) => candidate.id !== fxId);
    });
    this.renderFx();
  }

  /** Replace another track's insert chain with a fresh-id copy of this track's chain. */
  private copyFxChain(from: number, to: number): void {
    const source = this.app.store.project.mixerTracks[from];
    const target = this.app.store.project.mixerTracks[to];
    if (!source || !target || from === to) return;
    this.app.store.edit((project) => {
      const src = project.mixerTracks[from];
      const dst = project.mixerTracks[to];
      if (!src || !dst) return;
      dst.fx = src.fx.map((insert) => ({ ...structuredClone(insert), id: project.nextId++ }));
    }, `Copy inserts to ${target.name}`);
    this.app.toast(`Copied ${source.fx.length} insert(s) to ${target.name}`);
    this.renderFx();
  }

  private openFxMenu(event: MouseEvent, trackIndex: number): void {
    const items = FX_TYPES.map((type) => ({
      label: FX_DEFS[type].label,
      action: () => {
        const fx = this.app.store.edit((project) => {
          const track = project.mixerTracks[trackIndex];
          if (!track) return null;
          const created = createFx(type as FxType, project.nextId);
          project.nextId += 1;
          track.fx.push(created);
          return created;
        });
        if (!fx) return;
        openFxWindow(this.app, trackIndex, fx.id);
        this.renderFx();
      },
    }));
    openMenu(items, event.clientX, event.clientY);
  }

  /** Update meters at ~30 Hz; DOM writes only when values actually change. */
  frame(now: number): void {
    if (!this.app.engine.ready) return;
    const duck = this.app.engine.sidechainDuck(this.app.store.selectedMixerTrack);
    const duckWidth = Math.round(Math.max(0, Math.min(1, 1 - duck)) * 100);
    if (this.sidechainDuckEl && duckWidth !== this.lastDuckWidth) {
      this.lastDuckWidth = duckWidth;
      this.sidechainDuckEl.style.width = `${duckWidth}%`;
    }
    for (const strip of this.strips) {
      const ducked = this.app.engine.sidechainDuck(strip.analyserIndex) < 0.97;
      if (ducked !== strip.lastDucked) {
        strip.lastDucked = ducked;
        strip.root.classList.toggle('is-ducked', ducked);
      }
    }
    if (now - this.lastMeterTime < 33) return;
    this.lastMeterTime = now;
    for (const strip of this.strips) {
      const graphStrip = this.app.engine.graph?.trackStrips[strip.analyserIndex];
      const prevPeak = this.meterPeaks[strip.analyserIndex] ?? 0;
      if (graphStrip && !graphStrip.active && prevPeak === 0) continue;
      const analyser = this.app.engine.trackAnalyser(strip.analyserIndex);
      if (!analyser) continue;
      const peak = readPeak(analyser, this.meterBuf);
      const next = Math.max(peak, prevPeak * 0.86);
      this.meterPeaks[strip.analyserIndex] = next < 1e-4 ? 0 : next;
      this.drawMeter(strip, this.meterPeaks[strip.analyserIndex] ?? 0);
    }
    if (this.masterStrip) {
      const analyser = this.app.engine.masterAnalyser;
      if (analyser) {
        const peak = readPeak(analyser, this.meterBuf);
        const next = Math.max(peak, (this.meterPeaks[MIXER_TRACK_COUNT] ?? 0) * 0.86);
        this.meterPeaks[MIXER_TRACK_COUNT] = next < 1e-4 ? 0 : next;
        this.drawMeter(this.masterStrip, this.meterPeaks[MIXER_TRACK_COUNT] ?? 0);
      }
    }
    this.drawMeters();
  }

  private drawMeter(strip: StripView, peak: number): void {
    const level = meterScale(peak);
    strip.lastLevel = level;
    strip.lastClipped = peak > 0.99;
  }
}
