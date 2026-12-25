import { PPQ, TICKS_PER_BAR, TICKS_PER_STEP } from '../core/constants';
import { patternLengthTicks } from '../core/notes';
import type { ArpMode, Channel, Id, Note, Pattern, Project } from '../core/types';

export interface NoteEvent {
  channelId: Id;
  key: number;
  velocity: number;
  /** Start tick in the collector's timeline. */
  tick: number;
  /** Length in ticks. */
  length: number;
  /** Per-note pan, -1..1 (0 when unset). */
  pan?: number;
}

/**
 * other-DAW-style channel arpeggiator: expands held notes on a channel into rhythmic
 * arpeggio steps landing in [fromTick, toTick). Deterministic for Up/Down/UpDown
 * and hash-seeded for Random so offline render matches live playback.
 */
export function expandChannelArp(
  channel: Channel,
  notes: readonly Note[],
  offsetTick: number,
  clipEndTick: number,
  fromTick: number,
  toTick: number,
  out: NoteEvent[],
): void {
  const mode: ArpMode = channel.sampler.arpMode ?? 'off';
  if (mode === 'off') return;
  const range = Math.max(1, Math.min(4, Math.round(channel.sampler.arpRange ?? 1)));
  const stepTicks = Math.max(4, Math.round(TICKS_PER_STEP * Math.max(0.25, Math.min(4, channel.sampler.arpSpeed ?? 1))));

  const firstStep = Math.ceil(fromTick / stepTicks) * stepTicks;
  for (let tick = firstStep; tick < toTick && tick < clipEndTick; tick += stepTicks) {
    const held: Note[] = [];
    for (const note of notes) {
      if (note.mute) continue;
      const start = offsetTick + note.start;
      const end = Math.min(clipEndTick, start + note.length);
      if (start <= tick && tick < end) held.push(note);
    }
    if (held.length === 0) continue;

    // Build octave-expanded sorted chord pool.
    const pool: Array<{ key: number; velocity: number; pan: number }> = [];
    for (let oct = 0; oct < range; oct += 1) {
      for (const n of held) {
        const key = n.key + oct * 12;
        if (key <= 127) pool.push({ key, velocity: n.velocity, pan: n.pan ?? 0 });
      }
    }
    if (pool.length === 0) continue;
    pool.sort((a, b) => a.key - b.key);

    const stepIndex = Math.floor(tick / stepTicks);
    let pick = 0;
    if (mode === 'up') {
      pick = stepIndex % pool.length;
    } else if (mode === 'down') {
      pick = pool.length - 1 - (stepIndex % pool.length);
    } else if (mode === 'updown') {
      const cycle = pool.length > 1 ? pool.length * 2 - 2 : 1;
      const pos = stepIndex % cycle;
      pick = pos < pool.length ? pos : cycle - pos;
    } else {
      // Deterministic hash for 'random' so live & offline bounce stay consistent.
      let h = (stepIndex * 2654435761 + channel.id * 40503) >>> 0;
      h ^= h >>> 16;
      pick = h % pool.length;
    }

    const chosen = pool[pick]!;
    out.push({
      channelId: channel.id,
      key: chosen.key,
      velocity: chosen.velocity,
      pan: chosen.pan,
      tick,
      length: Math.max(1, Math.min(Math.round(stepTicks * 0.9), clipEndTick - tick)),
    });
  }
}

/** Notes of a single pattern that start inside [fromTick, toTick). */
export function collectPatternEvents(
  project: Project,
  pattern: Pattern,
  fromTick: number,
  toTick: number,
): NoteEvent[] {
  const out: NoteEvent[] = [];
  const channelsByKey = new Map<string, Channel>();
  for (const c of project.channels) channelsByKey.set(String(c.id), c);
  const patternLen = patternLengthTicks(pattern);
  for (const [channelKey, lane] of Object.entries(pattern.lanes)) {
    const channel = channelsByKey.get(channelKey);
    if (!channel) continue;
    if (channel.sampler.arpMode && channel.sampler.arpMode !== 'off') {
      expandChannelArp(channel, lane.notes, 0, patternLen, fromTick, toTick, out);
      continue;
    }
    for (const note of lane.notes) {
      if (note.mute) continue;
      if (note.start < fromTick || note.start >= toTick) continue;
      out.push({
        channelId: channel.id,
        key: note.key,
        velocity: note.velocity,
        pan: note.pan ?? 0,
        tick: note.start,
        length: note.length,
      });
    }
  }
  out.sort((a, b) => a.tick - b.tick || a.channelId - b.channelId || a.key - b.key);
  return out;
}

