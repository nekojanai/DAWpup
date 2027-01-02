import type { Fx, MixerTrack, Project } from '../core/types';
import type { Channel } from '../core/types';
import { createFxUnit, type FxUnit, type FxParamTarget } from './fx';
import { sendCreatesCycle, clampDetectorHpf, stereoMatrixGains } from '../core/routing';
import { rmsLevel, sidechainDuckGain } from './sidechain';
import { binaryFingerprint, base64ToArrayBuffer } from '../core/base64';
import type { SynthParamsMessage } from './worklets/protocol';
import { MIXER_TRACK_COUNT } from '../core/constants';
import { SamplerVoicePool } from './trigger';

/** Only user-approved WASM modules are loaded (project files can carry any wasm). */
function wasmKey(fx: Fx): string {
  return fx.wasm && fx.wasmTrusted ? binaryFingerprint(fx.wasm) : '';
}

export interface ChannelStrip {
  id: number;
  input: GainNode;
  panner: StereoPannerNode;
  samplerFilter: BiquadFilterNode | null;
  samplerFilterActive: boolean;
  synth: AudioWorkletNode | null;
  synthFingerprint: string;
  /** Engine type currently instantiated on this strip. */
  kind: Channel['kind'];
  volume: number;
  pan: number;
  routedTo: number; // mixer track index or -1 for master
  target: AudioNode;
}

interface PooledFx {
  unit: FxUnit;
  gain: GainNode;
  key: string;
}

interface StereoMatrix {
  splitter: ChannelSplitterNode;
  merger: ChannelMergerNode;
  ll: GainNode;
  rl: GainNode;
  lr: GainNode;
  rr: GainNode;
}

export interface TrackStrip {
  index: number;
  input: GainNode;
  preFaderTap: GainNode;
  units: (FxUnit | null)[];
  /** Output gain per insert (aligned with units). */
  gains: (GainNode | null)[];
  /** Live FX instances keyed by fx.id so toggling/reordering one insert reuses the rest. */
  unitPool: Map<number, PooledFx>;
  signature: string;
  volume: GainNode;
  panner: StereoPannerNode;
  stereo: StereoMatrix | null;
  stereoActive: boolean;
  analyser: AnalyserNode;
  routedToMaster: boolean;
  active: boolean;
}

function fingerprint(params: Record<string, number | string>): string {
  let out = '';
  for (const key of Object.keys(params)) out += `${key}:${params[key]};`;
  return out;
}

function synthMessage(channel: Channel): SynthParamsMessage {
  return {
    model: channel.synth.model,
    wave: channel.synth.wave,
    fmRatio: channel.synth.fmRatio,
    fmDepth: channel.synth.fmDepth,
    detuneCents: channel.synth.detune,
    cutoff: channel.synth.cutoff,
    resonance: channel.synth.resonance,
    envAmount: channel.synth.envAmount,
    attack: channel.synth.attack,
    hold: channel.synth.hold,
    decay: channel.synth.decay,
    sustain: channel.synth.sustain,
    release: channel.synth.release,
    gain: channel.synth.gain,
    wtTable: channel.synth.wtTable,
    wtPos: channel.synth.wtPos,
    wtSweep: channel.synth.wtSweep,
    wtSweepRate: channel.synth.wtSweepRate,
    wtWarpMode: channel.synth.wtWarpMode,
    wtWarp: channel.synth.wtWarp,
    wtSub: channel.synth.wtSub,
    wtNoise: channel.synth.wtNoise,
    wtUnison: channel.synth.wtUnison,
  };
}

function synthFingerprint(channel: Channel): string {
  return fingerprint({
    model: channel.synth.model,
    wave: channel.synth.wave,
    fmRatio: channel.synth.fmRatio,
    fmDepth: channel.synth.fmDepth,
    octave: channel.synth.octave,
    detune: channel.synth.detune,
    cutoff: channel.synth.cutoff,
    resonance: channel.synth.resonance,
    envAmount: channel.synth.envAmount,
    attack: channel.synth.attack,
    hold: channel.synth.hold,
    decay: channel.synth.decay,
    sustain: channel.synth.sustain,
    release: channel.synth.release,
    gain: channel.synth.gain,
    wtTable: channel.synth.wtTable,
    wtPos: channel.synth.wtPos,
    wtSweep: channel.synth.wtSweep ? 1 : 0,
    wtSweepRate: channel.synth.wtSweepRate,
    wtWarpMode: channel.synth.wtWarpMode,
    wtWarp: channel.synth.wtWarp,
    wtSub: channel.synth.wtSub,
    wtNoise: channel.synth.wtNoise,
    wtUnison: channel.synth.wtUnison,
    rootKey: channel.rootKey,
  });
}

/**
 * Builds and maintains the whole Web Audio graph:
 *
 *   synth worklet / sample sources to channel gain to channel pan
 *       to mixer track input to insert FX* to track gain to track pan to analyser to master
 *   master to limiter to master gain to analyser to destination
 *
 * The graph is reconciled against the project, never rebuilt wholesale: channel
 * strips and mixer strips persist, FX chains rebuild only when their structure
 * changes, and parameter changes are applied through AudioParams.
 */
export class EngineGraph {
  readonly masterIn: GainNode;
  readonly masterGain: GainNode;
  readonly masterAnalyser: AnalyserNode;
  readonly masterAnalyserL: AnalyserNode;
  readonly masterAnalyserR: AnalyserNode;
  readonly limiter: DynamicsCompressorNode;
  readonly masterOut: GainNode;

