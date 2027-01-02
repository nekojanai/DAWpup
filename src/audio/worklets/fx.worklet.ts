import { GB_TIME_PRESETS, GB_VOLUME_PRESETS, gbDecode, gbEval } from '../../core/grossbeat';
import { reverbFeedback } from '../dsp/reverbFeedback';
import { getWasmDsp, type WasmDspCore } from '../dsp/wasmDsp';

/**
 * Custom insert effect AudioWorklet.
 *
 * Ships with a JS soft-clip/tone fallback and can host a user WASM DSP module.
 * The WASM ABI (all floats are little-endian f32, stereo is interleaved):
 *
 *   memory            optional export; otherwise the worklet supplies `env.memory`
 *   dawpup_init(rate)   called once when the module is loaded
 *   dawpup_set_param(i, value)  i: 0 drive, 1 tone Hz, 2 mix
 *   dawpup_process(inPtr, outPtr, frames)  read `frames*2` f32 from inPtr,
 *                                         write `frames*2` f32 to outPtr
 *
 * The worklet owns the scratch region (input at byte 0, output at byte
 * 2*CAP*4); a module must not clobber the input while writing output.
 */

const CAP = 8192;
const OUT_OFFSET = CAP * 2 * 4;

/**
 * Zero-allocation parameter read helper. Worklet `process()` runs on the
 * realtime audio thread: creating closures (e.g. `const p = (name, fallback)
 * => ...`) per render quantum causes V8 scavenger GC pauses there (seen as
 * 158 MinorGCs in a 36 s playback trace). Use this module-level helper instead.
 */
function fxParam(parameters: Record<string, Float32Array>, name: string, fallback: number): number {
  const values = parameters[name];
  if (values === undefined || values.length === 0) return fallback;
  const value = values[0]!;
  return value === value ? value : fallback;
}

/** Zero-allocation fractional delay-line read with wrap-around. */
function delayReadBuf(buf: Float32Array, bufLen: number, pos: number): number {
  let p = pos;
  if (p < 0) p += bufLen;
  if (p < 0) p += bufLen;
  else if (p >= bufLen) p -= bufLen;
  const i0 = p | 0;
  const frac = p - i0;
  const i1 = i0 + 1 >= bufLen ? 0 : i0 + 1;
  const a = buf[i0]!;
  const b = buf[i1]!;
  return a + (b - a) * frac;
}

interface WasmExports {
  memory?: WebAssembly.Memory;
  dawpup_init?: (rate: number) => void;
  dawpup_set_param?: (index: number, value: number) => void;
  dawpup_process?: (inPtr: number, outPtr: number, frames: number) => void;
}

class CustomFxProcessor extends AudioWorkletProcessor {
  private drive = 0.35;
  private tone = 6000;
  private mix = 0.5;
  private lpL = 0;
  private lpR = 0;
  private wasm: WasmExports | null = null;
  private wasmMemory: WebAssembly.Memory | null = null;
  private droppedWasm = false;
  private disposed = false;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent) => {
      const message = event.data as { type?: string; bytes?: ArrayBuffer; drive?: number; tone?: number; mix?: number };
      if (message?.type === 'dispose') {
        this.disposed = true;
        this.wasm = null;
        this.wasmMemory = null;
        this.port.onmessage = null;
        return;
      }
      if (message.type === 'load-wasm' && message.bytes) {
        this.loadWasm(message.bytes);
        return;
      }
      if (message.type === 'params') {
        this.drive = Math.max(0, Math.min(1, message.drive ?? this.drive));
        this.tone = Math.max(100, Math.min(20000, message.tone ?? this.tone));
        this.mix = Math.max(0, Math.min(1, message.mix ?? this.mix));
        this.wasm?.dawpup_set_param?.(0, this.drive);
        this.wasm?.dawpup_set_param?.(1, this.tone);
        this.wasm?.dawpup_set_param?.(2, this.mix);
      }
    };
  }

  private loadWasm(bytes: ArrayBuffer): void {
    try {
      const module = new WebAssembly.Module(bytes);
      const memory = new WebAssembly.Memory({ initial: 4 });
      const instance = new WebAssembly.Instance(module, { env: { memory } });
      const raw = instance.exports as unknown as WasmExports;
      const exports: WasmExports = {
        memory: raw.memory,
        dawpup_init: raw.dawpup_init,
        dawpup_set_param: raw.dawpup_set_param,
        dawpup_process: raw.dawpup_process,
      };
      this.wasmMemory = exports.memory ?? memory;
      if (this.wasmMemory.buffer.byteLength < OUT_OFFSET + CAP * 2 * 4) {
        this.wasmMemory.grow(Math.ceil((OUT_OFFSET + CAP * 2 * 4 - this.wasmMemory.buffer.byteLength) / 65536));
      }
      this.wasm = exports;
      exports.dawpup_init?.(sampleRate);
      exports.dawpup_set_param?.(0, this.drive);
      exports.dawpup_set_param?.(1, this.tone);
      exports.dawpup_set_param?.(2, this.mix);
      this.port.postMessage({ type: 'wasm-loaded' });
    } catch (error) {
      this.wasm = null;
      this.wasmMemory = null;
      this.port.postMessage({ type: 'wasm-error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  private renderWasm(inputL: Float32Array, inputR: Float32Array, outL: Float32Array, outR: Float32Array): boolean {
    const wasm = this.wasm;
    const memory = this.wasmMemory;
    if (!wasm?.dawpup_process || !memory) return false;
    const frames = outL.length;
    if (frames > CAP) return false;
    const f32 = new Float32Array(memory.buffer);
    const inOffset = 0;
    const outOffset = OUT_OFFSET / 4;
    for (let i = 0; i < frames; i += 1) {
      f32[inOffset + i * 2] = inputL[i] ?? 0;
      f32[inOffset + i * 2 + 1] = inputR[i] ?? 0;
    }
    try {
      wasm.dawpup_process(inOffset * 4, OUT_OFFSET, frames);
    } catch {
      this.droppedWasm = true;
      return false;
    }
    if (this.droppedWasm) return false;
    for (let i = 0; i < frames; i += 1) {
      outL[i] = f32[outOffset + i * 2] ?? 0;
      outR[i] = f32[outOffset + i * 2 + 1] ?? 0;
    }
    return true;
  }

  override process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.disposed) return false;
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0]!;
    const outR = output[1] ?? output[0]!;
    const input = _inputs[0];
    const inL = input?.[0] ?? outL;
    const inR = input?.[1] ?? inL;
    if (this.renderWasm(inL, inR, outL, outR)) return true;

    const k = 1 + this.drive * 24;
    const invNorm = 1 / Math.tanh(k);
    const toneCoef = Math.exp((-2 * Math.PI * Math.min(this.tone, sampleRate * 0.45)) / sampleRate);
    const oneMinusTone = 1 - toneCoef;
    const mix = this.mix;
    const oneMinusMix = 1 - mix;
    for (let i = 0; i < outL.length; i += 1) {
      const sL = inL[i] ?? 0;
      const sR = inR[i] ?? 0;
      const l = Math.tanh(sL * k) * invNorm;
      const r = Math.tanh(sR * k) * invNorm;
      this.lpL = oneMinusTone * l + toneCoef * this.lpL;
      this.lpR = oneMinusTone * r + toneCoef * this.lpR;
      outL[i] = sL * oneMinusMix + this.lpL * mix;
      outR[i] = sR * oneMinusMix + this.lpR * mix;
    }
    return true;
  }
}

registerProcessor('dawpup-custom-fx', CustomFxProcessor);

/**
 * Gross Beat: other-DAW-style time-warp + volume mapping insert.
 *
 * Reads a 2-bar rolling buffer through editable time/volume envelopes.
 * The time envelope is an offset (0..8 beats) from the live write position;
 * the volume envelope is a 0..1 gain. `timeMix` / `volumeMix` / `att` / `rel`
 * / `tns` / `bpm` are AudioParams, while the mapping envelopes arrive via
 * port messages (so the UI can edit points without rebuilding the graph).
 */
class GrossBeatProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'timeMix', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'volumeMix', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'att', defaultValue: 0.002, minValue: 0, maxValue: 0.5, automationRate: 'k-rate' },
      { name: 'rel', defaultValue: 0.05, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'tns', defaultValue: 0, minValue: -1, maxValue: 1, automationRate: 'k-rate' },
      { name: 'bpm', defaultValue: 120, minValue: 30, maxValue: 300, automationRate: 'k-rate' },
      // DAW Gross Beat SIDECHAIN: the volume envelope position follows the sidechain level.
      { name: 'sidechain', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'scLevel', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
    ];
  }

  private readonly bufL: Float32Array;
  private readonly bufR: Float32Array;
  private writeIndex = 0;
  private frameCounter = 0;
  private timeEnv = GB_TIME_PRESETS[0]!.envelope;
  private volumeEnv = GB_VOLUME_PRESETS[0]!.envelope;
  private volSmooth = 1;
  private silentFrames = 0;
  private disposed = false;

  constructor() {
    super();
    const frames = Math.max(1024, Math.ceil(sampleRate * 8));
    this.bufL = new Float32Array(frames);
    this.bufR = new Float32Array(frames);
    this.silentFrames = frames;
    this.port.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; time?: number[]; volume?: number[] } | null;
      if (data?.type === 'dispose') {
        this.disposed = true;
        this.port.onmessage = null;
        return;
      }
      if (data?.type !== 'envelopes') return;
      if (Array.isArray(data.time)) this.timeEnv = gbDecode(data.time, GB_TIME_PRESETS[0]!.envelope);
      if (Array.isArray(data.volume)) this.volumeEnv = gbDecode(data.volume, GB_VOLUME_PRESETS[0]!.envelope);
    };
  }

  private wrap(pos: number): number {
    const len = this.bufL.length;
    let p = pos;
    if (p < 0) p += len;
    else if (p >= len) p -= len;
    if (p < 0 || p >= len) p = ((p % len) + len) % len;
    return p;
  }

  private read(buf: Float32Array, pos: number): number {
    const p0 = Math.floor(pos);
    const frac = pos - p0;
    const a = buf[this.wrap(p0)] ?? 0;
    const b = buf[this.wrap(p0 + 1)] ?? 0;
    return a + (b - a) * frac;
  }

  override process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean {
    if (this.disposed) return false;
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0]!;
    const outR = output[1] ?? output[0]!;
    const input = inputs[0];
    const inL = input?.[0];
    const inR = input?.[1] ?? inL;
    const frames = outL.length;
    const bufLen = this.bufL.length;
    const hasRight = output.length > 1;
    if (!inL) {
      outL.fill(0);
      if (hasRight) outR.fill(0);
      this.frameCounter += frames;
      return true;
    }

    // Check if this block is completely silent; once the entire ring buffer has
    // flushed to silence, skip all envelope evaluation and ring-buffer reads.
    let blockPeak = 0;
    for (let i = 0; i < frames; i += 1) {
      const aL = Math.abs(inL[i] ?? 0);
      const aR = inR ? Math.abs(inR[i] ?? 0) : aL;
      if (aL > blockPeak) blockPeak = aL;
      if (aR > blockPeak) blockPeak = aR;
    }
    if (blockPeak < 1e-8) {
      if (this.silentFrames >= bufLen) {
        outL.fill(0);
        if (hasRight) outR.fill(0);
        this.frameCounter += frames;
        return true;
      }
      this.silentFrames += frames;
    } else {
      this.silentFrames = 0;
    }

    const timeMix = Math.max(0, Math.min(1, parameters.timeMix?.[0] ?? 1));
    const volumeMix = Math.max(0, Math.min(1, parameters.volumeMix?.[0] ?? 1));
    const att = Math.max(0.0005, parameters.att?.[0] ?? 0.002);
    const rel = Math.max(0.001, parameters.rel?.[0] ?? 0.05);
    const tns = Math.max(-1, Math.min(1, parameters.tns?.[0] ?? 0));
    const sidechainOn = (parameters.sidechain?.[0] ?? 0) > 0.5;
    const scLevel = Math.max(0, Math.min(1, parameters.scLevel?.[0] ?? 0));
    const bpm = Math.max(20, parameters.bpm?.[0] ?? 120);
    const beatFrames = (60 / bpm) * sampleRate;
    const barFrames = beatFrames * 4;
    const attAlpha = Math.exp(-1 / (att * sampleRate));
    const relAlpha = Math.exp(-1 / (rel * sampleRate));
    const tensionExp = 1 + tns * 0.75;
    const maxOffsetBeats = Math.max(0, (bufLen - 2) / beatFrames);
    const hasTension = Math.abs(tns) > 1e-4;
    const bypass = timeMix <= 1e-6 && volumeMix <= 1e-6;

    if (bypass) {
      for (let i = 0; i < frames; i += 1) {
        const dryL = inL[i] ?? 0;
        const dryR = inR?.[i] ?? dryL;
        this.bufL[this.writeIndex] = dryL;
        this.bufR[this.writeIndex] = dryR;
        outL[i] = dryL;
        if (hasRight) outR[i] = dryR;
        this.writeIndex = (this.writeIndex + 1) % bufLen;
      }
      this.frameCounter += frames;
      return true;
    }

    for (let i = 0; i < frames; i += 1) {
      const dryL = inL[i] ?? 0;
      const dryR = inR?.[i] ?? dryL;
      this.bufL[this.writeIndex] = dryL;
      this.bufR[this.writeIndex] = dryR;

      const phaseBeats = ((this.frameCounter % barFrames) / barFrames) * 4;
      this.frameCounter += 1;
      let timedL = dryL;
      let timedR = dryR;
      if (timeMix > 1e-6) {
        const offset = Math.max(0, Math.min(maxOffsetBeats, gbEval(this.timeEnv, phaseBeats)));
        const readPos = this.writeIndex - offset * beatFrames;
        const wetL = this.read(this.bufL, readPos);
        const wetR = this.read(this.bufR, readPos);
        timedL = dryL + (wetL - dryL) * timeMix;
        timedR = dryR + (wetR - dryR) * timeMix;
      }

      if (volumeMix > 1e-6) {
        // Sidechain mode: the volume envelope's X axis is the sidechain level
        // (0..1 to 0..4 beats), turning the envelope into a level-driven curve.
        const volPhase = sidechainOn ? scLevel * 4 : phaseBeats;
        let volumeEnv = gbEval(this.volumeEnv, volPhase);
        volumeEnv = Math.max(0, Math.min(1, volumeEnv));
        if (hasTension) volumeEnv = Math.pow(volumeEnv, tensionExp);
        const targetGain = 1 + (volumeEnv - 1) * volumeMix;
        const alpha = targetGain > this.volSmooth ? attAlpha : relAlpha;
        this.volSmooth = alpha * this.volSmooth + (1 - alpha) * targetGain;
        outL[i] = timedL * this.volSmooth;
        if (hasRight) outR[i] = timedR * this.volSmooth;
      } else {
        outL[i] = timedL;
        if (hasRight) outR[i] = timedR;
      }

      this.writeIndex = (this.writeIndex + 1) % bufLen;
    }
    return true;
  }
}