/**
 * Notes that play in the arrangement inside [fromTick, toTick). A clip tiles its
 * pattern until the clip ends, and notes are truncated at the clip boundary.
 */
export function collectSongEvents(project: Project, fromTick: number, toTick: number): NoteEvent[] {
  const out: NoteEvent[] = [];
  const channelsByKey = new Map<string, Channel>();
  for (const c of project.channels) channelsByKey.set(String(c.id), c);
  const anySolo = project.playlist.some((t) => t.solo);
  const audible = (trackIndex: number): boolean => {
    const track = project.playlist[trackIndex];
    if (!track) return true;
    return anySolo ? track.solo && !track.mute : !track.mute;
  };
  for (const clip of project.clips) {
    if (!audible(clip.track)) continue;
    const pattern = project.patterns.find((p) => p.id === clip.patternId);
    if (!pattern) continue;
    const patternLen = patternLengthTicks(pattern);
    const clipEnd = clip.start + clip.length;
    if (clipEnd <= fromTick || clip.start >= toTick) continue;
    // The pattern timeline is anchored at `start - offset`: trimming the left
    // edge of a clip skips the pattern's beginning without moving its notes.
    const anchor = clip.start - (clip.offset ?? 0);
    const firstBase = anchor + Math.floor((Math.max(fromTick, clip.start) - anchor) / patternLen) * patternLen;
    for (let base = Math.max(anchor, firstBase); base < clipEnd; base += patternLen) {
      const segFrom = Math.max(fromTick, clip.start, base);
      const segTo = Math.min(toTick, clipEnd, base + patternLen);
      if (segTo <= segFrom) continue;
      for (const [channelKey, lane] of Object.entries(pattern.lanes)) {
        const channel = channelsByKey.get(channelKey);
        if (!channel) continue;
        if (channel.sampler.arpMode && channel.sampler.arpMode !== 'off') {
          expandChannelArp(channel, lane.notes, base, Math.min(base + patternLen, clipEnd), segFrom, segTo, out);
          continue;
        }
        for (const note of lane.notes) {
          if (note.mute) continue;
          if (note.start >= patternLen) continue;
          const tick = base + note.start;
          if (tick < segFrom || tick >= segTo) continue;
          if (tick >= clipEnd || tick < clip.start) continue;
          out.push({
            channelId: channel.id,
            key: note.key,
            velocity: note.velocity,
            pan: note.pan ?? 0,
            tick,
            length: Math.max(1, Math.min(note.length, clipEnd - tick)),
          });
        }
      }
    }
  }
  out.sort((a, b) => a.tick - b.tick || a.channelId - b.channelId || a.key - b.key);
  return out;
}

/**
 * other-DAW-style swing: odd 16th steps are pushed late, up to a third of a 16th at
 * 100% (a triplet feel). Even steps stay put; note lengths are unchanged.
 */
export interface ClickEvent {
  tick: number;
  accent: boolean;
}

/**
 * Beat positions inside a window, with every bar's downbeat accented. Pure so
 * the scheduler's click placement can be unit-tested without an AudioContext.
 */
export function collectMetronomeClicks(
  fromTick: number,
  toTick: number,
  ticksPerBeat = PPQ,
  beatsPerBar = 4,
): ClickEvent[] {
  const out: ClickEvent[] = [];
  const step = Math.max(1, ticksPerBeat);
  const bar = step * Math.max(1, beatsPerBar);
  const first = Math.ceil(fromTick / step) * step;
  for (let tick = first; tick < toTick; tick += step) {
    out.push({ tick, accent: tick % bar === 0 });
  }
  return out;
}

export function swingOffsetTicks(tick: number, swing: number): number {
  if (swing <= 0) return 0;
  const step = Math.floor((tick + 1e-6) / TICKS_PER_STEP);
  if (step % 2 === 0) return 0;
  return (swing * TICKS_PER_STEP) / 3;
}

