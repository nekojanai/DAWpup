import type { ChangeTopic, Id, Pattern, Project, TransportState } from './types';
import type { ClipboardData } from './clipboard';
import { History } from './history';
import { createProject } from './project';
import { deepClone } from './util';
import type { SnapValue } from './notes';
import { normalizeSettings, readSettings, writeSettings, type AppSettings } from './settings';
import { songEndTicks } from '../audio/sequencer';

export type StoreListener = (topic: ChangeTopic) => void;

/**
 * Single source of truth for UI + engine. Edits are funnelled through `edit()`
 * (atomic, snapshot per call) or the gesture API (one snapshot per drag), so
 * undo behaves the way a DAW user expects.
 */
export class Store {
  project: Project;
  transport: TransportState = { playing: false, mode: 'pattern', position: 0, recording: false };
  selectedChannelId: Id | null = null;
  selectedChannelIds = new Set<Id>();
  clipboard: ClipboardData | null = null;
  selectedMixerTrack = 0;
  selectedNoteIds = new Set<Id>();
  selectedClipIds = new Set<Id>();
  selectedAutomationIds = new Set<Id>();
  selectedAudioIds = new Set<Id>();
  pianoRollChannelId: Id | null = null;
  channelSettingsId: Id | null = null;
  pianoRollOpen = false;
  snap: SnapValue = '1/16';
  /** Sample visualiser mode: waveform (default) or spectrogram. */
  sampleView: 'wave' | 'spectro' = 'wave';
  typingKeyboard = true;
  midiEnabled = false;
  recordQuantize = true;
  keyboardOctave = 0;
  hint = '';
  status = '';
  /** True while the microphone/line input is being captured to an audio clip. */
  audioRecording = false;
  /** True when the project has unsaved edits since the last autosave/manual save. */
  dirty = false;
  /** Epoch ms of the last autosave or manual save. */
  savedAt = 0;
  /** MIDI keys sounding right now (sequencer + typing/MIDI), for the HUD. */
  soundingKeys = new Set<number>();
  /** Same, grouped by channel, for the piano-roll playback highlight. */
  soundingByChannel = new Map<Id, Set<number>>();
  readonly history = new History();
  settings: AppSettings = readSettings();
  private listeners = new Set<StoreListener>();

  constructor(project?: Project) {
    this.project = project ?? createProject();
    this.selectedChannelId = this.project.channels[0]?.id ?? null;
    this.selectedMixerTrack = 0;
    this.applySettings();
    if (this.selectedChannelId !== null) this.selectedChannelIds.add(this.selectedChannelId);
  }

  private applySettings(): void {
    this.snap = this.settings.snap;
    this.sampleView = this.settings.sampleView;
    this.recordQuantize = this.settings.recordQuantize;
    this.typingKeyboard = this.settings.typingKeyboard;
  }

  /** Merge persisted UI/audio settings, apply them and save to localStorage. */
  updateSettings(patch: Partial<AppSettings>): void {
    this.settings = normalizeSettings({ ...this.settings, ...patch });
    this.applySettings();
    writeSettings(this.settings);
    this.emit('all');
  }

  replaceSettings(settings: AppSettings): void {
    this.settings = normalizeSettings(settings);
    this.applySettings();
    writeSettings(this.settings);
    this.emit('all');
  }

  get pattern(): Pattern {
    return (
      this.project.patterns.find((p) => p.id === this.project.selectedPatternId) ?? this.project.patterns[0]!
    );
  }

  get selectedChannel() {
    return this.project.channels.find((c) => c.id === this.selectedChannelId);
  }

  on(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(topic: ChangeTopic = 'all'): void {
    for (const listener of this.listeners) listener(topic);
  }

  /** Atomic mutation with an undo snapshot. */
  edit<T>(mutator: (project: Project) => T, label = 'Edit'): T {
    this.cancelTouchFrame();
    const before = deepClone(this.project);
    const previousContentEnd = songEndTicks(this.project);
    try {
      const result = mutator(this.project);
      this.syncLoopEnd(previousContentEnd);
      this.history.record(before, label);
      this.dirty = true;
      this.emit('all');
      return result;
    } catch (error) {
      this.project = before;
      this.emit('all');
      throw error;
    }
  }

  /** Last known arrangement end, used by the loop-follow heuristic during drags. */
  private gestureContentEnd = 0;

  /**
   * Keep the loop end following the arrangement: when the loop end was at (or
   * past) the previous content end and the content grows beyond it, the loop
   * extends to the new end. A loop explicitly set shorter than the content is
   * left alone.
   */
  private syncLoopEnd(previousContentEnd: number): number {
    const contentEnd = songEndTicks(this.project);
    const loop = this.project.loop;
    if (loop.enabled && contentEnd > loop.end && loop.end >= previousContentEnd) {
      loop.end = contentEnd;
    }
    return contentEnd;
  }

  private pendingTouchTopic: ChangeTopic | null = null;
  private touchFrame: number | null = null;

  /** Begin a continuous gesture (drag); call touch() on every change. */
  beginGesture(topic: ChangeTopic = 'all', label = 'Edit'): void {
    this.history.begin(this.project, label);
    this.pendingGestureTopic = topic;
    this.gestureContentEnd = songEndTicks(this.project);
  }

  /**
   * Notify listeners of a continuous gesture update. High-frequency pointermove
   * calls are coalesced into one animation-frame flush so dragging a knob never
   * triggers dozens of redundant UI/canvas/graph rebuilds per frame.
   */
  touch(topic: ChangeTopic = 'all'): void {
    if (topic === 'all' || topic === 'playlist' || topic === 'project') {
      this.gestureContentEnd = this.syncLoopEnd(this.gestureContentEnd);
    }
    this.history.markDirty();
    this.dirty = true;
    this.pendingTouchTopic =
      this.pendingTouchTopic === null || this.pendingTouchTopic === topic ? topic : 'all';
    if (typeof requestAnimationFrame !== 'function') {
      this.flushTouch();
      return;
    }
    if (this.touchFrame === null) {
      this.touchFrame = requestAnimationFrame(() => {
        this.touchFrame = null;
        this.flushTouch();
      });
    }
  }

  private flushTouch(): void {
    const topic = this.pendingTouchTopic;
    this.pendingTouchTopic = null;
    if (topic) this.emit(topic);
  }

  private cancelTouchFrame(): void {
    if (this.touchFrame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.touchFrame);
    }
    this.touchFrame = null;
    this.pendingTouchTopic = null;
  }

