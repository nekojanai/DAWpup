/**
 * Self-contained FLAC encoder used by the offline renderer.
 *
 * The stream written here is a native FLAC stream:
 *
 *   "fLaC"
 *   STREAMINFO metadata block (marked as the last metadata block, 34 byte body)
 *   one or more frames, each containing:
 *     header  14 bit sync `0b11111111111110`, 1 reserved bit (0), 1 bit blocking
 *             strategy (0 = fixed block size), 4 bit block size code, 4 bit
 *             sample rate code, 4 bit channel assignment, 3 bit sample size
 *             code, 1 reserved bit (0), UTF-8 coded frame number, optional block
 *             size / sample rate bytes and a CRC-8 over the whole header;
 *     subframe one per channel: CONSTANT, VERBATIM or a FIXED predictor of order
 *             0..4 followed by Rice coded residuals;
 *     padding  zero bits to the next byte boundary;
 *     footer   CRC-16 over the whole frame, stored big endian.
 *
 * STREAMINFO stores the block/frame size bounds, the audio format, the total
 * number of inter-channel samples and the MD5 signature of the raw PCM, which
 * is what decoders use to prove a lossless round trip. Frames use a fixed block
 * size of 4096 samples; the final block may be shorter and then carries its
 * exact length in the frame header. Channels are stored independently (channel
 * assignment 0 for mono, 1 for stereo); no decorrelation is applied.
 *
 * Everything is pure TypeScript over typed arrays: no DOM, no Node builtins and
 * no dependencies.
 */

/** Samples per frame. The final frame of a stream may be shorter. */
const BLOCK_SIZE = 4096;

/** Orders of the fixed predictors defined by the format. */
const MAX_FIXED_ORDER = 4;

/** Largest residual partition order the encoder searches (2^order partitions). */
const MAX_PARTITION_ORDER = 8;

/** Rice parameters 0..14 fit the 4 bit parameter field of coding method 0. */
const MAX_RICE_PARAM = 14;

/** An all-ones parameter is the escape code and stores samples unencoded. */
const RICE_ESCAPE = 15;

/**
 * MSB-first bit writer. FLAC packs header and subframe fields without regard to
 * byte boundaries, so every structure here is emitted a bit at a time.
 */
class BitWriter {
  private bytes: Uint8Array;
  private bits = 0;

  constructor(capacity = 1024) {
    this.bytes = new Uint8Array(Math.max(16, capacity));
  }

  /** Number of bits written so far. */
  get bitLength(): number {
    return this.bits;
  }

  private reserve(extraBits: number): void {
    const needed = (this.bits + extraBits + 7) >>> 3;
    if (needed <= this.bytes.length) return;
    let capacity = this.bytes.length * 2;
    while (capacity < needed) capacity *= 2;
    const grown = new Uint8Array(capacity);
    grown.set(this.bytes);
    this.bytes = grown;
  }

  /** Write the low `bits` bits of a non-negative integer, most significant first. */
  write(value: number, bits: number): void {
    if (bits <= 0) return;
    this.reserve(bits);
    for (let i = bits - 1; i >= 0; i -= 1) {
      const bit = Math.floor(value / 2 ** i) % 2;
      if (bit !== 0) this.bytes[this.bits >>> 3]! |= 0x80 >>> (this.bits & 7);
      this.bits += 1;
    }
  }

  /** Write a two's complement signed integer of `bits` bits. */
  writeSigned(value: number, bits: number): void {
    const modulus = 2 ** bits;
    this.write(value < 0 ? value + modulus : value, bits);
  }

  /** Write `count` zero bits followed by one bit (FLAC's unary coding). */
  writeUnary(count: number): void {
    this.reserve(count + 1);
    this.bits += count; // the fresh bytes are already zero
    this.bytes[this.bits >>> 3]! |= 0x80 >>> (this.bits & 7);
    this.bits += 1;
  }

  /** Pad with zero bits up to the next byte boundary (used before the CRC-16). */
  padToByte(): void {
    const remainder = this.bits & 7;
    if (remainder === 0) return;
    const pad = 8 - remainder;
    this.reserve(pad);
    this.bits += pad;
  }

  /** Copy the written bits out as bytes; the trailing byte is zero padded. */
  toBytes(): Uint8Array {
    return this.bytes.slice(0, (this.bits + 7) >>> 3);
  }
}

