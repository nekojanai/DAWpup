import { PPQ } from './constants';
import { patternLengthTicks } from './notes';
import { collectPatternEvents, collectSongEvents, songEndTicks, type NoteEvent } from '../audio/sequencer';
import type { Project } from './types';

/** Standard MIDI File writer (format 1, one track per channel + tempo track). */

export type MidiExportMode = 'pattern' | 'song';

function vlq(value: number): number[] {
  let remaining = Math.max(0, Math.round(value));
  const bytes: number[] = [];
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return bytes;
}

function textBytes(text: string): number[] {
  return [...new TextEncoder().encode(text)];
}

function meta(type: number, data: number[]): number[] {
  return [0xff, type, ...vlq(data.length), ...data];
}

function chunk(id: string, data: number[]): Uint8Array {
  const out = new Uint8Array(8 + data.length);
  for (let i = 0; i < 4; i += 1) out[i] = id.charCodeAt(i);
  out[4] = (data.length >>> 24) & 0xff;
  out[5] = (data.length >>> 16) & 0xff;
  out[6] = (data.length >>> 8) & 0xff;
  out[7] = data.length & 0xff;
  out.set(data, 8);
  return out;
}

interface TimedNote {
  tick: number;
  key: number;
  velocity: number;
  channel: number;
  length: number;
}

export interface MidiExport {
  data: Uint8Array;
  notes: number;
  tracks: number;
  mode: MidiExportMode;
}

function collectNotes(project: Project, mode: MidiExportMode): NoteEvent[] {
  if (mode === 'pattern') {
    const pattern = project.patterns.find((candidate) => candidate.id === project.selectedPatternId) ?? project.patterns[0];
    if (!pattern) return [];
    return collectPatternEvents(project, pattern, 0, patternLengthTicks(pattern));
  }
  return collectSongEvents(project, 0, songEndTicks(project));
}

function channelTrack(project: Project, channelIndex: number, notes: TimedNote[]): number[] {
  const channel = project.channels[channelIndex];
  const events: Array<{ tick: number; bytes: number[]; order: number }> = [];
  for (const note of notes) {
    events.push({ tick: note.tick, order: 0, bytes: [0x80 | note.channel, note.key, 0] });
    events.push({
      tick: note.tick + Math.max(1, note.length),
      order: 1,
      bytes: [0x90 | note.channel, note.key, Math.max(1, Math.round(note.velocity * 127))],
    });
  }
  events.sort((a, b) => a.tick - b.tick || a.order - b.order || (a.bytes[1] ?? 0) - (b.bytes[1] ?? 0));
  const data: number[] = [];
  data.push(...meta(0x03, textBytes(channel?.name ?? `Channel ${channelIndex + 1}`)));
  let lastTick = 0;
  for (const event of events) {
    data.push(...vlq(event.tick - lastTick), ...event.bytes);
    lastTick = event.tick;
  }
  data.push(0x00, 0xff, 0x2f, 0x00);
  return data;
}

/** Encode the selected pattern or the whole arrangement as a Standard MIDI File. */
export function encodeMidi(project: Project, mode: MidiExportMode = 'song'): MidiExport {
  const collected = collectNotes(project, mode);
  const channelIds = [...new Set(collected.map((event) => event.channelId))];
  const channelIndex = new Map<number, number>();
  channelIds.forEach((id, index) => channelIndex.set(id, index));
  const notes: TimedNote[] = collected.map((event) => ({
    tick: event.tick,
    key: event.key,
    velocity: event.velocity,
    channel: (channelIndex.get(event.channelId) ?? 0) % 16,
    length: event.length,
  }));

  const tempoTrack: number[] = [];
  tempoTrack.push(...meta(0x03, textBytes('DAWpup Tempo')));
  const microseconds = Math.round(60_000_000 / Math.max(1, project.bpm));
  tempoTrack.push(...vlq(0), ...meta(0x51, [(microseconds >> 16) & 0xff, (microseconds >> 8) & 0xff, microseconds & 0xff]));
  tempoTrack.push(...vlq(0), ...meta(0x58, [4, 2, 24, 8]));
  tempoTrack.push(0x00, 0xff, 0x2f, 0x00);

  const tracks: number[][] = [tempoTrack];
  for (const id of channelIds) {
    const index = project.channels.findIndex((channel) => channel.id === id);
    const trackNotes = notes.filter((note) => note.channel === (channelIndex.get(id) ?? 0) % 16);
    tracks.push(channelTrack(project, Math.max(0, index), trackNotes));
  }

  const header = chunk('MThd', [0, 1, (tracks.length >> 8) & 0xff, tracks.length & 0xff, (PPQ >> 8) & 0xff, PPQ & 0xff]);
  const body = tracks.map((track) => chunk('MTrk', track));
  const total = header.length + body.reduce((sum, track) => sum + track.length, 0);
  const data = new Uint8Array(total);
  data.set(header, 0);
  let offset = header.length;
  for (const track of body) {
    data.set(track, offset);
    offset += track.length;
  }
  return { data, notes: notes.length, tracks: tracks.length, mode };
}
