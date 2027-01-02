// Ogg Opus container muxer.
//
// WebCodecs gives us raw Opus packets; this builds a spec-shaped Ogg stream
// (OpusHead + OpusTags + audio pages with correct granule positions and CRCs) so
// the export is a real .ogg rather than a WebM file with an Ogg name.

/** Ogg CRC-32: polynomial 0x04C11DB7, no reflection, initial value 0. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

export function oggCrc32(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  return crc;
}

function writeUint32LE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

function writeUint16LE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
}

/** A 64-bit granule as a JS number stays exact far beyond any song length. */
function writeUint64LE(target: Uint8Array, offset: number, value: number): void {
  const low = value >>> 0;
  const high = Math.floor(value / 4294967296);
  writeUint32LE(target, offset, low);
  writeUint32LE(target, offset + 4, high);
}

export interface OggPageOptions {
  headerType: number;
  granule: number;
  serial: number;
  sequence: number;
  packets: Uint8Array[];
}

/** Build one Ogg page (headers, lacing table, payload, CRC). */
export function buildOggPage(options: OggPageOptions): Uint8Array {
  const segmentTable: number[] = [];
  for (const packet of options.packets) {
    let remaining = packet.length;
    while (remaining >= 255) {
      segmentTable.push(255);
      remaining -= 255;
    }
    segmentTable.push(remaining);
  }
  if (segmentTable.length > 255) throw new Error('Ogg page has more than 255 segments');
  const payloadLength = options.packets.reduce((sum, packet) => sum + packet.length, 0);
  const page = new Uint8Array(27 + segmentTable.length + payloadLength);
  page.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  page[4] = 0; // stream structure version
  page[5] = options.headerType;
  writeUint64LE(page, 6, options.granule);
  writeUint32LE(page, 14, options.serial >>> 0);
  writeUint32LE(page, 18, options.sequence >>> 0);
  // CRC stays zero while it is computed.
  page[26] = segmentTable.length;
  page.set(segmentTable, 27);
  let offset = 27 + segmentTable.length;
  for (const packet of options.packets) {
    page.set(packet, offset);
    offset += packet.length;
  }
  const crc = oggCrc32(page);
  writeUint32LE(page, 22, crc);
  return page;
}

export interface OpusPacket {
  data: Uint8Array;
  /** Samples at 48 kHz represented by this packet. */
  samples: number;
}

export interface OggOpusOptions {
  sampleRate: number;
  channels: 1 | 2;
  preSkip?: number;
  serial?: number;
  /** Page break at this many packets (Ogg allows more; smaller pages seek better). */
  packetsPerPage?: number;
  vendor?: string;
}

function concatPages(pages: Uint8Array[]): Uint8Array {
  const total = pages.reduce((sum, page) => sum + page.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const page of pages) {
    out.set(page, offset);
    offset += page.length;
  }
  return out;
}

/** Build the Opus identification header payload (19 bytes). */
export function buildOpusHead(options: OggOpusOptions): Uint8Array {
  const head = new Uint8Array(19);
  head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
  head[8] = 1; // version
  head[9] = options.channels;
  writeUint16LE(head, 10, options.preSkip ?? 312);
  writeUint32LE(head, 12, options.sampleRate);
  writeUint16LE(head, 16, 0); // output gain
  head[18] = 0; // channel mapping family
  return head;
}

/** Build the OpusTags comment payload. */
export function buildOpusTags(vendor = 'DAWpup'): Uint8Array {
  const encoder = new TextEncoder();
  const vendorBytes = encoder.encode(vendor);
  const payload = new Uint8Array(8 + 4 + vendorBytes.length + 4);
  payload.set(encoder.encode('OpusTags'), 0);
  writeUint32LE(payload, 8, vendorBytes.length);
  payload.set(vendorBytes, 12);
  writeUint32LE(payload, 12 + vendorBytes.length, 0);
  return payload;
}

/**
 * Mux Opus packets into an Ogg Opus stream.
 * `sampleRate` is the encoder's input rate, used for the OpusHead field only.
 */
export function muxOggOpus(packets: OpusPacket[], options: OggOpusOptions): Uint8Array {
  const serial = options.serial ?? 0x44415750; // "DAWP" serial tag
  const preSkip = options.preSkip ?? 312;
  const perPage = Math.max(1, options.packetsPerPage ?? 40);
  const pages: Uint8Array[] = [];
  let sequence = 0;
  pages.push(
    buildOggPage({
      headerType: 0x02,
      granule: 0,
      serial,
      sequence,
      packets: [buildOpusHead({ ...options, preSkip })],
    }),
  );
  sequence += 1;
  pages.push(
    buildOggPage({
      headerType: 0,
      granule: 0,
      serial,
      sequence,
      packets: [buildOpusTags(options.vendor)],
    }),
  );
  sequence += 1;

  let granule = preSkip;
  for (let i = 0; i < packets.length; i += perPage) {
    const group = packets.slice(i, i + perPage);
    for (const packet of group) granule += packet.samples;
    const last = i + perPage >= packets.length;
    pages.push(
      buildOggPage({
        headerType: last ? 0x04 : 0,
        granule,
        serial,
        sequence,
        packets: group.map((packet) => packet.data),
      }),
    );
    sequence += 1;
  }
  if (packets.length === 0) {
    // An empty stream still needs an EOS page after the headers.
    pages.push(buildOggPage({ headerType: 0x04, granule: preSkip, serial, sequence, packets: [] }));
  }
  return concatPages(pages);
}