/** CRC-8 (x^8 + x^2 + x + 1) used by the frame header. */
function crc8(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0;
  for (let i = start; i < end; i += 1) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
  }
  return crc;
}

/** CRC-16 (x^16 + x^15 + x^2 + 1) used by the frame footer. */
function crc16(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0;
  for (let i = start; i < end; i += 1) {
    crc ^= bytes[i]! << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

// ---------------------------------------------------------------------------
// MD5
// ---------------------------------------------------------------------------

/** floor(abs(sin(i + 1)) * 2^32), the MD5 round constants. */
const MD5_CONSTANTS = new Int32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

/** Per-round left rotation amounts, four values per round. */
const MD5_SHIFTS = [
  [7, 12, 17, 22],
  [5, 9, 14, 20],
  [4, 11, 16, 23],
  [6, 10, 15, 21],
];

/**
 * RFC 1321 MD5. Used for the STREAMINFO signature, which is computed over the
 * unencoded PCM rather than over the compressed frames.
 */
function md5(data: Uint8Array): Uint8Array {
  const state = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);

  // Pad with a single one bit, zeros, then the 64 bit little endian bit length.
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const bitLength = data.length * 8;
  const view = new DataView(padded.buffer, padded.byteOffset, paddedLength);
  view.setUint32(paddedLength - 8, bitLength % 0x100000000, true);
  view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);

  const words = new Int32Array(16);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(offset + i * 4, true);

    let a = state[0]!;
    let b = state[1]!;
    let c = state[2]!;
    let d = state[3]!;

    for (let i = 0; i < 64; i += 1) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }
      const sum = (a + f + MD5_CONSTANTS[i]! + words[g]!) | 0;
      const shift = MD5_SHIFTS[i >> 4]![i & 3]!;
      const rotated = ((sum << shift) | (sum >>> (32 - shift))) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotated) | 0;
    }

    state[0] = (state[0]! + a) | 0;
    state[1] = (state[1]! + b) | 0;
    state[2] = (state[2]! + c) | 0;
    state[3] = (state[3]! + d) | 0;
  }

  const digest = new Uint8Array(16);
  const digestView = new DataView(digest.buffer);
  for (let i = 0; i < 4; i += 1) digestView.setUint32(i * 4, state[i]! >>> 0, true);
  return digest;
}

// ---------------------------------------------------------------------------
// Residuals and Rice coding
// ---------------------------------------------------------------------------

/** A Rice parameter choice for one partition. */
interface RiceCode {
  param: number;
  escape: boolean;
  bits: number;
}

/** One coded residual partition. */
interface RicePartition {
  /** Index into the residual array of the first sample. */
  start: number;
  /** Number of residuals in this partition. */
  count: number;
  param: number;
  escape: boolean;
}

/** A complete residual coding plan for one subframe. */
interface ResidualPlan {
  partitionOrder: number;
  partitions: RicePartition[];
  bits: number;
}

/** Fold a signed residual onto the non-negative values Rice coding expects. */
function zigzag(value: number): number {
  return value < 0 ? -2 * value - 1 : 2 * value;
}

/**
 * Search Rice parameters 0..14 for one partition and compare with the escape
 * code, which stores the residuals with `bps` bits each.
 */
function bestRice(values: Int32Array, start: number, count: number, bps: number): RiceCode {
  let param = 0;
  let bits = Number.POSITIVE_INFINITY;
  for (let k = 0; k <= MAX_RICE_PARAM; k += 1) {
    const unit = 2 ** k;
    let cost = count * (1 + k);
    for (let i = 0; i < count; i += 1) cost += Math.floor(zigzag(values[start + i]!) / unit);
    if (cost < bits) {
      bits = cost;
      param = k;
    }
  }
  const escapeBits = count * bps;
  if (escapeBits < bits) return { param: RICE_ESCAPE, escape: true, bits: escapeBits };
  return { param, escape: false, bits };
}

/**
 * Pick the partition order that codes `values` in the fewest bits. Partition 0
 * excludes the predictor warmup samples, so its residual count is
 * `blocksize / partitions - order`.
 */