  /** Record that the project was persisted (autosave or manual save). */
  noteSaved(): void {
    this.dirty = false;
    this.savedAt = Date.now();
    this.emit('status');
  }

  endGesture(): void {
    this.cancelTouchFrame();
    this.history.end();
    this.pendingGestureTopic = null;
    this.emit('all');
  }

  private pendingGestureTopic: ChangeTopic | null = null;

  get gestureTopic(): ChangeTopic | null {
    return this.pendingGestureTopic;
  }

  undo(): boolean {
    this.cancelTouchFrame();
    const previous = this.history.undo(this.project);
    if (!previous) return false;
    this.project = previous;
    this.validateSelection();
    this.dirty = true;
    this.emit('all');
    return true;
  }

  redo(): boolean {
    this.cancelTouchFrame();
    const next = this.history.redo(this.project);
    if (!next) return false;
    this.project = next;
    this.validateSelection();
    this.dirty = true;
    this.emit('all');
    return true;
  }

  canUndo(): boolean {
    return this.history.canUndo();
  }

  canRedo(): boolean {
    return this.history.canRedo();
  }

  undoLabels(): string[] {
    return this.history.undoLabels();
  }

  redoLabels(): string[] {
    return this.history.redoLabels();
  }

  /** Replace the whole project (load) and reset undo history. */
  loadProject(project: Project): void {
    this.cancelTouchFrame();
    this.project = project;
    this.history.clear();
    this.selectedChannelId = project.channels[0]?.id ?? null;
    this.selectedChannelIds = new Set(this.selectedChannelId !== null ? [this.selectedChannelId] : []);
    this.selectedMixerTrack = 0;
    this.selectedNoteIds.clear();
    this.selectedClipIds.clear();
    this.selectedAutomationIds.clear();
    this.selectedAudioIds.clear();
    this.pianoRollChannelId = null;
    this.pianoRollOpen = false;
    this.channelSettingsId = null;
    this.transport.position = 0;
    this.validateSelection();
    this.emit('all');
  }

  setPattern(patternId: Id): void {
    if (!this.project.patterns.some((p) => p.id === patternId)) return;
    this.project.selectedPatternId = patternId;
    this.selectedNoteIds.clear();
    this.emit('pattern');
    // other-DAW-style auto-locate: focus the first channel that actually has notes in
    // the new pattern, so the rack and piano roll follow the selection.
    const pattern = this.project.patterns.find((p) => p.id === patternId);
    if (!pattern) return;
    const firstWithNotes = this.project.channels.find(
      (channel) => (pattern.lanes[String(channel.id)]?.notes.length ?? 0) > 0,
    );
    if (firstWithNotes) this.selectChannel(firstWithNotes.id);
  }

  setTransport(patch: Partial<TransportState>): void {
    this.transport = { ...this.transport, ...patch };
    this.emit('transport');
  }

  selectChannel(channelId: Id | null, mode: 'replace' | 'add' | 'toggle' = 'replace'): void {
    if (channelId === null) {
      this.selectedChannelId = null;
      this.selectedChannelIds.clear();
      this.emit('selection');
      return;
    }
    if (mode === 'replace') {
      this.selectedChannelIds.clear();
      this.selectedChannelIds.add(channelId);
    } else if (mode === 'add') {
      this.selectedChannelIds.add(channelId);
    } else if (this.selectedChannelIds.has(channelId)) {
      this.selectedChannelIds.delete(channelId);
    } else {
      this.selectedChannelIds.add(channelId);
    }
    this.selectedChannelId = this.selectedChannelIds.has(channelId)
      ? channelId
      : this.selectedChannelIds.values().next().value ?? null;
    if (this.selectedChannelId !== null) {
      const channel = this.project.channels.find((c) => c.id === this.selectedChannelId);
      if (channel && channel.mixerTrack >= 0) this.selectedMixerTrack = channel.mixerTrack;
    }
    this.emit('selection');
  }

