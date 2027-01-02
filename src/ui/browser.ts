import { BUILTIN_SAMPLES, defaultSynthParams } from '../core/project';
import type { AppCtx } from '../app/actions';
import * as A from '../app/actions';
import { el } from './dom';
import { icon, type IconName } from './icons';
import { openMenu } from './menu';
import { bufferSpectrogram, drawSpectrogram, drawWaveform, sampleSpectrogram } from './spectrogram';
import { renderDrumSample, type BuiltinSampleId } from '../audio/drums';
import { FX_DEFS, FX_TYPES, createFx } from '../core/fx';
import { SYNTH_PRESETS, type SynthPreset } from '../core/synthPresets';
import { SAMPLE_KITS } from '../core/sampleKits';
import { detectTransients } from '../audio/transients';
import { slicesFromTransients } from '../core/slicer';
import type { FxType } from '../core/types';
import { openFxWindow } from './fxwindow';
import { C } from './theme';
import { PREVIEW_H, PREVIEW_W, drawFxPreview, drawKitPreview, drawSynthPreview } from './browserPreview';

type Tab = 'all' | 'sounds' | 'synths' | 'fx';

interface SampleEntry {
  id: string;
  label: string;
  category: string;
  builtin: boolean;
}

export class BrowserPanel {
  readonly root: HTMLElement;
  private readonly app: AppCtx;
  private tab: Tab = 'sounds';
  private search: HTMLInputElement;
  private list: HTMLDivElement;
  private footer: HTMLDivElement;
  private tabBtn: Record<Tab, HTMLButtonElement>;
  private viewBtn: HTMLButtonElement;

  constructor(app: AppCtx) {
    this.app = app;
    this.root = el('aside', { className: 'panel browser-panel' });
    const viewBtn = el('button', {
      className: 'btn tiny-btn',
      text: 'Wave',
      type: 'button',
      title: 'Toggle sample previews between waveform and spectrogram',
    });
    viewBtn.addEventListener('click', () => {
      const next = this.app.store.sampleView === 'wave' ? 'spectro' : 'wave';
      this.app.store.updateSettings({ sampleView: next });
    });
    this.viewBtn = viewBtn;
    const head = el('div', { className: 'panel-head' }, [
      el('div', { className: 'panel-title', text: 'Browser' }),
      el('div', { className: 'panel-actions' }, [viewBtn]),
    ]);
    const toolbar = el('div', { className: 'browser-toolbar' });
    const allTab = el('button', { className: 'tab-btn is-active', text: 'ALL', type: 'button' });
    const soundsTab = el('button', { className: 'tab-btn', text: 'Sounds', type: 'button' });
    const synthTab = el('button', { className: 'tab-btn', text: 'Presets', type: 'button' });
    const fxTab = el('button', { className: 'tab-btn', text: 'FX', type: 'button' });
    this.tabBtn = { all: allTab, sounds: soundsTab, synths: synthTab, fx: fxTab };
    allTab.addEventListener('click', () => this.setTab('all'));
    soundsTab.addEventListener('click', () => this.setTab('sounds'));
    synthTab.addEventListener('click', () => this.setTab('synths'));
    fxTab.addEventListener('click', () => this.setTab('fx'));
    this.search = el('input', {
      className: 'browser-search',
      attrs: { type: 'search', placeholder: 'Search…', 'aria-label': 'Search the browser' },
    });
    this.search.addEventListener('input', () => this.render());
    toolbar.append(allTab, soundsTab, synthTab, fxTab, this.search);

    this.list = el('div', { className: 'browser-list' });
    this.footer = el('div', { className: 'browser-footer' });
    this.root.append(head, toolbar, this.list, this.footer);

    app.store.on((topic) => {
      // The browser list is static apart from settings and imported user
      // samples, so pattern/playlist/selection events must not rebuild its DOM.
      if (topic !== 'all' && topic !== 'channels' && topic !== 'project') return;
      // Keep the tab in step with persisted settings (profile import / reload).
      const savedTab = app.store.settings.browserTab;
      if (this.tab !== savedTab) {
        this.tab = savedTab;
        (Object.keys(this.tabBtn) as Tab[]).forEach((key) => this.tabBtn[key].classList.toggle('is-active', key === savedTab));
        this.search.placeholder =
          savedTab === 'all'
            ? 'Search everything…'
            : savedTab === 'sounds'
              ? 'Search sounds…'
              : savedTab === 'fx'
                ? 'Search effects…'
                : 'Search presets…';
      }
      this.render();
    });
    this.setTab(app.store.settings.browserTab);
  }

