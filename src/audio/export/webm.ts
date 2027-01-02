// WebM/Matroska demuxer for the Opus track produced by MediaRecorder. Used as a
// fallback when WebCodecs cannot encode Opus: record WebM, extract the Opus
// packets, then mux them into a real Ogg stream.

import type { OpusPacket } from './ogg';
import { muxOggOpus } from './ogg';

const ID = {
  segment: 0x18538067,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  trackNumber: 0xd7,
  codecId: 0x86,
  codecPrivate: 0x63a2,
  cluster: 0x1f43b675,
  timecode: 0xe7,
  simpleBlock: 0xa3,
  blockGroup: 0xa0,
  block: 0xa1,
} as const;

interface Cursor {
  data: Uint8Array;
  offset: number;
}

function readId(cursor: Cursor): number | null {
  const first = cursor.data[cursor.offset];
  if (first === undefined) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 4 && !(first & mask)) {
    mask >>= 1;
    length += 1;
  }
  if (length > 4 || cursor.offset + length > cursor.data.length) return null;
  let value = 0;
  for (let i = 0; i < length; i += 1) value = value * 256 + cursor.data[cursor.offset + i]!;
  cursor.offset += length;
  return value;
}

function readSize(cursor: Cursor): number | null {
  const first = cursor.data[cursor.offset];
  if (first === undefined) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(first & mask)) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || cursor.offset + length > cursor.data.length) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < length; i += 1) {
    const byte = cursor.data[cursor.offset + i]!;
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  cursor.offset += length;
  // EBML "unknown size" marker: all value bits set. The element runs to the
  // end of its parent (MediaRecorder uses this for Segment/Cluster).
  return allOnes ? -1 : value;
}

function readUint(data: Uint8Array): number {
  let value = 0;
  for (const byte of data) value = value * 256 + byte;
  return value;
}

function readString(data: Uint8Array): string {
  return new TextDecoder().decode(data);
}

function childElements(cursor: Cursor, end: number): Array<{ id: number; start: number; size: number; dataStart: number }> {
  const children: Array<{ id: number; start: number; size: number; dataStart: number }> = [];
  while (cursor.offset < end) {
    const start = cursor.offset;
    const id = readId(cursor);
    if (id === null) break;
    const size = readSize(cursor);
    if (size === null) break;
    const dataStart = cursor.offset;
    if (size === -1) {
      children.push({ id, start, size: end - dataStart, dataStart });
      cursor.offset = end;
      break;
    }
    if (dataStart + size > end) break;
    children.push({ id, start, size, dataStart });
    cursor.offset = dataStart + size;
  }
  return children;
}

/** Opus samples represented by one packet, derived from its TOC byte. */
export function opusPacketSamples(packet: Uint8Array): number {
  if (packet.length === 0) return 960;
  const toc = packet[0]!;
  const config = toc >> 3;
  const code = toc & 0x03;
  let frames = 1;
  if (code === 1 || code === 2) frames = 2;
  else if (code === 3) {
    if (packet.length < 2) return 960;
    frames = 1 + (packet[1]! & 0x3f);
  }
  let durationMs: number;
  if (config < 12) durationMs = [10, 20, 40, 60][config % 4]!;
  else if (config < 16) durationMs = [10, 20][config % 2]!;
  else durationMs = [2.5, 5, 10, 20][(config - 16) % 4]!;
  return Math.max(1, Math.round((durationMs * 48 * frames) / 1));
}

export interface WebmOpusDemux {
  packets: OpusPacket[];
  preSkip: number;
  codecPrivate: Uint8Array | null;
}

