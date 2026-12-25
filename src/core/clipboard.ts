import type { AudioClip, Clip, Id, Note, Pattern, Project } from './types';
import type { AutomationClip } from './automation';
import { allocId, clamp } from './util';
import { TICKS_PER_BAR } from './constants';

/**
 * Clipboard payloads shared by the rack, piano roll and playlist. They are pure
 * data (no live references), so pasting twice never aliases the original notes.
 */
export interface NotesClipboard {
  kind: 'notes';
  anchor: number;
  sourceChannelId: Id;
  notes: Note[];
}

export interface StepsClipboard {
  kind: 'steps';
  anchor: number;
  lanes: Array<{ channelId: Id; notes: Note[] }>;
}

export interface ClipsClipboard {
  kind: 'clips';
  anchor: number;
  clips: Clip[];
}

export type ClipboardData = NotesClipboard | StepsClipboard | ClipsClipboard | AudioClipsClipboard | AutomationClipsClipboard;

export interface AudioClipsClipboard {
  kind: 'audioClips';
  anchor: number;
  clips: AudioClip[];
}

export interface AutomationClipsClipboard {
  kind: 'automationClips';
  anchor: number;
  clips: AutomationClip[];
}

function cloneNote(note: Note): Note {
  return {
    id: note.id,
    key: note.key,
    start: note.start,
    length: note.length,
    velocity: note.velocity,
    ...(note.mute ? { mute: true } : {}),
  };
}

export function copyNotes(pattern: Pattern, channelId: Id, noteIds: Set<Id>): NotesClipboard | null {
  const lane = pattern.lanes[String(channelId)];
  if (!lane) return null;
  const notes = lane.notes.filter((n) => noteIds.has(n.id)).map(cloneNote);
  if (notes.length === 0) return null;
  const anchor = Math.min(...notes.map((n) => n.start));
  return { kind: 'notes', anchor, sourceChannelId: channelId, notes };
}

export function copySteps(pattern: Pattern, channelIds: Id[]): StepsClipboard | null {
  const lanes: StepsClipboard['lanes'] = [];
  for (const channelId of channelIds) {
    const lane = pattern.lanes[String(channelId)];
    if (!lane || lane.notes.length === 0) continue;
    lanes.push({ channelId, notes: lane.notes.map(cloneNote) });
  }
  if (lanes.length === 0) return null;
  const anchor = Math.min(...lanes.flatMap((entry) => entry.notes.map((n) => n.start)));
  return { kind: 'steps', anchor, lanes };
}

export function copyClips(project: Project, clipIds: Set<Id>): ClipsClipboard | null {
  const clips = project.clips.filter((c) => clipIds.has(c.id)).map((c) => ({ ...c }));
  if (clips.length === 0) return null;
  return { kind: 'clips', anchor: Math.min(...clips.map((c) => c.start)), clips };
}

export interface PasteOptions {
  /** Where the clipboard anchor lands. */
  atTick: number;
  /** Quantise placement and lengths to this grid (0 keeps free positions). */
  snapTicks?: number;
  /** For notes: paste into a different channel than they came from. */
  targetChannelId?: Id;
  /** For clips: shift vertically by this many playlist tracks. */
  trackOffset?: number;
}

/** Paste notes into a lane; returns the new note ids. Caller owns the undo gesture. */
export function pasteNotes(
  project: Project,
  pattern: Pattern,
  clipboard: NotesClipboard,
  options: PasteOptions,
): Id[] {
  const channelId = options.targetChannelId ?? clipboard.sourceChannelId;
  const key = String(channelId);
  const lane = pattern.lanes[key] ?? (pattern.lanes[key] = { notes: [] });
  const snap = options.snapTicks ?? 0;
  const created: Id[] = [];
  for (const source of clipboard.notes) {
    const rawStart = Math.max(0, options.atTick + (source.start - clipboard.anchor));
    const start = snap > 0 ? Math.round(rawStart / snap) * snap : rawStart;
    const note: Note = {
      ...cloneNote(source),
      id: allocId(project),
      start,
    };
    lane.notes.push(note);
    created.push(note.id);
  }
  lane.notes.sort((a, b) => a.start - b.start || a.key - b.key);
  return created;
}

