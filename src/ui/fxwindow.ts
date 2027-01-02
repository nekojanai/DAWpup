import type { AppCtx } from '../app/actions';
import { FX_DEFS, formatParamValue } from '../core/fx';
import type { Fx, Project } from '../core/types';
import { el } from './dom';
import { icon } from './icons';
import { Knob } from './knob';
import { openMenu } from './menu';
import { automateNow } from './automationmenu';
import { arrayBufferToBase64 } from '../core/base64';
import { promptText } from './dialog';
import { applyPreset, presetsForType, readUserPresets, saveUserPreset, type FxPreset } from '../core/fxPresets';
import { clampDetectorHpf } from '../core/routing';
import { GB_TIME_PRESETS, GB_VOLUME_PRESETS, gbDecode, gbEncode, gbEval, type GbEnvelope, type GbPoint } from '../core/grossbeat';
import { EQ_BANDS, eqResponseDb, type EqBand } from '../core/eq';
import { PPQ } from '../core/constants';
import { C, rgba } from './theme';

const MAX_WASM_BYTES = 1_500_000;

interface OpenFxWindow {
  root: HTMLDivElement;
  close: () => void;
}

const windows = new Map<string, OpenFxWindow>();
let cascade = 0;

/** Remembered FX editor positions, keyed by effect type. */
const FX_POS_KEY = 'dawpup.fxwindow.pos.v1';

function readFxPositions(): Record<string, { left: number; top: number }> {
  try {
    const raw = localStorage.getItem(FX_POS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, { left: number; top: number }>) : {};
  } catch {
    return {};
  }
}

function saveFxPosition(type: string, left: number, top: number): void {
  try {
    const all = readFxPositions();
    all[type] = { left: Math.round(left), top: Math.round(top) };
    localStorage.setItem(FX_POS_KEY, JSON.stringify(all));
  } catch {
    // Position persistence is best-effort.
  }
}

/**
 * Floating insert editor, opened by double-clicking an insert row or its context
 * menu. Non-modal like the channel/synth windows, with a real volume knob, a
 * bypass switch and one knob per effect parameter.
 */