/** Extract the first Opus track's packets and pre-skip from a WebM byte stream. */
export function demuxWebmOpus(data: Uint8Array): WebmOpusDemux {
  const cursor: Cursor = { data, offset: 0 };
  let segmentStart = -1;
  let segmentEnd = 0;
  while (cursor.offset < data.length) {
    const id = readId(cursor);
    if (id === null) break;
    const size = readSize(cursor);
    if (size === null) break;
    if (id === ID.segment) {
      segmentStart = cursor.offset;
      segmentEnd = size === -1 ? data.length : Math.min(data.length, segmentStart + size);
      break;
    }
    if (size === -1) break;
    cursor.offset += size;
  }
  if (segmentStart < 0) throw new Error('Not a WebM stream (no Segment)');
  const segmentCursor: Cursor = { data, offset: segmentStart };
  const children = childElements(segmentCursor, segmentEnd);

  let codecPrivate: Uint8Array | null = null;
  const clusters: Array<{ start: number; end: number }> = [];
  for (const child of children) {
    if (child.id === ID.tracks) {
      const trackCursor: Cursor = { data, offset: child.dataStart };
      const entries = childElements(trackCursor, child.dataStart + child.size);
      for (const entry of entries) {
        if (entry.id !== ID.trackEntry) continue;
        const entryCursor: Cursor = { data, offset: entry.dataStart };
        const fields = childElements(entryCursor, entry.dataStart + entry.size);
        let trackNumber = 0;
        let codec = '';
        let privateData: Uint8Array | null = null;
        for (const field of fields) {
          const payload = data.subarray(field.dataStart, field.dataStart + field.size);
          if (field.id === ID.trackNumber) trackNumber = readUint(payload);
          else if (field.id === ID.codecId) codec = readString(payload);
          else if (field.id === ID.codecPrivate) privateData = new Uint8Array(payload);
        }
        if (trackNumber === 1 && codec === 'A_OPUS' && privateData) codecPrivate = privateData;
      }
    } else if (child.id === ID.cluster) {
      clusters.push({ start: child.dataStart, end: child.dataStart + child.size });
    }
  }

  const packets: Array<{ data: Uint8Array; timestamp: number }> = [];
  for (const cluster of clusters) {
    const clusterCursor: Cursor = { data, offset: cluster.start };
    const elements = childElements(clusterCursor, cluster.end);
    let clusterTime = 0;
    for (const element of elements) {
      if (element.id === ID.timecode) {
        clusterTime = readUint(data.subarray(element.dataStart, element.dataStart + element.size));
        continue;
      }
      if (element.id !== ID.simpleBlock) continue;
      const block = data.subarray(element.dataStart, element.dataStart + element.size);
      const blockCursor: Cursor = { data: block, offset: 0 };
      const track = readSize(blockCursor);
      if (track === null) continue;
      const relative = (block[blockCursor.offset]! << 8) | block[blockCursor.offset + 1]!;
      const signed = relative > 0x7fff ? relative - 0x10000 : relative;
      const flags = block[blockCursor.offset + 2]!;
      blockCursor.offset += 3;
      if ((flags & 0x06) !== 0) {
        // Laced blocks are uncommon for Opus; skip rather than emit corrupt packets.
        continue;
      }
      packets.push({ data: new Uint8Array(block.subarray(blockCursor.offset)), timestamp: clusterTime + signed });
    }
  }
  packets.sort((a, b) => a.timestamp - b.timestamp);
  const preSkip = codecPrivate && codecPrivate.length >= 12 ? codecPrivate[10]! | (codecPrivate[11]! << 8) : 312;
  return {
    preSkip,
    codecPrivate,
    packets: packets.map((packet) => ({ data: packet.data, samples: opusPacketSamples(packet.data) })),
  };
}

/** Demux a MediaRecorder WebM/Opus blob and remux its packets into Ogg Opus. */
export function remuxWebmOpusToOgg(webm: Uint8Array): Uint8Array {
  const demuxed = demuxWebmOpus(webm);
  if (demuxed.packets.length === 0) throw new Error('WebM has no Opus packets');
  return muxOggOpus(demuxed.packets, {
    sampleRate: 48000,
    channels: 2,
    preSkip: demuxed.preSkip,
    vendor: 'DAWpup (WebM remux)',
  });
}