registerProcessor('dawpup-grossbeat', GrossBeatProcessor);

/**
 * OTT: Xfer-style 3-band multiband up/down compressor.
 *
 * Fixed LR4 crossover at 88.3 Hz / 2500 Hz. Each band runs a downward
 * compressor (66.7:1 low/mid, limiter high) followed by an upward
 * compressor (4:1), with soft knees, stereo-linked RMS detection, per-band
 * output gains and a dry/wet Depth control. See RESEARCH.md in the OTT
 * reference for the exact mapping.
 */
const OTT_XO_LOW = 88.3;
const OTT_XO_HIGH = 2500;
const OTT_ATTACK_S = 0.005;
const OTT_RELEASE_S = 0.05;
const OTT_RMS_S = 0.0025;
const OTT_KNEE_DB = 6;
const OTT_UP_RATIO = 4;
const OTT_DOWN_RATIO_LM = 66.7;
const OTT_DB_FLOOR = 1e-10;
const OTT_DENORMAL_OFFSET = 1e-20;
const OTT_GR_MIN = -36;
const OTT_GR_MAX = 60;
const OTT_GAIN_MIN = 1e-6;
const OTT_GAIN_MAX = 100;
const OTT_INTERNAL_DRIVE_DB = 5.2;

interface OttBiquadCoef {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

interface OttBiquadState {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

interface OttLr4State {
  s1: OttBiquadState;
  s2: OttBiquadState;
}

interface OttBandState {
  rmsDownL: number;
  rmsDownR: number;
  envDownAc: number;
  envDownRa: number;
  rmsUpL: number;
  rmsUpR: number;
  envUpAc: number;
  envUpRa: number;
  meterGr: number;
  levelDb: number;
  outDb: number;
}

const ottBiquadState = (): OttBiquadState => ({ x1: 0, x2: 0, y1: 0, y2: 0 });
const ottLr4State = (): OttLr4State => ({ s1: ottBiquadState(), s2: ottBiquadState() });
const ottBandState = (): OttBandState => ({
  rmsDownL: 0,
  rmsDownR: 0,
  envDownAc: 0,
  envDownRa: 0,
  rmsUpL: 0,
  rmsUpR: 0,
  envUpAc: 0,
  envUpRa: 0,
  meterGr: 0,
  levelDb: -36,
  outDb: -36,
});

function ottBiquadCoef(fc: number, fs: number, highpass: boolean): OttBiquadCoef {
  const omega = (2 * Math.PI * fc) / fs;
  const cos = Math.cos(omega);
  const sin = Math.sin(omega);
  const alpha = sin / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  if (highpass) {
    return {
      b0: ((1 + cos) * 0.5) / a0,
      b1: -(1 + cos) / a0,
      b2: ((1 + cos) * 0.5) / a0,
      a1: (-2 * cos) / a0,
      a2: (1 - alpha) / a0,
    };
  }
  return {
    b0: ((1 - cos) * 0.5) / a0,
    b1: (1 - cos) / a0,
    b2: ((1 - cos) * 0.5) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

const ottClamp = (v: number, min: number, max: number): number => (v < min ? min : v > max ? max : v);
const ottClamp01 = (v: number): number => ottClamp(v, 0, 1);
const ottDbToLin = (db: number): number => Math.exp(db * (Math.LN10 / 20));
const ottFlush = (x: number): number => (Math.abs(x) < OTT_DENORMAL_OFFSET ? 0 : x);
const ottClampGr = (gr: number): number =>
  !Number.isFinite(gr) ? 0 : ottClamp(gr, OTT_GR_MIN, OTT_GR_MAX);
const ottClampGain = (g: number): number =>
  !Number.isFinite(g) ? 0 : ottClamp(g, OTT_GAIN_MIN, OTT_GAIN_MAX);

function ottGainComputerDown(levelDb: number, threshold: number, slope: number, knee: number): number {
  const overshoot = levelDb - threshold;
  const kneeHalf = knee * 0.5;
  if (overshoot <= -kneeHalf) return 0;
  if (overshoot < kneeHalf) {
    const t = overshoot + kneeHalf;
    return (0.5 * slope * t * t) / knee;
  }
  return slope * overshoot;
}

function ottGainComputerUp(levelDb: number, threshold: number, slope: number, knee: number): number {
  const undershoot = threshold - levelDb;
  if (undershoot <= 0) return 0;
  if (undershoot > 60) return 0;
  const kneeHalf = knee * 0.5;
  if (undershoot < kneeHalf) {
    const t = undershoot + kneeHalf;
    return (-0.5 * slope * t * t) / knee;
  }
  return -slope * undershoot;
}

class OttProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'depth', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'time', defaultValue: 0.5, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'upward', defaultValue: 1, minValue: 0, maxValue: 2, automationRate: 'k-rate' },
      { name: 'downward', defaultValue: 1, minValue: 0, maxValue: 2, automationRate: 'k-rate' },
      { name: 'inputGain', defaultValue: 0, minValue: -24, maxValue: 24, automationRate: 'k-rate' },
      { name: 'outputGain', defaultValue: 0, minValue: -24, maxValue: 24, automationRate: 'k-rate' },
      { name: 'highGain', defaultValue: 0, minValue: -24, maxValue: 24, automationRate: 'k-rate' },
      { name: 'midGain', defaultValue: 0, minValue: -24, maxValue: 24, automationRate: 'k-rate' },
      { name: 'lowGain', defaultValue: 0, minValue: -24, maxValue: 24, automationRate: 'k-rate' },
      { name: 'highThresh', defaultValue: 0, minValue: -36, maxValue: 36, automationRate: 'k-rate' },
      { name: 'midThresh', defaultValue: 0, minValue: -36, maxValue: 36, automationRate: 'k-rate' },
      { name: 'lowThresh', defaultValue: 0, minValue: -36, maxValue: 36, automationRate: 'k-rate' },
    ];
  }

  private readonly fs: number;
  private readonly lpLow: OttBiquadCoef;
  private readonly hpHigh: OttBiquadCoef;
  /** Two LR4 states per channel: low = LP4(x), rest = x - low, high = HP4(rest), mid = rest - high. */
  private readonly filtersL: OttLr4State[] = [ottLr4State(), ottLr4State()];
  private readonly filtersR: OttLr4State[] = [ottLr4State(), ottLr4State()];
  private readonly bands: OttBandState[] = [ottBandState(), ottBandState(), ottBandState()];
  private meterCounter = 0;
  /** Only post meter telemetry while an OTT editor is open (avoids per-block audio-thread GC). */
  private metersEnabled = false;
  private readonly meterMessage = {
    type: 'meters',
    db: [0, 0, 0],
    level: [-36, -36, -36],
    out: [-36, -36, -36],
  };

  private readonly bandGainLin = new Float64Array(3);
  private readonly thresholds = new Float64Array(3);
  private readonly downSlopes = new Float64Array(3);
  /** Per-chunk band sample scratch (band-major, 16 samples per band). */
  private readonly scratchL = new Float64Array(48);
  private readonly scratchR = new Float64Array(48);
  private readonly sumL = new Float64Array(3);
  private readonly sumR = new Float64Array(3);
  private readonly gainTotal = new Float64Array(3);
  private silentFrames = 0;
  private wasm: WasmDspCore | null = null;
  private wasmPtr = 0;
  private disposed = false;