/**
 * Paste steps. When `targetChannelId` is given every copied lane is merged into
 * that one channel (other DAWs' copy-steps-between-channels workflow); otherwise each
 * lane pastes back to its original channel.
 */
export function pasteSteps(
  project: Project,
  pattern: Pattern,
  clipboard: StepsClipboard,
  options: PasteOptions,
): number {
  const snap = options.snapTicks ?? 0;
  let created = 0;
  for (const lane of clipboard.lanes) {
    const channelId = options.targetChannelId ?? lane.channelId;
    if (!project.channels.some((c) => c.id === channelId)) continue;
    const key = String(channelId);
    const target = pattern.lanes[key] ?? (pattern.lanes[key] = { notes: [] });
    for (const source of lane.notes) {
      const rawStart = Math.max(0, options.atTick + (source.start - clipboard.anchor));
      target.notes.push({
        ...cloneNote(source),
        id: allocId(project),
        start: snap > 0 ? Math.round(rawStart / snap) * snap : rawStart,
      });
      created += 1;
    }
    target.notes.sort((a, b) => a.start - b.start || a.key - b.key);
  }
  return created;
}

export function pasteClips(project: Project, clipboard: ClipsClipboard, options: PasteOptions): Id[] {
  const trackOffset = options.trackOffset ?? 0;
  const maxTrack = project.playlist.length - 1;
  const created: Id[] = [];
  for (const source of clipboard.clips) {
    const clip: Clip = {
      ...source,
      id: allocId(project),
      start: Math.max(0, options.atTick + (source.start - clipboard.anchor)),
      track: clamp(source.track + trackOffset, 0, maxTrack),
    };
    project.clips.push(clip);
    created.push(clip.id);
  }
  return created;
}

/** Offset used by Ctrl+D: push the copy just past the end of the selection. */
export function duplicateOffset(pattern: Pattern, noteIds: Set<Id>, channelId: Id): number {
  const lane = pattern.lanes[String(channelId)];
  if (!lane) return TICKS_PER_BAR;
  const selected = lane.notes.filter((n) => noteIds.has(n.id));
  if (selected.length === 0) return TICKS_PER_BAR;
  const start = Math.min(...selected.map((n) => n.start));
  const end = Math.max(...selected.map((n) => n.start + n.length));
  return Math.max(TICKS_PER_BAR / 4, end - start);
}

export function copyAudioClips(project: Project, ids: Set<Id>): AudioClipsClipboard | null {
  const clips = project.audioClips.filter((clip) => ids.has(clip.id)).map((clip) => structuredClone(clip));
  if (clips.length === 0) return null;
  return { kind: 'audioClips', anchor: Math.min(...clips.map((clip) => clip.start)), clips };
}

export function copyAutomationClips(project: Project, ids: Set<Id>): AutomationClipsClipboard | null {
  const clips = project.automationClips.filter((clip) => ids.has(clip.id)).map((clip) => structuredClone(clip));
  if (clips.length === 0) return null;
  return { kind: 'automationClips', anchor: Math.min(...clips.map((clip) => clip.start)), clips };
}

export function pasteAudioClips(project: Project, clipboard: AudioClipsClipboard, atTick: number): Id[] {
  const created: Id[] = [];
  for (const source of clipboard.clips) {
    const clip: AudioClip = {
      ...structuredClone(source),
      id: allocId(project),
      start: Math.max(0, atTick + (source.start - clipboard.anchor)),
      track: clamp(source.track, 0, project.playlist.length - 1),
    };
    project.audioClips.push(clip);
    created.push(clip.id);
  }
  return created;
}

export function pasteAutomationClips(project: Project, clipboard: AutomationClipsClipboard, atTick: number): Id[] {
  const created: Id[] = [];
  for (const source of clipboard.clips) {
    const clip: AutomationClip = {
      ...structuredClone(source),
      id: allocId(project),
      start: Math.max(0, atTick + (source.start - clipboard.anchor)),
      track: clamp(source.track, 0, project.playlist.length - 1),
      points: source.points.map((point) => ({ ...point })),
    };
    project.automationClips.push(clip);
    created.push(clip.id);
  }
  return created;
}