  readonly channelStrips = new Map<number, ChannelStrip>();
  readonly trackStrips: TrackStrip[] = [];
  readonly samplerVoices = new SamplerVoicePool();
  private readonly sendNodes = new Map<string, { gain: GainNode; preFader: boolean }>();
  private readonly sidechainLinks = new Map<
    string,
    { analyser: AnalyserNode; amount: number; from: number; to: number; hpf: BiquadFilterNode }
  >();
  /** Latest duck gain per destination track (1 = not ducking). */
  private readonly duckLevels = new Map<number, number>();
  private readonly sidechainBuffers = new Map<AnalyserNode, Float32Array<ArrayBuffer>>();
  private readonly fxOverrides = new Map<string, number>();
  private readonly fxGainOverrides = new Map<string, number>();
  private readonly synthOverrides = new Map<string, number>();
  private readonly masterFxOverrides = new Map<string, number>();
  private readonly masterFxGainOverrides = new Map<number, number>();
  private masterFxUnits: (FxUnit | null)[] = [];
  private masterFxGains: (GainNode | null)[] = [];
  private readonly masterFxPool = new Map<number, PooledFx>();
  private masterFxSignature = '';
  private readonly paramCache = new WeakMap<AudioParam, number>();
  private readonly sidechainPerTarget = new Map<number, number>();
  private readonly sidechainPerSource = new Map<string, number>();
  private readonly stereoSepOverrides = new Map<number, number>();
  /** Audio-rate sidechain key connections: `${trackIndex}:${fxId}` to source/dest nodes. */
  private readonly scWiring = new Map<string, { src: AudioNode; dest: AudioNode }>();
  private hadSidechains = false;
  private projectRef: Project | null = null;
  /** Current project tempo, handed to tempo-synced inserts (Gross Beat). */
  private tempo = 120;

  private disposed = false;

  private setTarget(param: AudioParam, value: number, tau: number): void {
    const prev = this.paramCache.get(param);
    if (prev !== undefined && Math.abs(prev - value) <= 1e-6) return;
    this.paramCache.set(param, value);
    param.setTargetAtTime(value, this.ctx.currentTime, tau);
  }

  constructor(
    private readonly ctx: BaseAudioContext,
    destination: AudioNode,
  ) {
    this.masterIn = ctx.createGain();
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -2;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.12;
    this.masterGain = ctx.createGain();
    this.masterAnalyser = ctx.createAnalyser();
    this.masterAnalyser.fftSize = 1024;
    this.masterAnalyser.smoothingTimeConstant = 0.2;
    this.masterAnalyserL = ctx.createAnalyser();
    this.masterAnalyserL.fftSize = 1024;
    this.masterAnalyserL.smoothingTimeConstant = 0.2;
    this.masterAnalyserR = ctx.createAnalyser();
    this.masterAnalyserR.fftSize = 1024;
    this.masterAnalyserR.smoothingTimeConstant = 0.2;
    this.masterOut = ctx.createGain();

    this.masterIn.connect(this.limiter).connect(this.masterGain).connect(this.masterAnalyser).connect(this.masterOut);
    this.masterOut.connect(destination);
    const masterSplitter = ctx.createChannelSplitter(2);
    this.masterGain.connect(masterSplitter);
    masterSplitter.connect(this.masterAnalyserL, 0);
    masterSplitter.connect(this.masterAnalyserR, 1);

    for (let i = 0; i < MIXER_TRACK_COUNT; i += 1) this.trackStrips.push(this.createTrackStrip(i));
  }

  private createTrackStrip(index: number): TrackStrip {
    const input = this.ctx.createGain();
    const preFaderTap = this.ctx.createGain();
    const volume = this.ctx.createGain();
    const panner = this.ctx.createStereoPanner();
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.2;
    input.connect(preFaderTap).connect(volume).connect(panner).connect(analyser);
    return {
      index,
      input,
      preFaderTap,
      units: [],
      gains: [],
      unitPool: new Map(),
      signature: '',
      volume,
      panner,
      stereo: null,
      stereoActive: false,
      analyser,
      routedToMaster: false,
      active: false,
    };
  }

  private createStereoMatrix(): StereoMatrix {
    const splitter = this.ctx.createChannelSplitter(2);
    const merger = this.ctx.createChannelMerger(2);
    const ll = this.ctx.createGain();
    const rl = this.ctx.createGain();
    const lr = this.ctx.createGain();
    const rr = this.ctx.createGain();
    splitter.connect(ll, 0);
    splitter.connect(lr, 0);
    splitter.connect(rl, 1);
    splitter.connect(rr, 1);
    ll.connect(merger, 0, 0);
    rl.connect(merger, 0, 0);
    lr.connect(merger, 0, 1);
    rr.connect(merger, 0, 1);
    return { splitter, merger, ll, rl, lr, rr };
  }