export function openFxWindow(app: AppCtx, trackIndex: number, fxId: number): void {
  const key = `${trackIndex}:${fxId}`;
  const existing = windows.get(key);
  if (existing) {
    existing.root.style.zIndex = String(400 + ++cascade);
    existing.root.classList.remove('is-hidden');
    return;
  }
  const isMaster = trackIndex < 0;
  const fxList = (project: Project): Fx[] => (isMaster ? project.masterFx : project.mixerTracks[trackIndex]?.fx ?? []);
  const findFx = (project: Project): Fx | undefined => fxList(project).find((candidate) => candidate.id === fxId);
  const fx = findFx(app.store.project);
  if (!fx) return;

  const root = el('div', { className: 'fx-window' });
  if (fx.type === 'grossbeat') root.classList.add('fx-window-gb');
  if (fx.type === 'delay' || fx.type === 'pingpong') root.classList.add('fx-window-d3');
  if (fx.type === 'reverb') root.classList.add('fx-window-rev');
  if (fx.type === 'limiter' || fx.type === 'compressor') root.classList.add('fx-window-lim');
  if (fx.type === 'eq3') root.classList.add('fx-window-eq');
  const head = el('div', { className: 'fx-win-head' });
  const title = el('div', { className: 'fx-win-title' });
  const power = el('button', { className: 'fx-win-power', type: 'button', title: 'Bypass / enable insert' });
  const closeBtn = el('button', { className: 'fx-win-close', type: 'button', title: 'Close insert editor' }, [icon('close', 12)]);
  const body = el('div', { className: 'fx-win-body' });
  head.append(title, power, closeBtn);
  root.append(head, body);
  document.body.append(root);

  const wide = fx.type === 'grossbeat';
  const left = wide
    ? Math.max(8, Math.floor((window.innerWidth - Math.min(780, window.innerWidth - 16)) / 2))
    : Math.max(8, window.innerWidth - 380);
  const top = wide ? 8 : 90 + (windows.size % 6) * 26;
  // Reopen where the user last dragged this effect type (clamped to the viewport).
  const savedPos = readFxPositions()[fx.type];
  const restoredLeft =
    savedPos && Number.isFinite(savedPos.left) && Number.isFinite(savedPos.top)
      ? Math.max(0, Math.min(window.innerWidth - 120, savedPos.left))
      : left;
  const restoredTop =
    savedPos && Number.isFinite(savedPos.left) && Number.isFinite(savedPos.top)
      ? Math.max(0, Math.min(window.innerHeight - 60, savedPos.top))
      : top;
  root.style.left = `${restoredLeft}px`;
  root.style.top = `${restoredTop}px`;
  root.style.zIndex = String(400 + ++cascade);

  const knobs = new Map<string, Knob>();
  const ottValueEls = new Map<string, { el: HTMLElement; format: (value: number) => string }>();
  const ottMeterEls: Array<{
    value: HTMLElement;
    slider: HTMLElement;
    zone: HTMLElement;
    threshold: HTMLElement;
    level: HTMLElement;
    result: HTMLElement;
    meterIndex: number;
    paramKey: string;
  }> = [];
  let ottTimer: number | null = null;
  let gbRefresh: (() => void) | null = null;
  let gbTimer: number | null = null;
  let delayRefresh: (() => void) | null = null;
  let reverbRefresh: (() => void) | null = null;
  let limiterRefresh: (() => void) | null = null;
  let eqRefresh: (() => void) | null = null;
  let limiterTimer: number | null = null;
  let eqTimer: number | null = null;
  let gbResizeObserver: ResizeObserver | null = null;
  let sidechainRefresh: (() => void) | null = null;
  const render = (): void => {
    const current = findFx(app.store.project);
    if (!current) {
      close();
      return;
    }
    sidechainRefresh?.();
    const channelName = isMaster
      ? 'Master'
      : `${trackIndex + 1} · ${app.store.project.mixerTracks[trackIndex]?.name ?? 'Track'}`;
    title.textContent = `${FX_DEFS[current.type].label} - ${channelName}`;
    power.textContent = current.enabled ? 'ON' : 'OFF';
    power.classList.toggle('is-on', current.enabled);
    root.classList.toggle('is-bypassed', !current.enabled);
    for (const [paramKey, knob] of knobs) {
      const value = current.params[paramKey];
      if (typeof value === 'number') knob.setValue(value, true);
    }
    if (current.type === 'ott') {
      for (const [key, entry] of ottValueEls) {
        const paramDef = def.params.find((candidate) => candidate.key === key);
        const value = current.params[key] ?? paramDef?.def ?? 0;
        entry.el.textContent = entry.format(value);
      }
      for (const entry of ottMeterEls) {
        const thresh = current.params[entry.paramKey] ?? 0;
        const pct = Math.max(0, Math.min(100, ((thresh + 36) / 72) * 100));
        entry.threshold.style.left = `${pct}%`;
        entry.zone.style.width = `${100 - pct}%`;
        entry.slider.title = `Band threshold ${thresh >= 0 ? '+' : ''}${thresh.toFixed(1)} dB - drag to adjust, double-click to reset`;
      }
    }
    gbRefresh?.();
    delayRefresh?.();
    reverbRefresh?.();
    limiterRefresh?.();
    eqRefresh?.();
  };

  const def = FX_DEFS[fx.type];
  /** Shared knob factory for dedicated plugin editors (Delay 3, Reverb 2, Limiter). */
  const makeFxKnob = (paramKey: string, size = 40): HTMLElement => {
    const param = def.params.find((candidate) => candidate.key === paramKey);
    if (!param) return el('div');
    const knob = new Knob({
      label: param.label,
      size,
      value: fx.params[paramKey] ?? param.def,
      min: param.min,
      max: param.max,
      def: param.def,
      curve: param.curve,
      step: param.step,
      format: (value) => formatParamValue(param, value),
      onStart: () => app.store.beginGesture(),
      onChange: (value) => {
        const target = fxList(app.store.project).find((candidate) => candidate.id === fxId);
        if (!target) return;
        target.params[paramKey] = param.step ? Math.round(value / param.step) * param.step : value;
        app.store.touch('mixer');
      },
      onCommit: () => app.store.endGesture(),
      onAutomate: () =>
        automateNow(
          app,
          isMaster
            ? { kind: 'masterFxParam', fxId, paramKey }
            : { kind: 'fxParam', track: trackIndex, fxId, paramKey },
        ),
      automateLabel: `${def.label} · ${param.label}${isMaster ? ' · Master' : ''}`,
    });
    knobs.set(paramKey, knob);
    return knob.el;
  };

  const makeSeg = (
    paramKey: string,
    options: string[],
    className = 'fx-seg-btn',
  ): { root: HTMLElement; sync: () => void } => {
    const rootEl = el('div', { className: 'fx-seg-row' });
    const buttons: HTMLButtonElement[] = [];
    options.forEach((label, index) => {
      const btn = el('button', { className, text: label, type: 'button' });
      btn.addEventListener('click', () => {
        app.store.edit((project) => {
          const target = fxList(project).find((candidate) => candidate.id === fxId);
          if (target) target.params[paramKey] = index;
        }, `${def.label} · ${label}`);
      });
      buttons.push(btn);
      rootEl.append(btn);
    });
    return {
      root: rootEl,
      sync: () => {
        const current = fxList(app.store.project).find((candidate) => candidate.id === fxId);
        const active = Math.round(current?.params[paramKey] ?? 0);
        buttons.forEach((btn, index) => btn.classList.toggle('is-active', index === active));
      },
    };
  };
  const makeSection = (title: string, ...children: HTMLElement[]): HTMLElement => {
    const section = el('section', { className: 'fx-editor-section' });
    section.append(el('div', { className: 'fx-editor-section-title', text: title }));
    const row = el('div', { className: 'fx-editor-knob-row' });
    for (const child of children) row.append(child);
    section.append(row);
    return section;
  };
  // other-DAW-style preset chooser: previous/next buttons, preset name, search and options.
  const presetRow = el('div', { className: 'fx-preset-bar' });
  const presetPrev = el('button', { className: 'fx-preset-nav', type: 'button', title: 'Previous preset' }, [icon('chevron-left', 12)]);
  const presetSelect = el('select', { className: 'fx-preset-select', title: 'Insert presets' });
  const presetNext = el('button', { className: 'fx-preset-nav', type: 'button', title: 'Next preset' }, [icon('chevron-right', 12)]);
  const presetSearchBtn = el('button', { className: 'fx-preset-icon', type: 'button', title: 'Search presets' }, [icon('search', 12)]);
  const presetMenuBtn = el('button', { className: 'fx-preset-icon', type: 'button', title: 'Preset options' }, [icon('dots-vertical', 12)]);
  presetRow.append(presetPrev, presetSelect, presetNext, presetSearchBtn, presetMenuBtn);
  const presetSearchRow = el('div', { className: 'fx-preset-search-row' });
  const presetFilter = el('input', {
    className: 'fx-preset-filter',
    type: 'search',
    title: 'Filter presets by name',
    attrs: { 'aria-label': 'Search insert presets' },
  }) as HTMLInputElement;
  presetFilter.placeholder = 'Search presets…';
  presetSearchRow.append(presetFilter);
  presetSearchRow.style.display = 'none';
  const presetToggle = el('button', { className: 'fx-preset-toggle', type: 'button', title: 'Show or hide the preset chooser' }, [
    icon('chevron-right', 10),
    el('span', { text: 'Presets' }),
  ]);
  const presetCollapse = el('div', { className: 'fx-preset-collapse' });
  presetCollapse.append(presetRow, presetSearchRow);
  presetToggle.addEventListener('click', () => {
    const open = presetCollapse.classList.toggle('is-open');
    presetToggle.classList.toggle('is-open', open);
  });
  body.append(presetToggle, presetCollapse);
  const currentPresets = (): FxPreset[] => presetsForType(fx.type, readUserPresets());
  const refreshPresets = (selectedId?: string, query = presetFilter.value): void => {
    presetSelect.innerHTML = '';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '- choose a preset -';
    presetSelect.append(placeholder);
    const needle = query.trim().toLowerCase();
    for (const preset of currentPresets()) {
      if (needle && !preset.name.toLowerCase().includes(needle)) continue;
      const option = document.createElement('option');
      option.value = preset.id;
      option.textContent = preset.builtin ? preset.name : `${preset.name} (user)`;
      presetSelect.append(option);
    }
    if (selectedId) presetSelect.value = selectedId;
  };
  refreshPresets();
  const selectPreset = (preset: FxPreset): void => {
    app.store.edit((project) => {
      const target = fxList(project).find((candidate) => candidate.id === fxId);
      if (target) applyPreset(target, preset);
    });
    render();
  };
  const stepPreset = (delta: number): void => {
    const list = currentPresets();
    if (list.length === 0) return;
    const index = list.findIndex((candidate) => candidate.id === presetSelect.value);
    const next = list[(Math.max(0, index) + delta + list.length) % list.length];
    if (!next) return;
    presetSelect.value = next.id;
    selectPreset(next);
  };
  presetPrev.addEventListener('click', () => stepPreset(-1));
  presetNext.addEventListener('click', () => stepPreset(1));
  presetSelect.addEventListener('change', () => {
    const preset = currentPresets().find((candidate) => candidate.id === presetSelect.value);
    if (preset) selectPreset(preset);
  });
  presetFilter.addEventListener('input', () => refreshPresets());
  presetSearchBtn.addEventListener('click', () => {
    const show = presetSearchRow.style.display === 'none';
    presetSearchRow.style.display = show ? 'flex' : 'none';
    if (show) presetFilter.focus();
    else {
      presetFilter.value = '';
      refreshPresets();
    }
  });
  const saveCurrentPreset = (): void => {
    const current = findFx(app.store.project);
    if (!current) return;
    promptText({
      title: 'Save insert preset',
      label: 'Preset name',
      value: `${def.label} preset`,
      confirmLabel: 'Save',
      validate: (value) => (value.trim() ? null : 'A preset needs a name'),
      onAccept: (value) => {
        const saved = saveUserPreset({
          name: value.trim(),
          type: current.type,
          params: { ...current.params },
          gain: current.gain,
          ...(current.data ? { data: structuredClone(current.data) } : {}),
        });
        if (saved) {
          refreshPresets(saved.id);
          app.toast(`Preset “${saved.name}” saved`);
        } else {
          app.toast('Could not save the preset (storage unavailable)');
        }
      },
    });
  };
  presetMenuBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    const rect = presetMenuBtn.getBoundingClientRect();
    openMenu([{ label: 'Save preset…', action: () => saveCurrentPreset() }], rect.left, rect.bottom + 2);
  });
  if (fx.type === 'ott') {
    const ottFormat = (param: (typeof def.params)[number], value: number): string => {
      if (param.unit === '%') return `${Math.round(value * 100)} %`;
      if (param.unit === 'dB') return `${value.toFixed(1)} dB`;
      return value.toFixed(2);
    };
    const paramFor = (key: string): (typeof def.params)[number] | undefined =>
      def.params.find((candidate) => candidate.key === key);
    const makeOttKnob = (key: string, size: number, showValue: boolean): HTMLElement => {
      const param = paramFor(key);
      if (!param) return el('div');
      const knob = new Knob({
        label: param.label,
        size,
        value: fx.params[key] ?? param.def,
        min: param.min,
        max: param.max,
        def: param.def,
        curve: param.curve,
        format: (value) => formatParamValue(param, value),
        onStart: () => app.store.beginGesture(),
        onChange: (value) => {
          const target = fxList(app.store.project).find((candidate) => candidate.id === fxId);
          if (!target) return;
          target.params[key] = param.step ? Math.round(value / param.step) * param.step : value;
          app.store.touch('mixer');
        },
        onCommit: () => app.store.endGesture(),
        onAutomate: () =>
          automateNow(
            app,
            isMaster
              ? { kind: 'masterFxParam', fxId, paramKey: key }
              : { kind: 'fxParam', track: trackIndex, fxId, paramKey: key },
          ),
        automateLabel: `${def.label} · ${param.label}${isMaster ? ' · Master' : ''}`,
      });
      knobs.set(key, knob);
      if (!showValue) return knob.el;
      const cell = el('div', { className: 'ott-knob-cell' });
      const valueEl = el('div', { className: 'ott-value', text: ottFormat(param, fx.params[key] ?? param.def) });
      ottValueEls.set(key, { el: valueEl, format: (value) => ottFormat(param, value) });
      cell.append(knob.el, valueEl);
      return cell;
    };
    const editor = el('div', { className: 'ott-editor' });
    editor.append(el('div', { className: 'ott-subtitle', text: 'MULTIBAND UP/DOWN COMPRESSOR' }));
    const top = el('div', { className: 'ott-top' });
    top.append(
      makeOttKnob('depth', 46, true),
      makeOttKnob('time', 46, true),
      makeOttKnob('inputGain', 46, true),
      makeOttKnob('outputGain', 46, true),
    );
    const bands = el('div', { className: 'ott-bands' });
    const bandDefs = [
      { label: 'H', key: 'highGain', thresholdKey: 'highThresh', meterIndex: 2 },
      { label: 'M', key: 'midGain', thresholdKey: 'midThresh', meterIndex: 1 },
      { label: 'L', key: 'lowGain', thresholdKey: 'lowThresh', meterIndex: 0 },
    ] as const;
    for (const bandDef of bandDefs) {
      const row = el('div', { className: 'ott-band-row' });
      const value = el('span', { className: 'ott-meter-value', text: '0.0' });
      const slider = el('div', { className: 'ott-band-slider', title: 'Band threshold' });
      const zone = el('i', { className: 'ott-band-zone' });
      const threshold = el('b', { className: 'ott-band-threshold' });
      const level = el('b', { className: 'ott-band-level' });
      const result = el('b', { className: 'ott-band-result' });
      slider.append(zone, threshold, level, result);
      let dragging = false;
      const setThreshold = (clientX: number): void => {
        const rect = slider.getBoundingClientRect();
        const pct = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
        const next = Math.round((pct * 72 - 36) * 10) / 10;
        const target = fxList(app.store.project).find((candidate) => candidate.id === fxId);
        if (!target) return;
        target.params[bandDef.thresholdKey] = next;
        app.store.touch('mixer');
      };
      slider.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        dragging = true;
        try {
          slider.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointers may not support capture.
        }
        app.store.beginGesture();
        setThreshold(event.clientX);
      });
      slider.addEventListener('pointermove', (event) => {
        if (dragging) setThreshold(event.clientX);
      });
      const endThresholdDrag = (): void => {
        if (!dragging) return;
        dragging = false;
        app.store.endGesture();
      };
      slider.addEventListener('pointerup', endThresholdDrag);
      slider.addEventListener('pointercancel', endThresholdDrag);
      slider.addEventListener('dblclick', () => {
        const target = fxList(app.store.project).find((candidate) => candidate.id === fxId);
        if (!target) return;
        target.params[bandDef.thresholdKey] = 0;
        app.store.touch('mixer');
      });
      const gainCell = makeOttKnob(bandDef.key, 32, false);
      gainCell.classList.add('ott-band-knob');
      row.append(value, slider, gainCell);
      bands.append(row);
      ottMeterEls.push({
        value,
        slider,
        zone,
        threshold,
        level,
        result,
        meterIndex: bandDef.meterIndex,
        paramKey: bandDef.thresholdKey,
      });
    }
    const bottom = el('div', { className: 'ott-bottom' });
    bottom.append(makeOttKnob('upward', 46, true), makeOttKnob('downward', 46, true));
    editor.append(top, bands, bottom);
    body.append(editor);
    ottTimer = window.setInterval(() => {
      const meters = app.engine.graph?.fxUnitMeters(trackIndex, fxId);
      if (!meters) return;
      const pct = (value: number): number => Math.max(0, Math.min(100, ((value + 36) / 72) * 100));
      for (const entry of ottMeterEls) {
        const db = meters.db[entry.meterIndex] ?? 0;
        entry.value.textContent = db.toFixed(1);
        entry.level.style.left = `${pct(meters.level[entry.meterIndex] ?? -36)}%`;
        entry.result.style.left = `${pct(meters.out[entry.meterIndex] ?? -36)}%`;
      }
    }, 50);
    // Meter telemetry is only posted while the editor is open (zero audio-thread GC otherwise).
    app.engine.graph?.fxUnitAt(trackIndex, fxId)?.setMetersEnabled?.(true);
  } else if (fx.type === 'grossbeat') {
    const currentFx = (): Fx | undefined => fxList(app.store.project).find((candidate) => candidate.id === fxId);
    const slotIndex = (mode: 'time' | 'volume'): number => {
      const list = mode === 'time' ? GB_TIME_PRESETS : GB_VOLUME_PRESETS;
      const key = mode === 'time' ? 'timePreset' : 'volumePreset';
      return Math.max(0, Math.min(list.length - 1, Math.round(currentFx()?.params[key] ?? 0)));
    };
    const fallbackEnvelope = (mode: 'time' | 'volume'): GbEnvelope => {
      const list = mode === 'time' ? GB_TIME_PRESETS : GB_VOLUME_PRESETS;
      return list[slotIndex(mode)]!.envelope;
    };
    const currentEnvelope = (mode: 'time' | 'volume'): GbEnvelope => {
      const data = mode === 'time' ? currentFx()?.data?.time : currentFx()?.data?.volume;
      return data ? gbDecode(data, fallbackEnvelope(mode)) : fallbackEnvelope(mode);
    };
    const writeEnvelope = (mode: 'time' | 'volume', env: GbEnvelope): void => {
      const target = currentFx();
      if (!target) return;
      target.data = target.data ?? {};
      target.data[mode] = gbEncode(env);
      app.store.touch('mixer');
    };
    const makeGbKnob = (key: string, size: number): HTMLElement => {
      const param = def.params.find((candidate) => candidate.key === key);
      if (!param) return el('div');
      const knob = new Knob({
        label: param.label,
        size,
        value: fx.params[key] ?? param.def,
        min: param.min,
        max: param.max,
        def: param.def,
        curve: param.curve,
        format: (value) => formatParamValue(param, value),
        onStart: () => app.store.beginGesture(),
        onChange: (value) => {
          const target = currentFx();
          if (!target) return;
          target.params[key] = param.step ? Math.round(value / param.step) * param.step : value;
          app.store.touch('mixer');
        },
        onCommit: () => app.store.endGesture(),
        onAutomate: () =>
          automateNow(
            app,
            isMaster
              ? { kind: 'masterFxParam', fxId, paramKey: key }
              : { kind: 'fxParam', track: trackIndex, fxId, paramKey: key },
          ),
        automateLabel: `${def.label} · ${param.label}${isMaster ? ' · Master' : ''}`,
      });
      knobs.set(key, knob);
      return knob.el;
    };

    let gbMode: 'time' | 'volume' = 'time';
    let gbSnap = 0.25;
    let gbDrag: { point: GbPoint; pointerId: number } | null = null;
    const gbEditor = el('div', { className: 'gb-editor' });
    const gbLeft = el('div', { className: 'gb-left' });
    const gbRight = el('div', { className: 'gb-right' });

    const timeSlotName = el('span', { className: 'gb-slot-name' });
    const volumeSlotName = el('span', { className: 'gb-slot-name' });
    const timeTitle = el('button', { className: 'gb-section-title gb-time-title', text: 'TIME', type: 'button', title: 'Edit the Time mapping envelope (brings it to front)' });
    const volumeTitle = el('button', { className: 'gb-section-title gb-volume-title', text: 'VOLUME', type: 'button', title: 'Edit the Volume mapping envelope (brings it to front)' });
    const scBtn = el('button', {
      className: 'gb-sc-btn',
      text: 'SC',
      type: 'button',
      title: 'Sidechain: drive the Volume envelope from the track sidechain input',
    });
    scBtn.addEventListener('click', () => {
      app.store.edit((project) => {
        const target = fxList(project).find((candidate) => candidate.id === fxId);
        if (target) target.params.sidechain = (target.params.sidechain ?? 0) > 0.5 ? 0 : 1;
      }, 'Gross Beat sidechain');
      gbRefresh?.();
    });
    const timeHeader = el('div', { className: 'gb-section-head' }, [timeTitle, timeSlotName, makeGbKnob('timeMix', 30)]);
    const volumeHeader = el('div', { className: 'gb-section-head' }, [volumeTitle, volumeSlotName, scBtn, makeGbKnob('volumeMix', 30)]);
    const timeGrid = el('div', { className: 'gb-preset-grid gb-time-grid' });
    const volumeGrid = el('div', { className: 'gb-preset-grid gb-volume-grid' });
    const timeSection = el('div', { className: 'gb-section gb-time-section' }, [timeHeader, timeGrid]);
    const volumeSection = el('div', { className: 'gb-section gb-volume-section' }, [volumeHeader, volumeGrid]);
    const gbKnobRow = el('div', { className: 'gb-knob-row' }, [makeGbKnob('att', 34), makeGbKnob('rel', 34), makeGbKnob('tns', 34)]);
    gbLeft.append(timeSection, volumeSection, gbKnobRow);

    const snapDefs = [
      { label: 'X', value: 0 },
      { label: '1/16', value: 1 / 16 },
      { label: '1/12', value: 1 / 12 },
      { label: '1/8', value: 1 / 8 },
      { label: '1/6', value: 1 / 6 },
      { label: '1/4', value: 1 / 4 },
      { label: '1/3', value: 1 / 3 },
    ];
    const snapRow = el('div', { className: 'gb-snap-row' });
    const snapButtons: HTMLButtonElement[] = [];
    for (const snap of snapDefs) {
      const btn = el('button', { className: 'gb-snap-btn', text: snap.label, type: 'button', title: `Snap control points to ${snap.label}` });
      btn.addEventListener('click', () => {
        gbSnap = snap.value;
        for (const other of snapButtons) other.classList.toggle('is-active', other === btn);
        drawGbMap();
      });
      if (Math.abs(gbSnap - snap.value) < 1e-6) btn.classList.add('is-active');
      snapButtons.push(btn);
      snapRow.append(btn);
    }
    const gbMap = el('canvas', { className: 'gb-map' }) as HTMLCanvasElement;
    gbMap.width = 420;
    gbMap.height = 360;
    const gbStatus = el('div', { className: 'gb-status' });
    gbRight.append(snapRow, gbMap, gbStatus);
    gbEditor.append(gbLeft, gbRight);
    body.append(gbEditor);

    const slotButtons: Array<{ mode: 'time' | 'volume'; index: number; el: HTMLButtonElement }> = [];
    const fillGrid = (mode: 'time' | 'volume', grid: HTMLElement): void => {
      const list = mode === 'time' ? GB_TIME_PRESETS : GB_VOLUME_PRESETS;
      list.forEach((preset, index) => {
        const btn = el('button', { className: 'gb-slot-btn', text: preset.name, type: 'button', title: preset.name });
        btn.addEventListener('click', () => {
          const key = mode === 'time' ? 'timePreset' : 'volumePreset';
          app.store.edit((project) => {
            const target = fxList(project).find((candidate) => candidate.id === fxId);
            if (!target) return;
            target.params[key] = index;
            if (target.data) delete target.data[mode];
          }, `Gross Beat ${mode} slot`);
          gbMode = mode;
          gbRefresh?.();
        });
        slotButtons.push({ mode, index, el: btn });
        grid.append(btn);
      });
    };
    fillGrid('time', timeGrid);
    fillGrid('volume', volumeGrid);
    timeTitle.addEventListener('click', () => {
      gbMode = 'time';
      gbRefresh?.();
    });
    volumeTitle.addEventListener('click', () => {
      gbMode = 'volume';
      gbRefresh?.();
    });

    const gbGeometry = (): { w: number; h: number; padL: number; padT: number; plotW: number; plotH: number } => {
      const rect = gbMap.getBoundingClientRect();
      const w = Math.max(220, Math.round(rect.width));
      const h = Math.max(200, Math.round(rect.height));
      const padL = 28;
      const padT = 12;
      const padR = 8;
      const padB = 20;
      return { w, h, padL, padT, plotW: Math.max(1, w - padL - padR), plotH: Math.max(1, h - padT - padB) };
    };
    const envelopeY = (mode: 'time' | 'volume', value: number): number => (mode === 'time' ? value / 8 : 1 - value);
    const pointToPixel = (mode: 'time' | 'volume', point: GbPoint, geo: ReturnType<typeof gbGeometry>): { x: number; y: number } => ({
      x: geo.padL + (point.x / 4) * geo.plotW,
      y: geo.padT + envelopeY(mode, point.y) * geo.plotH,
    });
    const pixelToPoint = (mode: 'time' | 'volume', px: number, py: number, geo: ReturnType<typeof gbGeometry>): GbPoint => {
      const x = Math.max(0, Math.min(4, ((px - geo.padL) / geo.plotW) * 4));
      const yNorm = Math.max(0, Math.min(1, (py - geo.padT) / geo.plotH));
      const y = mode === 'time' ? (1 - yNorm) * 8 : 1 - yNorm;
      return { x, y };
    };
    const snapX = (x: number, free: boolean): number => {
      if (free || gbSnap <= 0) return x;
      return Math.max(0, Math.min(4, Math.round(x / gbSnap) * gbSnap));
    };
    const hitPoint = (env: GbEnvelope, mode: 'time' | 'volume', px: number, py: number, geo: ReturnType<typeof gbGeometry>): number => {
      let best = -1;
      let bestDist = 9;
      env.points.forEach((point, index) => {
        const pos = pointToPixel(mode, point, geo);
        const dist = Math.hypot(pos.x - px, pos.y - py);
        if (dist < bestDist) {
          bestDist = dist;
          best = index;
        }
      });
      return best;
    };
    const drawGbMap = (): void => {
      const rect = gbMap.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return;
      const geo = gbGeometry();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (gbMap.width !== Math.round(geo.w * dpr) || gbMap.height !== Math.round(geo.h * dpr)) {
        gbMap.width = Math.round(geo.w * dpr);
        gbMap.height = Math.round(geo.h * dpr);
      }
      const ctx = gbMap.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, geo.w, geo.h);
      ctx.fillStyle = C.bg0;
      ctx.fillRect(0, 0, geo.w, geo.h);

      ctx.lineWidth = 1;
      for (let beat = 0; beat <= 8; beat += 1) {
        const y = geo.padT + (beat / 8) * geo.plotH;
        ctx.strokeStyle = beat === 0 || beat === 4 || beat === 8 ? rgba(C.line, 0.95) : rgba(C.line, 0.55);
        ctx.beginPath();
        ctx.moveTo(geo.padL, y + 0.5);
        ctx.lineTo(geo.padL + geo.plotW, y + 0.5);
        ctx.stroke();
        if (beat < 8) {
          ctx.fillStyle = C.faint;
          ctx.font = '9px monospace';
          ctx.textAlign = 'right';
          ctx.textBaseline = 'middle';
          ctx.fillText(beat === 0 ? '0' : `-${beat}`, geo.padL - 4, y);
        }
      }
      for (let step = 0; step <= 16; step += 1) {
        const x = geo.padL + (step / 16) * geo.plotW;
        ctx.strokeStyle = step % 4 === 0 ? rgba(C.line, 0.7) : rgba(C.line, 0.3);
        ctx.beginPath();
        ctx.moveTo(x + 0.5, geo.padT);
        ctx.lineTo(x + 0.5, geo.padT + geo.plotH);
        ctx.stroke();
      }
      ctx.strokeStyle = rgba(C.dim, 0.55);
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(geo.padL, geo.padT);
      ctx.lineTo(geo.padL + geo.plotW, geo.padT + (4 / 8) * geo.plotH);
      ctx.stroke();
      ctx.strokeStyle = rgba(C.faint, 0.35);
      for (const shift of [-4, 0, 4]) {
        const y0 = geo.padT + ((shift + 8) / 8) * geo.plotH;
        const y1 = geo.padT + ((shift + 8 + 8) / 8) * geo.plotH;
        ctx.beginPath();
        ctx.moveTo(geo.padL, y0);
        ctx.lineTo(geo.padL + geo.plotW, y1);
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // Both envelopes are drawn overlaid: the inactive one first, then the
      // last-clicked mode on top (and editable).
      const drawEnvelope = (mode: 'time' | 'volume', active: boolean): void => {
        const env = currentEnvelope(mode);
        const color = mode === 'time' ? C.lcd : C.accent2;
        ctx.beginPath();
        for (let step = 0; step <= 160; step += 1) {
          const x = (step / 160) * 4;
          const y = gbEval(env, x);
          const px = geo.padL + (x / 4) * geo.plotW;
          const py = geo.padT + envelopeY(mode, y) * geo.plotH;
          if (step === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.strokeStyle = active ? color : rgba(color, 0.55);
        ctx.lineWidth = active ? 1.8 : 1.2;
        ctx.stroke();
        ctx.lineTo(geo.padL + geo.plotW, geo.padT + geo.plotH);
        ctx.lineTo(geo.padL, geo.padT + geo.plotH);
        ctx.closePath();
        ctx.fillStyle = rgba(color, active ? 0.1 : 0.04);
        ctx.fill();

        for (const point of env.points) {
          const pos = pointToPixel(mode, point, geo);
          const dragging = active && gbDrag && gbDrag.point === point;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, dragging ? 5 : active ? 3.2 : 2.4, 0, Math.PI * 2);
          ctx.fillStyle = dragging ? C.white : active ? color : rgba(color, 0.7);
          ctx.fill();
          ctx.strokeStyle = C.bg0;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      };
      drawEnvelope(gbMode === 'time' ? 'volume' : 'time', false);
      drawEnvelope(gbMode, true);

      if (app.engine.isPlaying) {
        const beat = (app.engine.positionTicks() / PPQ) % 4;
        const x = geo.padL + (Math.max(0, beat) / 4) * geo.plotW;
        ctx.strokeStyle = C.accent;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x, geo.padT);
        ctx.lineTo(x, geo.padT + geo.plotH);
        ctx.stroke();
      }
      ctx.fillStyle = C.faint;
      ctx.font = '9px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (let beat = 0; beat <= 4; beat += 1) {
        ctx.fillText(String(beat), geo.padL + (beat / 4) * geo.plotW, geo.padT + geo.plotH + 4);
      }
    };

    const refreshGb = (): void => {
      const current = currentFx();
      if (!current) return;
      for (const entry of slotButtons) {
        const key = entry.mode === 'time' ? 'timePreset' : 'volumePreset';
        entry.el.classList.toggle('is-active', Math.round(current.params[key] ?? 0) === entry.index);
      }
      timeTitle.classList.toggle('is-active', gbMode === 'time');
      volumeTitle.classList.toggle('is-active', gbMode === 'volume');
      scBtn.classList.toggle('is-active', (current.params.sidechain ?? 0) > 0.5);
      const timePreset = GB_TIME_PRESETS[slotIndex('time')]!;
      const volumePreset = GB_VOLUME_PRESETS[slotIndex('volume')]!;
      timeSlotName.textContent = current.data?.time ? `${timePreset.name} (edited)` : timePreset.name;
      volumeSlotName.textContent = current.data?.volume ? `${volumePreset.name} (edited)` : volumePreset.name;
      const scSuffix = (current.params.sidechain ?? 0) > 0.5 ? ' · SC' : '';
      gbStatus.textContent = `Time: ${timeSlotName.textContent} · Volume: ${volumeSlotName.textContent}${scSuffix}`;
      drawGbMap();
    };
    gbRefresh = refreshGb;

    gbMap.addEventListener('pointerdown', (event) => {
      const rect = gbMap.getBoundingClientRect();
      const geo = gbGeometry();
      const env = currentEnvelope(gbMode);
      const hit = hitPoint(env, gbMode, event.clientX - rect.left, event.clientY - rect.top, geo);
      if (event.altKey && hit >= 0) {
        if (env.points.length > 2) {
          app.store.beginGesture();
          env.points.splice(hit, 1);
          writeEnvelope(gbMode, env);
          app.store.endGesture();
          gbRefresh?.();
        }
        return;
      }
      if (hit < 0) return;
      gbDrag = { point: env.points[hit]!, pointerId: event.pointerId };
      app.store.beginGesture();
      try {
        gbMap.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointers may not support capture.
      }
      event.preventDefault();
    });
    gbMap.addEventListener('pointermove', (event) => {
      if (!gbDrag) return;
      const rect = gbMap.getBoundingClientRect();
      const geo = gbGeometry();
      const env = currentEnvelope(gbMode);
      if (!env.points.includes(gbDrag.point)) {
        gbDrag = null;
        return;
      }
      const point = pixelToPoint(gbMode, event.clientX - rect.left, event.clientY - rect.top, geo);
      gbDrag.point.x = snapX(point.x, event.altKey);
      gbDrag.point.y = point.y;
      env.points.sort((a, b) => a.x - b.x);
      writeEnvelope(gbMode, env);
    });
    const endGbDrag = (event: PointerEvent): void => {
      if (!gbDrag) return;
      gbDrag = null;
      try {
        gbMap.releasePointerCapture(event.pointerId);
      } catch {
        // Synthetic pointers may not support capture.
      }
      app.store.endGesture();
      gbRefresh?.();
    };
    gbMap.addEventListener('pointerup', endGbDrag);
    gbMap.addEventListener('pointercancel', endGbDrag);
    gbMap.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const rect = gbMap.getBoundingClientRect();
      const geo = gbGeometry();
      const env = currentEnvelope(gbMode);
      const hit = hitPoint(env, gbMode, event.clientX - rect.left, event.clientY - rect.top, geo);
      app.store.beginGesture();
      if (hit >= 0) {
        if (env.points.length > 2) env.points.splice(hit, 1);
      } else {
        const point = pixelToPoint(gbMode, event.clientX - rect.left, event.clientY - rect.top, geo);
        point.x = snapX(point.x, event.altKey);
        env.points.push(point);
        env.points.sort((a, b) => a.x - b.x);
      }
      writeEnvelope(gbMode, env);
      app.store.endGesture();
      gbRefresh?.();
    });

    gbTimer = window.setInterval(() => {
      if (app.engine.isPlaying) drawGbMap();
    }, 33);
    gbResizeObserver = new ResizeObserver(() => drawGbMap());
    gbResizeObserver.observe(gbMap);
    gbRefresh();
  } else if (fx.type === 'delay' || fx.type === 'pingpong') {
    const currentFx = (): Fx | undefined => fxList(app.store.project).find((candidate) => candidate.id === fxId);
    const editor = el('div', { className: 'fx-d3-editor' });
    editor.append(el('div', { className: 'fx-editor-subtitle', text: 'DELAY 3 · ANALOG DELAY' }));
    const modelSeg = makeSeg('model', ['Mono', 'Stereo', 'Ping Pong', 'Off']);
    const syncSeg = makeSeg('sync', ['Sync Off', 'Tempo Sync']);
    const keepPitchSeg = makeSeg('keepPitch', ['Pitch Bend', 'Keep Pitch']);
    editor.append(
      makeSection(
        'DELAY TIME & MODEL',
        makeFxKnob('timeMs', 46),
        makeFxKnob('syncSteps', 34),
        makeFxKnob('offset', 38),
        makeFxKnob('spread', 38),
        makeFxKnob('feedback', 46),
        modelSeg.root,
        syncSeg.root,
        keepPitchSeg.root,
      ),
    );

    const filterSeg = makeSeg('filterType', ['LP', 'HP', 'BP', 'Off']);
    const distSeg = makeSeg('satType', ['Limit', 'Sat']);
    const curve = el('canvas', { className: 'fx-d3-curve', title: 'Feedback waveshaper transfer curve' }) as HTMLCanvasElement;
    curve.width = 420;
    curve.height = 56;
    const drawCurve = (): void => {
      const ctx = curve.getContext('2d');
      const cur = currentFx();
      if (!ctx || !cur) return;
      const satType = Math.round(cur.params.satType ?? 1);
      const satLevel = cur.params.satLevel ?? 0.5;
      const satKnee = cur.params.satKnee ?? 0.5;
      const satSym = cur.params.satSym ?? 0.5;
      const thresh = 0.02 + (1 - satLevel) * 1.8;
      const knee = Math.max(0.05, 0.05 + satKnee * 0.95);
      const symBias = (1 - satSym) * 0.5;
      const w = curve.width;
      const h = curve.height;
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = rgba(C.white, 0.12);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(w / 2, 0);
      ctx.lineTo(w / 2, h);
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
      ctx.stroke();
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i = 0; i <= 100; i += 1) {
        const x = (i / 100) * 4 - 2;
        const shifted = x + symBias;
        const y =
          satType === 0
            ? Math.max(-thresh, Math.min(thresh, shifted)) - symBias
            : Math.tanh(shifted / knee) * thresh - symBias;
        const px = (i / 100) * w;
        const py = h / 2 - (y / 2) * (h / 2);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    };
    editor.append(
      makeSection(
        'FEEDBACK FILTER & DISTORTION',
        makeFxKnob('cutoff', 40),
        makeFxKnob('res', 36),
        makeFxKnob('satLevel', 36),
        makeFxKnob('satKnee', 36),
        makeFxKnob('satSym', 36),
        makeFxKnob('bits', 36),
        makeFxKnob('srDecim', 36),
        filterSeg.root,
        distSeg.root,
      ),
      curve,
    );
    editor.append(makeSection('MODULATION', makeFxKnob('modRate', 40), makeFxKnob('modTime', 40), makeFxKnob('modCutoff', 40)));
    editor.append(makeSection('DIFFUSION', makeFxKnob('diffLevel', 40), makeFxKnob('diffSpread', 40)));
    editor.append(makeSection('OUTPUT', makeFxKnob('wetIn', 40), makeFxKnob('wetOut', 46), makeFxKnob('dry', 40), makeFxKnob('tone', 46)));
    body.append(editor);
    delayRefresh = () => {
      modelSeg.sync();
      syncSeg.sync();
      keepPitchSeg.sync();
      filterSeg.sync();
      distSeg.sync();
      drawCurve();
    };
  } else if (fx.type === 'reverb') {
    const editor = el('div', { className: 'fx-rev-editor' });
    editor.append(el('div', { className: 'fx-editor-subtitle', text: 'REVERB 2 · ALGORITHMIC STEREO REVERB' }));
    const modeSeg = makeSeg('mode', ['Mode A · Tight', 'Mode B · Large']);
    editor.append(makeSection('INPUT', makeFxKnob('predelay', 44), makeFxKnob('lowCut', 40), makeFxKnob('highCut', 40)));
    editor.append(
      makeSection(
        'ROOM',
        makeFxKnob('size', 46),
        makeFxKnob('decay', 46),
        makeFxKnob('diffusion', 40),
        makeFxKnob('damp', 40),
        makeFxKnob('width', 40),
        modeSeg.root,
      ),
    );
    editor.append(makeSection('OUTPUT', makeFxKnob('dry', 42), makeFxKnob('early', 42), makeFxKnob('wet', 46)));
    body.append(editor);
    reverbRefresh = () => modeSeg.sync();
  } else if (fx.type === 'limiter' || fx.type === 'compressor') {
    const isLim = fx.type === 'limiter';
    const editor = el('div', { className: 'fx-lim-editor' });
    editor.append(el('div', { className: 'fx-editor-subtitle', text: isLim ? 'LIMITER · LOOKAHEAD LIMITER + COMPRESSOR' : 'COMPRESSOR · SIDECHAIN' }));
    if (isLim) {
      const compSeg = makeSeg('compEnabled', ['Comp Off', 'Comp On']);
      editor.append(
        makeSection('LIMITER', makeFxKnob('ceiling', 46), makeFxKnob('gain', 42), makeFxKnob('sat', 38), makeFxKnob('attack', 38), makeFxKnob('release', 38), makeFxKnob('ahead', 38)),
      );
      editor.append(
        makeSection(
          'COMPRESSOR',
          compSeg.root,
          makeFxKnob('compThresh', 38),
          makeFxKnob('compRatio', 38),
          makeFxKnob('compKnee', 38),
          makeFxKnob('compAttack', 38),
          makeFxKnob('compRelease', 38),
        ),
      );
      const grCanvas = el('canvas', { className: 'fx-gr-canvas', title: 'Gain reduction history (dB)' }) as HTMLCanvasElement;
      grCanvas.width = 400;
      grCanvas.height = 44;
      const history = new Float32Array(150);
      const drawGr = (): void => {
        const ctx = grCanvas.getContext('2d');
        if (!ctx) return;
        const w = grCanvas.width;
        const h = grCanvas.height;
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = rgba(C.white, 0.04);
        ctx.fillRect(0, 0, w, h);
        ctx.strokeStyle = C.accent;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (let i = 0; i < history.length; i += 1) {
          const db = history[i]!;
          const px = (i / (history.length - 1)) * w;
          const py = h - Math.min(1, db / 24) * (h - 2) - 1;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      };
      drawGr();
      editor.append(grCanvas);
      limiterTimer = window.setInterval(() => {
        const gr = app.engine.graph?.fxUnitGr(trackIndex, fxId);
        if (!gr) return;
        history.copyWithin(0, 1);
        history[history.length - 1] = gr.gr;
        drawGr();
      }, 50);
      app.engine.graph?.fxUnitAt(trackIndex, fxId)?.setMetersEnabled?.(true);
      limiterRefresh = () => compSeg.sync();
    } else {
      editor.append(
        makeSection('COMPRESSOR', makeFxKnob('threshold', 44), makeFxKnob('ratio', 40), makeFxKnob('attack', 40), makeFxKnob('release', 40), makeFxKnob('makeup', 40)),
      );
    }

    // other-DAW-style Sidechain Source selector
    if (!isMaster) {
      const scRow = el('div', { className: 'fx-sc-source' });
      scRow.append(el('span', { className: 'fx-editor-section-title', text: 'SIDECHAIN SOURCE' }));
      const select = el('select', { className: 'cs-input', title: 'Sidechain input track' }) as HTMLSelectElement;
      const none = document.createElement('option');
      none.value = '0';
      none.textContent = 'None';
      select.append(none);
      app.store.project.mixerTracks.forEach((t, i) => {
        if (i === trackIndex) return;
        const opt = document.createElement('option');
        opt.value = String(i + 1);
        opt.textContent = `${i + 1}. ${t.name}`;
        select.append(opt);
      });
      select.value = String(Math.round(fx.params.sidechainSource ?? 0));
      select.addEventListener('change', () => {
        app.store.edit((project) => {
          const target = fxList(project).find((candidate) => candidate.id === fxId);
          if (target) target.params.sidechainSource = Number(select.value);
        }, 'Sidechain source');
      });
      scRow.append(select);
      editor.append(scRow);
    }
    body.append(editor);
  } else if (fx.type === 'eq3') {
    const currentFx = (): Fx | undefined => fxList(app.store.project).find((candidate) => candidate.id === fxId);
    const editor = el('div', { className: 'fx-eq-editor' });
    editor.append(el('div', { className: 'fx-editor-subtitle', text: 'PARAMETRIC EQ 2 · 7-BAND' }));
    const canvas = el('canvas', { className: 'fx-eq-canvas', title: 'Frequency response - drag nodes (x = freq, y = gain), wheel = Q, double-click = reset gain' }) as HTMLCanvasElement;
    canvas.width = 440;
    canvas.height = 190;
    const W = canvas.width;
    const H = canvas.height;
    const PAD = 10;
    const MIN_F = 20;
    const MAX_F = 20000;
    const MAX_DB = 18;
    const freqToX = (f: number): number => PAD + (Math.log(f / MIN_F) / Math.log(MAX_F / MIN_F)) * (W - PAD * 2);
    const xToFreq = (x: number): number => MIN_F * Math.pow(MAX_F / MIN_F, Math.max(0, Math.min(1, (x - PAD) / (W - PAD * 2))));
    const dbToY = (db: number): number => H / 2 - (db / MAX_DB) * (H / 2 - PAD);
    const yToDb = (y: number): number => Math.max(-MAX_DB, Math.min(MAX_DB, ((H / 2 - y) / (H / 2 - PAD)) * MAX_DB));

    const draggableBands = EQ_BANDS.filter((b) => b.gainKey !== undefined);
    let selectedBandId = 'mid';
    // Live post-EQ spectrum (updated ~20 fps while the window is open).
    let eqSpectrum: Uint8Array<ArrayBuffer> | null = null;
    const EQ_BARS = 56;
    const bandColor = (id: string): string => {
      switch (id) {
        case 'low':
          return C.green;
        case 'lowMid':
          return C.accent2;
        case 'mid':
          return C.purple;
        case 'highMid':
          return C.red;
        case 'high':
          return C.accent;
        default:
          return C.accent;
      }
    };

    const drawEq = (): void => {
      const ctx = canvas.getContext('2d');
      const cur = currentFx();
      if (!ctx || !cur) return;
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = rgba(C.black, 0.28);
      ctx.fillRect(0, 0, W, H);
      // Live spectrum behind the curve (post-EQ analyser; DAW Parametric EQ 2 style).
      if (eqSpectrum) {
        const bins = eqSpectrum.length;
        const nyquist = (app.engine.sampleRate || 44100) / 2;
        ctx.fillStyle = rgba(C.accent2, 0.3);
        for (let b = 0; b < EQ_BARS; b += 1) {
          const f0 = MIN_F * Math.pow(MAX_F / MIN_F, b / EQ_BARS);
          const f1 = MIN_F * Math.pow(MAX_F / MIN_F, (b + 1) / EQ_BARS);
          const i0 = Math.max(0, Math.min(bins - 1, Math.floor((f0 / nyquist) * bins)));
          const i1 = Math.max(i0 + 1, Math.min(bins, Math.ceil((f1 / nyquist) * bins)));
          let peak = 0;
          for (let i = i0; i < i1; i += 1) peak = Math.max(peak, eqSpectrum[i] ?? 0);
          if (peak <= 0) continue;
          const db = -60 + (peak / 255) * 60;
          const y = dbToY(Math.max(-MAX_DB, Math.min(MAX_DB, db)));
          const x0 = freqToX(f0);
          const x1 = freqToX(f1);
          ctx.fillRect(x0, y, Math.max(1, x1 - x0 - 1), H - y);
        }
      }
      // Grid: frequencies & dB lines
      ctx.strokeStyle = rgba(C.white, 0.07);
      ctx.lineWidth = 1;
      for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
        const x = Math.round(freqToX(f)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, H);
        ctx.stroke();
      }
      for (const db of [-12, -6, 0, 6, 12]) {
        const y = Math.round(dbToY(db)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(W, y);
        ctx.stroke();
      }
      // Response curve
      const freqs: number[] = [];
      for (let i = 0; i <= 160; i += 1) freqs.push(MIN_F * Math.pow(MAX_F / MIN_F, i / 160));
      const db = eqResponseDb(cur.params, freqs);
      ctx.beginPath();
      for (let i = 0; i < freqs.length; i += 1) {
        const x = freqToX(freqs[i]!);
        const y = dbToY(Math.max(-MAX_DB, Math.min(MAX_DB, db[i]!)));
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 2;
      ctx.stroke();
      // Fill under curve to 0 dB line
      ctx.lineTo(freqToX(MAX_F), dbToY(0));
      ctx.lineTo(freqToX(MIN_F), dbToY(0));
      ctx.closePath();
      ctx.fillStyle = rgba(C.accent, 0.12);
      ctx.fill();

      // Band nodes
      for (const band of draggableBands) {
        const freq = cur.params[band.freqKey] ?? 1000;
        const gain = cur.params[band.gainKey!] ?? 0;
        const x = freqToX(freq);
        const y = dbToY(gain);
        const active = band.id === selectedBandId;
        const color = bandColor(band.id);
        ctx.beginPath();
        ctx.arc(x, y, active ? 7 : 5, 0, Math.PI * 2);
        ctx.fillStyle = active ? color : rgba(color, 0.75);
        ctx.fill();
        ctx.strokeStyle = active ? C.text : rgba(C.black, 0.6);
        ctx.lineWidth = active ? 2 : 1;
        ctx.stroke();
        ctx.font = '600 8px Inter, system-ui, sans-serif';
        ctx.fillStyle = active ? C.text : rgba(C.text, 0.6);
        ctx.textAlign = 'center';
        ctx.fillText(band.label, x, y - 10);
      }
      // Low cut / high cut handles on the bottom axis
      for (const band of EQ_BANDS.filter((b) => b.gainKey === undefined)) {
        const freq = cur.params[band.freqKey] ?? (band.kind === 'highpass' ? 20 : 20000);
        const x = freqToX(freq);
        const active = band.id === selectedBandId;
        const color = bandColor(band.id);
        ctx.beginPath();
        ctx.moveTo(x, H - 2);
        ctx.lineTo(x - 5, H - 12);
        ctx.lineTo(x + 5, H - 12);
        ctx.closePath();
        ctx.fillStyle = active ? color : rgba(color, 0.65);
        ctx.fill();
      }
      // Selected band readout
      const sel = EQ_BANDS.find((b) => b.id === selectedBandId);
      if (sel) {
        const freq = cur.params[sel.freqKey] ?? 0;
        const gain = sel.gainKey ? (cur.params[sel.gainKey] ?? 0) : 0;
        const q = sel.qKey ? (cur.params[sel.qKey] ?? 1) : 0;
        ctx.font = '600 9px Inter, system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillStyle = C.text;
        const text = `${sel.label}: ${freq >= 1000 ? `${(freq / 1000).toFixed(2)} kHz` : `${Math.round(freq)} Hz`}` +
          (sel.gainKey ? ` · ${gain >= 0 ? '+' : ''}${gain.toFixed(1)} dB` : '') +
          (sel.qKey ? ` · Q ${q.toFixed(2)}` : '');
        ctx.fillText(text, PAD, 14);
      }
    };

    const updateParam = (key: string, value: number): void => {
      const target = currentFx();
      if (!target) return;
      const paramDef = def.params.find((p) => p.key === key);
      target.params[key] = paramDef?.step ? Math.round(value / paramDef.step) * paramDef.step : value;
      app.store.touch('mixer');
    };

    let eqDrag: { bandId: string; pointerId: number } | null = null;
    const hitBand = (x: number, y: number): EqBand | null => {
      const cur = currentFx();
      if (!cur) return null;
      let best: EqBand | null = null;
      let bestDist = 18;
      for (const band of draggableBands) {
        const bx = freqToX(cur.params[band.freqKey] ?? 1000);
        const by = dbToY(cur.params[band.gainKey!] ?? 0);
        const dist = Math.hypot(x - bx, y - by);
        if (dist < bestDist) {
          bestDist = dist;
          best = band;
        }
      }
      if (best) return best;
      for (const band of EQ_BANDS.filter((b) => b.gainKey === undefined)) {
        const bx = freqToX(cur.params[band.freqKey] ?? (band.kind === 'highpass' ? 20 : 20000));
        const dist = Math.abs(x - bx);
        if (dist < 14 && y > H - 20) return band;
      }
      return null;
    };

    canvas.addEventListener('pointerdown', (event) => {
      const rect = canvas.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * W;
      const y = ((event.clientY - rect.top) / rect.height) * H;
      const band = hitBand(x, y);
      if (!band) return;
      selectedBandId = band.id;
      eqDrag = { bandId: band.id, pointerId: event.pointerId };
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        // synthetic pointers may not support capture
      }
      app.store.beginGesture('mixer', `EQ ${band.label}`);
      drawEq();
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!eqDrag) return;
      const band = EQ_BANDS.find((b) => b.id === eqDrag!.bandId);
      if (!band) return;
      const rect = canvas.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * W;
      const y = ((event.clientY - rect.top) / rect.height) * H;
      const paramDef = def.params.find((p) => p.key === band.freqKey);
      const freq = Math.max(paramDef?.min ?? 20, Math.min(paramDef?.max ?? 20000, xToFreq(x)));
      updateParam(band.freqKey, freq);
      if (band.gainKey) updateParam(band.gainKey, yToDb(y));
      drawEq();
    });
    const endEqDrag = (event: PointerEvent): void => {
      if (!eqDrag) return;
      eqDrag = null;
      try {
        canvas.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
      app.store.endGesture();
    };
    canvas.addEventListener('pointerup', endEqDrag);
    canvas.addEventListener('pointercancel', endEqDrag);
    canvas.addEventListener('dblclick', () => {
      const band = EQ_BANDS.find((b) => b.id === selectedBandId);
      if (!band?.gainKey) return;
      app.store.edit((project) => {
        const target = fxList(project).find((candidate) => candidate.id === fxId);
        if (target) target.params[band.gainKey!] = 0;
      }, `Reset ${band.label}`);
    });
    canvas.addEventListener('wheel', (event) => {
      const band = EQ_BANDS.find((b) => b.id === selectedBandId);
      if (!band?.qKey) return;
      event.preventDefault();
      const cur = currentFx();
      if (!cur) return;
      const q = cur.params[band.qKey] ?? 1;
      const next = Math.max(0.3, Math.min(10, q * Math.exp(-event.deltaY * 0.0015)));
      updateParam(band.qKey, next);
      drawEq();
    });

    editor.append(canvas);
    // Bottom control row: Low Cut, High Cut, and bell Q knobs
    editor.append(
      makeSection(
        'CUTS & Q',
        makeFxKnob('lowCut', 38),
        makeFxKnob('highCut', 38),
        makeFxKnob('lowMidQ', 34),
        makeFxKnob('midQ', 34),
        makeFxKnob('highMidQ', 34),
      ),
    );
    body.append(editor);
    eqRefresh = () => drawEq();
    eqTimer = window.setInterval(() => {
      const analyser = app.engine.graph?.fxUnitAt(trackIndex, fxId)?.analyser;
      if (!analyser) return;
      if (!eqSpectrum || eqSpectrum.length !== analyser.frequencyBinCount) {
        eqSpectrum = new Uint8Array(analyser.frequencyBinCount) as Uint8Array<ArrayBuffer>;
      }
      analyser.getByteFrequencyData(eqSpectrum);
      drawEq();
    }, 50);
  } else {
    for (const param of def.params) {
      const knob = new Knob({
        label: param.label,
        size: 54,
        value: fx.params[param.key] ?? param.def,
        min: param.min,
        max: param.max,
        def: param.def,
        curve: param.curve,
        format: (value) => formatParamValue(param, value),
        onStart: () => app.store.beginGesture(),
        onChange: (value) => {
          const target = fxList(app.store.project).find((candidate) => candidate.id === fxId);
          if (!target) return;
          target.params[param.key] = param.step ? Math.round(value / param.step) * param.step : value;
          app.store.touch('mixer');
        },
        onCommit: () => app.store.endGesture(),
        onAutomate: () =>
          automateNow(
            app,
            isMaster
              ? { kind: 'masterFxParam', fxId, paramKey: param.key }
              : { kind: 'fxParam', track: trackIndex, fxId, paramKey: param.key },
          ),
        automateLabel: `${def.label} · ${param.label}${isMaster ? ' · Master' : ''}`,
      });
      knobs.set(param.key, knob);
      body.append(knob.el);
    }
  }

  if (fx.type === 'custom') {
    const row = el('div', { className: 'fx-wasm' });
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.wasm,application/wasm';
    input.style.display = 'none';
    const load = el('button', { className: 'btn', text: 'Load WASM module…', type: 'button' });
    const note = el('div', { className: 'fx-wasm-note', text: 'JS soft-clip fallback is active until a module is loaded.' });
    load.addEventListener('click', () => input.click());
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const bytes = await file.arrayBuffer();
        if (bytes.byteLength > MAX_WASM_BYTES) {
          note.textContent = `Module is too large (${(bytes.byteLength / 1048576).toFixed(1)} MB); the project limit is 1.5 MB.`;
          return;
        }
        const exports = WebAssembly.Module.exports(new WebAssembly.Module(bytes)).map((entry) => entry.name);
        if (!exports.includes('dawpup_process')) throw new Error('Module does not export dawpup_process');
        app.store.edit((project) => {
          const target = fxList(project).find((candidate) => candidate.id === fxId);
          if (target) {
            target.wasm = arrayBufferToBase64(bytes);
            target.wasmTrusted = true;
          }
        });
        note.textContent = `Loaded ${file.name} - saved with the project. ABI: memory, dawpup_init, dawpup_set_param, dawpup_process.`;
      } catch (error) {
        note.textContent = `WASM load failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    });
    row.append(load, input, note);
    if (fx.wasm && !fx.wasmTrusted) {
      const trustNote = el('div', {
        className: 'fx-wasm-note',
        text: 'This project contains a WASM module. It stays disabled until you enable it.',
      });
      const enable = el('button', { className: 'btn', text: 'Enable WASM module', type: 'button' });
      const remove = el('button', { className: 'btn', text: 'Remove module', type: 'button' });
      enable.addEventListener('click', () => {
        app.store.edit((project) => {
          const target = fxList(project).find((candidate) => candidate.id === fxId);
          if (target) target.wasmTrusted = true;
        });
        render();
      });
      remove.addEventListener('click', () => {
        app.store.edit((project) => {
          const target = fxList(project).find((candidate) => candidate.id === fxId);
          if (target) {
            target.wasm = undefined;
            target.wasmTrusted = false;
          }
        });
        render();
      });
      row.append(trustNote, enable, remove);
    }
    body.append(row);
  }

  power.addEventListener('click', () => {
    app.store.edit((project) => {
      const target = fxList(project).find((candidate) => candidate.id === fxId);
      if (target) target.enabled = !target.enabled;
    });
    render();
  });

  let duckTimer: number | null = null;
  let duckFill: HTMLElement | null = null;
  let duckText: HTMLElement | null = null;
  if (fx.type === 'compressor' && !isMaster) {
    const section = el('div', { className: 'fx-sidechain' });
    const head = el('div', { className: 'fx-sidechain-head' });
    head.append(el('span', { text: 'Sidechain detector' }));
    const duck = el('div', { className: 'sc-duck', title: 'Duck amount' });
    duckFill = el('i');
    duck.append(duckFill);
    duckText = el('span', { className: 'fx-duck-text', text: '0%' });
    head.append(duck, duckText);
    section.append(head);
    const list = el('div', { className: 'fx-sidechain-list' });
    section.append(list);
    const add = el('button', { className: 'btn small-btn', type: 'button', title: 'Add sidechain source' }, [icon('plus', 11)]);
    section.append(add);
    body.append(section);

    const refresh = (): void => {
      list.innerHTML = '';
      const project = app.store.project;
      const sources: Array<{ source: number; sendId: number; amount: number; hpf: number }> = [];
      project.mixerTracks.forEach((track, source) => {
        for (const send of track.sends) {
          if (send.track === trackIndex && send.sidechain) {
            sources.push({ source, sendId: send.id, amount: send.amount, hpf: clampDetectorHpf(send.detectorHpf ?? 20) });
          }
        }
      });
      if (sources.length === 0) list.append(el('div', { className: 'fx-sidechain-empty', text: '-' }));
      for (const entry of sources) {
        const row = el('div', { className: 'fx-sidechain-row' });
        row.append(el('span', { className: 'fx-sidechain-src', text: `${entry.source + 1} · ${project.mixerTracks[entry.source]?.name ?? ''}` }));
        const hpf = el('select', { className: 'fx-sidechain-hpf', title: 'Detector high-pass filter' });
        for (const hz of [20, 80, 150, 300, 600]) {
          const option = document.createElement('option');
          option.value = String(hz);
          option.textContent = hz === 20 ? 'HPF off' : `HPF ${hz}`;
          hpf.append(option);
        }
        hpf.value = String(entry.hpf);
        hpf.addEventListener('change', () => {
          app.store.edit((project) => {
            const send = project.mixerTracks[entry.source]?.sends.find((candidate) => candidate.id === entry.sendId);
            if (send) send.detectorHpf = clampDetectorHpf(Number(hpf.value));
          });
        });
        const knob = new Knob({
          label: '',
          size: 26,
          value: entry.amount,
          min: 0,
          max: 1,
          def: 0.5,
          format: (value) => `${Math.round(value * 100)}%`,
          onStart: () => app.store.beginGesture(),
          onChange: (value) => {
            const send = app.store.project.mixerTracks[entry.source]?.sends.find((candidate) => candidate.id === entry.sendId);
            if (!send) return;
            send.amount = value;
            app.store.touch('mixer');
          },
          onCommit: () => app.store.endGesture(),
        });
        const remove = el('button', { className: 'fx-remove', type: 'button', title: 'Remove sidechain source' }, [icon('close', 10)]);
        remove.addEventListener('click', () => {
          app.store.edit((project) => {
            const track = project.mixerTracks[entry.source];
            if (track) track.sends = track.sends.filter((candidate) => candidate.id !== entry.sendId);
          });
        });
        row.append(hpf, knob.el, remove);
        list.append(row);
      }
    };
    sidechainRefresh = refresh;
    refresh();

    add.addEventListener('click', (event) => {
      event.stopPropagation();
      const project = app.store.project;
      const items = project.mixerTracks
        .map((track, source) => ({ track, source }))
        .filter(({ source }) => source !== trackIndex)
        .map(({ track, source }) => ({
          label: `${source + 1}. ${track.name}`,
          disabled: track.sends.some((send) => send.track === trackIndex && send.sidechain),
          action: () => {
            app.store.edit((p) => {
              const from = p.mixerTracks[source];
              if (!from) return;
              if (from.sends.some((send) => send.track === trackIndex && send.sidechain)) return;
              from.sends.push({ id: p.nextId++, track: trackIndex, amount: 0.5, sidechain: true });
            });
            refresh();
          },
        }));
      openMenu(items, event.clientX, event.clientY);
    });

    duckTimer = window.setInterval(() => {
      const duck = app.engine.sidechainDuck(trackIndex);
      if (duckFill) duckFill.style.width = `${Math.round(Math.max(0, Math.min(1, 1 - duck)) * 100)}%`;
      if (duckText) duckText.textContent = `${Math.round((1 - duck) * 100)}%`;
    }, 80);
  }

  const close = (): void => {
    if (duckTimer !== null) window.clearInterval(duckTimer);
    if (ottTimer !== null) window.clearInterval(ottTimer);
    if (gbTimer !== null) window.clearInterval(gbTimer);
    if (limiterTimer !== null) window.clearInterval(limiterTimer);
    if (eqTimer !== null) window.clearInterval(eqTimer);
    app.engine.graph?.fxUnitAt(trackIndex, fxId)?.setMetersEnabled?.(false);
    gbResizeObserver?.disconnect();
    off();
    root.remove();
    windows.delete(key);
  };
  closeBtn.addEventListener('click', close);

  // Drag by the header.
  head.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest('button')) return;
    event.preventDefault();
    const rect = root.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const onMove = (move: PointerEvent): void => {
      root.style.left = `${Math.max(0, Math.min(window.innerWidth - 120, rect.left + move.clientX - startX))}px`;
      root.style.top = `${Math.max(0, Math.min(window.innerHeight - 60, rect.top + move.clientY - startY))}px`;
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      saveFxPosition(fx.type, parseFloat(root.style.left) || 0, parseFloat(root.style.top) || 0);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  root.addEventListener('pointerdown', () => {
    root.style.zIndex = String(400 + ++cascade);
  });

  const off = app.store.on((topic) => {
    if (topic !== 'all' && topic !== 'mixer' && topic !== 'channels' && topic !== 'project') return;
    render();
  });
  windows.set(key, { root, close });
  render();
}

/** Close any open editor for an insert that no longer exists. */
export function closeFxWindow(trackIndex: number, fxId: number): void {
  windows.get(`${trackIndex}:${fxId}`)?.close();
}

export function openFxWindowCount(): number {
  return windows.size;
}

export function fxWindowTitle(fx: Fx): string {
  return FX_DEFS[fx.type].label;
}