  constructor() {
    super();
    this.fs = sampleRate;
    this.silentFrames = Math.ceil(this.fs);
    this.port.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; enabled?: boolean } | null;
      if (data?.type === 'dispose') {
        this.disposed = true;
        this.port.onmessage = null;
      } else if (data?.type === 'metersEnabled') {
        this.metersEnabled = data.enabled === true;
        if (!this.metersEnabled) this.meterCounter = 0;
      }
    };
    this.lpLow = ottBiquadCoef(OTT_XO_LOW, this.fs, false);
    this.hpHigh = ottBiquadCoef(OTT_XO_HIGH, this.fs, true);
    // Prime the RMS detectors at the threshold level so startup silence does
    // not look like a -inf dB signal and slam upward compression.
    const threshSq = ottDbToLin(0) ** 2;
    for (const band of this.bands) {
      band.rmsDownL = threshSq;
      band.rmsDownR = threshSq;
      band.rmsUpL = threshSq;
      band.rmsUpR = threshSq;
    }
    const wasm = getWasmDsp();
    if (wasm) {
      const ptr = wasm.exports.ott_create(this.fs);
      if (ptr) {
        this.wasm = wasm;
        this.wasmPtr = ptr;
      }
    }
  }

  /** Post the WASM kernel's per-band meters on the same cadence as the JS path. */
  private postWasmMeters(frames: number): void {
    if (!this.metersEnabled || !this.wasm) return;
    this.meterCounter += frames;
    if (this.meterCounter < 4096) return;
    this.meterCounter = 0;
    const exp = this.wasm.exports;
    const msg = this.meterMessage;
    for (let b = 0; b < 3; b += 1) {
      msg.db[b] = exp.ott_band_metric(this.wasmPtr, b, 0);
      msg.level[b] = exp.ott_band_metric(this.wasmPtr, b, 1);
      msg.out[b] = exp.ott_band_metric(this.wasmPtr, b, 2);
    }
    this.port.postMessage(msg);
  }

  private ballisticsDown(band: OttBandState, target: number, alphaA: number, alphaR: number): number {    const released = alphaR * band.envDownRa + (1 - alphaR) * target;
    band.envDownRa = target > released ? target : released;
    band.envDownAc = alphaA * band.envDownAc + (1 - alphaA) * band.envDownRa;
    return band.envDownAc;
  }

  private ballisticsUp(band: OttBandState, target: number, alphaA: number, alphaR: number): number {
    const released = alphaR * band.envUpRa + (1 - alphaR) * target;
    band.envUpRa = target > released ? target : released;
    band.envUpAc = alphaA * band.envUpAc + (1 - alphaA) * band.envUpRa;
    return band.envUpAc;
  }

  override process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean {
    if (this.disposed) return false;
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0]!;
    const hasRight = output.length > 1;
    const outR = output[1] ?? outL;
    const input = inputs[0];
    const inL = input?.[0];
    const inR = input?.[1] ?? inL;
    const frames = outL.length;
    if (!inL) {
      outL.fill(0);
      if (hasRight) outR.fill(0);
      return true;
    }

    const depth = ottClamp01(parameters.depth?.[0] ?? 1);
    if (depth <= 1e-6) {
      outL.set(inL);
      if (hasRight) outR.set(inR ?? inL);
      return true;
    }

    // Idle silence fast-path: skip 8 LR4 biquads + 6 RMS/log10/exp when silent > 1s.
    let blockPeak = 0;
    for (let i = 0; i < frames; i += 1) {
      const aL = Math.abs(inL[i] ?? 0);
      const aR = inR ? Math.abs(inR[i] ?? 0) : aL;
      if (aL > blockPeak) blockPeak = aL;
      if (aR > blockPeak) blockPeak = aR;
    }
    if (blockPeak < 1e-8) {
      if (this.silentFrames >= this.fs) {
        outL.fill(0);
        if (hasRight) outR.fill(0);
        return true;
      }
      this.silentFrames += frames;
    } else {
      this.silentFrames = 0;
    }
    const timeScale = ottClamp(0.1 + ottClamp01(parameters.time?.[0] ?? 0.5) * 1.9, 0.1, 2);
    // Reset the detector state when waking from silent idle so stale upward-compression
    // gain never slams the first transient after silence.
    if (this.silentFrames >= this.fs) {
      const fresh = ottDbToLin(0) ** 2;
      for (let b = 0; b < 3; b += 1) {
        const band = this.bands[b]!;
        band.rmsDownL = fresh;
        band.rmsDownR = fresh;
        band.rmsUpL = fresh;
        band.rmsUpR = fresh;
        band.envDownAc = 0;
        band.envDownRa = 0;
        band.envUpAc = 0;
        band.envUpRa = 0;
      }
    }
    const upward = ottClamp(parameters.upward?.[0] ?? 1, 0, 2);
    const downward = ottClamp(parameters.downward?.[0] ?? 1, 0, 2);
    const inGainLin = ottDbToLin((parameters.inputGain?.[0] ?? 0) + OTT_INTERNAL_DRIVE_DB);
    const outGainLin = ottDbToLin(parameters.outputGain?.[0] ?? 0);
    const bandGainLin = this.bandGainLin;
    bandGainLin[0] = ottDbToLin(parameters.lowGain?.[0] ?? 0);
    bandGainLin[1] = ottDbToLin(parameters.midGain?.[0] ?? 0);
    bandGainLin[2] = ottDbToLin(parameters.highGain?.[0] ?? 0);
    const thresholds = this.thresholds;
    thresholds[0] = parameters.lowThresh?.[0] ?? 0;
    thresholds[1] = parameters.midThresh?.[0] ?? 0;
    thresholds[2] = parameters.highThresh?.[0] ?? 0;

    if (this.wasm && this.wasmPtr && frames <= 128) {
      const wInL = this.wasm.inL();
      const wInR = this.wasm.inR();
      wInL.set(inL);
      wInR.set(inR ?? inL);
      this.wasm.exports.ott_process(
        this.wasmPtr,
        frames,
        depth,
        timeScale,
        upward,
        downward,
        inGainLin,
        outGainLin,
        bandGainLin[0]!,
        bandGainLin[1]!,
        bandGainLin[2]!,
        thresholds[0]!,
        thresholds[1]!,
        thresholds[2]!,
      );
      const wOutL = this.wasm.outL();
      const wOutR = this.wasm.outR();
      if (frames === 128) {
        outL.set(wOutL);
        if (hasRight) outR.set(wOutR);
      } else {
        for (let i = 0; i < frames; i += 1) {
          outL[i] = wOutL[i]!;
          if (hasRight) outR[i] = wOutR[i]!;
        }
      }
      this.postWasmMeters(frames);
      return true;
    }

    this.renderChunks(frames, inL, inR, outL, outR, hasRight, depth, timeScale, upward, downward, inGainLin, outGainLin);
    if (this.metersEnabled) {
      this.meterCounter += frames;
      if (this.meterCounter >= 4096) {
        this.meterCounter = 0;
        const msg = this.meterMessage;
        msg.db[0] = this.bands[0]!.meterGr;
        msg.db[1] = this.bands[1]!.meterGr;
        msg.db[2] = this.bands[2]!.meterGr;
        msg.level[0] = this.bands[0]!.levelDb;
        msg.level[1] = this.bands[1]!.levelDb;
        msg.level[2] = this.bands[2]!.levelDb;
        msg.out[0] = this.bands[0]!.outDb;
        msg.out[1] = this.bands[1]!.outDb;
        msg.out[2] = this.bands[2]!.outDb;
        this.port.postMessage(msg);
      }
    }
    return true;
  }

  /**
   * Control-rate gain computer (chunk of 8 samples = 0.17 ms at 48 kHz): the
   * LR4 crossovers and gain application stay per-sample, while RMS/log10/exp/
   * ballistics run 8x less often. Kept in a separate method so V8 can optimise
   * this hot loop independently of the large process() dispatcher (large
   * unoptimised functions box every double and trigger audio-thread GCs).
   */
  private renderChunks(
    frames: number,
    inL: Float32Array,
    inR: Float32Array,
    outL: Float32Array,
    outR: Float32Array,
    hasRight: boolean,
    depth: number,
    timeScale: number,
    upward: number,
    downward: number,
    inGainLin: number,
    outGainLin: number,
  ): void {
    const CHUNK = 16;
    const scratchL = this.scratchL;
    const scratchR = this.scratchR;
    const sumL = this.sumL;
    const sumR = this.sumR;
    const gainTotal = this.gainTotal;
    const fL0 = this.filtersL[0]!;
    const fL1 = this.filtersL[1]!;
    const fR0 = this.filtersR[0]!;
    const fR1 = this.filtersR[1]!;
    const lpLow = this.lpLow;
    const hpHigh = this.hpHigh;
    // Hoist LR4 biquad coefficients and state into local registers for the whole 128-sample block.
    const lpB0 = lpLow.b0, lpB1 = lpLow.b1, lpB2 = lpLow.b2, lpA1 = lpLow.a1, lpA2 = lpLow.a2;
    const hpB0 = hpHigh.b0, hpB1 = hpHigh.b1, hpB2 = hpHigh.b2, hpA1 = hpHigh.a1, hpA2 = hpHigh.a2;
    const sL0a = fL0.s1, sL0b = fL0.s2, sL1a = fL1.s1, sL1b = fL1.s2;
    const sR0a = fR0.s1, sR0b = fR0.s2, sR1a = fR1.s1, sR1b = fR1.s2;
    let l0ax1 = sL0a.x1, l0ax2 = sL0a.x2, l0ay1 = sL0a.y1, l0ay2 = sL0a.y2;
    let l0bx1 = sL0b.x1, l0bx2 = sL0b.x2, l0by1 = sL0b.y1, l0by2 = sL0b.y2;
    let l1ax1 = sL1a.x1, l1ax2 = sL1a.x2, l1ay1 = sL1a.y1, l1ay2 = sL1a.y2;
    let l1bx1 = sL1b.x1, l1bx2 = sL1b.x2, l1by1 = sL1b.y1, l1by2 = sL1b.y2;
    let r0ax1 = sR0a.x1, r0ax2 = sR0a.x2, r0ay1 = sR0a.y1, r0ay2 = sR0a.y2;
    let r0bx1 = sR0b.x1, r0bx2 = sR0b.x2, r0by1 = sR0b.y1, r0by2 = sR0b.y2;
    let r1ax1 = sR1a.x1, r1ax2 = sR1a.x2, r1ay1 = sR1a.y1, r1ay2 = sR1a.y2;
    let r1bx1 = sR1b.x1, r1bx2 = sR1b.x2, r1by1 = sR1b.y1, r1by2 = sR1b.y2;
    const dryMix = 1 - depth;
    const thresholds = this.thresholds;
    const downSlopes = this.downSlopes;
    const bandGainLin = this.bandGainLin;
    const upSlope = Math.min(0.999, (1 - 1 / OTT_UP_RATIO) * upward);
    const ln10Over20 = Math.LN10 / 20;
    const downSlopeLM = Math.min(0.999, (1 - 1 / OTT_DOWN_RATIO_LM) * downward);
    downSlopes[0] = downSlopeLM;
    downSlopes[1] = downSlopeLM;
    downSlopes[2] = Math.min(0.999, downward);
    // Precompute block-rate ballistics once for full 16-sample chunks.
    const alphaRmsFull = Math.exp(-CHUNK / (OTT_RMS_S * this.fs));
    const alphaAFull = Math.exp(-CHUNK / (OTT_ATTACK_S * timeScale * this.fs));
    const alphaRFull = Math.exp(-CHUNK / (OTT_RELEASE_S * timeScale * this.fs));
    const invFull = 1 / CHUNK;

    for (let i = 0; i < frames; i += CHUNK) {
      const n = frames - i < CHUNK ? frames - i : CHUNK;
      sumL[0] = 0;
      sumL[1] = 0;
      sumL[2] = 0;
      sumR[0] = 0;
      sumR[1] = 0;
      sumR[2] = 0;

      // 1) Per-sample 3-band crossover + energy accumulation (inlined LR4).
      let sL0 = 0, sL1 = 0, sL2 = 0;
      let sR0 = 0, sR1 = 0, sR2 = 0;
      for (let k = 0; k < n; k += 1) {
        const dryL = inL[i + k] ?? 0;
        const dryR = inR ? (inR[i + k] ?? 0) : dryL;
        const xL0 = dryL * inGainLin;
        const xR0 = dryR * inGainLin;
        // Left LR4 lowpass
        const tL0 = lpB0 * xL0 + lpB1 * l0ax1 + lpB2 * l0ax2 - lpA1 * l0ay1 - lpA2 * l0ay2;
        l0ax2 = l0ax1; l0ax1 = xL0; l0ay2 = l0ay1; l0ay1 = tL0;
        const lowL = lpB0 * tL0 + lpB1 * l0bx1 + lpB2 * l0bx2 - lpA1 * l0by1 - lpA2 * l0by2;
        l0bx2 = l0bx1; l0bx1 = tL0; l0by2 = l0by1; l0by1 = lowL;
        const restL = xL0 - lowL;
        // Left LR4 highpass
        const tL1 = hpB0 * restL + hpB1 * l1ax1 + hpB2 * l1ax2 - hpA1 * l1ay1 - hpA2 * l1ay2;
        l1ax2 = l1ax1; l1ax1 = restL; l1ay2 = l1ay1; l1ay1 = tL1;
        const highL = hpB0 * tL1 + hpB1 * l1bx1 + hpB2 * l1bx2 - hpA1 * l1by1 - hpA2 * l1by2;
        l1bx2 = l1bx1; l1bx1 = tL1; l1by2 = l1by1; l1by1 = highL;
        const midL = restL - highL;
        // Right LR4 lowpass
        const tR0 = lpB0 * xR0 + lpB1 * r0ax1 + lpB2 * r0ax2 - lpA1 * r0ay1 - lpA2 * r0ay2;
        r0ax2 = r0ax1; r0ax1 = xR0; r0ay2 = r0ay1; r0ay1 = tR0;
        const lowR = lpB0 * tR0 + lpB1 * r0bx1 + lpB2 * r0bx2 - lpA1 * r0by1 - lpA2 * r0by2;
        r0bx2 = r0bx1; r0bx1 = tR0; r0by2 = r0by1; r0by1 = lowR;
        const restR = xR0 - lowR;
        // Right LR4 highpass
        const tR1 = hpB0 * restR + hpB1 * r1ax1 + hpB2 * r1ax2 - hpA1 * r1ay1 - hpA2 * r1ay2;
        r1ax2 = r1ax1; r1ax1 = restR; r1ay2 = r1ay1; r1ay1 = tR1;
        const highR = hpB0 * tR1 + hpB1 * r1bx1 + hpB2 * r1bx2 - hpA1 * r1by1 - hpA2 * r1by2;
        r1bx2 = r1bx1; r1bx1 = tR1; r1by2 = r1by1; r1by1 = highR;
        const midR = restR - highR;

        scratchL[k] = lowL;
        scratchL[16 + k] = midL;
        scratchL[32 + k] = highL;
        scratchR[k] = lowR;
        scratchR[16 + k] = midR;
        scratchR[32 + k] = highR;
        sL0 += lowL * lowL;
        sL1 += midL * midL;
        sL2 += highL * highL;
        sR0 += lowR * lowR;
        sR1 += midR * midR;
        sR2 += highR * highR;
      }
      sumL[0] = sL0;
      sumL[1] = sL1;
      sumL[2] = sL2;
      sumR[0] = sR0;
      sumR[1] = sR1;
      sumR[2] = sR2;

      // 2) Control-rate RMS + downward/upward gain computers per band.
      const isFull = n === CHUNK;
      const invN = isFull ? invFull : 1 / n;
      const alphaRms = isFull ? alphaRmsFull : Math.exp(-n / (OTT_RMS_S * this.fs));
      const oneMinusRms = 1 - alphaRms;
      const alphaA = isFull ? alphaAFull : Math.exp(-n / (OTT_ATTACK_S * timeScale * this.fs));
      const alphaR = isFull ? alphaRFull : Math.exp(-n / (OTT_RELEASE_S * timeScale * this.fs));
      for (let b = 0; b < 3; b += 1) {
        const band = this.bands[b]!;
        const meanDownL = sumL[b]! * invN;
        const meanDownR = sumR[b]! * invN;
        band.rmsDownL = alphaRms * band.rmsDownL + oneMinusRms * meanDownL;
        band.rmsDownR = alphaRms * band.rmsDownR + oneMinusRms * meanDownR;
        const levelDown = Math.sqrt(band.rmsDownL > band.rmsDownR ? band.rmsDownL : band.rmsDownR);
        const levelDownDb = 20 * Math.log10(levelDown + OTT_DB_FLOOR);
        const grDownRaw = ottGainComputerDown(levelDownDb, thresholds[b]!, downSlopes[b]!, OTT_KNEE_DB);
        const grDown = ottClampGr(this.ballisticsDown(band, grDownRaw, alphaA, alphaR));
        const gainDown = ottClampGain(Math.exp(-grDown * ln10Over20));

        // Upward compressor on the post-downward signal (meanDown * gainDown²).
        const gDown2 = gainDown * gainDown;
        const meanUpL = meanDownL * gDown2;
        const meanUpR = meanDownR * gDown2;
        band.rmsUpL = alphaRms * band.rmsUpL + oneMinusRms * meanUpL;
        band.rmsUpR = alphaRms * band.rmsUpR + oneMinusRms * meanUpR;
        const levelUp = Math.sqrt(band.rmsUpL > band.rmsUpR ? band.rmsUpL : band.rmsUpR);
        const levelUpDb = 20 * Math.log10(levelUp + OTT_DB_FLOOR);
        const grUpRaw = ottGainComputerUp(levelUpDb, thresholds[b]!, upSlope, OTT_KNEE_DB);
        const grUp = ottClampGr(this.ballisticsUp(band, grUpRaw, alphaA, alphaR));
        const gainUp = ottClampGain(Math.exp(-grUp * ln10Over20));

        band.meterGr = grDown + grUp;
        band.levelDb = levelDownDb;
        band.outDb = levelDownDb - band.meterGr;
        gainTotal[b] = gainDown * gainUp * bandGainLin[b]! * outGainLin;
      }

      // 3) Apply gains and mix dry/wet per sample.
      const g0 = gainTotal[0]!;
      const g1 = gainTotal[1]!;
      const g2 = gainTotal[2]!;
      for (let k = 0; k < n; k += 1) {
        const dryL = inL[i + k] ?? 0;
        const dryR = inR ? (inR[i + k] ?? 0) : dryL;
        const wetL = (scratchL[k]! * g0 + scratchL[16 + k]! * g1 + scratchL[32 + k]! * g2) * outGainLin;
        const wetR = (scratchR[k]! * g0 + scratchR[16 + k]! * g1 + scratchR[32 + k]! * g2) * outGainLin;
        const oL = dryL * dryMix + wetL * depth;
        const oR = dryR * dryMix + wetR * depth;
        outL[i + k] = Number.isFinite(oL) ? ottFlush(oL) : 0;
        if (hasRight) outR[i + k] = Number.isFinite(oR) ? ottFlush(oR) : 0;
      }
    }
    // Commit LR4 state back once per block (flushing denormals).
    sL0a.x1 = ottFlush(l0ax1); sL0a.x2 = ottFlush(l0ax2); sL0a.y1 = ottFlush(l0ay1); sL0a.y2 = ottFlush(l0ay2);
    sL0b.x1 = ottFlush(l0bx1); sL0b.x2 = ottFlush(l0bx2); sL0b.y1 = ottFlush(l0by1); sL0b.y2 = ottFlush(l0by2);
    sL1a.x1 = ottFlush(l1ax1); sL1a.x2 = ottFlush(l1ax2); sL1a.y1 = ottFlush(l1ay1); sL1a.y2 = ottFlush(l1ay2);
    sL1b.x1 = ottFlush(l1bx1); sL1b.x2 = ottFlush(l1bx2); sL1b.y1 = ottFlush(l1by1); sL1b.y2 = ottFlush(l1by2);
    sR0a.x1 = ottFlush(r0ax1); sR0a.x2 = ottFlush(r0ax2); sR0a.y1 = ottFlush(r0ay1); sR0a.y2 = ottFlush(r0ay2);
    sR0b.x1 = ottFlush(r0bx1); sR0b.x2 = ottFlush(r0bx2); sR0b.y1 = ottFlush(r0by1); sR0b.y2 = ottFlush(r0by2);
    sR1a.x1 = ottFlush(r1ax1); sR1a.x2 = ottFlush(r1ax2); sR1a.y1 = ottFlush(r1ay1); sR1a.y2 = ottFlush(r1ay2);
    sR1b.x1 = ottFlush(r1bx1); sR1b.x2 = ottFlush(r1bx2); sR1b.y1 = ottFlush(r1by1); sR1b.y2 = ottFlush(r1by2);
  }
}