  private syncTrackStereo(strip: TrackStrip, track: MixerTrack): void {
    const sep = Math.max(-1, Math.min(1, this.stereoSepOverrides.get(strip.index) ?? track.stereoSep ?? 0));
    const pol = track.reversePolarity === true;
    const swap = track.swapStereo === true;
    const wantsStereo = Math.abs(sep) > 1e-3 || pol || swap;
    if (wantsStereo !== strip.stereoActive) {
      try {
        strip.volume.disconnect(strip.panner);
      } catch {
        // may be connected to stereo matrix
      }
      if (strip.stereo) {
        try {
          strip.volume.disconnect(strip.stereo.splitter);
          strip.stereo.merger.disconnect(strip.panner);
        } catch {
          // ignore
        }
      }
      if (wantsStereo) {
        if (!strip.stereo) strip.stereo = this.createStereoMatrix();
        strip.volume.connect(strip.stereo.splitter);
        strip.stereo.merger.connect(strip.panner);
      } else {
        strip.volume.connect(strip.panner);
      }
      strip.stereoActive = wantsStereo;
    }
    if (wantsStereo && strip.stereo) {
      const m = stereoMatrixGains(sep, pol, swap);
      this.setTarget(strip.stereo.ll.gain, m.ll, 0.01);
      this.setTarget(strip.stereo.rl.gain, m.rl, 0.01);
      this.setTarget(strip.stereo.lr.gain, m.lr, 0.01);
      this.setTarget(strip.stereo.rr.gain, m.rr, 0.01);
    }
  }

  private createChannelStrip(channel: Channel): ChannelStrip {
    const input = this.ctx.createGain();
    const panner = this.ctx.createStereoPanner();
    input.connect(panner);
    let synth: AudioWorkletNode | null = null;
    if (channel.kind === 'synth') {
      synth = new AudioWorkletNode(this.ctx, 'dawpup-synth', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      synth.connect(input);
    }
    const strip: ChannelStrip = {
      id: channel.id,
      input,
      panner,
      samplerFilter: null,
      samplerFilterActive: false,
      synth,
      synthFingerprint: synthFingerprint(channel),
      kind: channel.kind,
      volume: channel.volume,
      pan: channel.pan,
      routedTo: -2,
      target: this.masterIn,
    };
    if (synth) synth.port.postMessage({ type: 'params', params: this.synthMessageFor(channel) });
    this.channelStrips.set(channel.id, strip);
    return strip;
  }

  private channelDestination(index: number): AudioNode {
    if (index < 0) return this.masterIn;
    return this.trackStrips[index]?.input ?? this.masterIn;
  }

  /**
   * Reconcile the graph with the project. `automated` lists parameter keys owned
   * by automation clips during playback: those are left untouched here so the
   * scheduler's ramps are not overwritten by state syncs.
   */
  sync(project: Project, automated?: ReadonlySet<string>): void {
    if (this.disposed) return;
    this.projectRef = project;
    this.tempo = project.bpm;
    const now = this.ctx.currentTime;

    // --- channels ---------------------------------------------------------
    const liveChannels = new Set<number>();
    for (const channel of project.channels) {
      liveChannels.add(channel.id);
      let strip = this.channelStrips.get(channel.id);
      if (!strip) strip = this.createChannelStrip(channel);

      // A channel can be switched between synth and sampler in Channel Settings.
      // Rebuild the engine voice when the kind changes so the new plugin is
      // actually instantiated (previously a sampler to synth switch stayed silent).
      if (strip.kind !== channel.kind) {
        if (strip.synth) {
          strip.synth.port.postMessage({ type: 'allNotesOff', when: 0 });
          strip.synth.port.postMessage({ type: 'dispose' });
          strip.synth.disconnect();
          strip.synth = null;
        }
        if (channel.kind === 'synth') {
          const synth = new AudioWorkletNode(this.ctx, 'dawpup-synth', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
          });
          synth.connect(strip.input);
          strip.synth = synth;
          synth.port.postMessage({ type: 'params', params: this.synthMessageFor(channel) });
          strip.synthFingerprint = synthFingerprint(channel);
        }
        strip.kind = channel.kind;
      }

      const fingerprintNow = synthFingerprint(channel);
      if (strip.synth && fingerprintNow !== strip.synthFingerprint) {
        strip.synthFingerprint = fingerprintNow;
        strip.synth.port.postMessage({ type: 'params', params: this.synthMessageFor(channel) });
      }

      // Lazy per-channel Sampler Filter (DAW Mod X / Mod Y): zero overhead when open/default.
      const modX = channel.sampler.modX ?? 1;
      const modY = channel.sampler.modY ?? 0;
      const filterType = channel.sampler.filterType ?? 'lowpass';
      const filterEnvAmt = channel.sampler.filterEnvAmt ?? 0;
      const wantsFilter =
        channel.kind !== 'synth' && (modX < 0.999 || modY > 0.001 || filterType !== 'lowpass' || Math.abs(filterEnvAmt) > 1e-3);
      if (wantsFilter !== strip.samplerFilterActive) {
        strip.input.disconnect();
        if (wantsFilter) {
          if (!strip.samplerFilter) strip.samplerFilter = this.ctx.createBiquadFilter();
          strip.input.connect(strip.samplerFilter).connect(strip.panner);
        } else {
          strip.samplerFilter?.disconnect();
          strip.input.connect(strip.panner);
        }
        strip.samplerFilterActive = wantsFilter;
      }
      if (wantsFilter && strip.samplerFilter) {
        if (strip.samplerFilter.type !== filterType) strip.samplerFilter.type = filterType;
        const q = 0.7 + Math.max(0, Math.min(1, modY)) ** 2 * 18;
        this.setTarget(strip.samplerFilter.Q, q, 0.01);
        // When a filter envelope is active the note-on handler owns frequency ramps.
        if (Math.abs(filterEnvAmt) <= 1e-3) {
          const cutoffHz = 40 * Math.pow(20000 / 40, Math.max(0, Math.min(1, modX)));
          this.setTarget(strip.samplerFilter.frequency, cutoffHz, 0.01);
        }
      }

      const route = Math.max(-1, Math.min(MIXER_TRACK_COUNT - 1, channel.mixerTrack));
      if (route !== strip.routedTo) {
        strip.panner.disconnect();
        strip.target = this.channelDestination(route);
        strip.panner.connect(strip.target);
        strip.routedTo = route;
      }

      if (Math.abs(strip.volume - channel.volume) > 1e-4) {
        strip.volume = channel.volume;
      }
      if (!automated?.has(`channelPan:${channel.id}`) && Math.abs(strip.pan - channel.pan) > 1e-4) {
        strip.pan = channel.pan;
        strip.panner.pan.setTargetAtTime(channel.pan, now, 0.01);
      }
    }
    for (const [id, strip] of [...this.channelStrips]) {
      if (liveChannels.has(id)) continue;
      strip.synth?.port.postMessage({ type: 'allNotesOff', when: 0 });
      strip.synth?.port.postMessage({ type: 'dispose' });
      strip.synth?.disconnect();
      strip.samplerFilter?.disconnect();
      strip.input.disconnect();
      strip.panner.disconnect();
      this.channelStrips.delete(id);
    }

    // --- channel mute/solo ------------------------------------------------
    const anyChannelSolo = project.channels.some((c) => c.solo);
    for (const channel of project.channels) {
      const strip = this.channelStrips.get(channel.id);
      if (!strip) continue;
      if (automated?.has(`channelVolume:${channel.id}`)) continue;
      const audible = anyChannelSolo ? channel.solo && !channel.mute : !channel.mute;
      const target = audible ? channel.volume : 0;
      this.setTarget(strip.input.gain, target, 0.012);
    }

    // --- mixer tracks -----------------------------------------------------
    const tracks = project.mixerTracks;
    const anyTrackSolo = tracks.some((t) => t.solo);
    const activeTracks = new Set<number>();
    for (const c of project.channels) {
      if (c.mixerTrack >= 0) activeTracks.add(c.mixerTrack);
    }
    for (const ac of project.audioClips) {
      const dest = ac.route ?? ac.track;
      if (dest >= 0) activeTracks.add(dest);
    }
    for (let i = 0; i < tracks.length; i += 1) {
      for (const s of tracks[i]!.sends) {
        activeTracks.add(i);
        activeTracks.add(s.track);
      }
    }

    tracks.forEach((track, index) => {
      const strip = this.trackStrips[index];
      if (!strip) return;
      strip.active = activeTracks.has(index);
      const wantsMaster = strip.active && track.routeToMaster !== false;
      if (wantsMaster !== strip.routedToMaster) {
        try {
          strip.analyser.disconnect(this.masterIn);
        } catch {
          // not connected
        }
        if (wantsMaster) strip.analyser.connect(this.masterIn);
        strip.routedToMaster = wantsMaster;
      }
      this.syncTrackFx(strip, track);
      this.syncTrackStereo(strip, track);
      this.syncSends(project, index, strip);
      const audible = (anyTrackSolo ? track.solo && !track.mute : !track.mute) && !track.frozen;
      if (!automated?.has(`trackVolume:${index}`)) {
        this.setTarget(strip.volume.gain, audible ? track.volume : 0, 0.012);
      }
      if (!automated?.has(`trackPan:${index}`)) {
        this.setTarget(strip.panner.pan, track.pan, 0.01);
      }
    });

    if (!automated?.has('masterVolume')) {
      this.setTarget(this.masterGain.gain, project.masterVolume, 0.015);
    }
    this.syncMasterFx(project);
    void now;
  }

