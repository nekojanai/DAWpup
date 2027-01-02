import { CHANNEL_COLORS, MAX_BPM, MIN_BPM } from '../core/constants';
import type { SnapValue } from '../core/notes';
import {
  createChannel,
  createPattern,
  createProject,
  defaultSamplerParams,
  defaultSynthParams,
  loadProject as parseProject,
  serializeProject,
} from '../core/project';
import { addNote, ensureLane, notesInStep, removeNotesInStep } from '../core/notes';
import { TICKS_PER_STEP, PPQ } from '../core/constants';
import type { Store } from '../core/store';
import type { Channel, ChannelKind, Note, PlayMode, Project, SynthParams } from '../core/types';
import { allocId } from '../core/util';
import type { AudioEngine } from '../audio/engine';
import { encodeWav } from '../audio/wav';
import { playClicker } from '../audio/clicker';
import { sampleKitById } from '../core/sampleKits';
import { AudioInputRecorder, type RecordingResult } from '../audio/recorder';
import { recordingClipTicks, trimRecording } from '../core/recording';
import { gridSlices } from '../core/slicer';
import { freePlaylistTrack } from '../core/automation';
import { encodeMidi } from '../core/midi';
import { createFromTemplate, type TemplateId } from '../core/templates';
import { applyProfileData, buildProfile } from './profile';
import { applyTheme } from '../ui/theme';
import { songEndTicks } from '../audio/sequencer';

export interface AppCtx {
  store: Store;
  engine: AudioEngine;
  toast: (message: string) => void;
  input?: {
    toggleTyping: () => void;
    enableMidi: () => Promise<void>;
  };
  /** Opens the floating pattern rail; set by the app after construction. */
  openPatternRail?: () => void;
  /** Toggles the browser panel (drawer on narrow screens). */
  toggleBrowser?: () => void;
  /** Opens the undo-history panel. */
  openHistory?: () => void;
  /** Closes the undo-history panel. */
  closeHistory?: () => void;
  /** Opens the destructive sample editor for a loaded sample. */
  openSampleEditor?: (sampleId: string) => void;
  /** Opens the mixer in a synced popup window. */
  openDetachedMixer?: () => void;
  /** Opens any panel in its own synced popup window. */
  openDetachedPanel?: (id: string) => void;
  /** Toggles a global window from the View menu. */
  toggleWindow?: (id: GlobalWindowId) => void;
  /** Whether a global window is currently visible (View menu checkmarks). */
  isWindowVisible?: (id: GlobalWindowId) => boolean;
  /** View menu: dock every window back to its default slot. */
  resetLayout?: () => void;
}

/** Windows listed under the View menu. */
export type GlobalWindowId = 'browser' | 'rack' | 'playlist' | 'pianoroll' | 'mixer' | 'patterns' | 'history';

const STORAGE_KEY = 'dawpup.project.v1';