function planResidual(
  values: Int32Array,
  order: number,
  blocksize: number,
  bps: number,
): ResidualPlan {
  let best: ResidualPlan | null = null;
  for (let partitionOrder = 0; partitionOrder <= MAX_PARTITION_ORDER; partitionOrder += 1) {
    const partitions = 2 ** partitionOrder;
    if (partitions > blocksize) break;
    if (blocksize % partitions !== 0) continue;
    const perPartition = blocksize / partitions;
    if (perPartition - order < 1) continue;

    const plan: RicePartition[] = [];
    let bits = 2 + 4; // residual coding method + partition order
    let position = 0;
    for (let i = 0; i < partitions; i += 1) {
      const count = i === 0 ? perPartition - order : perPartition;
      const rice = bestRice(values, position, count, bps);
      plan.push({ start: position, count, param: rice.param, escape: rice.escape });
      bits += 4 + rice.bits;
      position += count;
    }
    if (best === null || bits < best.bits) best = { partitionOrder, partitions: plan, bits };
  }
  if (best === null) throw new Error('FLAC: no usable residual partition order');
  return best;
}

/** Residual of the order-`order` fixed predictor for one channel of one block. */
function computeResiduals(
  samples: Int32Array,
  offset: number,
  count: number,
  order: number,
  into: Int32Array,
): void {
  for (let i = order; i < count; i += 1) {
    const x = samples[offset + i]!;
    const a = samples[offset + i - 1]!;
    let residual: number;
    if (order === 0) residual = x;
    else if (order === 1) residual = x - a;
    else if (order === 2) residual = x - 2 * a + samples[offset + i - 2]!;
    else if (order === 3) residual = x - 3 * a + 3 * samples[offset + i - 2]! - samples[offset + i - 3]!;
    else residual = x - 4 * a + 6 * samples[offset + i - 2]! - 4 * samples[offset + i - 3]! + samples[offset + i - 4]!;
    into[i - order] = residual;
  }
}

// ---------------------------------------------------------------------------
// Subframes
// ---------------------------------------------------------------------------

type SubframeKind = 'constant' | 'verbatim' | 'fixed';

interface SubframeChoice {
  kind: SubframeKind;
  order: number;
}

/** Bit cost of an order-`order` fixed subframe, including warmup samples. */
function estimateFixedBits(
  samples: Int32Array,
  offset: number,
  count: number,
  order: number,
  bps: number,
): number {
  const residual = new Int32Array(count - order);
  computeResiduals(samples, offset, count, order, residual);
  const plan = planResidual(residual, order, count, bps);
  return order * bps + plan.bits;
}

/**
 * Choose the cheapest subframe for one channel: constant when every sample is
 * identical, otherwise the cheaper of VERBATIM and fixed predictors 0..4.
 */
function chooseSubframe(
  samples: Int32Array,
  offset: number,
  count: number,
  bps: number,
): SubframeChoice {
  const first = samples[offset]!;
  let constant = true;
  for (let i = 1; i < count; i += 1) {
    if (samples[offset + i] !== first) {
      constant = false;
      break;
    }
  }
  if (constant) return { kind: 'constant', order: 0 };

  let best: SubframeChoice = { kind: 'verbatim', order: 0 };
  let bestBits = count * bps;
  for (let order = 0; order <= MAX_FIXED_ORDER; order += 1) {
    if (order >= count) break;
    const bits = estimateFixedBits(samples, offset, count, order, bps);
    if (bits < bestBits) {
      bestBits = bits;
      best = { kind: 'fixed', order };
    }
  }
  return best;
}

/** Write the residual block of a FIXED subframe. */
function writeResidual(
  writer: BitWriter,
  residual: Int32Array,
  order: number,
  blocksize: number,
  bps: number,
): void {
  writer.write(0, 2); // coding method 0: 4 bit Rice parameters
  const plan = planResidual(residual, order, blocksize, bps);
  writer.write(plan.partitionOrder, 4);
  for (const partition of plan.partitions) {
    writer.write(partition.param, 4);
    for (let i = 0; i < partition.count; i += 1) {
      const value = residual[partition.start + i]!;
      if (partition.escape) {
        writer.writeSigned(value, bps);
      } else {
        const unit = 2 ** partition.param;
        const folded = zigzag(value);
        writer.writeUnary(Math.floor(folded / unit));
        if (partition.param > 0) writer.write(folded % unit, partition.param);
      }
    }
  }
}