  private reconcileFxChain(
    fxList: Fx[],
    pool: Map<number, PooledFx>,
    inputNode: AudioNode,
    outputNode: AudioNode,
  ): { units: (FxUnit | null)[]; gains: (GainNode | null)[] } {
    const keepIds = new Set<number>();
    for (const fx of fxList) {
      if (fx.enabled) keepIds.add(fx.id);
    }
    // Dispose any unit that was removed, disabled, or changed type/wasm.
    for (const [id, entry] of [...pool]) {
      const fx = fxList.find((item) => item.id === id);
      const nextKey = fx && fx.enabled ? `${fx.type}:${wasmKey(fx)}` : '';
      if (!keepIds.has(id) || entry.key !== nextKey) {
        for (const [scKey, scEntry] of [...this.scWiring]) {
          if (scEntry.dest === entry.unit.sidechainInput) {
            try {
              scEntry.src.disconnect(scEntry.dest);
            } catch {
              // already disconnected
            }
            this.scWiring.delete(scKey);
          }
        }
        try {
          entry.unit.dispose();
        } catch {
          // already gone
        }
        try {
          entry.gain.disconnect();
        } catch {
          // already gone
        }
        pool.delete(id);
      } else {
        // Disconnect the gain's downstream edge so we can re-wire the chain cleanly
        // without destroying the FxUnit or its internal delay/reverb state.
        try {
          entry.gain.disconnect();
        } catch {
          // already disconnected
        }
      }
    }
    try {
      inputNode.disconnect();
    } catch {
      // no outputs yet
    }

    const units: (FxUnit | null)[] = [];
    const gains: (GainNode | null)[] = [];
    let node: AudioNode = inputNode;
    for (const fx of fxList) {
      if (!fx.enabled) {
        units.push(null);
        gains.push(null);
        continue;
      }
      const key = `${fx.type}:${wasmKey(fx)}`;
      let entry = pool.get(fx.id);
      if (!entry) {
        const unit = createFxUnit(this.ctx, fx);
        if (fx.type === 'custom' && fx.wasm && fx.wasmTrusted) {
          try {
            unit.loadWasm?.(base64ToArrayBuffer(fx.wasm));
          } catch {
            // corrupt module: use the JS fallback
          }
        }
        const gain = this.ctx.createGain();
        unit.output.connect(gain);
        entry = { unit, gain, key };
        pool.set(fx.id, entry);
      }
      units.push(entry.unit);
      gains.push(entry.gain);
      node.connect(entry.unit.input);
      node = entry.gain;
    }
    node.connect(outputNode);
    return { units, gains };
  }