export async function ensureAudio(ctx: AppCtx): Promise<boolean> {
  try {
    await ctx.engine.init(ctx.store.project);
    return true;
  } catch (error) {
    ctx.toast(`Audio unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

const recorders = new WeakMap<AppCtx, { recorder: AudioInputRecorder; startTick: number }>();

function finishRecording(ctx: AppCtx, result: RecordingResult, startTick: number): void {
  const audioCtx = ctx.engine.ctx;
  if (!audioCtx) return;
  const trimmed = trimRecording(result.left, result.right, ctx.store.settings.inputLatencyMs, result.sampleRate);
  const frames = trimmed.left.length;
  if (frames === 0) {
    ctx.toast('Nothing was recorded after latency trim');
    return;
  }
  const buffer = audioCtx.createBuffer(2, frames, result.sampleRate);
  buffer.copyToChannel(trimmed.left, 0);
  buffer.copyToChannel(trimmed.right, 1);
  const id = `user:recording-${Date.now()}`;
  ctx.engine.bank.addBuffer(id, buffer);
  const seconds = frames / result.sampleRate;
  const length = recordingClipTicks(seconds, ctx.store.project.bpm);
  let created = 0;
  ctx.store.edit((project) => {
    const track = freePlaylistTrack(project, startTick, length);
    const clip = {
      id: project.nextId++,
      track,
      start: startTick,
      length,
      sampleId: id,
      offset: 0,
      gain: 1,
      reversed: false,
      stretch: 1,
      pitch: 0,
      fadeIn: 0.01,
      fadeOut: 0.02,
    };
    project.audioClips.push(clip);
    created = clip.id;
  });
  ctx.store.selectedAudioIds = new Set([created]);
  ctx.store.selectedClipIds.clear();
  ctx.store.emit('selection');
  ctx.toast(`Recorded ${seconds.toFixed(2)} s to the playlist at ${(startTick / (PPQ * 4)).toFixed(2)} bars`);
}

/**
 * Toggle microphone/line-input recording. The finished take becomes an audio
 * clip on a free playlist track at the position where recording started.
 */
export async function toggleAudioRecord(ctx: AppCtx): Promise<void> {
  const current = recorders.get(ctx);
  if (current) {
    recorders.delete(ctx);
    ctx.store.audioRecording = false;
    ctx.store.emit('transport');
    try {
      const result = await current.recorder.stop();
      if (result) finishRecording(ctx, result, current.startTick);
      else ctx.toast('Nothing was recorded');
    } catch (error) {
      ctx.toast(`Recording failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }
  if (!(await ensureAudio(ctx))) return;
  const audioCtx = ctx.engine.ctx;
  if (!audioCtx) {
    ctx.toast('Audio engine is not ready');
    return;
  }
  const recorder = new AudioInputRecorder();
  try {
    await recorder.start(audioCtx, {
      deviceId: ctx.store.settings.inputDeviceId || undefined,
      monitor: ctx.store.settings.inputMonitor,
    });
  } catch (error) {
    ctx.toast(`Audio input unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const startTick = Math.max(
    0,
    Math.round(ctx.engine.isPlaying ? ctx.engine.positionTicks() : ctx.store.transport.position),
  );
  recorders.set(ctx, { recorder, startTick });
  ctx.store.audioRecording = true;
  ctx.store.emit('transport');
  ctx.toast('Recording audio input - click the mic again to stop');
}

async function playFrom(ctx: AppCtx, tick: number, withCountIn = false): Promise<void> {
  if (!(await ensureAudio(ctx))) return;
  const project = ctx.store.project;
  if (withCountIn && !ctx.engine.isPlaying && project.countIn > 0) {
    await ctx.engine.countIn(project, project.countIn);
  }
  const mode = ctx.store.transport.mode;
  try {
    await ctx.engine.play(project, mode, tick);
    ctx.store.setTransport({ playing: true, position: tick });
  } catch (error) {
    ctx.toast(`Playback failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Space / Play button: play, or pause where we are when already playing. */
export async function togglePlay(ctx: AppCtx): Promise<void> {
  if (ctx.engine.isPlaying) {
    ctx.engine.pause();
    ctx.store.setTransport({ playing: false, recording: false, position: ctx.engine.positionTicks() });
    return;
  }
  await playFrom(ctx, ctx.store.transport.position, true);
}

/** Ctrl+Space: pause where we are, or resume from there. */
export async function pauseResume(ctx: AppCtx): Promise<void> {
  if (ctx.engine.isPlaying) {
    ctx.engine.pause();
    ctx.store.setTransport({ playing: false, recording: false, position: ctx.engine.positionTicks() });
    return;
  }
  await playFrom(ctx, ctx.store.transport.position);
}

export function stopAndRewind(ctx: AppCtx): void {
  ctx.engine.stop();
  ctx.store.setTransport({ playing: false, recording: false, position: 0 });
}

export function panic(ctx: AppCtx): void {
  ctx.engine.panic();
  ctx.store.setTransport({ playing: false, recording: false, position: 0 });
  ctx.toast('Panic: all notes off');
}

/** Toggle solo on the selected channels (multi-select aware). */
export function toggleSelectedChannelSolo(ctx: AppCtx): void {
  const store = ctx.store;
  const ids =
    store.selectedChannelIds.size > 0
      ? [...store.selectedChannelIds]
      : store.selectedChannelId !== null
        ? [store.selectedChannelId]
        : [];
  if (ids.length === 0) {
    ctx.toast('Solo: select a channel first');
    return;
  }
  const anyUnsolo = ids.some((id) => !store.project.channels.find((channel) => channel.id === id)?.solo);
  store.edit(
    (project) => {
      for (const channel of project.channels) {
        if (ids.includes(channel.id)) channel.solo = anyUnsolo;
      }
    },
    anyUnsolo ? 'Solo channels' : 'Unsolo channels',
  );
  ctx.toast(anyUnsolo ? `Solo: ${ids.length} channel(s)` : 'Solo off');
}

/** Bypass / re-enable every master-bus insert in one gesture. */
export function toggleMasterFxBypass(ctx: AppCtx): void {
  const fx = ctx.store.project.masterFx ?? [];
  if (fx.length === 0) {
    ctx.toast('No master inserts to bypass');
    return;
  }
  const anyEnabled = fx.some((insert) => insert.enabled);
  ctx.store.edit(
    (project) => {
      for (const insert of project.masterFx) insert.enabled = !anyEnabled;
    },
    anyEnabled ? 'Bypass master inserts' : 'Enable master inserts',
  );
  ctx.toast(anyEnabled ? 'Master inserts bypassed' : 'Master inserts enabled');
}

/** Record arms the transport and starts playback if it is stopped. */
export async function toggleRecord(ctx: AppCtx): Promise<void> {
  const store = ctx.store;
  if (store.transport.recording) {
    store.setTransport({ recording: false });
    ctx.toast('Recording stopped');
    return;
  }
  if (!(await ensureAudio(ctx))) return;
  if (!ctx.engine.isPlaying) {
    await playFrom(ctx, store.transport.position, true);
  }
  store.setTransport({ recording: true });
  ctx.toast('Recording - play notes with the typing keyboard or MIDI');
}

export async function setMode(ctx: AppCtx, mode: PlayMode): Promise<void> {
  if (ctx.store.transport.mode === mode) return;
  if (ctx.engine.isPlaying) stopAndRewind(ctx);
  ctx.store.setTransport({ mode, position: 0 });
}

export function setBpm(ctx: AppCtx, bpm: number): void {
  const value = Math.round(Math.min(MAX_BPM, Math.max(MIN_BPM, bpm)));
  if (value === ctx.store.project.bpm) return;
  const wasPlaying = ctx.engine.isPlaying;
  const tick = ctx.engine.positionTicks();
  ctx.store.edit((project) => {
    project.bpm = value;
  });
  if (wasPlaying) void ctx.engine.play(ctx.store.project, ctx.store.transport.mode, tick);
}

export function setSwing(ctx: AppCtx, swing: number): void {
  ctx.store.edit((project) => {
    project.swing = Math.max(0, Math.min(1, swing));
  });
}

export function toggleMetronome(ctx: AppCtx): void {
  const enabled = !ctx.store.project.metronome;
  ctx.store.edit((project) => {
    project.metronome = enabled;
  });
  ctx.toast(`Metronome ${enabled ? 'on' : 'off'}`);
}

/** Options > Loop song playback: loops the song instead of ending at the last bar. */
export function toggleSongLoop(ctx: AppCtx): void {
  const enabled = !ctx.store.project.loop.enabled;
  ctx.store.edit((project) => {
    project.loop.enabled = enabled;
    if (enabled) {
      // Make sure the loop region covers the whole arrangement when it was left
      // at the old 16-bar default and the song is longer.
      project.loop.end = Math.max(project.loop.end, songEndTicks(project));
    }
  }, enabled ? 'Loop song playback on' : 'Loop song playback off');
  ctx.toast(enabled ? 'Song loop on' : 'Song loop off');
}

export function setMasterVolume(ctx: AppCtx, volume: number): void {
  ctx.store.edit((project) => {
    project.masterVolume = Math.max(0, Math.min(1.5, volume));
  });
}

export function setGlobalSnap(ctx: AppCtx, snap: SnapValue): void {
  // Toolbar snap is a master control: it sets both editors' snap grids.
  ctx.store.updateSettings({ snap, playlistSnap: snap, pianoRollSnap: snap });
  ctx.store.emit('transport');
}

export function addChannel(
  ctx: AppCtx,
  init: { name: string; kind?: ChannelKind; sampleId?: string | null; color?: string; synth?: Partial<SynthParams> },
): Channel {
  const channel = ctx.store.edit((project) =>
    createChannel(project, {
      name: init.name,
      kind: init.kind,
      sampleId: init.sampleId ?? null,
      color: init.color ?? CHANNEL_COLORS[project.channels.length % CHANNEL_COLORS.length],
      mixerTrack: Math.min(project.mixerTracks.length - 1, project.channels.length),
      synth: init.synth,
    }),
  );
  ctx.store.selectChannel(channel.id);
  ctx.toast(`Added ${init.name}`);
  return channel;
}

/**
 * Explicitly replace a channel's plugin type. Channel kind is immutable in the
 * normal UI; this is the one destructive route that swaps in a fresh plugin while
 * keeping the channel id, notes, name, colour and mixer routing.
 */
export function replaceChannelKind(ctx: AppCtx, channelId: number, kind: ChannelKind): void {
  let changed = false;
  ctx.store.edit((project) => {
    const channel = project.channels.find((candidate) => candidate.id === channelId);
    if (!channel || channel.kind === kind) return;
    channel.kind = kind;
    if (kind === 'synth') {
      channel.synth = { ...defaultSynthParams() };
      channel.slicer = undefined;
    } else {
      if (!channel.sampleId) channel.sampleId = kind === 'slicer' ? 'amenBreak' : 'kick';
      channel.sampler = { ...defaultSamplerParams(), pitchLock: true };
      channel.slicer = kind === 'slicer' ? { slices: gridSlices(16, 1), mode: 'grid' } : undefined;
    }
    changed = true;
  }, `Replace channel with ${kind}`);
  if (changed) {
    ctx.engine.sync(ctx.store.project);
    ctx.toast(`Channel replaced with ${kind === 'synth' ? 'Synth' : kind === 'sampler' ? 'Sampler' : 'Slicer'}`);
  }
}

/** Add a ready-made kit: one sampler channel per entry, consecutive mixer tracks. */
export function addSampleKit(ctx: AppCtx, kitId: string): void {
  const kit = sampleKitById(kitId);
  if (!kit) return;
  let created = 0;
  ctx.store.edit((project) => {
    const firstTrack = Math.min(project.mixerTracks.length - 1, project.channels.length);
    kit.channels.forEach((entry, index) => {
      createChannel(project, {
        name: entry.name,
        kind: entry.kind ?? 'sampler',
        sampleId: entry.sampleId,
        rootKey: entry.rootKey,
        mixerTrack: Math.min(project.mixerTracks.length - 1, firstTrack + index),
        sampler: { ...entry.sampler, pitchLock: entry.pitchLock ?? true },
      });
      if (entry.slicer) {
        const channel = project.channels[project.channels.length - 1];
        if (channel) channel.slicer = { slices: [...entry.slicer.slices], mode: entry.slicer.mode };
      }
      created += 1;
    });
  });
  if (created > 0) {
    const last = ctx.store.project.channels[ctx.store.project.channels.length - 1];
    if (last) ctx.store.selectChannel(last.id);
    ctx.toast(`${kit.name} added - ${created} channels`);
  }
}

/** Add a step note without toggling; expects an open store gesture. */
export function addStepNote(store: Store, channel: Channel, step: number): Note | null {
  const pattern = store.pattern;
  const lane = ensureLane(pattern, channel.id);
  const existing = notesInStep(lane, step);
  if (existing.length > 0) return existing[0]!;
  return addNote(store.project, pattern, channel.id, {
    key: channel.rootKey,
    start: step * TICKS_PER_STEP,
    length: TICKS_PER_STEP,
    velocity: 0.78,
  });
}

/** Delete every note starting in a step; expects an open store gesture. */
export function deleteStepData(store: Store, channel: Channel, step: number): void {
  removeNotesInStep(store.pattern, channel.id, step);
}

export function deleteChannel(ctx: AppCtx, channelId: number): void {
  const channel = ctx.store.project.channels.find((c) => c.id === channelId);
  if (!channel) return;
  if (ctx.store.project.channels.length <= 1) {
    ctx.toast('A project needs at least one channel');
    return;
  }
  ctx.store.edit((project) => {
    project.channels = project.channels.filter((c) => c.id !== channelId);
    for (const pattern of project.patterns) delete pattern.lanes[String(channelId)];
  });
  if (ctx.store.selectedChannelId === channelId) {
    ctx.store.selectedChannelId = ctx.store.project.channels[0]?.id ?? null;
  }
  ctx.engine.sync(ctx.store.project);
  ctx.toast(`Deleted ${channel.name}`);
}

export function duplicateChannel(ctx: AppCtx, channelId: number): void {
  const source = ctx.store.project.channels.find((c) => c.id === channelId);
  if (!source) return;
  ctx.store.edit((project) => {
    const copy: Channel = structuredClone(source);
    copy.id = allocId(project);
    copy.name = `${source.name} copy`;
    project.channels.push(copy);
    ctx.store.selectedChannelId = copy.id;
  });
  ctx.toast(`Cloned ${source.name}`);
}

export function setPatternBars(ctx: AppCtx, bars: number): void {
  const pattern = ctx.store.pattern;
  const value = Math.max(1, Math.min(64, Math.round(bars)));
  if (pattern.bars === value && pattern.autoLength === false) return;
  ctx.store.edit(() => {
    pattern.bars = value;
    // +/- pins an explicit length; Auto (follow the last note) is the default.
    pattern.autoLength = false;
  });
}

/** Let the pattern loop follow the last bar that contains notes again. */
export function setPatternAutoLength(ctx: AppCtx): void {
  const pattern = ctx.store.pattern;
  if (pattern.autoLength !== false) return;
  ctx.store.edit(() => {
    pattern.autoLength = true;
  });
}

export function addPattern(ctx: AppCtx): void {
  ctx.store.edit((project) => {
    const pattern = createPattern(project, `Pattern ${project.patterns.length + 1}`);
    project.selectedPatternId = pattern.id;
  });
  ctx.store.selectedNoteIds.clear();
}

export function clonePattern(ctx: AppCtx): void {
  const source = ctx.store.pattern;
  ctx.store.edit((project) => {
    const pattern = createPattern(project, `${source.name} copy`);
    pattern.bars = source.bars;
    pattern.lanes = structuredClone(source.lanes);
    for (const lane of Object.values(pattern.lanes)) {
      for (const note of lane.notes) note.id = allocId(project);
    }
    project.selectedPatternId = pattern.id;
  });
}

export function renamePattern(ctx: AppCtx, patternId: number, name: string): void {
  const pattern = ctx.store.project.patterns.find((p) => p.id === patternId);
  const trimmed = name.trim();
  if (!pattern || !trimmed) return;
  ctx.store.edit(() => {
    pattern.name = trimmed;
  });
}

export function deletePattern(ctx: AppCtx, patternId: number): void {
  if (ctx.store.project.patterns.length <= 1) {
    ctx.toast('A project needs at least one pattern');
    return;
  }
  ctx.store.edit((project) => {
    project.patterns = project.patterns.filter((p) => p.id !== patternId);
    project.clips = project.clips.filter((clip) => clip.patternId !== patternId);
    project.selectedPatternId = project.patterns[0]!.id;
  });
  ctx.toast('Pattern deleted');
}

export function undo(ctx: AppCtx): void {
  if (!ctx.store.undo()) ctx.toast('Nothing to undo');
  else ctx.engine.sync(ctx.store.project);
}

export function redo(ctx: AppCtx): void {
  if (!ctx.store.redo()) ctx.toast('Nothing to redo');
  else ctx.engine.sync(ctx.store.project);
}

export function saveProject(ctx: AppCtx): void {
  try {
    localStorage.setItem(STORAGE_KEY, serializeProject(ctx.store.project));
    ctx.store.noteSaved();
    ctx.toast('Project saved to this browser');
  } catch (error) {
    ctx.toast(`Save failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function loadSavedProject(ctx: AppCtx): void {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) {
    ctx.toast('No saved project found');
    return;
  }
  try {
    const project = parseProject(raw);
    if (ctx.engine.isPlaying) ctx.engine.stop();
    ctx.store.loadProject(project);
    ctx.engine.sync(project);
    ctx.toast('Project loaded');
  } catch (error) {
    ctx.toast(`Load failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function newProject(ctx: AppCtx): void {
  if (ctx.engine.isPlaying) ctx.engine.stop();
  const project = createProject('Untitled');
  ctx.store.loadProject(project);
  ctx.engine.sync(project);
  ctx.toast('New project');
}

export function writeProjectFile(ctx: AppCtx): void {
  const json = serializeProject(ctx.store.project);
  const blob = new Blob([json], { type: 'application/json' });
  download(blob, `${ctx.store.project.name.replace(/\s+/g, '-')}.dawpup.json`);
}

export async function openProjectFile(ctx: AppCtx, file: File): Promise<void> {
  try {
    const project = parseProject(await file.text());
    if (ctx.engine.isPlaying) ctx.engine.stop();
    ctx.store.loadProject(project);
    ctx.engine.sync(project);
    ctx.toast('Project opened');
  } catch (error) {
    ctx.toast(`Open failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function importSample(ctx: AppCtx, file: File): Promise<void> {
  if (!(await ensureAudio(ctx))) return;
  if (!ctx.engine.ctx) return;
  try {
    const id = await ctx.engine.bank.loadUserFile(ctx.engine.ctx, file);
    addChannel(ctx, { name: file.name.replace(/\.[^.]+$/, ''), kind: 'sampler', sampleId: id });
    ctx.toast(`Loaded ${file.name}`);
  } catch (error) {
    ctx.toast(`Sample import failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function loadTemplate(ctx: AppCtx, id: TemplateId): void {
  if (ctx.engine.isPlaying) ctx.engine.stop();
  const project = createFromTemplate(id);
  ctx.store.loadProject(project);
  ctx.engine.sync(project);
  ctx.toast(`Loaded template · ${project.name}`);
}

export async function freezeMixerTrack(ctx: AppCtx, trackIndex: number): Promise<void> {
  const project = ctx.store.project;
  const track = project.mixerTracks[trackIndex];
  if (!track) return;
  if (track.frozen) {
    ctx.store.edit((p) => {
      const target = p.mixerTracks[trackIndex];
      if (!target) return;
      const bounce = target.bounceSampleId;
      target.frozen = false;
      target.bounceSampleId = undefined;
      if (bounce) p.audioClips = p.audioClips.filter((clip) => clip.sampleId !== bounce);
    }, 'Unfreeze mixer track');
    ctx.engine.sync(ctx.store.project);
    ctx.toast(`Unfroze ${track.name}`);
    return;
  }
  if (!(await ensureAudio(ctx))) return;
  const clone = structuredClone(project) as Project;
  clone.mixerTracks.forEach((candidate, index) => {
    candidate.frozen = false;
    candidate.mute = index !== trackIndex;
  });
  clone.masterFx = [];
  clone.masterVolume = 1;
  ctx.toast(`Freezing ${track.name}…`);
  try {
    const rendered = await ctx.engine.renderOffline(clone, ctx.engine.sampleRate);
    const id = `bounce:${trackIndex}:${Date.now()}`;
    ctx.engine.bank.addBuffer(id, rendered);
    const length = Math.max(TICKS_PER_STEP, songEndTicks(project));
    let created = 0;
    ctx.store.edit((p) => {
      const target = p.mixerTracks[trackIndex];
      if (!target) return;
      target.frozen = true;
      target.bounceSampleId = id;
      created = p.nextId++;
      p.audioClips.push({
        id: created,
        track: freePlaylistTrack(p, 0, length),
        start: 0,
        length,
        sampleId: id,
        offset: 0,
        gain: 1,
        reversed: false,
        stretch: 1,
        pitch: 0,
        route: -1,
        fadeIn: 0,
        fadeOut: 0,
      });
    }, 'Freeze mixer track');
    ctx.store.selectedAudioIds = new Set(created ? [created] : []);
    ctx.store.emit('selection');
    ctx.engine.sync(ctx.store.project);
    ctx.toast(`${track.name} frozen to an audio clip (${rendered.duration.toFixed(1)} s)`);
  } catch (error) {
    ctx.toast(`Freeze failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function exportProfile(ctx: AppCtx): void {
  const profile = buildProfile();
  const blob = new Blob([JSON.stringify(profile, null, 2)], { type: 'application/json' });
  download(blob, `${ctx.store.project.name.replace(/\s+/g, '-') || 'dawpup'}.dawpup-profile.json`);
  ctx.toast('Profile exported - settings, layout and saved FX presets');
}

export async function importProfile(ctx: AppCtx, file: File): Promise<void> {
  try {
    const applied = applyProfileData(JSON.parse(await file.text()));
    ctx.store.replaceSettings(applied.settings);
    applyTheme(applied.settings.theme);
    const suffix = applied.warnings.length > 0 ? ` · ${applied.warnings.length} warning(s)` : '';
    ctx.toast(`Profile imported · reload the page to apply window/layout geometry${suffix}`);
  } catch (error) {
    ctx.toast(`Profile import failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function exportMidiFile(ctx: AppCtx): void {
  try {
    const mode = ctx.store.transport.mode;
    const midi = encodeMidi(ctx.store.project, mode);
    const blob = new Blob([new Uint8Array(midi.data)], { type: 'audio/midi' });
    const base = ctx.store.project.name.replace(/\s+/g, '-') || 'dawpup';
    download(blob, `${base}-${mode}.mid`);
    ctx.toast(`MIDI exported: ${midi.notes} notes, ${midi.tracks} tracks (${mode})`);
    playClicker(ctx.engine);
  } catch (error) {
    ctx.toast(`MIDI export failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function exportWav(ctx: AppCtx): Promise<void> {
  if (!(await ensureAudio(ctx))) return;
  ctx.toast('Rendering arrangement…');
  try {
    const buffer = await ctx.engine.renderOffline(ctx.store.project);
    const left = buffer.getChannelData(0) as Float32Array<ArrayBuffer>;
    const right = buffer.numberOfChannels > 1 ? (buffer.getChannelData(1) as Float32Array<ArrayBuffer>) : left;
    const wav = encodeWav([left, right], { sampleRate: buffer.sampleRate });
    download(new Blob([wav], { type: 'audio/wav' }), `${ctx.store.project.name.replace(/\s+/g, '-')}.wav`);
    ctx.toast('WAV exported');
  } catch (error) {
    ctx.toast(`Render failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