/** Write one channel's subframe (header, then samples or residuals). */
function writeSubframe(
  writer: BitWriter,
  samples: Int32Array,
  offset: number,
  count: number,
  bps: number,
): void {
  const choice = chooseSubframe(samples, offset, count, bps);
  writer.write(0, 1); // zero padding bit

  if (choice.kind === 'constant') {
    writer.write(0, 6); // subframe type 000000
    writer.write(0, 1); // no wasted bits
    writer.writeSigned(samples[offset]!, bps);
    return;
  }

  if (choice.kind === 'verbatim') {
    writer.write(1, 6); // subframe type 000001
    writer.write(0, 1);
    for (let i = 0; i < count; i += 1) writer.writeSigned(samples[offset + i]!, bps);
    return;
  }

  const order = choice.order;
  writer.write(8 | order, 6); // subframe type 001xxx: fixed predictor of order xxx
  writer.write(0, 1);
  for (let i = 0; i < order; i += 1) writer.writeSigned(samples[offset + i]!, bps);
  const residual = new Int32Array(count - order);
  computeResiduals(samples, offset, count, order, residual);
  writeResidual(writer, residual, order, count, bps);
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/** Block size code and optional extra field for a frame. */
function blockSizeCode(count: number): { code: number; extra: number } {
  if (count === BLOCK_SIZE) return { code: 12, extra: 0 }; // 4096 from the table
  return { code: 7, extra: count - 1 }; // 16 bit (blocksize - 1)
}

/** Sample rates that have a code of their own in the frame header. */
const SAMPLE_RATE_CODES: Array<[number, number]> = [
  [88200, 1],
  [176400, 2],
  [192000, 3],
  [8000, 4],
  [16000, 5],
  [22050, 6],
  [24000, 7],
  [32000, 8],
  [44100, 9],
  [48000, 10],
  [96000, 11],
];

/** Sample rate code and optional extra field for a frame. */
function sampleRateCode(rate: number): { code: number; bits: number; value: number } {
  for (const [hz, code] of SAMPLE_RATE_CODES) if (rate === hz) return { code, bits: 0, value: 0 };
  if (rate % 1000 === 0 && rate / 1000 <= 255) {
    return { code: 12, bits: 8, value: rate / 1000 }; // kHz
  }
  if (rate <= 65535) return { code: 13, bits: 16, value: rate }; // Hz
  if (rate % 10 === 0 && rate / 10 <= 65535) {
    return { code: 14, bits: 16, value: rate / 10 }; // tens of Hz
  }
  return { code: 0, bits: 0, value: 0 }; // inherited from STREAMINFO
}

/** FLAC frame numbers use the UTF-8 style variable length integer coding. */
function writeUtf8Number(writer: BitWriter, value: number): void {
  if (value < 0x80) {
    writer.write(value, 8);
  } else if (value < 0x800) {
    writer.write(0xc0 | (value >> 6), 8);
    writer.write(0x80 | (value & 0x3f), 8);
  } else if (value < 0x10000) {
    writer.write(0xe0 | (value >> 12), 8);
    writer.write(0x80 | ((value >> 6) & 0x3f), 8);
    writer.write(0x80 | (value & 0x3f), 8);
  } else if (value < 0x200000) {
    writer.write(0xf0 | (value >> 18), 8);
    writer.write(0x80 | ((value >> 12) & 0x3f), 8);
    writer.write(0x80 | ((value >> 6) & 0x3f), 8);
    writer.write(0x80 | (value & 0x3f), 8);
  } else if (value < 0x4000000) {
    writer.write(0xf8 | (value >> 24), 8);
    writer.write(0x80 | ((value >> 18) & 0x3f), 8);
    writer.write(0x80 | ((value >> 12) & 0x3f), 8);
    writer.write(0x80 | ((value >> 6) & 0x3f), 8);
    writer.write(0x80 | (value & 0x3f), 8);
  } else {
    writer.write(0xfc | (value >> 30), 8);
    writer.write(0x80 | ((value >> 24) & 0x3f), 8);
    writer.write(0x80 | ((value >> 18) & 0x3f), 8);
    writer.write(0x80 | ((value >> 12) & 0x3f), 8);
    writer.write(0x80 | ((value >> 6) & 0x3f), 8);
    writer.write(0x80 | (value & 0x3f), 8);
  }
}

/** Encode one frame, containing `count` samples starting at `offset`. */
function encodeFrame(
  pcm: Int32Array[],
  offset: number,
  count: number,
  frameNumber: number,
  sampleRate: number,
  bitDepth: 16 | 24,
): Uint8Array {
  const writer = new BitWriter(256 + count * pcm.length * (bitDepth / 8) * 2);
  const block = blockSizeCode(count);
  const rate = sampleRateCode(sampleRate);
  const channelAssignment = pcm.length - 1;

  // Frame header. The four fixed 32 bit fields are followed by the UTF-8 frame
  // number, the optional block size / sample rate bytes and the header CRC-8.
  writer.write(0x3ffe, 14); // sync code 0b11111111111110
  writer.write(0, 1); // reserved
  writer.write(0, 1); // fixed block size strategy
  writer.write(block.code, 4);
  writer.write(rate.code, 4);
  writer.write(channelAssignment, 4);
  writer.write(bitDepth === 16 ? 4 : 6, 3); // 16 bit = 100, 24 bit = 110
  writer.write(0, 1); // reserved
  writeUtf8Number(writer, frameNumber);
  if (block.code === 7) writer.write(block.extra, 16);
  if (rate.bits > 0) writer.write(rate.value, rate.bits);

  const header = writer.toBytes();
  writer.write(crc8(header, 0, header.length), 8);

  // Subframes, one per channel, in the order the channel assignment implies.
  for (let channel = 0; channel < pcm.length; channel += 1) {
    writeSubframe(writer, pcm[channel]!, offset, count, bitDepth);
  }

  // The frame footer is byte aligned; its CRC-16 covers padding and everything
  // before it.
  writer.padToByte();
  const body = writer.toBytes();
  const checksum = crc16(body, 0, body.length);
  writer.write(checksum >>> 8, 8);
  writer.write(checksum & 0xff, 8);
  return writer.toBytes();
}

// ---------------------------------------------------------------------------
// Stream
// ---------------------------------------------------------------------------

/** Build the 34 byte STREAMINFO payload. */
function writeStreamInfo(
  sampleRate: number,
  channels: number,
  bitDepth: 16 | 24,
  totalSamples: number,
  minFrameSize: number,
  maxFrameSize: number,
  signature: Uint8Array,
): Uint8Array {
  const writer = new BitWriter(64);
  writer.write(BLOCK_SIZE, 16); // minimum block size
  writer.write(BLOCK_SIZE, 16); // maximum block size
  writer.write(minFrameSize, 24); // minimum frame size in bytes, 0 when unknown
  writer.write(maxFrameSize, 24); // maximum frame size in bytes, 0 when unknown
  writer.write(sampleRate, 20);
  writer.write(channels - 1, 3);
  writer.write(bitDepth - 1, 5);
  writer.write(totalSamples, 36); // inter-channel samples, 0 when unknown
  for (const byte of signature) writer.write(byte, 8);
  return writer.toBytes();
}

/** Clamp and round one float sample to the requested bit depth. */
function quantise(value: number, scale: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * scale);
  if (rounded > max) return max;
  if (rounded < min) return min;
  return rounded;
}