  /** Master-bus insert chain: masterIn to inserts to fixed limiter. */
  private syncMasterFx(project: Project): void {
    const fxList = project.masterFx ?? [];
    const signature = fxList
      .map((fx) => `${fx.id}:${fx.type}:${fx.enabled ? 1 : 0}:${wasmKey(fx)}`)
      .join('|');
    if (signature !== this.masterFxSignature) {
      this.masterFxSignature = signature;
      const chain = this.reconcileFxChain(fxList, this.masterFxPool, this.masterIn, this.limiter);
      this.masterFxUnits = chain.units;
      this.masterFxGains = chain.gains;
    }
    for (let i = 0; i < this.masterFxUnits.length; i += 1) {
      const fx = fxList[i];
      const unit = this.masterFxUnits[i];
      const gainNode = this.masterFxGains[i];
      if (!fx || !unit || !gainNode) continue;
      unit.update(this.masterFxWithOverrides(fx));
      unit.setTempo?.(this.tempo);
      const gain = this.masterFxGainOverrides.get(fx.id) ?? fx.gain ?? 1;
      this.setTarget(gainNode.gain, Math.max(0, Math.min(1.5, gain)), 0.012);
    }
  }

  private masterFxWithOverrides(fx: Fx): Fx {
    const prefix = `${fx.id}:`;
    let params = fx.params;
    for (const [key, value] of this.masterFxOverrides) {
      if (!key.startsWith(prefix)) continue;
      if (params === fx.params) params = { ...fx.params };
      params[key.slice(prefix.length)] = value;
    }
    return params === fx.params ? fx : { ...fx, params };
  }

  /** Live master-insert parameter override owned by an automation clip. */
  setMasterFxParamOverride(fxId: number, paramKey: string, value: number): void {
    this.masterFxOverrides.set(`${fxId}:${paramKey}`, value);
    const index = this.projectRef?.masterFx.findIndex((fx) => fx.id === fxId) ?? -1;
    const fx = index >= 0 ? this.projectRef!.masterFx[index] : undefined;
    const unit = index >= 0 ? this.masterFxUnits[index] : undefined;
    if (fx && unit) unit.update(this.masterFxWithOverrides(fx));
  }

  /** Live master-insert gain override owned by an automation clip. */
  setMasterFxGainOverride(fxId: number, value: number): void {
    this.masterFxGainOverrides.set(fxId, value);
    const index = this.projectRef?.masterFx.findIndex((fx) => fx.id === fxId) ?? -1;
    if (index < 0) return;
    this.masterFxGains[index]?.gain.setTargetAtTime(Math.max(0, Math.min(1.5, value)), this.ctx.currentTime, 0.012);
  }

  /** Unit + gain targets used by the offline automation scheduler. */
  masterFxAutomation(fxId: number): { targets: Record<string, FxParamTarget[]>; gain: AudioParam | null } {
    const index = this.projectRef?.masterFx.findIndex((fx) => fx.id === fxId) ?? -1;
    const unit = index >= 0 ? this.masterFxUnits[index] : undefined;
    return {
      targets: unit?.automationTargets ?? {},
      gain: index >= 0 ? this.masterFxGains[index]?.gain ?? null : null,
    };
  }

  /** Post-fader sends: tap the panned track output into another track's input. */
  private syncSends(project: Project, index: number, strip: TrackStrip): void {
    const track = project.mixerTracks[index];
    if (!track) return;
    if (track.sends.length === 0) {
      // Fast-path: most tracks have no sends; skip Map allocation when none exist.
      const prefix = `${index}:`;
      let hasExisting = false;
      for (const key of this.sendNodes.keys()) {
        if (key.startsWith(prefix)) {
          hasExisting = true;
          break;
        }
      }
      if (!hasExisting) return;
    }
    const desired = new Map<string, { track: number; amount: number; sidechain: boolean; hpf: number; preFader: boolean }>();
    for (const send of track.sends) {
      if (send.track === index || !project.mixerTracks[send.track]) continue;
      const sidechain = send.sidechain === true;
      if (!sidechain && sendCreatesCycle(project.mixerTracks, index, send.track)) continue;
      desired.set(`${index}:${send.track}:${sidechain ? 'sc' : 'post'}`, {
        track: send.track,
        amount: Math.max(0, Math.min(1, send.amount)),
        sidechain,
        hpf: clampDetectorHpf(send.detectorHpf ?? 20),
        preFader: send.preFader === true,
      });
    }

    for (const [key, entry] of [...this.sendNodes]) {
      const [source] = key.split(':').map(Number);
      if (source !== index) continue;
      const want = desired.get(key);
      if (want && want.preFader === entry.preFader) continue;
      entry.gain.disconnect();
      this.sendNodes.delete(key);
      const link = this.sidechainLinks.get(key);
      if (link) {
        try {
          link.analyser.disconnect();
          link.hpf.disconnect();
        } catch {
          // already gone
        }
        this.sidechainBuffers.delete(link.analyser);
        this.sidechainLinks.delete(key);
      }
    }

    for (const [key, send] of desired) {
      let entry = this.sendNodes.get(key);
      if (!entry) {
        const tapNode: AudioNode = send.preFader ? strip.preFaderTap : strip.panner;
        const gainNode = this.ctx.createGain();
        if (!send.sidechain) {
          const target = this.trackStrips[send.track];
          if (!target) continue;
          tapNode.connect(gainNode);
          gainNode.connect(target.input);
        } else {
          const analyser = this.ctx.createAnalyser();
          analyser.fftSize = 256;
          analyser.smoothingTimeConstant = 0.35;
          const hpf = this.ctx.createBiquadFilter();
          hpf.type = 'highpass';
          hpf.frequency.value = clampDetectorHpf(send.hpf);
          hpf.Q.value = 0.7;
          tapNode.connect(gainNode);
          gainNode.connect(hpf).connect(analyser);
          this.sidechainLinks.set(key, { analyser, amount: send.amount, from: index, to: send.track, hpf });
          this.sidechainBuffers.set(analyser, new Float32Array(analyser.fftSize));
        }
        entry = { gain: gainNode, preFader: send.preFader };
        this.sendNodes.set(key, entry);
      }
      this.setTarget(entry.gain.gain, send.amount, 0.02);
      const link = this.sidechainLinks.get(key);
      if (link) {
        link.amount = send.amount;
        this.setTarget(link.hpf.frequency, send.hpf, 0.02);
      }
    }
  }