registerProcessor('dawpup-ott', OttProcessor);

// ============================================================================
// Delay 3 - single-pass, zero-allocation analog-style delay worklet
// ============================================================================

interface DelaySvf {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
  s1: number;
  s2: number;
}

function delaySvfSet(filter: DelaySvf, sr: number, cutoff: number, q: number, type: number): void {
  const f = Math.max(10, Math.min(sr * 0.45, cutoff));
  const w = (2 * Math.PI * f) / sr;
  const cos = Math.cos(w);
  const sin = Math.sin(w);
  const alpha = sin / (2 * Math.max(0.05, q));
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1;
  let a1 = 0;
  let a2 = 0;
  if (type === 1) {
    // Highpass
    b0 = (1 + cos) / 2;
    b1 = -(1 + cos);
    b2 = (1 + cos) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  } else if (type === 2) {
    // Bandpass
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  } else {
    // Lowpass
    b0 = (1 - cos) / 2;
    b1 = 1 - cos;
    b2 = (1 - cos) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  }
  filter.b0 = b0 / a0;
  filter.b1 = b1 / a0;
  filter.b2 = b2 / a0;
  filter.a1 = a1 / a0;
  filter.a2 = a2 / a0;
}

interface DelayAllpass {
  buf: Float32Array;
  idx: number;
  len: number;
}