/** Encode interleaved-by-channel float audio to a complete FLAC bitstream. */
export function encodeFlac(
  channels: Float32Array[],
  sampleRate: number,
  bitDepth: 16 | 24,
): Uint8Array {
  const channelCount = channels.length;
  if (channelCount < 1 || channelCount > 8) {
    throw new Error(`FLAC: unsupported channel count ${channelCount}`);
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 655350) {
    throw new Error(`FLAC: unsupported sample rate ${sampleRate}`);
  }
  if (bitDepth !== 16 && bitDepth !== 24) {
    throw new Error(`FLAC: unsupported bit depth ${bitDepth}`);
  }

  let frames = channels[0]!.length;
  for (const channel of channels) frames = Math.min(frames, channel.length);

  // Quantisation is shared by the MD5 signature and the subframes so that the
  // signature always describes exactly what the frames carry.
  const scale = 2 ** (bitDepth - 1);
  const minSample = -scale;
  const maxSample = scale - 1;
  const bytesPerSample = bitDepth / 8;
  const pcm: Int32Array[] = [];
  for (let channel = 0; channel < channelCount; channel += 1) {
    const source = channels[channel]!;
    const samples = new Int32Array(frames);
    for (let i = 0; i < frames; i += 1) {
      samples[i] = quantise(source[i]!, scale, minSample, maxSample);
    }
    pcm.push(samples);
  }

  // The signature covers the samples interleaved by channel, exactly as a
  // decoder reconstructs them, as little endian two's complement integers.
  const pcmBytes = new Uint8Array(frames * channelCount * bytesPerSample);
  let cursor = 0;
  for (let i = 0; i < frames; i += 1) {
    for (let channel = 0; channel < channelCount; channel += 1) {
      let encoded = pcm[channel]![i]!;
      if (encoded < 0) encoded += 2 ** bitDepth;
      for (let byte = 0; byte < bytesPerSample; byte += 1) {
        pcmBytes[cursor] = encoded % 256;
        cursor += 1;
        encoded = Math.floor(encoded / 256);
      }
    }
  }

  const frameCount = frames === 0 ? 0 : Math.ceil(frames / BLOCK_SIZE);
  const encodedFrames: Uint8Array[] = [];
  for (let index = 0; index < frameCount; index += 1) {
    const offset = index * BLOCK_SIZE;
    const count = Math.min(BLOCK_SIZE, frames - offset);
    encodedFrames.push(encodeFrame(pcm, offset, count, index, sampleRate, bitDepth));
  }

  let minFrameSize = 0;
  let maxFrameSize = 0;
  for (const frame of encodedFrames) {
    if (minFrameSize === 0 || frame.length < minFrameSize) minFrameSize = frame.length;
    if (frame.length > maxFrameSize) maxFrameSize = frame.length;
  }

  const streamInfo = writeStreamInfo(
    sampleRate,
    channelCount,
    bitDepth,
    frames,
    minFrameSize,
    maxFrameSize,
    md5(pcmBytes),
  );
  if (streamInfo.length !== 34) throw new Error('FLAC: malformed STREAMINFO block');

  let total = 4 + 4 + streamInfo.length;
  for (const frame of encodedFrames) total += frame.length;

  const stream = new Uint8Array(total);
  stream[0] = 0x66; // 'f'
  stream[1] = 0x4c; // 'L'
  stream[2] = 0x61; // 'a'
  stream[3] = 0x43; // 'C'
  stream[4] = 0x80; // last metadata block, type 0 (STREAMINFO)
  stream[5] = 0x00;
  stream[6] = 0x00;
  stream[7] = 0x22; // 34 byte body
  stream.set(streamInfo, 8);
  let offset = 8 + streamInfo.length;
  for (const frame of encodedFrames) {
    stream.set(frame, offset);
    offset += frame.length;
  }
  return stream;
}