  /**
   * Frame-rate sidechain ducking: read each sidechain send's detector level and
   * pull the destination track's compressor gain down accordingly.
   */
  updateSidechains(): void {
    if (this.disposed) return;
    if (this.sidechainLinks.size === 0) {
      if (this.hadSidechains) {
        this.hadSidechains = false;
        this.duckLevels.clear();
      }
      return;
    }
    this.hadSidechains = true;
    for (let index = 0; index < this.trackStrips.length; index += 1) this.duckLevels.set(index, 1);
    const perTarget = this.sidechainPerTarget;
    perTarget.clear();
    const perSource = this.sidechainPerSource;
    perSource.clear();
    for (const link of this.sidechainLinks.values()) {
      let buffer = this.sidechainBuffers.get(link.analyser);
      if (!buffer) {
        buffer = new Float32Array(link.analyser.fftSize);
        this.sidechainBuffers.set(link.analyser, buffer);
      }
      link.analyser.getFloatTimeDomainData(buffer);
      const gain = sidechainDuckGain(rmsLevel(buffer), link.amount);
      perSource.set(`${link.to}:${link.from}`, gain);
      const current = perTarget.get(link.to);
      perTarget.set(link.to, current === undefined ? gain : Math.min(current, gain));
    }
    for (const [trackIndex, gain] of perTarget) {
      const strip = this.trackStrips[trackIndex];
      const track = this.projectRef?.mixerTracks[trackIndex];
      if (!strip || !track) continue;
      this.duckLevels.set(trackIndex, gain);
      for (let i = 0; i < strip.units.length; i += 1) {
        const unit = strip.units[i];
        const fx = track.fx[i];
        if (!unit || !fx || (unit.type !== 'compressor' && unit.type !== 'limiter' && unit.type !== 'grossbeat')) continue;
        const scSource = Math.round(fx.params.sidechainSource ?? 0);
        // Limiter units with an audio-rate sidechain key are driven inside the worklet.
        if (unit.sidechainInput && scSource > 0) continue;
        const applied = scSource > 0 ? (perSource.get(`${trackIndex}:${scSource - 1}`) ?? 1) : gain;
        // Gross Beat's SIDECHAIN mode expects a 0..1 level (loud = further along the envelope).
        unit.setDuck?.(unit.type === 'grossbeat' ? 1 - applied : applied);
      }
    }
  }

  /** Current duck gain applied by sidechain detectors on a track (1 = open). */
  duckLevel(trackIndex: number): number {
    return this.duckLevels.get(trackIndex) ?? 1;
  }

  /** Debug view of the sidechain detector feeding a track. */
  sidechainStatus(to: number): { links: number; level: number; duck: number } {
    let links = 0;
    let level = 0;
    for (const link of this.sidechainLinks.values()) {
      if (link.to !== to) continue;
      links += 1;
      let buffer = this.sidechainBuffers.get(link.analyser);
      if (!buffer) {
        buffer = new Float32Array(link.analyser.fftSize);
        this.sidechainBuffers.set(link.analyser, buffer);
      }
      link.analyser.getFloatTimeDomainData(buffer);
      level = Math.max(level, rmsLevel(buffer));
    }
    return { links, level, duck: this.duckLevel(to) };
  }

  private syncTrackFx(strip: TrackStrip, track: MixerTrack): void {
    const signature = track.fx
      .map((fx) => `${fx.id}:${fx.type}:${fx.enabled ? 1 : 0}:${wasmKey(fx)}`)
      .join('|');
    if (signature !== strip.signature) {
      strip.signature = signature;
      const chain = this.reconcileFxChain(track.fx, strip.unitPool, strip.input, strip.preFaderTap);
      strip.units = chain.units;
      strip.gains = chain.gains;
    }
    for (let i = 0; i < track.fx.length; i += 1) {
      const fx = track.fx[i]!;
      const unit = strip.units[i];
      const gainNode = strip.gains[i];
      if (!unit || !gainNode) continue;
      unit.update(this.fxWithOverrides(strip.index, fx));
      unit.setTempo?.(this.tempo);
      const gain = this.fxGainOverrides.get(`${strip.index}:${fx.id}`) ?? fx.gain ?? 1;
      this.setTarget(gainNode.gain, Math.max(0, Math.min(1.5, gain)), 0.012);
      this.wireSidechainInput(strip.index, fx, unit);
    }
  }