class Delay3Processor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'model', defaultValue: 1, minValue: 0, maxValue: 3, automationRate: 'k-rate' },
      { name: 'timeMs', defaultValue: 250, minValue: 1, maxValue: 1000, automationRate: 'k-rate' },
      { name: 'sync', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'keepPitch', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'syncSteps', defaultValue: 1, minValue: 0.020833, maxValue: 16, automationRate: 'k-rate' },
      { name: 'bpm', defaultValue: 120, minValue: 20, maxValue: 300, automationRate: 'k-rate' },
      { name: 'offset', defaultValue: 0, minValue: -1, maxValue: 1, automationRate: 'k-rate' },
      { name: 'spread', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'feedback', defaultValue: 0.35, minValue: 0, maxValue: 1.2, automationRate: 'k-rate' },
      { name: 'filterType', defaultValue: 0, minValue: 0, maxValue: 3, automationRate: 'k-rate' },
      { name: 'cutoff', defaultValue: 8000, minValue: 20, maxValue: 20000, automationRate: 'k-rate' },
      { name: 'res', defaultValue: 0.2, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'satType', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'satLevel', defaultValue: 0.5, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'satKnee', defaultValue: 0.5, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'satSym', defaultValue: 0.5, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'srDecim', defaultValue: 0, minValue: 0, maxValue: 48000, automationRate: 'k-rate' },
      { name: 'bits', defaultValue: 16, minValue: 1, maxValue: 16, automationRate: 'k-rate' },
      { name: 'modRate', defaultValue: 0, minValue: 0, maxValue: 20, automationRate: 'k-rate' },
      { name: 'modTime', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'modCutoff', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'diffLevel', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'diffSpread', defaultValue: 0.5, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'wetIn', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'wetOut', defaultValue: 0.5, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'dry', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'tone', defaultValue: 0, minValue: -1, maxValue: 1, automationRate: 'k-rate' },
    ];
  }

  private readonly bufL: Float32Array;
  private readonly bufR: Float32Array;
  private readonly bufLen: number;
  private writeIdx = 0;
  private smoothedDelayL = 0;
  private smoothedDelayR = 0;
  private lfoPhase = 0;
  private readonly fbFilterL: DelaySvf = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0, s1: 0, s2: 0 };
  private readonly fbFilterR: DelaySvf = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0, s1: 0, s2: 0 };
  private readonly outLpL = { z: 0 };
  private readonly outLpR = { z: 0 };
  private readonly outHpL = { z: 0 };
  private readonly outHpR = { z: 0 };
  private readonly apL: DelayAllpass[];
  private readonly apR: DelayAllpass[];
  private keepPitchXfade = 1;
  private keepPitchPrevL = 0;
  private keepPitchPrevR = 0;
  private srHoldL = 0;
  private srHoldR = 0;
  private srPhase = 0;
  private silentFrames = 0;
  private lastTailPeak = 0;
  private disposed = false;

  constructor() {
    super();
    const maxFrames = Math.max(2048, Math.ceil(sampleRate * 2.2));
    this.bufLen = maxFrames;
    this.silentFrames = maxFrames * 8 + 1;
    this.bufL = new Float32Array(maxFrames);
    this.bufR = new Float32Array(maxFrames);
    const makeAps = (base: number): DelayAllpass[] => {
      const lens = [base + 11, base + 23, base + 37, base + 53];
      return lens.map((len) => ({ buf: new Float32Array(Math.max(8, len)), idx: 0, len: Math.max(8, len) }));
    };
    this.apL = makeAps(Math.round(sampleRate * 0.007));
    this.apR = makeAps(Math.round(sampleRate * 0.009));
    const wasm = getWasmDsp();
    if (wasm) {
      const ptr = wasm.exports.delay3_create(sampleRate);
      if (ptr) {
        this.wasm = wasm;
        this.wasmPtr = ptr;
      }
    }
    this.port.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: string } | null;
      if (data?.type === 'dispose') {
        this.disposed = true;
        this.port.onmessage = null;
      }
    };
  }

  override process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean {
    if (this.disposed) return false;
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0]!;
    const hasRight = output.length > 1;
    const outR = output[1] ?? outL;
    const input = inputs[0];
    const inL = input?.[0];
    const inR = input?.[1] ?? inL;
    const frames = outL.length;
    if (!inL) {
      outL.fill(0);
      if (hasRight) outR.fill(0);
      return true;
    }

    const P = parameters;
    const model = Math.max(0, Math.min(3, Math.round(fxParam(P, 'model', 1))));
    const sync = fxParam(P, 'sync', 0) > 0.5;
    const keepPitch = fxParam(P, 'keepPitch', 0) > 0.5;
    const bpm = Math.max(20, Math.min(300, fxParam(P, 'bpm', 120)));
    const syncSteps = Math.max(0.020833, Math.min(16, fxParam(P, 'syncSteps', 1)));
    const targetTimeMs = sync ? syncSteps * (60000 / bpm) * 0.25 : Math.max(1, Math.min(1000, fxParam(P, 'timeMs', 250)));
    const offset = Math.max(-1, Math.min(1, fxParam(P, 'offset', 0)));
    const spread = Math.max(0, Math.min(1, fxParam(P, 'spread', 1)));
    const feedback = Math.max(0, Math.min(1.2, fxParam(P, 'feedback', 0.35)));
    const filterType = Math.max(0, Math.min(3, Math.round(fxParam(P, 'filterType', 0))));
    const cutoff = Math.max(20, Math.min(20000, fxParam(P, 'cutoff', 8000)));
    const res = Math.max(0, Math.min(1, fxParam(P, 'res', 0.2)));
    const satType = fxParam(P, 'satType', 1) > 0.5 ? 1 : 0;
    const satLevel = Math.max(0, Math.min(1, fxParam(P, 'satLevel', 0.5)));
    const satKnee = Math.max(0, Math.min(1, fxParam(P, 'satKnee', 0.5)));
    const satSym = Math.max(0, Math.min(1, fxParam(P, 'satSym', 0.5)));
    const srDecim = fxParam(P, 'srDecim', 0);
    const bits = Math.max(1, Math.min(16, fxParam(P, 'bits', 16)));
    const modRate = Math.max(0, Math.min(20, fxParam(P, 'modRate', 0)));
    const modTime = Math.max(0, Math.min(1, fxParam(P, 'modTime', 0)));
    const modCutoff = Math.max(0, Math.min(1, fxParam(P, 'modCutoff', 0)));
    const diffLevel = Math.max(0, Math.min(1, fxParam(P, 'diffLevel', 0)));
    const diffSpread = Math.max(0, Math.min(1, fxParam(P, 'diffSpread', 0.5)));
    const wetIn = Math.max(0, Math.min(1, fxParam(P, 'wetIn', 1)));
    const wetOut = Math.max(0, Math.min(1, fxParam(P, 'wetOut', 0.5)));
    const dryGain = Math.max(0, Math.min(1, fxParam(P, 'dry', 1)));
    const tone = Math.max(-1, Math.min(1, fxParam(P, 'tone', 0)));

    // Silence auto-sleep: if input is silent for long enough for the delay tail to
    // have decayed (max delay 2.2s * 8), skip processing entirely.
    let blockPeak = 0;
    for (let i = 0; i < frames; i += 1) {
      const aL = Math.abs(inL[i] ?? 0);
      const aR = inR ? Math.abs(inR[i] ?? 0) : aL;
      if (aL > blockPeak) blockPeak = aL;
      if (aR > blockPeak) blockPeak = aR;
    }
    if (blockPeak < 1e-7 && this.lastTailPeak < 1e-7) {
      this.silentFrames += frames;
      const minWait = Math.max(sampleRate * 0.25, (targetTimeMs / 1000) * sampleRate + 512);
      if (this.silentFrames > minWait && feedback < 0.98) {
        outL.fill(0);
        if (hasRight) outR.fill(0);
        return true;
      }
    } else {
      this.silentFrames = 0;
    }

    // Update feedback SVF coefficients once per block (fbFilterL holds shared coeffs).
    if (filterType < 3) {
      const q = 0.6 + res * res * 14;
      const lfoCutMod = 1 + modCutoff * 0.5 * Math.sin(this.lfoPhase);
      const effCut = Math.max(20, Math.min(sampleRate * 0.45, cutoff * lfoCutMod));
      delaySvfSet(this.fbFilterL, sampleRate, effCut, q, filterType);
    }

    const baseDelay = (targetTimeMs / 1000) * sampleRate;
    // Offset splits L/R pre-delays; spread narrows or widens the stereo offset.
    const offScale = 1 + offset * 0.5;
    const delayL = Math.max(1, baseDelay * (offset >= 0 ? 1 : offScale));
    const delayR = Math.max(1, baseDelay * (offset <= 0 ? 1 : offScale));
    const lfoInc = (2 * Math.PI * modRate) / sampleRate;
    const modDepthSamples = modTime * Math.min(baseDelay * 0.45, sampleRate * 0.03);
    const slew = 0.002;
    const useDecim = srDecim > 500 && srDecim < sampleRate * 0.9;
    const srStep = useDecim ? srDecim / sampleRate : 1;
    const bitSteps = Math.pow(2, bits) - 1;
    const satThresh = 0.02 + (1 - satLevel) * 1.8;
    const kneeWidth = 0.05 + satKnee * 0.95;
    const symBias = (1 - satSym) * 0.5;
    const useDiff = diffLevel > 1e-4;
    const apGain = 0.25 + diffSpread * 0.45;

    // Output tone: negative = lowpass, positive = highpass; center = bypass.
    const toneLpCoef = tone < -0.01 ? Math.exp((-2 * Math.PI * (18000 * Math.pow(0.01, -tone))) / sampleRate) : 0;
    const toneHpCoef = tone > 0.01 ? Math.exp((-2 * Math.PI * (40 * Math.pow(250, tone))) / sampleRate) : 0;

    // LFO is evaluated once per block (2.7 ms at 48 kHz): modulation rates are
    // <= 20 Hz, so this is imperceptible and removes a Math.sin per sample.
    if (this.lfoPhase >= 2 * Math.PI) this.lfoPhase -= 2 * Math.PI;
    const blockLfo = modDepthSamples > 0 ? Math.sin(this.lfoPhase) * modDepthSamples : 0;
    this.lfoPhase += lfoInc * frames;
    if (this.lfoPhase >= 2 * Math.PI) this.lfoPhase = this.lfoPhase % (2 * Math.PI);
    const targetL = Math.max(1, delayL + blockLfo * (offset >= 0 ? 1 : 0));
    const targetR = Math.max(1, delayR + blockLfo * (offset <= 0 ? 1 : 0));
    if (!this.smoothedInit) {
      this.smoothedDelayL = targetL;
      this.smoothedDelayR = targetR;
      this.smoothedInit = true;
    }

    // Hoist hot state into locals so the per-sample loop avoids property lookups.
    const bufL = this.bufL;
    const bufR = this.bufR;
    const bufLen = this.bufLen;
    const useFilter = filterType < 3;
    const fb0 = this.fbFilterL.b0;
    const fb1 = this.fbFilterL.b1;
    const fb2 = this.fbFilterL.b2;
    const fa1 = this.fbFilterL.a1;
    const fa2 = this.fbFilterL.a2;
    let fs1L = this.fbFilterL.s1;
    let fs2L = this.fbFilterL.s2;
    let fs1R = this.fbFilterR.s1;
    let fs2R = this.fbFilterR.s2;
    const apL0 = this.apL[0]!;
    const apL1 = this.apL[1]!;
    const apR0 = this.apR[0]!;
    const apR1 = this.apR[1]!;
    let apL0Idx = apL0.idx;
    let apL1Idx = apL1.idx;
    let apR0Idx = apR0.idx;
    let apR1Idx = apR1.idx;
    const apL0Buf = apL0.buf;
    const apL1Buf = apL1.buf;
    const apR0Buf = apR0.buf;
    const apR1Buf = apR1.buf;
    const apL0Len = apL0.len;
    const apL1Len = apL1.len;
    const apR0Len = apR0.len;
    const apR1Len = apR1.len;
    const diffDry = 1 - diffLevel;
    const useDecimOrBits = useDecim || bitSteps < 65535;
    const toneMode = tone < -0.01 ? -1 : tone > 0.01 ? 1 : 0;
    const spreadOn = spread < 0.999 && model !== 0;
    const satInvKnee = 1 / Math.max(0.05, kneeWidth);
    let smL = this.smoothedDelayL;
    let smR = this.smoothedDelayR;
    // Keep Pitch uses a short dual-read crossfade instead of tape-style pitch slew.
    let kpXfade = this.keepPitchXfade;
    const kpPrevL = this.keepPitchPrevL;
    const kpPrevR = this.keepPitchPrevR;
    const kpXfadeInc = 1 / Math.max(1, 0.02 * sampleRate);
    if (keepPitch) {
      if (Math.abs(targetL - smL) > 0.5 || Math.abs(targetR - smR) > 0.5) {
        this.keepPitchPrevL = smL;
        this.keepPitchPrevR = smR;
        smL = targetL;
        smR = targetR;
        kpXfade = 0;
      }
    }
    let writeIdx = this.writeIdx;
    let outLpLz = this.outLpL.z;
    let outLpRz = this.outLpR.z;
    let outHpLz = this.outHpL.z;
    let outHpRz = this.outHpR.z;
    let tailPeak = 0;

    if (this.wasm && this.wasmPtr && frames <= 128) {
      const wInL = this.wasm.inL();
      const wInR = this.wasm.inR();
      wInL.set(inL);
      wInR.set(inR ?? inL);
      this.lastTailPeak = this.wasm.exports.delay3_process(
        this.wasmPtr,
        frames,
        model,
        keepPitch ? 1 : 0,
        targetL,
        targetR,
        slew,
        kpXfadeInc,
        useDiff ? 1 : 0,
        apGain,
        useFilter ? 1 : 0,
        fb0,
        fb1,
        fb2,
        fa1,
        fa2,
        satType,
        satThresh,
        symBias,
        satInvKnee,
        useDecim ? 1 : 0,
        srStep,
        bitSteps,
        useDecimOrBits ? 1 : 0,
        spread,
        spreadOn ? 1 : 0,
        toneMode,
        toneLpCoef,
        toneHpCoef,
        wetIn,
        wetOut,
        dryGain,
        feedback,
        0.5 - offset * 0.5,
        0.5 + offset * 0.5,
      );
      const wOutL = this.wasm.outL();
      const wOutR = this.wasm.outR();
      if (frames === 128) {
        outL.set(wOutL);
        if (hasRight) outR.set(wOutR);
      } else {
        for (let i = 0; i < frames; i += 1) {
          outL[i] = wOutL[i]!;
          if (hasRight) outR[i] = wOutR[i]!;
        }
      }
      return true;
    }

    for (let i = 0; i < frames; i += 1) {
      const dryL = inL[i] ?? 0;
      const dryR = inR ? (inR[i] ?? 0) : dryL;

      // Smooth time changes (tape-style slew unless Keep Pitch crossfade is active).
      if (!keepPitch) {
        smL += (targetL - smL) * slew;
        smR += (targetR - smR) * slew;
      }

      const inWetL = dryL * wetIn;
      const inWetR = dryR * wetIn;

      let wetL = 0;
      let wetR = 0;

      if (model === 3) {
        // Off: no delay; saturation/filter/bitcrush still apply.
        wetL = inWetL;
        wetR = inWetR;
      } else if (model === 0) {
        // Mono: sum L+R, single delay line, offset pans the result.
        const tapNow = delayReadBuf(bufL, bufLen, writeIdx - smL);
        const tapped = kpXfade < 1 ? delayReadBuf(bufL, bufLen, writeIdx - kpPrevL) * (1 - kpXfade) + tapNow * kpXfade : tapNow;
        let fb = tapped;
        if (useDiff) {
          // Two series allpass diffusers (inlined).
          let out = apL0Buf[apL0Idx]!;
          let y = -apGain * fb + out;
          apL0Buf[apL0Idx] = fb + apGain * y;
          apL0Idx += 1;
          if (apL0Idx >= apL0Len) apL0Idx = 0;
          fb = y;
          out = apL1Buf[apL1Idx]!;
          y = -apGain * fb + out;
          apL1Buf[apL1Idx] = fb + apGain * y;
          apL1Idx += 1;
          if (apL1Idx >= apL1Len) apL1Idx = 0;
          fb = y * diffLevel + tapped * diffDry;
        }
        if (useFilter) {
          const y = fb0 * fb + fs1L;
          fs1L = fb1 * fb - fa1 * y + fs2L;
          fs2L = fb2 * fb - fa2 * y;
          fb = y;
        }
        // Saturation / limiting (inlined fast tanh).
        const shifted = fb + symBias;
        if (satType === 0) {
          fb = (shifted < -satThresh ? -satThresh : shifted > satThresh ? satThresh : shifted) - symBias;
        } else {
          const driven = shifted * satInvKnee;
          const d2 = driven * driven;
          const t = (driven * (27 + d2)) / (27 + 9 * d2);
          fb = (t < -1 ? -1 : t > 1 ? 1 : t) * satThresh - symBias;
        }
        if (useDecimOrBits) fb = this.decimate(fb, 0, useDecim, srStep, bitSteps);
        bufL[writeIdx] = inWetL + inWetR + fb * feedback;
        bufR[writeIdx] = 0;
        wetL = tapped * (0.5 - offset * 0.5) * 1.414;
        wetR = tapped * (0.5 + offset * 0.5) * 1.414;
      } else if (model === 2) {
        // Ping-pong: cross-feed feedback so echoes alternate L and R.
        const monoIn = (inWetL + inWetR) * 0.5;
        const tapNowL = delayReadBuf(bufL, bufLen, writeIdx - smL);
        const tapNowR = delayReadBuf(bufR, bufLen, writeIdx - smR);
        const tapL = kpXfade < 1 ? delayReadBuf(bufL, bufLen, writeIdx - kpPrevL) * (1 - kpXfade) + tapNowL * kpXfade : tapNowL;
        const tapR = kpXfade < 1 ? delayReadBuf(bufR, bufLen, writeIdx - kpPrevR) * (1 - kpXfade) + tapNowR * kpXfade : tapNowR;
        let fbL = tapL;
        let fbR = tapR;
        if (useDiff) {
          let out = apL0Buf[apL0Idx]!;
          let y = -apGain * fbL + out;
          apL0Buf[apL0Idx] = fbL + apGain * y;
          apL0Idx += 1;
          if (apL0Idx >= apL0Len) apL0Idx = 0;
          fbL = y;
          out = apR0Buf[apR0Idx]!;
          y = -apGain * fbR + out;
          apR0Buf[apR0Idx] = fbR + apGain * y;
          apR0Idx += 1;
          if (apR0Idx >= apR0Len) apR0Idx = 0;
          fbR = y;
        }
        if (useFilter) {
          let y = fb0 * fbL + fs1L;
          fs1L = fb1 * fbL - fa1 * y + fs2L;
          fs2L = fb2 * fbL - fa2 * y;
          fbL = y;
          y = fb0 * fbR + fs1R;
          fs1R = fb1 * fbR - fa1 * y + fs2R;
          fs2R = fb2 * fbR - fa2 * y;
          fbR = y;
        }
        let shifted = fbL + symBias;
        if (satType === 0) {
          fbL = (shifted < -satThresh ? -satThresh : shifted > satThresh ? satThresh : shifted) - symBias;
        } else {
          const driven = shifted * satInvKnee;
          const d2 = driven * driven;
          const t = (driven * (27 + d2)) / (27 + 9 * d2);
          fbL = (t < -1 ? -1 : t > 1 ? 1 : t) * satThresh - symBias;
        }
        shifted = fbR + symBias;
        if (satType === 0) {
          fbR = (shifted < -satThresh ? -satThresh : shifted > satThresh ? satThresh : shifted) - symBias;
        } else {
          const driven = shifted * satInvKnee;
          const d2 = driven * driven;
          const t = (driven * (27 + d2)) / (27 + 9 * d2);
          fbR = (t < -1 ? -1 : t > 1 ? 1 : t) * satThresh - symBias;
        }
        if (useDecimOrBits) {
          fbL = this.decimate(fbL, 0, useDecim, srStep, bitSteps);
          fbR = this.decimate(fbR, 1, useDecim, srStep, bitSteps);
        }
        bufL[writeIdx] = monoIn + fbR * feedback;
        bufR[writeIdx] = fbL * feedback;
        wetL = tapL;
        wetR = tapR;
      } else {
        // Stereo: independent L/R delay lines with stereo feedback.
        const tapNowL = delayReadBuf(bufL, bufLen, writeIdx - smL);
        const tapNowR = delayReadBuf(bufR, bufLen, writeIdx - smR);
        const tapL = kpXfade < 1 ? delayReadBuf(bufL, bufLen, writeIdx - kpPrevL) * (1 - kpXfade) + tapNowL * kpXfade : tapNowL;
        const tapR = kpXfade < 1 ? delayReadBuf(bufR, bufLen, writeIdx - kpPrevR) * (1 - kpXfade) + tapNowR * kpXfade : tapNowR;
        let fbL = tapL;
        let fbR = tapR;
        if (useDiff) {
          let out = apL0Buf[apL0Idx]!;
          let y = -apGain * fbL + out;
          apL0Buf[apL0Idx] = fbL + apGain * y;
          apL0Idx += 1;
          if (apL0Idx >= apL0Len) apL0Idx = 0;
          fbL = y;
          out = apL1Buf[apL1Idx]!;
          y = -apGain * fbL + out;
          apL1Buf[apL1Idx] = fbL + apGain * y;
          apL1Idx += 1;
          if (apL1Idx >= apL1Len) apL1Idx = 0;
          fbL = y;
          out = apR0Buf[apR0Idx]!;
          y = -apGain * fbR + out;
          apR0Buf[apR0Idx] = fbR + apGain * y;
          apR0Idx += 1;
          if (apR0Idx >= apR0Len) apR0Idx = 0;
          fbR = y;
          out = apR1Buf[apR1Idx]!;
          y = -apGain * fbR + out;
          apR1Buf[apR1Idx] = fbR + apGain * y;
          apR1Idx += 1;
          if (apR1Idx >= apR1Len) apR1Idx = 0;
          fbR = y;
        }
        if (useFilter) {
          let y = fb0 * fbL + fs1L;
          fs1L = fb1 * fbL - fa1 * y + fs2L;
          fs2L = fb2 * fbL - fa2 * y;
          fbL = y;
          y = fb0 * fbR + fs1R;
          fs1R = fb1 * fbR - fa1 * y + fs2R;
          fs2R = fb2 * fbR - fa2 * y;
          fbR = y;
        }
        let shifted = fbL + symBias;
        if (satType === 0) {
          fbL = (shifted < -satThresh ? -satThresh : shifted > satThresh ? satThresh : shifted) - symBias;
        } else {
          const driven = shifted * satInvKnee;
          const d2 = driven * driven;
          const t = (driven * (27 + d2)) / (27 + 9 * d2);
          fbL = (t < -1 ? -1 : t > 1 ? 1 : t) * satThresh - symBias;
        }
        shifted = fbR + symBias;
        if (satType === 0) {
          fbR = (shifted < -satThresh ? -satThresh : shifted > satThresh ? satThresh : shifted) - symBias;
        } else {
          const driven = shifted * satInvKnee;
          const d2 = driven * driven;
          const t = (driven * (27 + d2)) / (27 + 9 * d2);
          fbR = (t < -1 ? -1 : t > 1 ? 1 : t) * satThresh - symBias;
        }
        if (useDecimOrBits) {
          fbL = this.decimate(fbL, 0, useDecim, srStep, bitSteps);
          fbR = this.decimate(fbR, 1, useDecim, srStep, bitSteps);
        }
        bufL[writeIdx] = inWetL + fbL * feedback;
        bufR[writeIdx] = inWetR + fbR * feedback;
        wetL = tapL;
        wetR = tapR;
      }

      // Stereo spread (0 = merged mono, 1 = normal stereo).
      if (spreadOn) {
        const mid = (wetL + wetR) * 0.5;
        const side = (wetL - wetR) * 0.5 * spread;
        wetL = mid + side;
        wetR = mid - side;
      }

      // Output tone filter (bipolar).
      if (toneMode < 0) {
        outLpLz = toneLpCoef * outLpLz + (1 - toneLpCoef) * wetL;
        outLpRz = toneLpCoef * outLpRz + (1 - toneLpCoef) * wetR;
        wetL = outLpLz;
        wetR = outLpRz;
      } else if (toneMode > 0) {
        const yL = toneHpCoef * (outHpLz + wetL);
        outHpLz = wetL;
        wetL = yL;
        const yR = toneHpCoef * (outHpRz + wetR);
        outHpRz = wetR;
        wetR = yR;
      }

      // Mix dry + wet.
      const aw = Math.abs(wetL) + Math.abs(wetR);
      if (aw > tailPeak) tailPeak = aw;
      outL[i] = dryL * dryGain + wetL * wetOut;
      if (hasRight) outR[i] = dryR * dryGain + wetR * wetOut;

      // Advance circular buffer write index.
      writeIdx += 1;
      if (writeIdx >= bufLen) writeIdx = 0;
      if (kpXfade < 1) {
        kpXfade += kpXfadeInc;
        if (kpXfade >= 1) kpXfade = 1;
      }
    }

    // Write hoisted state back.
    this.writeIdx = writeIdx;
    this.smoothedDelayL = smL;
    this.smoothedDelayR = smR;
    this.keepPitchXfade = kpXfade;
    this.fbFilterL.s1 = fs1L;
    this.fbFilterL.s2 = fs2L;
    this.fbFilterR.s1 = fs1R;
    this.fbFilterR.s2 = fs2R;
    apL0.idx = apL0Idx;
    apL1.idx = apL1Idx;
    apR0.idx = apR0Idx;
    apR1.idx = apR1Idx;
    this.outLpL.z = outLpLz;
    this.outLpR.z = outLpRz;
    this.outHpL.z = outHpLz;
    this.outHpR.z = outHpRz;
    this.lastTailPeak = tailPeak;

    return true;
  }

  private smoothedInit = false;
  private wasm: WasmDspCore | null = null;
  private wasmPtr = 0;

  private decimate(x: number, channel: number, useDecim: boolean, step: number, bitSteps: number): number {
    if (!useDecim && bitSteps >= 65535) return x;
    if (useDecim) {
      this.srPhase += step;
      if (this.srPhase >= 1) {
        this.srPhase -= 1;
        if (channel === 0) this.srHoldL = x;
        else this.srHoldR = x;
      }
      x = channel === 0 ? this.srHoldL : this.srHoldR;
    }
    if (bitSteps < 65535) {
      x = Math.round(x * bitSteps) / bitSteps;
    }
    return x;
  }
}