/** True when the bitstream starts with the FLAC marker and has a valid STREAMINFO block. */
export function isFlacBitstream(bytes: Uint8Array): boolean {
  if (bytes.length < 8 + 34) return false;
  if (bytes[0] !== 0x66 || bytes[1] !== 0x4c || bytes[2] !== 0x61 || bytes[3] !== 0x43) {
    return false;
  }
  const metadata = bytes[4]!;
  if ((metadata & 0x7f) !== 0) return false; // STREAMINFO must come first
  const length = (bytes[5]! << 16) | (bytes[6]! << 8) | bytes[7]!;
  if (length !== 34) return false;

  const body = 8;
  const minBlockSize = (bytes[body]! << 8) | bytes[body + 1]!;
  const maxBlockSize = (bytes[body + 2]! << 8) | bytes[body + 3]!;
  if (minBlockSize < 16 || maxBlockSize < minBlockSize) return false;

  const sampleRate = (bytes[body + 10]! << 12) | (bytes[body + 11]! << 4) | (bytes[body + 12]! >> 4);
  const channels = ((bytes[body + 12]! >> 1) & 0x07) + 1;
  const bitsPerSample = (((bytes[body + 12]! & 0x01) << 4) | (bytes[body + 13]! >> 4)) + 1;
  if (sampleRate === 0 || sampleRate > 655350) return false;
  if (channels < 1 || channels > 8) return false;
  if (bitsPerSample < 4 || bitsPerSample > 32) return false;
  return true;
}