  /**
   * DAW Limiter "SIDECHAIN" audio-rate key routing: connect the selected source
   * track's sidechain send (or post-fader tap) directly into the unit's second
   * input, so compression reacts sample-accurately with zero main-thread polling.
   */
  private wireSidechainInput(trackIndex: number, fx: Fx, unit: FxUnit): void {
    const key = `${trackIndex}:${fx.id}`;
    const dest = unit.sidechainInput ?? null;
    const sourceTrack = Math.round(fx.params.sidechainSource ?? 0) - 1;
    let desiredSrc: AudioNode | null = null;
    if (dest && sourceTrack >= 0 && sourceTrack !== trackIndex && sourceTrack < this.trackStrips.length) {
      const link = this.sidechainLinks.get(`${sourceTrack}:${trackIndex}:sc`);
      desiredSrc = link ? link.hpf : (this.trackStrips[sourceTrack]?.panner ?? null);
    }
    const existing = this.scWiring.get(key);
    if (existing && (existing.src !== desiredSrc || existing.dest !== dest)) {
      try {
        existing.src.disconnect(existing.dest);
      } catch {
        // already disconnected
      }
      this.scWiring.delete(key);
    }
    if (desiredSrc && dest && !this.scWiring.has(key)) {
      try {
        desiredSrc.connect(dest, 0, 1);
        this.scWiring.set(key, { src: desiredSrc, dest });
      } catch {
        // connection rejected (e.g. mock context)
      }
    }
  }

  private fxWithOverrides(trackIndex: number, fx: Fx): Fx {
    const prefix = `${trackIndex}:${fx.id}:`;
    let params = fx.params;
    for (const [key, value] of this.fxOverrides) {
      if (!key.startsWith(prefix)) continue;
      if (params === fx.params) params = { ...fx.params };
      params[key.slice(prefix.length)] = value;
    }
    return params === fx.params ? fx : { ...fx, params };
  }

  /** Gain param of a send (used by send-amount automation). */
  sendAmountParam(source: number, destination: number, sidechain: boolean): AudioParam | null {
    const key = `${source}:${destination}:${sidechain ? 'sc' : 'post'}`;
    return this.sendNodes.get(key)?.gain.gain ?? null;
  }

  /** Drop overrides whose automation clip is no longer active. */
  pruneAutomationOverrides(activeKeys: ReadonlySet<string>): void {
    for (const key of [...this.fxOverrides.keys()]) {
      if (!activeKeys.has(`fx:${key}`)) this.fxOverrides.delete(key);
    }
    for (const key of [...this.fxGainOverrides.keys()]) {
      if (!activeKeys.has(`fxGain:${key}`)) this.fxGainOverrides.delete(key);
    }
    for (const key of [...this.synthOverrides.keys()]) {
      if (!activeKeys.has(`synth:${key}`)) this.synthOverrides.delete(key);
    }
    for (const key of [...this.masterFxOverrides.keys()]) {
      if (!activeKeys.has(`masterFx:${key}`)) this.masterFxOverrides.delete(key);
    }
    for (const key of [...this.masterFxGainOverrides.keys()]) {
      if (!activeKeys.has(`masterFxGain:${key}`)) this.masterFxGainOverrides.delete(key);
    }
    for (const index of [...this.stereoSepOverrides.keys()]) {
      if (!activeKeys.has(`trackStereoSep:${index}`)) this.stereoSepOverrides.delete(index);
    }
  }

  /** Live stereo-separation override owned by an automation clip. */
  setTrackStereoSepOverride(trackIndex: number, value: number): void {
    this.stereoSepOverrides.set(trackIndex, value);
    const strip = this.trackStrips[trackIndex];
    const track = this.projectRef?.mixerTracks[trackIndex];
    if (strip && track) this.syncTrackStereo(strip, track);
  }

  /** Clear every automation-owned value (stop/panic/seek). */
  clearAutomationOverrides(): void {
    this.fxOverrides.clear();
    this.fxGainOverrides.clear();
    this.synthOverrides.clear();
    this.masterFxOverrides.clear();
    this.masterFxGainOverrides.clear();
    this.stereoSepOverrides.clear();
  }

  /** Number of live automation-owned parameters (diagnostics). */
  get automationOverrideCount(): number {
    return (
      this.fxOverrides.size +
      this.fxGainOverrides.size +
      this.synthOverrides.size +
      this.masterFxOverrides.size +
      this.masterFxGainOverrides.size +
      this.stereoSepOverrides.size
    );
  }

  /** Load a WASM module into a master-bus custom insert. */
  loadMasterWasm(fxId: number, bytes: ArrayBuffer): boolean {
    const index = this.projectRef?.masterFx.findIndex((fx) => fx.id === fxId) ?? -1;
    const unit = index >= 0 ? this.masterFxUnits[index] : undefined;
    if (!unit?.loadWasm) return false;
    unit.loadWasm(bytes);
    return true;
  }

  /** Local override for a master insert parameter (not automation-owned yet). */
  setMasterFxOverride(fxId: number, paramKey: string, value: number): void {
    const fx = this.projectRef?.masterFx.find((candidate) => candidate.id === fxId);
    const index = this.projectRef?.masterFx.findIndex((candidate) => candidate.id === fxId) ?? -1;
    if (!fx || index < 0) return;
    const unit = this.masterFxUnits[index];
    if (!unit) return;
    unit.update({ ...fx, params: { ...fx.params, [paramKey]: value } });
  }

