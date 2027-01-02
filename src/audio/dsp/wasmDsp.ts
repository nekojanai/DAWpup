import { WASM_DSP_BASE64 } from './wasmDspBytes';

interface WasmDspExports {
  memory: WebAssembly.Memory;
  dsp_in_l(): number;
  dsp_in_r(): number;
  dsp_out_l(): number;
  dsp_out_r(): number;
  reverb2_create(sampleRate: number): number;
  delay3_create(sampleRate: number): number;
  ott_create(sampleRate: number): number;
  ott_process(
    statePtr: number,
    frames: number,
    depth: number,
    timeScale: number,
    upward: number,
    downward: number,
    inGainLin: number,
    outGainLin: number,
    lowGainLin: number,
    midGainLin: number,
    highGainLin: number,
    lowThresh: number,
    midThresh: number,
    highThresh: number,
  ): number;
  ott_band_metric(statePtr: number, band: number, which: number): number;
  synth_create(sampleRate: number): number;
  synth_wt_buffer(statePtr: number): number;
  synth_set_wt_frames(statePtr: number, frames: number): void;
  synth_active_count(statePtr: number): number;
  synth_set_active_count(statePtr: number, n: number): void;
  synth_voice_active(statePtr: number, idx: number): number;
  synth_voice_note(statePtr: number, idx: number): number;
  synth_voice_stage(statePtr: number, idx: number): number;
  synth_voice_env(statePtr: number, idx: number): number;
  synth_voice_start_frame(statePtr: number, idx: number): number;
  synth_voice_release_frame(statePtr: number, idx: number): number;
  synth_voice_set_release_frame(statePtr: number, idx: number, frame: number): void;
  synth_voice_start_release(statePtr: number, idx: number): void;
  synth_voice_reset(statePtr: number, idx: number): void;
  synth_voice_note_on(
    statePtr: number,
    idx: number,
    note: number,
    velocity: number,
    startFrame: number,
    pan: number,
    phaseSeed: number,
  ): void;
  synth_voice_update_oscillator(statePtr: number, idx: number, baseOverSr: number, detuneCents: number): void;
  synth_voice_render(
    statePtr: number,
    idx: number,
    frames: number,
    from: number,
    model: number,
    waveCode: number,
    fmRatio: number,
    fmDepth: number,
    cutoff: number,
    resonance: number,
    envAmount: number,
    attack: number,
    hold: number,
    decay: number,
    sustain: number,
    release: number,
    gain: number,
    wtWarpMode: number,
    wtWarp: number,
    wtUnison: number,
    wtSub: number,
    wtNoise: number,
    wtPos: number,
    wtSweep: number,
    wtSweepRate: number,
  ): number;
  delay3_process(
    statePtr: number,
    frames: number,
    model: number,
    keepPitch: number,
    targetL: number,
    targetR: number,
    slew: number,
    kpXfadeInc: number,
    useDiff: number,
    apGain: number,
    useFilter: number,
    fb0: number,
    fb1: number,
    fb2: number,
    fa1: number,
    fa2: number,
    satType: number,
    satThresh: number,
    symBias: number,
    invKnee: number,
    useDecim: number,
    srStep: number,
    bitSteps: number,
    useDecimOrBits: number,
    spread: number,
    spreadOn: number,
    toneMode: number,
    toneLpCoef: number,
    toneHpCoef: number,
    wetIn: number,
    wetOut: number,
    dryGain: number,
    feedback: number,
    monoLGain: number,
    monoRGain: number,
  ): number;
  reverb2_process(
    statePtr: number,
    frames: number,
    preSamples: number,
    hpCoef: number,
    lpCoef: number,
    sendScale: number,
    feedback: number,
    dampCoef: number,
    apFeedback: number,
    width: number,
    dryGain: number,
    earlyScale: number,
    wetScale: number,
    mode: number,
  ): number;
}

export interface WasmDspCore {
  readonly exports: WasmDspExports;
  inL(): Float32Array;
  inR(): Float32Array;
  outL(): Float32Array;
  outR(): Float32Array;
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  // AudioWorkletGlobalScope does not always have atob; decode directly.
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const len = b64.length;
  let pad = 0;
  if (len > 0 && b64[len - 1] === '=') pad += 1;
  if (len > 1 && b64[len - 2] === '=') pad += 1;
  const outLen = ((len * 3) >> 2) - pad;
  const out = new Uint8Array(new ArrayBuffer(outLen));
  let o = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = table.indexOf(b64[i]!);
    const c1 = table.indexOf(b64[i + 1]!);
    const c2 = i + 2 < len && b64[i + 2] !== '=' ? table.indexOf(b64[i + 2]!) : 0;
    const c3 = i + 3 < len && b64[i + 3] !== '=' ? table.indexOf(b64[i + 3]!) : 0;
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (o < outLen) out[o++] = (n >> 16) & 255;
    if (o < outLen) out[o++] = (n >> 8) & 255;
    if (o < outLen) out[o++] = n & 255;
  }
  return out;
}

let cachedCore: WasmDspCore | null | undefined;

export function getWasmDspForTestsDisabled(): void {
  cachedCore = null;
}

export function resetWasmDspCache(): void {
  cachedCore = undefined;
}

/**
 * Lazily and synchronously instantiate the shared WASM SIMD DSP core inside
 * the AudioWorklet thread. Returns null if WebAssembly is unavailable.
 */
export function getWasmDsp(): WasmDspCore | null {
  if (cachedCore !== undefined) return cachedCore;
  try {
    const bytes = decodeBase64(WASM_DSP_BASE64);
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {
      // The OTT kernel imports the host math library rather than reimplementing
      // libm, so its gain computer stays bit-comparable with the JS fallback.
      env: {
        exp: Math.exp,
        log10: Math.log10,
        sin: Math.sin,
        cos: Math.cos,
        tan: Math.tan,
        pow: Math.pow,
      },
    });
    const exp = inst.exports as unknown as WasmDspExports;
    const inLPtr = exp.dsp_in_l();
    const inRPtr = exp.dsp_in_r();
    const outLPtr = exp.dsp_out_l();
    const outRPtr = exp.dsp_out_r();

    let buf: ArrayBuffer = exp.memory.buffer;
    let vInL = new Float32Array(buf, inLPtr, 128);
    let vInR = new Float32Array(buf, inRPtr, 128);
    let vOutL = new Float32Array(buf, outLPtr, 128);
    let vOutR = new Float32Array(buf, outRPtr, 128);

    const refresh = (): void => {
      if (exp.memory.buffer !== buf) {
        buf = exp.memory.buffer;
        vInL = new Float32Array(buf, inLPtr, 128);
        vInR = new Float32Array(buf, inRPtr, 128);
        vOutL = new Float32Array(buf, outLPtr, 128);
        vOutR = new Float32Array(buf, outRPtr, 128);
      }
    };

    cachedCore = {
      exports: exp,
      inL: () => {
        refresh();
        return vInL;
      },
      inR: () => {
        refresh();
        return vInR;
      },
      outL: () => {
        refresh();
        return vOutL;
      },
      outR: () => {
        refresh();
        return vOutR;
      },
    };
  } catch {
    cachedCore = null;
  }
  return cachedCore;
}