  private setTab(tab: Tab): void {
    this.tab = tab;
    this.app.store.updateSettings({ browserTab: tab });
    (Object.keys(this.tabBtn) as Tab[]).forEach((key) => this.tabBtn[key].classList.toggle('is-active', key === tab));
    this.search.placeholder =
      tab === 'all'
        ? 'Search everything…'
        : tab === 'sounds'
          ? 'Search sounds…'
          : tab === 'fx'
            ? 'Search effects…'
            : 'Search presets…';
    this.render();
  }

  private samples(): SampleEntry[] {
    const builtins = BUILTIN_SAMPLES.map((sample) => ({
      id: sample.id as string,
      label: sample.label,
      category: sample.category,
      builtin: true,
    }));
    const userIds = this.app.engine.bank
      ? this.app.engine.bank.ids().filter((id) => id.startsWith('user:'))
      : [];
    const user = userIds.map((id) => ({
      id,
      label: id.replace('user:', ''),
      category: 'Imported',
      builtin: false,
    }));
    return [...builtins, ...user];
  }

  private render(): void {
    const query = this.search.value.trim().toLowerCase();
    this.viewBtn.textContent = this.app.store.sampleView === 'wave' ? 'Wave' : 'Spec';
    this.list.innerHTML = '';
    // Flat list - no category headers (a folder view will come later; the
    // category metadata stays in the data model).
    if (this.tab === 'all') {
      this.renderSounds(query);
      this.renderSynths(query);
      this.renderKits(query);
      this.renderFx(query);
    } else if (this.tab === 'sounds') {
      this.renderSounds(query);
      this.renderKits(query);
    }
    else if (this.tab === 'fx') this.renderFx(query);
    else this.renderSynths(query);
    this.renderFooter();
  }

  /** Uniform row skeleton: [type icon][preview canvas][name]. */
  private makeRow(iconName: IconName, user: boolean, title: string): {
    row: HTMLDivElement;
    preview: HTMLCanvasElement;
    previewCtx: CanvasRenderingContext2D | null;
    label: HTMLSpanElement;
  } {
    const row = el('div', { className: 'browser-item', title });
    const badge = el('span', { className: `browser-icon ${user ? 'is-user' : 'is-builtin'}` }, [icon(iconName, 12)]);
    const preview = el('canvas', { className: 'browser-preview' }) as HTMLCanvasElement;
    preview.width = PREVIEW_W;
    preview.height = PREVIEW_H;
    const label = el('span', { className: 'browser-label' });
    row.append(badge, preview, label);
    return { row, preview, previewCtx: preview.getContext('2d'), label };
  }