  /** Live FX parameter override owned by an automation clip. */
  setFxParamOverride(trackIndex: number, fxId: number, paramKey: string, value: number): void {
    this.fxOverrides.set(`${trackIndex}:${fxId}:${paramKey}`, value);
    const strip = this.trackStrips[trackIndex];
    const track = this.projectRef?.mixerTracks[trackIndex];
    const index = track?.fx.findIndex((fx) => fx.id === fxId) ?? -1;
    const fx = index >= 0 ? track!.fx[index] : undefined;
    if (!strip || !fx) return;
    strip.units[index]?.update(this.fxWithOverrides(trackIndex, fx));
  }

  /** Find the live FX unit for a track insert (or a master insert when trackIndex < 0). */
  fxUnitAt(trackIndex: number, fxId: number): FxUnit | null {
    if (trackIndex < 0) {
      const index = this.projectRef?.masterFx.findIndex((fx) => fx.id === fxId) ?? -1;
      return index >= 0 ? (this.masterFxUnits[index] ?? null) : null;
    }
    const strip = this.trackStrips[trackIndex];
    const track = this.projectRef?.mixerTracks[trackIndex];
    const index = track?.fx.findIndex((fx) => fx.id === fxId) ?? -1;
    return index >= 0 ? (strip?.units[index] ?? null) : null;
  }

  /** Latest per-band meter values (dB) from an insert that exposes meters (OTT). */
  fxUnitMeters(trackIndex: number, fxId: number): { db: number[]; level: number[]; out: number[] } | null {
    return this.fxUnitAt(trackIndex, fxId)?.meterData?.() ?? null;
  }

  /** Latest gain-reduction telemetry (dB) from a Limiter/Compressor worklet. */
  fxUnitGr(trackIndex: number, fxId: number): { gr: number; lim: number; comp: number } | null {
    return this.fxUnitAt(trackIndex, fxId)?.grData?.() ?? null;
  }

  /** Live insert-gain override owned by an automation clip. */
  setFxGainOverride(trackIndex: number, fxId: number, value: number): void {
    this.fxGainOverrides.set(`${trackIndex}:${fxId}`, value);
    const strip = this.trackStrips[trackIndex];
    const track = this.projectRef?.mixerTracks[trackIndex];
    const index = track?.fx.findIndex((fx) => fx.id === fxId) ?? -1;
    if (!strip || index < 0) return;
    const now = this.ctx.currentTime;
    strip.gains[index]?.gain.setTargetAtTime(Math.max(0, Math.min(1.5, value)), now, 0.012);
  }

  /** Live synth parameter override owned by an automation clip. */
  setSynthParamOverride(channelId: number, paramKey: string, value: number): void {
    this.synthOverrides.set(`${channelId}:${paramKey}`, value);
    const strip = this.channelStrips.get(channelId);
    const channel = this.projectRef?.channels.find((candidate) => candidate.id === channelId);
    if (!strip?.synth || !channel) return;
    strip.synth.port.postMessage({ type: 'params', params: this.synthMessageFor(channel) });
  }

  private synthMessageFor(channel: Channel): SynthParamsMessage {
    const message = synthMessage(channel);
    const prefix = `${channel.id}:`;
    let changed = false;
    for (const [key, value] of this.synthOverrides) {
      if (!key.startsWith(prefix)) continue;
      const field = key.slice(prefix.length) as keyof SynthParamsMessage;
      if (field in message) {
        (message as unknown as Record<string, number>)[field as string] = value;
        changed = true;
      }
    }
    void changed;
    return message;
  }

  get channelCount(): number {
    return this.channelStrips.size;
  }

  /** Number of live (enabled) insert FX units currently instantiated. */
  get activeFxCount(): number {
    let count = 0;
    for (const strip of this.trackStrips) {
      for (const unit of strip.units) if (unit) count += 1;
    }
    for (const unit of this.masterFxUnits) if (unit) count += 1;
    return count;
  }

  dispose(): void {
    this.disposed = true;
    this.samplerVoices.clear();
    for (const entry of this.scWiring.values()) {
      try {
        entry.src.disconnect(entry.dest);
      } catch {
        // already disconnected
      }
    }
    this.scWiring.clear();
    for (const strip of this.trackStrips) {
      for (const entry of strip.unitPool.values()) {
        try {
          entry.unit.dispose();
          entry.gain.disconnect();
        } catch {
          // ignore
        }
      }
      strip.unitPool.clear();
    }
    for (const entry of this.masterFxPool.values()) {
      try {
        entry.unit.dispose();
        entry.gain.disconnect();
      } catch {
        // ignore
      }
    }
    this.masterFxPool.clear();
    for (const link of this.sidechainLinks.values()) {
      try {
        link.analyser.disconnect();
      } catch {
        // ignore
      }
    }
    this.sidechainLinks.clear();
    this.sidechainBuffers.clear();
    for (const strip of this.channelStrips.values()) {
      strip.synth?.port.postMessage({ type: 'dispose' });
      strip.synth?.disconnect();
      strip.input.disconnect();
      strip.panner.disconnect();
    }
    for (const strip of this.trackStrips) {
      strip.input.disconnect();
      strip.volume.disconnect();
      strip.panner.disconnect();
      strip.analyser.disconnect();
    }
    this.masterIn.disconnect();
    this.masterGain.disconnect();
    this.masterAnalyser.disconnect();
    this.masterOut.disconnect();
  }
}