  selectAllChannels(): void {
    this.selectedChannelIds = new Set(this.project.channels.map((c) => c.id));
    this.selectedChannelId = this.project.channels[0]?.id ?? null;
    this.emit('selection');
  }

  get selectedChannels(): number[] {
    return [...this.selectedChannelIds];
  }

  selectMixerTrack(index: number): void {
    this.selectedMixerTrack = index;
    this.emit('selection');
  }

  openChannelSettings(channelId?: Id): void {
    const id = channelId ?? this.selectedChannelId;
    if (id === null || !this.project.channels.some((c) => c.id === id)) return;
    this.channelSettingsId = id;
    this.selectedChannelId = id;
    this.emit('selection');
  }

  closeChannelSettings(): void {
    this.channelSettingsId = null;
    this.emit('selection');
  }

  openPianoRoll(channelId?: Id): void {
    const id = channelId ?? this.selectedChannelId;
    if (id === null || !this.project.channels.some((c) => c.id === id)) return;
    this.pianoRollChannelId = id;
    this.pianoRollOpen = true;
    this.selectedChannelId = id;
    this.emit('selection');
  }

  closePianoRoll(): void {
    this.pianoRollOpen = false;
    this.emit('selection');
  }

  toggleNoteSelection(noteId: Id, additive: boolean): void {
    if (!additive) this.selectedNoteIds.clear();
    if (this.selectedNoteIds.has(noteId) && additive) this.selectedNoteIds.delete(noteId);
    else this.selectedNoteIds.add(noteId);
    this.emit('selection');
  }

  clearNoteSelection(): void {
    if (this.selectedNoteIds.size === 0) return;
    this.selectedNoteIds.clear();
    this.emit('selection');
  }

  setHint(text: string): void {
    if (this.hint === text) return;
    this.hint = text;
    // Hints change on pointer movement; a cheap topic keeps heavy panels from
    // rebuilding their DOM under the cursor.
    this.emit('status');
  }

  setStatus(text: string): void {
    this.status = text;
    this.emit('transport');
  }

  validateSelection(): void {
    if (this.selectedChannelIds.size === 0 && this.selectedChannelId !== null) {
      this.selectedChannelIds.add(this.selectedChannelId);
    }
    for (const id of [...this.selectedChannelIds]) {
      if (!this.project.channels.some((c) => c.id === id)) this.selectedChannelIds.delete(id);
    }
    if (this.selectedChannelId === null && this.project.channels.length > 0) {
      this.selectedChannelId = this.project.channels[0]!.id;
      this.selectedChannelIds.add(this.selectedChannelId);
    }
    if (this.selectedChannelId !== null && !this.project.channels.some((c) => c.id === this.selectedChannelId)) {
      this.selectedChannelId = this.project.channels[0]?.id ?? null;
      this.selectedChannelIds.clear();
      if (this.selectedChannelId !== null) this.selectedChannelIds.add(this.selectedChannelId);
    }
    if (this.pianoRollChannelId !== null && !this.project.channels.some((c) => c.id === this.pianoRollChannelId)) {
      this.pianoRollChannelId = this.selectedChannelId;
    }
    if (this.channelSettingsId !== null && !this.project.channels.some((c) => c.id === this.channelSettingsId)) {
      this.channelSettingsId = null;
    }
    if (this.selectedMixerTrack < 0 || this.selectedMixerTrack >= this.project.mixerTracks.length) {
      this.selectedMixerTrack = 0;
    }
    if (!this.project.patterns.some((p) => p.id === this.project.selectedPatternId)) {
      this.project.selectedPatternId = this.project.patterns[0]?.id ?? 0;
    }
    if (this.selectedAutomationIds.size > 0) {
      const aliveAutomation = new Set(this.project.automationClips.map((c) => c.id));
      for (const id of [...this.selectedAutomationIds]) if (!aliveAutomation.has(id)) this.selectedAutomationIds.delete(id);
    }
    if (this.selectedAudioIds.size > 0) {
      const aliveAudio = new Set(this.project.audioClips.map((c) => c.id));
      for (const id of [...this.selectedAudioIds]) if (!aliveAudio.has(id)) this.selectedAudioIds.delete(id);
    }
    if (this.selectedClipIds.size > 0) {
      const aliveClips = new Set(this.project.clips.map((c) => c.id));
      for (const id of [...this.selectedClipIds]) if (!aliveClips.has(id)) this.selectedClipIds.delete(id);
    }
    if (this.selectedNoteIds.size > 0) {
      const alive = new Set<number>();
      for (const pattern of this.project.patterns) {
        for (const lane of Object.values(pattern.lanes)) for (const n of lane.notes) alive.add(n.id);
      }
      for (const id of [...this.selectedNoteIds]) if (!alive.has(id)) this.selectedNoteIds.delete(id);
    }
  }
}