  private renderSounds(query: string): void {
    const entries = this.samples().filter((entry) => !query || entry.label.toLowerCase().includes(query) || entry.category.toLowerCase().includes(query));
    if (entries.length === 0) {
      this.list.append(el('div', { className: 'browser-empty', text: 'No sounds match.' }));
      return;
    }
    for (const entry of entries) {
      const { row, previewCtx, label } = this.makeRow('music', !entry.builtin, `${entry.label} · ${entry.category}`);
      row.draggable = true;
      row.dataset.sampleId = entry.id;
      label.textContent = entry.label;
      const buffer = this.app.engine.bank.get(entry.id);
      if (previewCtx) {
        if (this.app.store.sampleView === 'spectro') {
          const spectrogram = buffer ? bufferSpectrogram(buffer) : sampleSpectrogram(entry.id);
          if (spectrogram) drawSpectrogram(previewCtx, spectrogram, 0, 0, PREVIEW_W, PREVIEW_H);
        } else {
          const samples = buffer
            ? buffer.getChannelData(0)
            : BUILTIN_SAMPLES.some((sample) => sample.id === entry.id)
              ? renderDrumSample(entry.id as BuiltinSampleId, 2200)
              : null;
          if (samples) drawWaveform(previewCtx, samples, 0, 0, PREVIEW_W, PREVIEW_H);
        }
      }
      row.addEventListener('click', () => {
        this.app.engine.previewSample(entry.id);
        this.app.store.setHint(`Preview ${entry.label} - drag onto the Channel Rack, double-click to add a channel`);
      });
      row.addEventListener('dblclick', () => {
        A.addChannel(this.app, { name: entry.label, kind: 'sampler', sampleId: entry.id });
      });
      row.addEventListener('dragstart', (event) => {
        event.dataTransfer?.setData('application/x-dawpup-sample', entry.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy';
      });
      row.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        openMenu(
          [
            {
              label: 'Add sampler channel',
              action: () => A.addChannel(this.app, { name: entry.label, kind: 'sampler', sampleId: entry.id }),
            },
            {
              label: 'Edit / chop sample…',
              action: () => this.app.openSampleEditor?.(entry.id),
            },
            {
              label: 'Create slicer channel',
              action: () => {
                const channel = A.addChannel(this.app, { name: `${entry.label} slices`, kind: 'slicer', sampleId: entry.id });
                const buffer = this.app.engine.bank.get(entry.id);
                if (buffer) {
                  const channels: Float32Array[] = [];
                  for (let index = 0; index < buffer.numberOfChannels; index += 1) channels.push(buffer.getChannelData(index));
                  const times = detectTransients(channels, buffer.sampleRate);
                  this.app.store.edit(() => {
                    channel.slicer = { slices: slicesFromTransients(times, buffer.duration), mode: 'transient' };
                  }, 'Create slicer channel');
                  this.app.engine.sync(this.app.store.project);
                  this.app.toast(`${entry.label}: ${times.length} slices mapped from key ${channel.rootKey}`);
                }
              },
            },
            {
              label: 'Send to selected channel',
              action: () => {
                const channel = this.app.store.selectedChannel;
                if (!channel) return;
                if (channel.kind === 'synth') {
                  this.app.toast('Select a sampler or slicer channel - plugin type is fixed at insert time');
                  return;
                }
                this.app.store.edit(() => {
                  channel.sampleId = entry.id;
                  channel.name = entry.label;
                }, 'Load sample');
                this.app.engine.sync(this.app.store.project);
                this.app.toast(`Loaded ${entry.label} into ${channel.name}`);
              },
            },
          ],
          event.clientX,
          event.clientY,
        );
      });
      this.list.append(row);
    }
  }

  private renderKits(query: string): void {
    const kits = SAMPLE_KITS.filter(
      (kit) => !query || kit.name.toLowerCase().includes(query) || kit.description.toLowerCase().includes(query),
    );
    for (const kit of kits) {
      const { row, previewCtx, label } = this.makeRow('kit', false, kit.description);
      label.textContent = kit.name;
      if (previewCtx) drawKitPreview(previewCtx, kit.channels.length, kit.name.length);
      row.addEventListener('dblclick', () => A.addSampleKit(this.app, kit.id));
      row.addEventListener('click', () => this.app.store.setHint(`${kit.name} - ${kit.description}. Double-click to add.`));
      this.list.append(row);
    }
  }

  private renderFx(query: string): void {
    const q = query.toLowerCase();
    const compact = q.replace(/\s+/g, '');
    const entries = FX_TYPES.filter((type) => {
      const def = FX_DEFS[type];
      const hay = `${def.label} ${def.short} ${def.category} ${def.description}`.toLowerCase();
      return !q || hay.includes(q) || hay.replace(/\s+/g, '').includes(compact);
    });
    if (entries.length === 0) {
      this.list.append(el('div', { className: 'browser-empty', text: 'No effects match.' }));
      return;
    }
    const track = this.app.store.project.mixerTracks[this.app.store.selectedMixerTrack];
    const trackLabel = track ? `${this.app.store.selectedMixerTrack + 1} · ${track.name}` : 'master';
    this.list.append(el('div', { className: 'browser-note', text: `Target: ${trackLabel}` }));
    for (const type of entries) {
      const def = FX_DEFS[type];
      const { row, previewCtx, label } = this.makeRow('fx', false, def.description);
      label.textContent = def.label;
      if (previewCtx) drawFxPreview(previewCtx, type);
      row.draggable = true;
      const add = (): void => this.addFx(type);
      row.addEventListener('dblclick', add);
      row.addEventListener('click', () => {
        this.app.store.setHint(`${def.label} - ${def.description}. Double-click to insert on ${trackLabel}.`);
      });
      row.addEventListener('dragstart', (event) => {
        event.dataTransfer?.setData('application/x-dawpup-fx', type);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy';
      });
      row.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        openMenu(
          [
            { label: `Insert on ${trackLabel}`, action: add },
            { separator: true },
            { label: def.description, disabled: true },
          ],
          event.clientX,
          event.clientY,
        );
      });
      this.list.append(row);
    }
  }

  private renderSynths(query: string): void {
    const entries = SYNTH_PRESETS.filter(
      (preset) =>
        !query ||
        preset.name.toLowerCase().includes(query) ||
        preset.category.toLowerCase().includes(query) ||
        preset.description.toLowerCase().includes(query) ||
        String(preset.synth.model ?? '').toLowerCase().includes(query),
    );
    if (entries.length === 0) {
      this.list.append(el('div', { className: 'browser-empty', text: 'No synth presets match.' }));
      return;
    }
    for (const preset of entries) {
      const { row, previewCtx, label } = this.makeRow('wave', false, preset.description);
      label.textContent = preset.name;
      if (previewCtx) drawSynthPreview(previewCtx, preset.synth);
      row.addEventListener('click', () => {
        void this.previewPreset(preset);
      });
      row.addEventListener('dblclick', () => {
        A.addChannel(this.app, { name: preset.name, kind: 'synth', synth: preset.synth });
        this.app.engine.previewSynth({ ...defaultSynthParams(), ...preset.synth });
        this.app.toast(`Added ${preset.name}`);
      });
      row.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        openMenu(
          [
            { label: 'Add synth channel', action: () => A.addChannel(this.app, { name: preset.name, kind: 'synth', synth: preset.synth }) },
            {
              label: 'Load into selected synth channel',
              disabled: this.app.store.selectedChannel?.kind !== 'synth',
              action: () => {
                const channel = this.app.store.selectedChannel;
                if (!channel || channel.kind !== 'synth') return;
                this.app.store.edit(() => {
                  channel.synth = { ...defaultSynthParams(), ...preset.synth };
                  channel.name = preset.name;
                }, `Load preset ${preset.name}`);
                this.app.engine.sync(this.app.store.project);
                this.app.engine.previewSynth(channel.synth);
              },
            },
          ],
          event.clientX,
          event.clientY,
        );
      });
      this.list.append(row);
    }
  }

  /** One-click audition for a preset row (other DAWs' browser preview behaviour). */
  private async previewPreset(preset: SynthPreset): Promise<void> {
    this.app.store.setHint(`${preset.name} - ${preset.description}. Double-click to add a channel.`);
    if (!(await A.ensureAudio(this.app))) return;
    this.app.engine.previewSynth({ ...defaultSynthParams(), ...preset.synth });
  }

  private addFx(type: FxType): void {
    const store = this.app.store;
    const trackIndex = store.selectedMixerTrack;
    const created = store.edit((project) => {
      const track = project.mixerTracks[trackIndex];
      if (!track) return null;
      const fx = createFx(type, project.nextId);
      project.nextId += 1;
      track.fx.push(fx);
      return fx;
    });
    if (!created) return;
    this.app.engine.sync(store.project);
    openFxWindow(this.app, trackIndex, created.id);
    this.app.toast(`${FX_DEFS[type].label} inserted on track ${trackIndex + 1}`);
  }

  private renderFooter(): void {
    const project = this.app.store.project;
    const clips = project.clips.length;
    const channels = project.channels.length;
    const sampleRate = this.app.engine.ready ? `${Math.round(this.app.engine.sampleRate / 1000)} kHz` : 'audio off';
    this.footer.textContent = `${channels} channels · ${project.patterns.length} patterns · ${clips} clips · ${sampleRate}`;
    this.footer.style.color = this.app.engine.ready ? C.dim : C.faint;
  }
}