registerProcessor('dawpup-delay3', Delay3Processor);

// ============================================================================
// Reverb 2 - fast algorithmic Freeverb/FDN stereo reverb worklet
// ============================================================================

class Reverb2Processor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'predelay', defaultValue: 0.01, minValue: 0, maxValue: 0.25, automationRate: 'k-rate' },
      { name: 'lowCut', defaultValue: 120, minValue: 20, maxValue: 1000, automationRate: 'k-rate' },
      { name: 'highCut', defaultValue: 12000, minValue: 500, maxValue: 20000, automationRate: 'k-rate' },
      { name: 'size', defaultValue: 0.75, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'diffusion', defaultValue: 0.7, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'decay', defaultValue: 0.82, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'damp', defaultValue: 0.35, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'width', defaultValue: 0.9, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'dry', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'early', defaultValue: 0.25, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'wet', defaultValue: 0.25, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'mode', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
    ];
  }

  // Flattened SoA state: avoids per-sample object property lookups in the hot loop.
  private readonly combBufL: Float32Array[] = [];
  private readonly combBufR: Float32Array[] = [];
  private readonly combIdxL = new Int32Array(8);
  private readonly combIdxR = new Int32Array(8);
  private readonly combLenL = new Int32Array(8);
  private readonly combLenR = new Int32Array(8);
  private readonly combStoreL = new Float64Array(8);
  private readonly combStoreR = new Float64Array(8);
  private readonly apBufL: Float32Array[] = [];
  private readonly apBufR: Float32Array[] = [];
  private readonly apIdxL = new Int32Array(4);
  private readonly apIdxR = new Int32Array(4);
  private readonly apLenL = new Int32Array(4);
  private readonly apLenR = new Int32Array(4);
  private readonly tapSamplesA = new Int32Array(4);
  private readonly tapSamplesB = new Int32Array(5);
  private readonly preBufL: Float32Array;
  private readonly preBufR: Float32Array;
  private readonly preLen: number;
  private preIdx = 0;
  private hpL = 0;
  private hpR = 0;
  private hpInL = 0;
  private hpInR = 0;
  private lpL = 0;
  private lpR = 0;
  private silentFrames = 0;
  private lastTailPeak = 0;
  private disposed = false;
  private earlyBufL: Float32Array;
  private earlyBufR: Float32Array;
  private earlyIdx = 0;
  private readonly earlyLen: number;
  private sendBufL = new Float32Array(128);
  private sendBufR = new Float32Array(128);
  private wetBufL = new Float32Array(128);
  private wetBufR = new Float32Array(128);
  private earlyOutL = new Float32Array(128);
  private earlyOutR = new Float32Array(128);
  private wasm: WasmDspCore | null = null;
  private wasmPtr = 0;

  constructor() {
    super();
    // Freeverb comb & allpass tunings (at 44.1 kHz), scaled to actual sampleRate.
    const scale = sampleRate / 44100;
    const combTunings = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
    const apTunings = [556, 441, 341, 225];
    const stereoSpread = Math.round(23 * scale);
    for (let c = 0; c < combTunings.length; c += 1) {
      const lenL = Math.max(8, Math.round(combTunings[c]! * scale));
      const lenR = Math.max(8, Math.round(combTunings[c]! * scale) + stereoSpread);
      this.combBufL.push(new Float32Array(lenL));
      this.combBufR.push(new Float32Array(lenR));
      this.combLenL[c] = lenL;
      this.combLenR[c] = lenR;
    }
    for (let a = 0; a < apTunings.length; a += 1) {
      const lenL = Math.max(8, Math.round(apTunings[a]! * scale));
      const lenR = Math.max(8, Math.round(apTunings[a]! * scale) + stereoSpread);
      this.apBufL.push(new Float32Array(lenL));
      this.apBufR.push(new Float32Array(lenR));
      this.apLenL[a] = lenL;
      this.apLenR[a] = lenR;
    }
    const tapsA = [0.007, 0.013, 0.021, 0.029];
    const tapsB = [0.011, 0.019, 0.031, 0.043, 0.059];
    for (let t = 0; t < tapsA.length; t += 1) this.tapSamplesA[t] = Math.max(1, Math.round(tapsA[t]! * sampleRate));
    for (let t = 0; t < tapsB.length; t += 1) this.tapSamplesB[t] = Math.max(1, Math.round(tapsB[t]! * sampleRate));
    const preFrames = Math.max(256, Math.ceil(sampleRate * 0.25));
    this.preLen = preFrames;
    this.preBufL = new Float32Array(preFrames);
    this.preBufR = new Float32Array(preFrames);
    this.earlyLen = Math.max(128, Math.ceil(sampleRate * 0.06));
    this.earlyBufL = new Float32Array(this.earlyLen);
    this.earlyBufR = new Float32Array(this.earlyLen);
    this.silentFrames = Math.ceil(sampleRate * 8) + 1;
    const wasm = getWasmDsp();
    if (wasm) {
      const ptr = wasm.exports.reverb2_create(sampleRate);
      if (ptr) {
        this.wasm = wasm;
        this.wasmPtr = ptr;
      }
    }
    this.port.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: string } | null;
      if (data?.type === 'dispose') {
        this.disposed = true;
        this.port.onmessage = null;
      }
    };
  }

  override process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean {
    if (this.disposed) return false;
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0]!;
    const hasRight = output.length > 1;
    const outR = output[1] ?? outL;
    const input = inputs[0];
    const inL = input?.[0];
    const inR = input?.[1] ?? inL;
    const frames = outL.length;
    if (!inL) {
      outL.fill(0);
      if (hasRight) outR.fill(0);
      return true;
    }

    const P = parameters;
    const predelay = Math.max(0, Math.min(0.25, fxParam(P, 'predelay', 0.01)));
    const lowCut = Math.max(20, Math.min(1000, fxParam(P, 'lowCut', 120)));
    const highCut = Math.max(500, Math.min(20000, fxParam(P, 'highCut', 12000)));
    const size = Math.max(0, Math.min(1, fxParam(P, 'size', 0.75)));
    const diffusion = Math.max(0, Math.min(1, fxParam(P, 'diffusion', 0.7)));
    const decay = Math.max(0, Math.min(1, fxParam(P, 'decay', 0.82)));
    const damp = Math.max(0, Math.min(1, fxParam(P, 'damp', 0.35)));
    const width = Math.max(0, Math.min(1, fxParam(P, 'width', 0.9)));
    const dryGain = Math.max(0, Math.min(1, fxParam(P, 'dry', 1)));
    const earlyGain = Math.max(0, Math.min(1, fxParam(P, 'early', 0.25)));
    const wetGain = Math.max(0, Math.min(1, fxParam(P, 'wet', 0.25)));
    const mode = fxParam(P, 'mode', 0) > 0.5 ? 1 : 0;

    // Silence auto-sleep once reverb tail has decayed (~8s max).
    let blockPeak = 0;
    for (let i = 0; i < frames; i += 1) {
      const aL = Math.abs(inL[i] ?? 0);
      const aR = inR ? Math.abs(inR[i] ?? 0) : aL;
      if (aL > blockPeak) blockPeak = aL;
      if (aR > blockPeak) blockPeak = aR;
    }
    if (blockPeak < 1e-7 && this.lastTailPeak < 1e-7) {
      this.silentFrames += frames;
      if (this.silentFrames > sampleRate * 0.4) {
        outL.fill(0);
        if (hasRight) outR.fill(0);
        return true;
      }
    } else {
      this.silentFrames = 0;
    }

    const feedback = reverbFeedback(size, decay, mode === 1);
    const room = 0.28 + size * 0.7;
    const dampCoef = damp * 0.75;
    const oneMinusDamp = 1 - dampCoef;
    const apFeedback = 0.4 + diffusion * 0.3;
    const preSamples = Math.round(predelay * sampleRate);
    const hpCoef = Math.exp((-2 * Math.PI * lowCut) / sampleRate);
    const lpCoef = Math.exp((-2 * Math.PI * highCut) / sampleRate);
    const oneMinusLp = 1 - lpCoef;
    const sendScale = 0.015 * room;
    const wetScale = wetGain * 3.0;
    const dryWet = dryGain;
    const earlyScale = earlyGain;

    if (this.wasm && this.wasmPtr && frames <= 128) {
      const wInL = this.wasm.inL();
      const wInR = this.wasm.inR();
      wInL.set(inL);
      wInR.set(inR ?? inL);
      this.lastTailPeak = this.wasm.exports.reverb2_process(
        this.wasmPtr,
        frames,
        preSamples,
        hpCoef,
        lpCoef,
        sendScale,
        feedback,
        dampCoef,
        apFeedback,
        width,
        dryWet,
        earlyScale,
        wetScale,
        mode,
      );
      const wOutL = this.wasm.outL();
      const wOutR = this.wasm.outR();
      if (frames === 128) {
        outL.set(wOutL);
        if (hasRight) outR.set(wOutR);
      } else {
        for (let i = 0; i < frames; i += 1) {
          outL[i] = wOutL[i]!;
          if (hasRight) outR[i] = wOutR[i]!;
        }
      }
      return true;
    }

    const combBufL = this.combBufL;
    const combBufR = this.combBufR;
    const combIdxL = this.combIdxL;
    const combIdxR = this.combIdxR;
    const combLenL = this.combLenL;
    const combLenR = this.combLenR;
    const combStoreL = this.combStoreL;
    const combStoreR = this.combStoreR;
    const apBufL = this.apBufL;
    const apBufR = this.apBufR;
    const apIdxL = this.apIdxL;
    const apIdxR = this.apIdxR;
    const apLenL = this.apLenL;
    const apLenR = this.apLenR;
    const preBufL = this.preBufL;
    const preBufR = this.preBufR;
    const preLen = this.preLen;
    const earlyBufL = this.earlyBufL;
    const earlyBufR = this.earlyBufR;
    const earlyLen = this.earlyLen;
    const tapSamples = mode ? this.tapSamplesB : this.tapSamplesA;
    const tapCount = tapSamples.length;

    if (this.sendBufL.length < frames) {
      this.sendBufL = new Float32Array(frames);
      this.sendBufR = new Float32Array(frames);
      this.wetBufL = new Float32Array(frames);
      this.wetBufR = new Float32Array(frames);
      this.earlyOutL = new Float32Array(frames);
      this.earlyOutR = new Float32Array(frames);
    }
    const sendBufL = this.sendBufL;
    const sendBufR = this.sendBufR;
    const wetBufL = this.wetBufL;
    const wetBufR = this.wetBufR;
    const earlyOutL = this.earlyOutL;
    const earlyOutR = this.earlyOutR;

    // Pass 1: pre-delay, input HP/LP, and optional early reflections.
    let preIdx = this.preIdx;
    let hpL = this.hpL;
    let hpR = this.hpR;
    let hpInL = this.hpInL;
    let hpInR = this.hpInR;
    let lpL = this.lpL;
    let lpR = this.lpR;
    let eIdx = this.earlyIdx;
    const hasEarly = earlyScale > 1e-5;
    for (let i = 0; i < frames; i += 1) {
      const dryL = inL[i] ?? 0;
      const dryR = inR ? (inR[i] ?? 0) : dryL;

      let readPre = preIdx - preSamples;
      if (readPre < 0) readPre += preLen;
      const preL = preBufL[readPre]!;
      const preR = preBufR[readPre]!;
      preBufL[preIdx] = dryL;
      preBufR[preIdx] = dryR;
      preIdx += 1;
      if (preIdx >= preLen) preIdx = 0;

      hpL = hpCoef * (hpL + preL - hpInL);
      hpInL = preL;
      hpR = hpCoef * (hpR + preR - hpInR);
      hpInR = preR;
      lpL = lpCoef * lpL + oneMinusLp * hpL;
      lpR = lpCoef * lpR + oneMinusLp * hpR;
      sendBufL[i] = lpL * sendScale;
      sendBufR[i] = lpR * sendScale;

      earlyBufL[eIdx] = dryL;
      earlyBufR[eIdx] = dryR;
      if (hasEarly) {
        let earlyL = 0;
        let earlyR = 0;
        for (let t = 0; t < tapCount; t += 1) {
          let idx = eIdx - tapSamples[t]!;
          if (idx < 0) idx += earlyLen;
          const sign = (t & 1) === 0 ? 1 : -1;
          const w = sign * (1 - t * 0.15);
          earlyL += earlyBufL[idx]! * w;
          earlyR += earlyBufR[idx]! * w;
        }
        earlyOutL[i] = earlyL * earlyScale;
        earlyOutR[i] = earlyR * earlyScale;
      } else {
        earlyOutL[i] = 0;
        earlyOutR[i] = 0;
      }
      eIdx = eIdx + 1 >= earlyLen ? 0 : eIdx + 1;
    }
    this.preIdx = preIdx;
    this.hpL = hpL;
    this.hpR = hpR;
    this.hpInL = hpInL;
    this.hpInR = hpInR;
    this.lpL = lpL;
    this.lpR = lpR;
    this.earlyIdx = eIdx;

    // Pass 2: parallel comb bank (loop-inverted so each comb's buffer/index/store
    // stays in registers across all 128 samples).
    wetBufL.fill(0, 0, frames);
    wetBufR.fill(0, 0, frames);
    for (let c = 0; c < 8; c += 1) {
      const bL = combBufL[c]!;
      let iL = combIdxL[c]!;
      const lenL = combLenL[c]!;
      let stL = combStoreL[c]!;
      for (let i = 0; i < frames; i += 1) {
        const outLc = bL[iL]!;
        stL = outLc * oneMinusDamp + stL * dampCoef;
        bL[iL] = sendBufL[i]! + stL * feedback;
        iL += 1;
        if (iL >= lenL) iL = 0;
        wetBufL[i] = wetBufL[i]! + outLc;
      }
      combIdxL[c] = iL;
      combStoreL[c] = stL;

      const bR = combBufR[c]!;
      let iR = combIdxR[c]!;
      const lenR = combLenR[c]!;
      let stR = combStoreR[c]!;
      for (let i = 0; i < frames; i += 1) {
        const outRc = bR[iR]!;
        stR = outRc * oneMinusDamp + stR * dampCoef;
        bR[iR] = sendBufR[i]! + stR * feedback;
        iR += 1;
        if (iR >= lenR) iR = 0;
        wetBufR[i] = wetBufR[i]! + outRc;
      }
      combIdxR[c] = iR;
      combStoreR[c] = stR;
    }

    // Pass 3: series allpass diffusers (loop-inverted).
    for (let a = 0; a < 4; a += 1) {
      const bL = apBufL[a]!;
      let iL = apIdxL[a]!;
      const lenL = apLenL[a]!;
      for (let i = 0; i < frames; i += 1) {
        const w = wetBufL[i]!;
        const bufOut = bL[iL]!;
        const y = -apFeedback * w + bufOut;
        bL[iL] = w + apFeedback * y;
        iL += 1;
        if (iL >= lenL) iL = 0;
        wetBufL[i] = y;
      }
      apIdxL[a] = iL;

      const bR = apBufR[a]!;
      let iR = apIdxR[a]!;
      const lenR = apLenR[a]!;
      for (let i = 0; i < frames; i += 1) {
        const w = wetBufR[i]!;
        const bufOut = bR[iR]!;
        const y = -apFeedback * w + bufOut;
        bR[iR] = w + apFeedback * y;
        iR += 1;
        if (iR >= lenR) iR = 0;
        wetBufR[i] = y;
      }
      apIdxR[a] = iR;
    }

    // Pass 4: stereo width + dry/wet mix.
    const halfWidth = 0.5 * width;
    let tailPeak = 0;
    for (let i = 0; i < frames; i += 1) {
      const dryL = inL[i] ?? 0;
      const dryR = inR ? (inR[i] ?? 0) : dryL;
      const wL = wetBufL[i]!;
      const wR = wetBufR[i]!;
      const aw = Math.abs(wL) + Math.abs(wR);
      if (aw > tailPeak) tailPeak = aw;
      const mid = (wL + wR) * 0.5;
      const side = (wL - wR) * halfWidth;
      outL[i] = dryL * dryWet + (earlyOutL[i]! + (mid + side) * wetScale);
      if (hasRight) outR[i] = dryR * dryWet + (earlyOutR[i]! + (mid - side) * wetScale);
    }
    this.lastTailPeak = tailPeak;
    return true;
  }
}