/** End tick of the last clip (pattern or audio) in the arrangement. */
export function songContentEndTicks(project: Project): number {
  let end = 0;
  for (const clip of project.clips) end = Math.max(end, clip.start + clip.length);
  for (const clip of project.audioClips) end = Math.max(end, clip.start + clip.length);
  return end;
}

export function songEndTicks(project: Project): number {
  const end = songContentEndTicks(project);
  // Loop/song end sits on a bar line: the end of the last bar with content.
  return Math.max(TICKS_PER_BAR, Math.ceil(end / TICKS_PER_BAR) * TICKS_PER_BAR);
}

/**
 * Effective loop end in song mode. A loop region that reaches past the song
 * shrinks to the last bar with content (an untouched 16-bar region no longer
 * loops over empty bars); a shorter, explicitly-set region is respected.
 */
export function loopEndTicks(project: Project): number {
  const { loop } = project;
  if (!loop.enabled || loop.end <= loop.start) return loop.end;
  const contentEnd = Math.max(songEndTicks(project), loop.start + TICKS_PER_BAR);
  return Math.min(loop.end, contentEnd);
}

export function loopLengthTicks(project: Project): number {
  return Math.max(TICKS_PER_STEP, loopEndTicks(project) - project.loop.start);
}

/**
 * Notes that are sounding at `tick` (start <= tick < start + length). Used by
 * the HUD chord readout and the piano-roll playback highlight, so it must agree
 * with the scheduler: muted notes are excluded, song mode respects muted/soloed
 * playlist tracks and clips cut their pattern at the clip end.
 */
export function notesSoundingAt(project: Project, mode: 'pattern' | 'song', tick: number): NoteEvent[] {
  const out: NoteEvent[] = [];
  const live = new Set(project.channels.map((c) => String(c.id)));
  if (mode === 'pattern') {
    const pattern = project.patterns.find((p) => p.id === project.selectedPatternId) ?? project.patterns[0];
    if (!pattern) return out;
    const patternLen = patternLengthTicks(pattern);
    const local = ((tick % patternLen) + patternLen) % patternLen;
    for (const [channelKey, lane] of Object.entries(pattern.lanes)) {
      if (!live.has(channelKey)) continue;
      for (const note of lane.notes) {
        if (note.mute) continue;
        if (note.start <= local && local < note.start + note.length) {
          out.push({ channelId: Number(channelKey), key: note.key, velocity: note.velocity, tick: note.start, length: note.length, pan: note.pan ?? 0 });
        }
      }
    }
    return out;
  }
  const anySolo = project.playlist.some((t) => t.solo);
  const audible = (trackIndex: number): boolean => {
    const track = project.playlist[trackIndex];
    if (!track) return true;
    return anySolo ? track.solo && !track.mute : !track.mute;
  };
  for (const clip of project.clips) {
    if (!audible(clip.track)) continue;
    if (tick < clip.start || tick >= clip.start + clip.length) continue;
    const pattern = project.patterns.find((p) => p.id === clip.patternId);
    if (!pattern) continue;
    const patternLen = patternLengthTicks(pattern);
    const anchor = clip.start - (clip.offset ?? 0);
    const local = (((tick - anchor) % patternLen) + patternLen) % patternLen;
    const base = tick - local;
    for (const [channelKey, lane] of Object.entries(pattern.lanes)) {
      if (!live.has(channelKey)) continue;
      for (const note of lane.notes) {
        if (note.mute) continue;
        if (note.start > local) continue;
        const end = Math.min(note.start + note.length, patternLen);
        // Notes that started before the clip's left-edge trim are skipped.
        if (base + note.start < clip.start) continue;
        // A note may not ring past the clip's own end.
        const clipRemaining = clip.start + clip.length - tick;
        if (local < end && clipRemaining > 0) {
          out.push({
            channelId: Number(channelKey),
            key: note.key,
            velocity: note.velocity,
            tick,
            length: Math.min(end - local, clipRemaining),
            pan: note.pan ?? 0,
          });
        }
      }
    }
  }
  return out;
}