registerProcessor('dawpup-reverb2', Reverb2Processor);

// ============================================================================
// Limiter / Compressor - lookahead brickwall limiter + compressor worklet
// ============================================================================

class LimiterProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'ceiling', defaultValue: -0.3, minValue: -24, maxValue: 0, automationRate: 'k-rate' },
      { name: 'gain', defaultValue: 0, minValue: 0, maxValue: 24, automationRate: 'k-rate' },
      { name: 'sat', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'attack', defaultValue: 0.001, minValue: 0.0002, maxValue: 0.05, automationRate: 'k-rate' },
      { name: 'release', defaultValue: 0.12, minValue: 0.005, maxValue: 1, automationRate: 'k-rate' },
      { name: 'ahead', defaultValue: 0.002, minValue: 0, maxValue: 0.01, automationRate: 'k-rate' },
      { name: 'compThresh', defaultValue: 0, minValue: -60, maxValue: 0, automationRate: 'k-rate' },
      { name: 'compRatio', defaultValue: 1, minValue: 1, maxValue: 20, automationRate: 'k-rate' },
      { name: 'compKnee', defaultValue: 0, minValue: 0, maxValue: 12, automationRate: 'k-rate' },
      { name: 'compAttack', defaultValue: 0.01, minValue: 0.0005, maxValue: 0.2, automationRate: 'k-rate' },
      { name: 'compRelease', defaultValue: 0.18, minValue: 0.005, maxValue: 1, automationRate: 'k-rate' },
      { name: 'duck', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'compEnabled', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
    ];
  }

  private readonly lookL: Float32Array;
  private readonly lookR: Float32Array;
  private readonly lookLen: number;
  private lookIdx = 0;
  private limEnv = 0;
  private compEnv = 0;
  private grMax = 0;
  private meterCounter = 0;
  /** Only post GR telemetry while a Limiter editor is open (avoids audio-thread GC). */
  private metersEnabled = false;
  private readonly meterMessage = { type: 'meters', gr: 0, lim: 0, comp: 0 };
  private silentFrames = 0;
  private disposed = false;

  constructor() {
    super();
    const len = Math.max(64, Math.ceil(sampleRate * 0.012));
    this.lookLen = len;
    this.lookL = new Float32Array(len);
    this.lookR = new Float32Array(len);
    this.silentFrames = Math.ceil(sampleRate * 0.25) + 1;
    this.port.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; enabled?: boolean } | null;
      if (data?.type === 'dispose') {
        this.disposed = true;
        this.port.onmessage = null;
      } else if (data?.type === 'metersEnabled') {
        this.metersEnabled = data.enabled === true;
        if (!this.metersEnabled) this.meterCounter = 0;
      }
    };
  }

  override process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean {
    if (this.disposed) return false;
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0]!;
    const hasRight = output.length > 1;
    const outR = output[1] ?? outL;
    const input = inputs[0];
    const inL = input?.[0];
    const inR = input?.[1] ?? inL;
    const frames = outL.length;
    if (!inL) {
      outL.fill(0);
      if (hasRight) outR.fill(0);
      return true;
    }
    // Optional audio-rate sidechain key input (connected by EngineGraph when
    // a Sidechain Source track is selected - DAW Limiter "SIDECHAIN" behavior).
    const scInput = inputs[1];
    const scL = scInput?.[0];
    const scR = scInput?.[1] ?? scL;
    const hasSidechain = Boolean(scL);

    const P = parameters;
    const ceilingDb = Math.max(-24, Math.min(0, fxParam(P, 'ceiling', -0.3)));
    const ceiling = Math.pow(10, ceilingDb / 20);
    const inGain = Math.pow(10, Math.max(0, Math.min(24, fxParam(P, 'gain', 0))) / 20);
    const sat = Math.max(0, Math.min(1, fxParam(P, 'sat', 0)));
    const attack = Math.max(0.0002, Math.min(0.05, fxParam(P, 'attack', 0.001)));
    const release = Math.max(0.005, Math.min(1, fxParam(P, 'release', 0.12)));
    const aheadSamples = Math.min(this.lookLen - 1, Math.max(0, Math.round(fxParam(P, 'ahead', 0.002) * sampleRate)));
    const compEnabled = fxParam(P, 'compEnabled', 0) > 0.5;
    const compThresh = Math.max(-60, Math.min(0, fxParam(P, 'compThresh', 0)));
    const compRatio = Math.max(1, Math.min(20, fxParam(P, 'compRatio', 1)));
    const compKnee = Math.max(0, Math.min(12, fxParam(P, 'compKnee', 0)));
    const compAttack = Math.max(0.0005, Math.min(0.2, fxParam(P, 'compAttack', 0.01)));
    const compRelease = Math.max(0.005, Math.min(1, fxParam(P, 'compRelease', 0.18)));
    const duck = Math.max(0, Math.min(1, fxParam(P, 'duck', 1)));

    let blockPeak = 0;
    for (let i = 0; i < frames; i += 1) {
      const aL = Math.abs(inL[i] ?? 0);
      const aR = inR ? Math.abs(inR[i] ?? 0) : aL;
      if (aL > blockPeak) blockPeak = aL;
      if (aR > blockPeak) blockPeak = aR;
      if (scL) {
        const sL = Math.abs(scL[i] ?? 0);
        const sR = Math.abs(scR ? (scR[i] ?? 0) : sL);
        if (sL > blockPeak) blockPeak = sL;
        if (sR > blockPeak) blockPeak = sR;
      }
    }
    if (blockPeak < 1e-7 && this.limEnv < 1e-4 && this.compEnv < 1e-4) {
      this.silentFrames += frames;
      if (this.silentFrames > sampleRate * 0.25) {
        outL.fill(0);
        if (hasRight) outR.fill(0);
        return true;
      }
    } else {
      this.silentFrames = 0;
    }

    const attCoef = Math.exp(-1 / (attack * sampleRate));
    const relCoef = Math.exp(-1 / (release * sampleRate));
    const compAttCoef = Math.exp(-1 / (compAttack * sampleRate));
    const compRelCoef = Math.exp(-1 / (compRelease * sampleRate));
    const satDrive = 1 + sat * 4;

    const ln10Over20 = Math.LN10 / 20;
    const invCeiling = 1 / ceiling;
    const compActive = compEnabled && compRatio > 1.001;
    const compKneeHalf = compKnee * 0.5;
    const compSlope = compActive ? 1 - 1 / compRatio : 0;
    const compThreshLin = compActive ? Math.exp((compThresh - compKneeHalf) * ln10Over20) : 0;

    for (let i = 0; i < frames; i += 1) {
      const dryL = (inL[i] ?? 0) * inGain;
      const dryR = (inR ? (inR[i] ?? 0) : (inL[i] ?? 0)) * inGain;

      // Compressor section (optional, before limiter).
      let xL = dryL;
      let xR = dryR;
      if (compActive) {
        // Audio-rate sidechain key: compressor detector listens to input 1.
        const peak = hasSidechain
          ? Math.max(Math.abs(scL![i] ?? 0), Math.abs(scR ? (scR[i] ?? 0) : (scL![i] ?? 0)))
          : Math.max(Math.abs(xL), Math.abs(xR));
        let targetGr = 0;
        if (peak > compThreshLin) {
          const peakDb = 20 * Math.log10(peak + 1e-10);
          const over = peakDb - compThresh;
          if (over > 0) {
            if (compKnee > 0 && over < compKneeHalf) {
              const t = over + compKneeHalf;
              targetGr = (compSlope * t * t) / (2 * compKnee);
            } else {
              targetGr = compSlope * over;
            }
          }
        }
        const coef = targetGr > this.compEnv ? compAttCoef : compRelCoef;
        this.compEnv = coef * this.compEnv + (1 - coef) * targetGr;
        if (this.compEnv > 1e-6) {
          const compGain = Math.exp(-this.compEnv * ln10Over20);
          xL *= compGain;
          xR *= compGain;
        }
      }

      // Lookahead ring buffer (delayed signal) and peak detector.
      const writeL = xL;
      const writeR = xR;
      const readIdx = this.lookIdx - aheadSamples;
      const wrapped = readIdx < 0 ? readIdx + this.lookLen : readIdx;
      let delayedL = this.lookL[wrapped]!;
      let delayedR = this.lookR[wrapped]!;
      this.lookL[this.lookIdx] = writeL;
      this.lookR[this.lookIdx] = writeR;
      this.lookIdx += 1;
      if (this.lookIdx >= this.lookLen) this.lookIdx = 0;

      // When ahead = 0 read current sample instead of 1-frame-old.
      if (aheadSamples === 0) {
        delayedL = writeL;
        delayedR = writeR;
      }

      // Optional saturation before limiter (fast rational tanh).
      if (sat > 1e-3) {
        const a = delayedL * satDrive;
        const a2 = a * a;
        const ta = (a * (27 + a2)) / (27 + 9 * a2);
        delayedL = (ta < -1 ? -1 : ta > 1 ? 1 : ta) / satDrive;
        const b = delayedR * satDrive;
        const b2 = b * b;
        const tb = (b * (27 + b2)) / (27 + 9 * b2);
        delayedR = (tb < -1 ? -1 : tb > 1 ? 1 : tb) / satDrive;
      }

      // Linked peak limiter gain computer with attack/release.
      const peak = Math.max(Math.abs(delayedL), Math.abs(delayedR));
      const overDb = peak > ceiling ? 20 * Math.log10(peak * invCeiling) : 0;
      const coef = overDb > this.limEnv ? attCoef : relCoef;
      this.limEnv = coef * this.limEnv + (1 - coef) * overDb;
      const limGain = this.limEnv > 1e-6 ? Math.exp(-this.limEnv * ln10Over20) * duck : duck;
      const yL = delayedL * limGain;
      const yR = delayedR * limGain;
      // Hard ceiling safety clamp.
      outL[i] = Math.max(-ceiling, Math.min(ceiling, yL));
      if (hasRight) outR[i] = Math.max(-ceiling, Math.min(ceiling, yR));
      const gr = this.limEnv + this.compEnv;
      if (gr > this.grMax) this.grMax = gr;
    }

    if (this.metersEnabled) {
      this.meterCounter += frames;
      if (this.meterCounter >= 4096) {
        this.meterCounter = 0;
        const msg = this.meterMessage;
        msg.gr = this.grMax;
        msg.lim = this.limEnv;
        msg.comp = this.compEnv;
        this.port.postMessage(msg);
        this.grMax = 0;
      }
    }
    return true;
  }
}

registerProcessor('dawpup-limiter', LimiterProcessor);
