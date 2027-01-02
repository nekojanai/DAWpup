import synthWorkletUrl from './worklets/synth.worklet.ts?worker&url';
import fxWorkletUrl from './worklets/fx.worklet.ts?worker&url';
import recorderWorkletUrl from './worklets/recorder.worklet.ts?worker&url';
import { BEATS_PER_BAR, PPQ, TICKS_PER_BAR } from '../core/constants';
import { patternLengthTicks } from '../core/notes';
import type { AudioClip, Channel, Id, PlayMode, Project, SynthParams } from '../core/types';
import { ticksToSeconds } from '../core/util';
import { EngineGraph } from './graph';
import { SampleBank } from './samples';
import { collectMetronomeClicks, collectPatternEvents, collectSongEvents, loopEndTicks, songEndTicks, swingOffsetTicks } from './sequencer';
import {
  activeAutomation,
  automationTargetKey,
  denormalizeValue,
  samplerParamsAt,
  valueAt,
  type AutomationTarget,
} from '../core/automation';
import { triggerChannelNote } from './trigger';
import { normalizeAHDSR } from '../core/envelope';
import { buildFramePoints } from './dsp/paramlane';
import { SYNTH_AUTOMATION_PARAMS } from '../core/automation';
import type { SynthBatchEvent } from './worklets/protocol';
import { buildDuckCurve } from './sidechain';
import { audioFadeGain, overlapFade } from '../core/clips';
import { pitchShift, timeStretchTransientAware, type StretchBuffer } from './dsp/stretch';
import { renderSynthStems, renderSamplerStems } from './offline/offlinePool';
import { voiceParamsFromSynth, type SynthRenderJob, type SynthRenderLane, type SynthRenderNote } from './offline/synthRenderer';
import type { SamplerRenderJob, SamplerRenderNote, SamplerBufferData } from './offline/samplerRenderer';
import { applyPrecomputed, precomputeKey } from './dsp/precompute';

interface Segment {
  projStart: number;
  projEnd: number;
  absEnd: number;
}

const LOOKAHEAD_SECONDS = 0.25;
const TIMER_MS = 25;
const PREROLL_SECONDS = 0.06;

/**
 * Owns the AudioContext, the graph and the lookahead scheduler.
 *
 * Timing model: playback is anchored to an AudioContext timestamp, so the
 * position never drifts with setInterval jitter. Every 25 ms the scheduler
 * queues the next 150 ms of notes; synth note-ons carry an absolute context
 * time and are placed to the sample.
 */
export class AudioEngine {
  ctx: AudioContext | null = null;
  graph: EngineGraph | null = null;
  readonly bank = new SampleBank();

  private project: Project | null = null;
  private playing = false;
  private mode: PlayMode = 'pattern';
  private anchorTime = 0;
  private anchorTick = 0;
  private nextAbsTick = 0;
  private pausedTick = 0;
  private timer: number | null = null;
  private liveSources = new Map<string, { source: AudioBufferSourceNode; gain: GainNode; release: number }>();
  /** Processed audio clips, keyed by sample + stretch + pitch + reverse (LRU, byte-bounded). */
  private readonly clipCache = new Map<string, { buffer: AudioBuffer; bytes: number }>();
  private clipCacheBytes = 0;
  /** Sampler parameters currently owned by automation, keyed `channelId:param`. */
  private readonly samplerOverrides = new Map<string, number>();
  /** Automation target keys applied on the previous scheduler tick. */
  private automationActive = new Set<string>();
  private liveNotes = new Map<string, number[]>();
  private scheduledAudio = new Set<string>();
  private audioPass = 0;
  private audioSources = new Set<AudioBufferSourceNode>();
  /** Note windows per channel, used by the rack's activity LED. */
  private readonly activity = new Map<Id, { start: number; end: number }>();
  private activityEvents = 0;
  private initPromise: Promise<void> | null = null;
  private lastError = '';

  onEnded: (() => void) | null = null;

  get ready(): boolean {
    return this.ctx !== null && this.graph !== null;
  }

  get error(): string {
    return this.lastError;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get playMode(): PlayMode {
    return this.mode;
  }

  async init(project: Project): Promise<void> {
    if (this.ready && this.ctx) {
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      this.sync(project);
      return;
    }
    if (this.initPromise) {
      await this.initPromise;
      this.sync(project);
      return;
    }
    this.initPromise = (async () => {
      try {
        const ctx = new AudioContext({ latencyHint: 'playback' });
        this.ctx = ctx;
        await ctx.audioWorklet.addModule(synthWorkletUrl);
        await ctx.audioWorklet.addModule(fxWorkletUrl);
        await ctx.audioWorklet.addModule(recorderWorkletUrl);
        this.bank.init(ctx);
        // Use anything the startup preload already decoded; the rest loads in the
        // background and swaps in as it arrives, so first Play is never delayed.
        this.bank.applyPreloadedPack();
        void this.bank.loadPack(ctx);
        this.graph = new EngineGraph(ctx, ctx.destination);
        this.graph.sync(project);
        if (ctx.state === 'suspended') await ctx.resume();
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.ctx = null;
        this.graph = null;
        throw error;
      } finally {
        this.initPromise = null;
      }
    })();
    await this.initPromise;
  }

  sync(project: Project): void {
    this.project = project;
    if (this.graph) {
      // While playing, automated parameters belong to the ramps the scheduler
      // writes; state syncs must not fight them.
      // Only the parameters an automation clip is actually driving at the
      // playhead are owned by the scheduler; everything else (master volume,
      // track volumes, FX params) must follow live edits even during playback.
      this.graph.sync(project, this.playing ? this.automationActive : undefined);
    }
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 48000;
  }

  get masterAnalyser(): AnalyserNode | null {
    return this.graph?.masterAnalyser ?? null;
  }

  get masterAnalyserL(): AnalyserNode | null {
    return this.graph?.masterAnalyserL ?? null;
  }

  get masterAnalyserR(): AnalyserNode | null {
    return this.graph?.masterAnalyserR ?? null;
  }

  trackAnalyser(index: number): AnalyserNode | null {
    return this.graph?.trackStrips[index]?.analyser ?? null;
  }

  channelStrip(id: Id) {
    return this.graph?.channelStrips.get(id) ?? null;
  }

  async play(project: Project, mode: PlayMode, fromTick?: number): Promise<void> {
    await this.init(project);
    if (!this.ctx || !this.graph) return;
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    if (this.playing) this.stopScheduler();
    this.project = project;
    this.mode = mode;
    this.anchorTick = Math.max(0, fromTick ?? this.pausedTick);
    this.anchorTime = this.ctx.currentTime + PREROLL_SECONDS;
    this.nextAbsTick = this.anchorTick;
    this.scheduledAudio.clear();
    this.audioPass = 0;
    this.playing = true;
    this.resetAutomationOverrides();
    this.scheduleAhead();
    this.timer = globalThis.setInterval(() => {
      try {
        this.scheduleAhead();
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
      }
    }, TIMER_MS) as unknown as number;
  }

  /** Play a metronome count-in and resolve after the last click. */
  async countIn(project: Project, bars: number): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || bars <= 0) return;
    const beats = Math.max(1, Math.round(bars)) * BEATS_PER_BAR;
    const secondsPerBeat = 60 / Math.max(1, project.bpm);
    const start = ctx.currentTime + 0.06;
    for (let beat = 0; beat < beats; beat += 1) {
      this.playClick(start + beat * secondsPerBeat, beat % BEATS_PER_BAR === 0);
    }
    const waitMs = Math.max(0, (start + beats * secondsPerBeat - ctx.currentTime) * 1000);
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }

  pause(): void {
    if (!this.playing) return;
    this.pausedTick = this.positionTicks();
    this.stopScheduler();
    this.allNotesOff();
    this.resetAutomationOverrides();
  }

  /** Stop and rewind to the song start (other DAWs' Stop button / second Space). */
  stop(): void {
    this.pausedTick = 0;
    this.stopScheduler();
    this.allNotesOff();
    this.resetAutomationOverrides();
  }

  /** Hard panic: silence every voice and source immediately. */
  panic(): void {
    this.stopScheduler();
    this.allNotesOff(true);
    this.pausedTick = 0;
    this.resetAutomationOverrides();
  }

  seek(tick: number): void {
    const project = this.project;
    const target = Math.max(0, tick);
    if (this.playing && project && this.ctx) {
      this.anchorTick = target;
      this.anchorTime = this.ctx.currentTime + PREROLL_SECONDS;
      this.nextAbsTick = target;
      this.allNotesOff();
      this.scheduleAhead();
      return;
    }
    this.pausedTick = target;
  }

  private stopScheduler(): void {
    this.playing = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stopAudioSources();
  }

  private stopAudioSources(): void {
    for (const source of this.audioSources) {
      try {
        source.stop();
      } catch {
        // already stopped
      }
    }
    this.audioSources.clear();
  }

  private allNotesOff(panic = false): void {
    if (this.graph) {
      for (const strip of this.graph.channelStrips.values()) {
        strip.synth?.port.postMessage({ type: 'allNotesOff', when: 0 });
      }
    }
    for (const voice of this.liveSources.values()) {
      try {
        voice.source.stop();
      } catch {
        // already stopped
      }
    }
    this.liveSources.clear();
    this.liveNotes.clear();
    if (panic && this.ctx) {
      // Nothing else to flush: sources are stopped and worklets cleared above.
    }
  }

  private patternOf(project: Project) {
    return project.patterns.find((p) => p.id === project.selectedPatternId) ?? project.patterns[0]!;
  }

  private segment(absStart: number, horizon: number, project: Project): Segment | null {
    if (this.mode === 'pattern') {
      const pl = Math.max(TICKS_PER_BAR, patternLengthTicks(this.patternOf(project)));
      const projStart = ((absStart % pl) + pl) % pl;
      const absEnd = Math.min(horizon, absStart + (pl - projStart));
      return { projStart, projEnd: projStart + (absEnd - absStart), absEnd };
    }
    const { loop } = project;
    const loopEnd = loopEndTicks(project);
    if (loop.enabled && loopEnd > loop.start) {
      const loopLen = loopEnd - loop.start;
      if (absStart < loop.start) {
        const absEnd = Math.min(horizon, loop.start);
        return { projStart: absStart, projEnd: absStart + (absEnd - absStart), absEnd };
      }
      const rel = (absStart - loop.start) % loopLen;
      const absEnd = Math.min(horizon, absStart + (loopLen - rel));
      return { projStart: loop.start + rel, projEnd: loop.start + rel + (absEnd - absStart), absEnd };
    }
    const end = songEndTicks(project);
    if (absStart >= end) return null;
    const absEnd = Math.min(horizon, end);
    return { projStart: absStart, projEnd: absStart + (absEnd - absStart), absEnd };
  }

  private scheduleAhead(): void {
    const ctx = this.ctx;
    const project = this.project;
    if (!ctx || !project || !this.playing) return;
    const secPerTick = 60 / (project.bpm * PPQ);
    const horizon =
      this.anchorTick + (ctx.currentTime + LOOKAHEAD_SECONDS - this.anchorTime) / secPerTick;
    if (!Number.isFinite(horizon) || horizon <= this.nextAbsTick) return;

    const channelsById = new Map<Id, Channel>();
    for (const c of project.channels) channelsById.set(c.id, c);
    const synthBatches = new Map<Id, SynthBatchEvent[]>();

    let cursor = this.nextAbsTick;
    let guard = 0;
    let previousEnd: number | null = null;
    while (cursor < horizon && guard < 1000) {
      guard += 1;
      const segment = this.segment(cursor, horizon, project);
      if (!segment) {
        cursor = horizon;
        this.endPlayback(project);
        break;
      }
      if (segment.absEnd <= cursor) break;
      if (previousEnd !== null && segment.projStart < previousEnd - 0.5) this.audioPass += 1;
      previousEnd = segment.projEnd;
      const events =
        this.mode === 'pattern'
          ? collectPatternEvents(project, this.patternOf(project), segment.projStart, segment.projEnd)
          : collectSongEvents(project, segment.projStart, segment.projEnd);

      if (project.metronome) {
        for (const click of collectMetronomeClicks(segment.projStart, segment.projEnd, PPQ, BEATS_PER_BAR)) {
          const absTick = cursor + (click.tick - segment.projStart);
          const when = this.anchorTime + (absTick - this.anchorTick) * secPerTick;
          if (when >= ctx.currentTime - 0.01) this.playClick(when, click.accent);
        }
      }
      for (const event of events) {
        const channel = channelsById.get(event.channelId);
        if (!channel) continue;
        const effective = this.channelWithOverrides(channel);
        const absTick = cursor + (event.tick - segment.projStart);
        const swing = swingOffsetTicks(event.tick, project.swing);
        const when = this.anchorTime + (absTick - this.anchorTick) * secPerTick + swing * secPerTick;
        const lengthSeconds = Math.max(0.01, event.length * secPerTick);
        const strip = effective.kind === 'synth' ? this.graph?.channelStrips.get(channel.id) : null;
        if (strip?.synth) {
          // Batch synth note-on/note-off into one postMessage per channel per scheduler tick.
          const note = event.key + effective.synth.octave * 12;
          const t = Math.max(when, ctx.currentTime);
          let batch = synthBatches.get(channel.id);
          if (!batch) {
            batch = [];
            synthBatches.set(channel.id, batch);
          }
          batch.push({ on: true, note, velocity: event.velocity, when: t, pan: event.pan ?? 0 });
          batch.push({ on: false, note, when: t + Math.max(0.01, lengthSeconds) });
        } else {
          triggerChannelNote(
            { ctx, graph: this.graph!, bank: this.bank },
            effective,
            event.key,
            event.velocity,
            when,
            lengthSeconds,
            event.pan ?? 0,
          );
        }
        this.markActivity(channel.id, when, when + Math.max(0.08, lengthSeconds));
      }
      if (this.mode === 'song') {
        this.scheduleAudioSegment(project, segment.projStart, segment.projEnd, cursor, secPerTick);
      }
      cursor = segment.absEnd;
    }
    for (const [channelId, batch] of synthBatches) {
      this.graph?.channelStrips.get(channelId)?.synth?.port.postMessage({ type: 'notes', events: batch });
    }
    this.nextAbsTick = cursor;
    this.applyAutomation(project);
  }

  /** Audio clips are arrangement content, so they only play in song mode. */
  private scheduleAudioSegment(
    project: Project,
    projStart: number,
    projEnd: number,
    cursor: number,
    secPerTick: number,
  ): void {
    const ctx = this.ctx;
    const graph = this.graph;
    if (!ctx || !graph || project.audioClips.length === 0) return;
    for (const clip of project.audioClips) {
      const key = `${clip.id}:${this.audioPass}`;
      if (this.scheduledAudio.has(key)) continue;
      const overlapStart = Math.max(clip.start, projStart);
      const overlapEnd = Math.min(clip.start + clip.length, projEnd);
      if (overlapEnd <= overlapStart) continue;
      const startsHere = clip.start >= projStart && clip.start < projEnd;
      const continuesFromPlayhead = cursor === this.anchorTick && clip.start < projStart;
      const continuesAtLoop = this.audioPass > 0 && clip.start < projStart;
      if (!startsHere && !continuesFromPlayhead && !continuesAtLoop) continue;
      const abs = cursor + (overlapStart - projStart);
      const when = this.anchorTime + (abs - this.anchorTick) * secPerTick;
      if (when < ctx.currentTime - 0.03) continue;
      const offset = clip.offset + (overlapStart - clip.start) * secPerTick;
      const duration = (overlapEnd - overlapStart) * secPerTick;
      const clipElapsed = (overlapStart - clip.start) * secPerTick;
      const clipDuration = clip.length * secPerTick;
      this.playAudioClip(ctx, graph, clip, Math.max(ctx.currentTime, when), offset, duration, clipElapsed, clipDuration);
      this.scheduledAudio.add(key);
    }
  }

  /** Resolve an audio clip to its processed buffer (stretch/pitch/reverse cached). */
  private clipBuffer(ctx: BaseAudioContext, clip: AudioClip): AudioBuffer | null {
    const stretch = Math.min(4, Math.max(0.25, clip.stretch ?? 1));
    const pitch = Math.min(24, Math.max(-24, clip.pitch ?? 0));
    const reversed = Boolean(clip.reversed);
    if (Math.abs(stretch - 1) < 1e-3 && Math.abs(pitch) < 1e-3) {
      const plain = reversed ? this.bank.getReversed(ctx, clip.sampleId) : this.bank.get(clip.sampleId);
      return plain ?? null;
    }
    const key = `${clip.sampleId}|${stretch.toFixed(4)}|${pitch.toFixed(3)}|${reversed ? 1 : 0}`;
    const cached = this.clipCache.get(key);
    if (cached) {
      // Refresh LRU position.
      this.clipCache.delete(key);
      this.clipCache.set(key, cached);
      return cached.buffer;
    }
    const base = reversed ? this.bank.getReversed(ctx, clip.sampleId) : this.bank.get(clip.sampleId);
    if (!base) return null;
    const left = base.getChannelData(0);
    const right = base.numberOfChannels > 1 ? base.getChannelData(1) : left;
    let work: StretchBuffer = {
      channels: [left, right],
      sampleRate: base.sampleRate,
    };
    if (Math.abs(stretch - 1) > 1e-3) work = timeStretchTransientAware(work, stretch);
    if (Math.abs(pitch) > 1e-3) work = pitchShift(work, pitch);
    const frames = work.channels[0]!.length;
    const rendered = ctx.createBuffer(2, frames, work.sampleRate);
    rendered.copyToChannel(work.channels[0]! as Float32Array<ArrayBuffer>, 0);
    rendered.copyToChannel((work.channels[1] ?? work.channels[0]!) as Float32Array<ArrayBuffer>, 1);
    const bytes = frames * 2 * 4;
    this.clipCache.set(key, { buffer: rendered, bytes });
    this.clipCacheBytes += bytes;
    const maxBytes = 96 * 1024 * 1024;
    while (this.clipCache.size > 16 || (this.clipCacheBytes > maxBytes && this.clipCache.size > 1)) {
      const oldest = this.clipCache.entries().next().value;
      if (!oldest) break;
      this.clipCache.delete(oldest[0]);
      this.clipCacheBytes -= oldest[1].bytes;
    }
    return rendered;
  }

  /** Build a fade curve for a clip segment, or null when no fades are set. */
  private fadeCurve(clip: AudioClip, clipElapsed: number, clipDuration: number, duration: number): Float32Array<ArrayBuffer> | null {
    const project = this.project;
    const secPerTick = project ? 60 / (project.bpm * PPQ) : 1 / 192;
    const effective = overlapFade(clip, project?.audioClips ?? [], secPerTick);
    const fadeIn = effective.fadeIn;
    const fadeOut = effective.fadeOut;
    if (fadeIn <= 0 && fadeOut <= 0) return null;
    const points = Math.max(2, Math.min(256, Math.ceil(duration / 0.02)));
    const curve = new Float32Array(points);
    for (let i = 0; i < points; i += 1) {
      const elapsed = clipElapsed + (i / (points - 1)) * duration;
      curve[i] = clip.gain * audioFadeGain(fadeIn, fadeOut, clipDuration, elapsed);
    }
    return curve;
  }

  private playAudioClip(
    ctx: BaseAudioContext,
    graph: EngineGraph,
    clip: AudioClip,
    when: number,
    offset: number,
    duration: number,
    clipElapsed: number,
    clipDuration: number,
  ): void {
    const buffer = this.clipBuffer(ctx, clip);
    if (!buffer || offset >= buffer.duration) return;
    const playDuration = Math.min(duration, buffer.duration - offset);
    if (playDuration <= 0.005) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const target =
      clip.route === -1
        ? graph.masterIn
        : graph.trackStrips[Math.max(0, Math.min(graph.trackStrips.length - 1, clip.route ?? clip.track))]?.input ?? graph.masterIn;
    const curve = this.fadeCurve(clip, clipElapsed, clipDuration, playDuration);
    let gain: GainNode | null = null;
    if (curve || Math.abs(clip.gain - 1) > 1e-4) {
      gain = ctx.createGain();
      if (curve) {
        try {
          gain.gain.setValueCurveAtTime(curve, when, Math.max(0.005, playDuration));
        } catch {
          gain.gain.value = clip.gain;
        }
      } else {
        gain.gain.value = clip.gain;
      }
      source.connect(gain).connect(target);
    } else {
      source.connect(target);
    }
    source.start(when, Math.max(0, offset), playDuration);
    this.audioSources.add(source);
    source.onended = () => {
      this.audioSources.delete(source);
      try {
        source.disconnect();
        gain?.disconnect();
      } catch {
        // node already gone
      }
    };
  }

  /** Resolve an automation target to its live AudioParam. */
  private automationParam(
    project: Project,
    target: AutomationTarget,
  ): { param: AudioParam; muted: boolean } | null {
    const graph = this.graph;
    if (!graph) return null;
    switch (target.kind) {
      case 'masterVolume':
        return { param: graph.masterGain.gain, muted: false };
      case 'trackVolume':
      case 'trackPan': {
        const index = target.track ?? 0;
        const track = project.mixerTracks[index];
        const strip = graph.trackStrips[index];
        if (!track || !strip) return null;
        const anySolo = project.mixerTracks.some((t) => t.solo);
        const audible = anySolo ? track.solo && !track.mute : !track.mute;
        return target.kind === 'trackVolume'
          ? { param: strip.volume.gain, muted: !audible }
          : { param: strip.panner.pan, muted: false };
      }
      case 'channelVolume':
      case 'channelPan': {
        const channel = project.channels.find((c) => c.id === target.channelId);
        const strip = channel ? graph.channelStrips.get(channel.id) : undefined;
        if (!channel || !strip) return null;
        const anySolo = project.channels.some((c) => c.solo);
        const audible = anySolo ? channel.solo && !channel.mute : !channel.mute;
        return target.kind === 'channelVolume'
          ? { param: strip.input.gain, muted: !audible }
          : { param: strip.panner.pan, muted: false };
      }
      default:
        return null;
    }
  }

  /** Push automation values to AudioParams just ahead of the playhead. */
  private applyAutomation(project: Project): void {
    const ctx = this.ctx;
    if (!ctx || !this.graph || this.mode !== 'song') return;
    if (project.automationClips.length === 0) return;
    const secPerTick = 60 / (project.bpm * PPQ);
    const lookahead = 0.06;
    const abs = this.anchorTick + Math.max(0, ctx.currentTime + lookahead - this.anchorTime) / secPerTick;
    const projectTick = this.mapAbsToProject(abs);
    const when = ctx.currentTime + lookahead;
    const active = activeAutomation(project, projectTick);
    if (active.length === 0) {
      if (this.automationActive.size > 0) this.resetAutomationOverrides();
      return;
    }
    const graph = this.graph;
    for (const entry of active) {
      const target = entry.clip.target;
      const value = denormalizeValue(target, entry.value, project);
      if (target.kind === 'fxParam') {
        graph.setFxParamOverride(target.track ?? 0, target.fxId ?? 0, target.paramKey ?? '', value);
        continue;
      }
      if (target.kind === 'fxGain') {
        graph.setFxGainOverride(target.track ?? 0, target.fxId ?? 0, value);
        continue;
      }
      if (target.kind === 'masterFxParam') {
        graph.setMasterFxParamOverride(target.fxId ?? 0, target.paramKey ?? '', value);
        continue;
      }
      if (target.kind === 'masterFxGain') {
        graph.setMasterFxGainOverride(target.fxId ?? 0, value);
        continue;
      }
      if (target.kind === 'synthParam') {
        graph.setSynthParamOverride(target.channelId ?? 0, target.paramKey ?? '', value);
        continue;
      }
      if (target.kind === 'samplerParam') {
        this.samplerOverrides.set(`${target.channelId ?? 0}:${target.paramKey ?? ''}`, value);
        continue;
      }
      if (target.kind === 'sendAmount') {
        const send = project.mixerTracks[target.track ?? 0]?.sends.find((candidate) => candidate.id === target.sendId);
        if (!send) continue;
        graph.sendAmountParam(target.track ?? 0, send.track, send.sidechain === true)?.linearRampToValueAtTime(value, when);
        continue;
      }
      if (target.kind === 'trackStereoSep') {
        graph.setTrackStereoSepOverride(target.track ?? 0, value);
        continue;
      }
      const resolved = this.automationParam(project, target);
      if (!resolved) continue;
      const finalValue = resolved.muted ? 0 : value;
      try {
        resolved.param.linearRampToValueAtTime(finalValue, when);
      } catch {
        // A detached node (e.g. after a rebuild) simply skips this ramp.
      }
      void automationTargetKey(target);
    }
    const nextKeys = new Set(active.map((entry) => entry.key));
    if (!this.sameAutomationKeys(nextKeys)) {
      this.automationActive = nextKeys;
      graph.pruneAutomationOverrides(nextKeys);
      for (const key of [...this.samplerOverrides.keys()]) {
        if (!nextKeys.has(`sampler:${key}`)) this.samplerOverrides.delete(key);
      }
      // Re-apply the project's base values for the parameters automation just
      // released; active overrides are re-applied by the same sync.
      graph.sync(project, nextKeys);
    }
  }

  private sameAutomationKeys(next: ReadonlySet<string>): boolean {
    if (next.size !== this.automationActive.size) return false;
    for (const key of next) if (!this.automationActive.has(key)) return false;
    return true;
  }

  /** Drop every automation-owned value and restore project base values. */
  private resetAutomationOverrides(): void {
    this.automationActive.clear();
    this.samplerOverrides.clear();
    const graph = this.graph;
    if (!graph) return;
    graph.clearAutomationOverrides();
    if (this.project) graph.sync(this.project);
  }

  /** Diagnostics: number of automation-owned graph parameters + sampler values. */
  get automationOverrideCount(): number {
    return (this.graph?.automationOverrideCount ?? 0) + this.samplerOverrides.size;
  }

  /** Diagnostics: automation target keys applied on the last scheduler tick. */
  get automationActiveCount(): number {
    return this.automationActive.size;
  }

  /** Short, cheap click built from native nodes (no assets, no worklet work). */
  private playClick(when: number, accent: boolean): void {
    const ctx = this.ctx;
    const graph = this.graph;
    if (!ctx || !graph) return;
    const oscillator = ctx.createOscillator();
    oscillator.type = 'triangle';
    const base = this.project?.metronomePitch ?? 1180;
    oscillator.frequency.value = accent ? base * 1.5 : base;
    const gain = ctx.createGain();
    const time = Math.max(when, ctx.currentTime);
    gain.gain.setValueAtTime(0.0001, time);
    gain.gain.exponentialRampToValueAtTime(accent ? 0.5 : 0.28, time + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.045);
    oscillator.connect(gain).connect(graph.masterIn);
    oscillator.start(time);
    oscillator.stop(time + 0.06);
  }

  private endPlayback(project: Project): void {
    this.stopScheduler();
    this.pausedTick = songEndTicks(project);
    this.allNotesOff();
    this.resetAutomationOverrides();
    this.onEnded?.();
  }

  private mapAbsToProject(abs: number): number {
    const project = this.project;
    if (!project) return 0;
    if (this.mode === 'pattern') {
      const pl = Math.max(TICKS_PER_BAR, patternLengthTicks(this.patternOf(project)));
      return ((abs % pl) + pl) % pl;
    }
    if (project.loop.enabled && project.loop.end > project.loop.start) {
      const start = project.loop.start;
      const end = loopEndTicks(project);
      if (end <= start) return Math.min(abs, songEndTicks(project));
      if (abs < start) return abs;
      return start + ((abs - start) % (end - start));
    }
    return Math.min(abs, songEndTicks(project));
  }

  /** Current transport position in ticks, mapped into the played range. */
  positionTicks(): number {
    const ctx = this.ctx;
    const project = this.project;
    if (!this.playing || !ctx || !project) return this.pausedTick;
    const secPerTick = 60 / (project.bpm * PPQ);
    const elapsed = Math.max(0, ctx.currentTime - this.anchorTime);
    const abs = this.anchorTick + elapsed / secPerTick;
    return this.mapAbsToProject(abs);
  }

  /** Merge automation-owned sampler parameters into a channel for one trigger. */
  private channelWithOverrides(channel: Channel): Channel {
    const prefix = `${channel.id}:`;
    let patch: Record<string, number> | null = null;
    for (const [key, value] of this.samplerOverrides) {
      if (!key.startsWith(prefix)) continue;
      patch ??= {};
      patch[key.slice(prefix.length)] = value;
    }
    if (!patch) return channel;
    return { ...channel, sampler: { ...channel.sampler, ...patch } };
  }

  private automationParamForGraph(
    project: Project,
    graph: EngineGraph,
    target: AutomationTarget,
  ): { param: AudioParam; muted: boolean } | null {
    switch (target.kind) {
      case 'masterVolume':
        return { param: graph.masterGain.gain, muted: false };
      case 'trackVolume':
      case 'trackPan': {
        const index = target.track ?? 0;
        const track = project.mixerTracks[index];
        const strip = graph.trackStrips[index];
        if (!track || !strip) return null;
        const anySolo = project.mixerTracks.some((t) => t.solo);
        const audible = anySolo ? track.solo && !track.mute : !track.mute;
        return target.kind === 'trackVolume' ? { param: strip.volume.gain, muted: !audible } : { param: strip.panner.pan, muted: false };
      }
      case 'channelVolume':
      case 'channelPan': {
        const channel = project.channels.find((c) => c.id === target.channelId);
        const strip = channel ? graph.channelStrips.get(channel.id) : undefined;
        if (!channel || !strip) return null;
        const anySolo = project.channels.some((c) => c.solo);
        const audible = anySolo ? channel.solo && !channel.mute : !channel.mute;
        return target.kind === 'channelVolume' ? { param: strip.input.gain, muted: !audible } : { param: strip.panner.pan, muted: false };
      }
      case 'sendAmount': {
        const send = project.mixerTracks[target.track ?? 0]?.sends.find((candidate) => candidate.id === target.sendId);
        if (!send) return null;
        const param = graph.sendAmountParam(target.track ?? 0, send.track, send.sidechain === true);
        return param ? { param, muted: false } : null;
      }
      default:
        return null;
    }
  }

  tickToSeconds(tick: number, project: Project): number {
    return ticksToSeconds(tick, project.bpm);
  }

  // ---- live performance --------------------------------------------------

  liveNoteOn(channelId: Id, key: number, velocity = 0.85): void {
    const ctx = this.ctx;
    const project = this.project;
    const graph = this.graph;
    if (!ctx || !project || !graph) return;
    const channel = project.channels.find((c) => c.id === channelId);
    if (!channel) return;
    const strip = graph.channelStrips.get(channel.id);
    if (!strip) return;
    this.markActivity(channel.id, ctx.currentTime, ctx.currentTime + 0.35);
    const mapKey = `${channelId}:${key}`;
    if (this.liveNotes.has(mapKey)) return;

    if (channel.kind === 'synth' && strip.synth) {
      strip.synth.port.postMessage({
        type: 'noteOn',
        note: key + channel.synth.octave * 12,
        velocity,
        when: ctx.currentTime,
      });
      this.liveNotes.set(mapKey, [key]);
      return;
    }
    const sampler = this.channelWithOverrides(channel).sampler;
    const buffer = sampler.reversed
      ? this.bank.getReversed(ctx, channel.sampleId ?? '')
      : this.bank.get(channel.sampleId);
    if (!buffer) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = sampler.pitchLock
      ? 1
      : Math.pow(2, (key - sampler.rootKey) / 12);
    const gain = ctx.createGain();
    const env = normalizeAHDSR(sampler);
    const peak = Math.max(0.0001, sampler.gain * velocity);
    const startAt = ctx.currentTime + 0.005;
    const attackEnd = startAt + env.attack;
    const decayEnd = attackEnd + env.hold + env.decay;
    gain.gain.setValueAtTime(0, startAt);
    gain.gain.linearRampToValueAtTime(peak, attackEnd);
    if (env.hold > 0) gain.gain.setValueAtTime(peak, attackEnd + env.hold);
    if (env.sustain < 0.9999) {
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak * env.sustain), Math.max(attackEnd + 0.001, decayEnd));
    }
    source.connect(gain).connect(strip.input);
    source.start(startAt);
    const remaining = buffer.duration / source.playbackRate.value;
    source.stop(startAt + remaining + 0.05);
    this.liveSources.set(mapKey, { source, gain, release: env.release });
    this.liveNotes.set(mapKey, [key]);
  }

  liveNoteOff(channelId: Id, key: number): void {
    const ctx = this.ctx;
    const graph = this.graph;
    if (!ctx || !graph) return;
    const mapKey = `${channelId}:${key}`;
    if (!this.liveNotes.has(mapKey)) return;
    const channel = this.project?.channels.find((c) => c.id === channelId);
    const strip = graph.channelStrips.get(channelId);
    if (channel?.kind === 'synth' && strip?.synth) {
      strip.synth.port.postMessage({
        type: 'noteOff',
        note: key + channel.synth.octave * 12,
        when: ctx.currentTime,
      });
    }
    const voice = this.liveSources.get(mapKey);
    if (voice) {
      const now = ctx.currentTime;
      try {
        const param = voice.gain.gain;
        const holdable = param as AudioParam & { cancelAndHoldAtTime?: (time: number) => void };
        if (holdable.cancelAndHoldAtTime) holdable.cancelAndHoldAtTime(now);
        else param.cancelScheduledValues(now);
        const release = Math.max(0.005, voice.release);
        param.exponentialRampToValueAtTime(0.0001, now + release);
        voice.source.stop(now + release + 0.02);
      } catch {
        // already stopped
      }
      this.liveSources.delete(mapKey);
    }
    this.liveNotes.delete(mapKey);
  }

  /** Audition a raw sample from the browser, bypassing the mixer channels. */
  async previewSample(sampleId: string): Promise<void> {
    if (!this.ctx || !this.graph) {
      if (!this.project) return;
      try {
        await this.init(this.project);
      } catch {
        return;
      }
    }
    const ctx = this.ctx;
    const graph = this.graph;
    if (!ctx || !graph) return;
    const buffer = this.bank.get(sampleId);
    if (!buffer) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = 0.7;
    source.connect(gain).connect(graph.masterIn);
    source.start();
  }

  /** Preview a channel at a key (used when clicking keys or steps). */
  audition(channelId: Id, key: number, seconds = 0.35, velocity = 0.9): void {
    const project = this.project;
    if (!project) return;
    const ctx = this.ctx;
    if (!ctx || !this.graph) {
      // First interaction on a cold page: finish unlocking the context, then sound.
      void this.init(project)
        .then(() => this.audition(channelId, key, seconds, velocity))
        .catch(() => {
          // Autoplay policy can still refuse; the UI stays usable.
        });
      return;
    }
    const channel = project.channels.find((c) => c.id === channelId);
    if (!channel) return;
    this.markActivity(channel.id, ctx.currentTime, ctx.currentTime + seconds);
    triggerChannelNote({ ctx, graph: this.graph, bank: this.bank }, this.channelWithOverrides(channel), key, velocity, ctx.currentTime, seconds);
  }

  private markActivity(channelId: Id, start: number, end: number): void {
    const now = this.ctx?.currentTime ?? start;
    const existing = this.activity.get(channelId);
    if (!existing || existing.end < now - 0.5) {
      this.activity.set(channelId, { start, end });
    } else {
      existing.start = Math.min(existing.start, start);
      existing.end = Math.max(existing.end, end);
    }
    this.activityEvents += 1;
  }

  /** 0..1 activity for the rack LED: note start to note end, with a short fade. */
  channelActivity(channelId: Id): number {
    const ctx = this.ctx;
    if (!ctx) return 0;
    const entry = this.activity.get(channelId);
    if (!entry) return 0;
    const now = ctx.currentTime;
    if (now < entry.start) return 0;
    if (now > entry.end + 0.18) {
      this.activity.delete(channelId);
      return 0;
    }
    return Math.max(0, Math.min(1, (entry.end + 0.18 - now) / 0.18));
  }

  hasChannelActivity(): boolean {
    return this.activity.size > 0;
  }

  get activityCount(): number {
    return this.activityEvents;
  }

  /** Load a user WASM DSP module into a custom insert. Live session only. */
  loadCustomFxWasm(trackIndex: number, fxId: number, bytes: ArrayBuffer): boolean {
    if (trackIndex < 0) return this.graph?.loadMasterWasm(fxId, bytes) ?? false;
    const strip = this.graph?.trackStrips[trackIndex];
    const track = this.project?.mixerTracks[trackIndex];
    const index = track?.fx.findIndex((fx) => fx.id === fxId) ?? -1;
    const unit = index >= 0 ? strip?.units[index] : undefined;
    if (!unit?.loadWasm) return false;
    unit.loadWasm(bytes);
    return true;
  }

  /**
   * Bake sidechain pumping into the offline bounce from note events. The live
   * path reads a real RMS detector each frame; an offline render cannot run a
   * frame loop, so the source's note spans drive a duck curve with the same
   * amount and a short release. Approximate, but audible and deterministic.
   */
  private scheduleOfflineSidechain(
    project: Project,
    graph: EngineGraph,
    events: ReturnType<typeof collectSongEvents>,
    secPerTick: number,
    seconds: number,
  ): void {
    for (let destination = 0; destination < project.mixerTracks.length; destination += 1) {
      const sends: Array<{ source: number; amount: number }> = [];
      project.mixerTracks.forEach((track, source) => {
        for (const send of track.sends) {
          if (send.track === destination && send.sidechain) sends.push({ source, amount: send.amount });
        }
      });
      if (sends.length === 0) continue;
      const duckEvents: Array<{ start: number; end: number; amount: number }> = [];
      for (const send of sends) {
        for (const event of events) {
          const channel = project.channels.find((candidate) => candidate.id === event.channelId);
          if (!channel || channel.mixerTrack !== send.source) continue;
          const start = (event.tick + swingOffsetTicks(event.tick, project.swing)) * secPerTick;
          duckEvents.push({ start, end: start + event.length * secPerTick, amount: send.amount });
        }
      }
      if (duckEvents.length === 0) continue;
      const strip = graph.trackStrips[destination];
      if (!strip) continue;
      const curve = buildDuckCurve(duckEvents, seconds);
      for (const unit of strip.units) {
        if (!unit || unit.type !== 'compressor' || !unit.duckParam) continue;
        try {
          unit.duckParam.setValueCurveAtTime(curve, 0, Math.max(0.01, seconds));
        } catch {
          // A detached or already-scheduled param simply skips the curve.
        }
      }
    }
  }

  /**
   * Send synth-parameter automation to the worklet as frame-timestamped lanes.
   * The offline context has no AudioParams for synth internals, so the worklet
   * evaluates these breakpoints per render block (see synth.worklet.ts).
   */
  private scheduleOfflineSynthAutomation(
    project: Project,
    graph: EngineGraph,
    sampleRate: number,
    secPerTick: number,
    skip?: ReadonlySet<Id>,
  ): void {
    for (const clip of project.automationClips) {
      const target = clip.target;
      if (target.kind !== 'synthParam' || target.paramKey === undefined) continue;
      if (!(target.paramKey in SYNTH_AUTOMATION_PARAMS)) continue;
      if (skip?.has(target.channelId ?? 0)) continue;
      const strip = graph.channelStrips.get(target.channelId ?? 0);
      if (!strip?.synth) continue;
      const points = clip.points.map((point) => ({
        tick: point.tick,
        value: denormalizeValue(target, point.value, project),
      }));
      const frames = buildFramePoints(points, clip.start, sampleRate, secPerTick);
      strip.synth.port.postMessage({ type: 'automation', param: target.paramKey, points: frames });
    }
  }

  /** Current sidechain duck gain on a mixer track (1 = not ducking). */
  sidechainDuck(trackIndex: number): number {
    return this.graph?.duckLevel(trackIndex) ?? 1;
  }

  sidechainStatus(trackIndex: number): { links: number; level: number; duck: number } {
    return this.graph?.sidechainStatus(trackIndex) ?? { links: 0, level: 0, duck: 1 };
  }

  /** Drop processed-clip caches that reference an edited sample. */
  invalidateSample(sampleId: string): void {
    for (const key of [...this.clipCache.keys()]) {
      if (key.startsWith(`${sampleId}|`)) this.clipCache.delete(key);
    }
  }

  /**
   * Audition a synth patch through a throwaway worklet voice, without touching
   * any channel in the project. Used by the Browser preset rows and the
   * Channel Settings preset picker so a click is always audible.
   */
  previewSynth(synth: SynthParams, key = 60, seconds = 1.1, velocity = 0.85): void {
    const ctx = this.ctx;
    const graph = this.graph;
    if (!ctx || !graph) return;
    let node: AudioWorkletNode;
    try {
      node = new AudioWorkletNode(ctx, 'dawpup-synth', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
    } catch {
      return;
    }
    node.port.postMessage({
      type: 'params',
      params: {
        model: synth.model,
        wave: synth.wave,
        fmRatio: synth.fmRatio,
        fmDepth: synth.fmDepth,
        detuneCents: synth.detune,
        cutoff: synth.cutoff,
        resonance: synth.resonance,
        envAmount: synth.envAmount,
        attack: synth.attack,
        hold: synth.hold,
        decay: synth.decay,
        sustain: synth.sustain,
        release: synth.release,
        gain: synth.gain,
        wtTable: synth.wtTable,
        wtPos: synth.wtPos,
        wtSweep: synth.wtSweep,
        wtSweepRate: synth.wtSweepRate,
        wtWarpMode: synth.wtWarpMode,
        wtWarp: synth.wtWarp,
        wtSub: synth.wtSub,
        wtNoise: synth.wtNoise,
        wtUnison: synth.wtUnison,
      },
    });
    const gain = ctx.createGain();
    gain.gain.value = 0.9;
    node.connect(gain).connect(graph.masterIn);
    const note = key + synth.octave * 12;
    const start = ctx.currentTime + 0.02;
    node.port.postMessage({ type: 'noteOn', note, velocity, when: start });
    node.port.postMessage({ type: 'noteOff', note, when: start + Math.max(0.05, seconds) });
    window.setTimeout(() => {
      try {
        node.port.postMessage({ type: 'allNotesOff', when: 0 });
        node.disconnect();
        gain.disconnect();
      } catch {
        // node already torn down
      }
    }, (seconds + 3) * 1000);
  }

  /** Audition a sample region without going through a channel strip. */
  previewSampleRegion(sampleId: string, startSeconds: number, durationSeconds: number): AudioBufferSourceNode | null {
    const ctx = this.ctx;
    const graph = this.graph;
    const buffer = this.bank.get(sampleId);
    if (!ctx || !graph || !buffer) return null;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = 0.9;
    source.connect(gain).connect(graph.masterIn);
    const offset = Math.max(0, Math.min(buffer.duration - 0.001, startSeconds));
    const duration = Math.max(0.01, Math.min(durationSeconds, buffer.duration - offset));
    source.start(ctx.currentTime + 0.01, offset, duration);
    return source;
  }

  /**
   * Resample one sample buffer to the offline context's rate once, using the
   * browser's own resampler. Worker-rendered sampler stems are then written at
   * the context rate, so the offline graph never has to resample a whole stem.
   */
  private async resampleForOffline(buffer: AudioBuffer, sampleRate: number): Promise<{ channels: Float32Array[]; sampleRate: number }> {
    if (buffer.sampleRate === sampleRate) {
      const channels: Float32Array[] = [];
      for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) channels.push(buffer.getChannelData(ch));
      return { channels, sampleRate };
    }
    const frames = Math.max(1, Math.ceil(buffer.duration * sampleRate));
    const ctx = new OfflineAudioContext(buffer.numberOfChannels, frames, sampleRate);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(0);
    const rendered = await ctx.startRendering();
    const channels: Float32Array[] = [];
    for (let ch = 0; ch < rendered.numberOfChannels; ch += 1) channels.push(rendered.getChannelData(ch));
    return { channels, sampleRate };
  }

  async renderOffline(project: Project, targetSampleRate?: number): Promise<AudioBuffer> {
    const sampleRate = targetSampleRate ?? this.ctx?.sampleRate ?? 48000;
    const endTick = songEndTicks(project);
    const secPerTick = 60 / (project.bpm * PPQ);
    const seconds = endTick * secPerTick + 2;
    const offline = new OfflineAudioContext(2, Math.ceil(seconds * sampleRate), sampleRate);
    await offline.audioWorklet.addModule(synthWorkletUrl);
    await offline.audioWorklet.addModule(fxWorkletUrl);
    const graph = new EngineGraph(offline, offline.destination);
    const bank = new SampleBank();
    bank.init(offline);
    if (this.ctx) {
      await this.bank.loadPack(this.ctx);
      bank.importUser(this.bank);
    } else {
      await bank.loadPack(offline);
    }
    graph.sync(project);

    const totalFrames = offline.length;
    const events = collectSongEvents(project, 0, endTick);
    // Pre-render each synth channel's whole note stream in the worker pool
    // (SharedArrayBuffer when the page is isolated) so the offline render
    // thread only has to run the mixer and effects.
    const synthJobs: SynthRenderJob[] = [];
    for (const channel of project.channels) {
      if (channel.kind !== 'synth') continue;
      const strip = graph.channelStrips.get(channel.id);
      if (!strip?.synth) continue;
      const notes: SynthRenderNote[] = [];
      for (const event of events) {
        if (event.channelId !== channel.id) continue;
        const swing = swingOffsetTicks(event.tick, project.swing);
        const when = (event.tick + swing) * secPerTick;
        const lengthSeconds = Math.max(0.01, event.length * secPerTick);
        const note = event.key + channel.synth.octave * 12;
        notes.push({ frame: Math.round(when * sampleRate), on: true, note, velocity: event.velocity, pan: event.pan ?? 0 });
        notes.push({ frame: Math.round((when + lengthSeconds) * sampleRate), on: false, note, velocity: 0, pan: 0 });
      }
      const automation: SynthRenderLane[] = [];
      for (const clip of project.automationClips) {
        const target = clip.target;
        if (target.kind !== 'synthParam' || target.channelId !== channel.id || !target.paramKey) continue;
        if (!(target.paramKey in SYNTH_AUTOMATION_PARAMS)) continue;
        automation.push({
          param: target.paramKey,
          points: buildFramePoints(
            clip.points.map((point) => ({ tick: point.tick, value: denormalizeValue(target, point.value, project) })),
            clip.start,
            sampleRate,
            secPerTick,
          ),
        });
      }
      synthJobs.push({
        channelId: channel.id,
        sampleRate,
        totalFrames,
        params: voiceParamsFromSynth(channel.synth, sampleRate),
        notes,
        automation,
      });
    }
    const pooledSynthIds = new Set(synthJobs.map((job) => job.channelId));
    const stemPromise = renderSynthStems(synthJobs);

    // Pre-render simple sampler channels too: scheduling thousands of
    // AudioBufferSourceNodes in the offline graph was by far the slowest part
    // of a full-song bounce. Channels with a sampler filter stay on the node
    // path because the filter envelope is scheduled on the shared strip node.
    const samplerJobs: SamplerRenderJob[] = [];
    const pooledSamplerIds = new Set<Id>();
    const resampledSamples = new Map<string, { channels: Float32Array[]; sampleRate: number }>();
    for (const channel of project.channels) {
      if (channel.kind === 'synth') continue;
      const strip = graph.channelStrips.get(channel.id);
      if (!strip || strip.samplerFilterActive) continue;
      const raw = bank.get(channel.sampleId);
      if (!raw) continue;
      let sampleData = resampledSamples.get(channel.sampleId!);
      if (!sampleData) {
        sampleData = await this.resampleForOffline(raw, sampleRate);
        resampledSamples.set(channel.sampleId!, sampleData);
      }
      const rawChannels = sampleData.channels;
      const buffers: SamplerBufferData[] = [];
      const bufferKeys = new Map<string, number>();
      const notes: SamplerRenderNote[] = [];
      for (const event of events) {
        if (event.channelId !== channel.id) continue;
        const patch = channel.kind === 'sampler' ? samplerParamsAt(project, channel.id, event.tick) : {};
        const sampler = Object.keys(patch).length > 0 ? { ...channel.sampler, ...patch } : channel.sampler;
        const key = `${precomputeKey(sampler)}|${sampler.timeMul ?? 1}|${sampler.pitchShift ?? 0}|${sampler.stretchMode ?? ''}`;
        let bufferIndex = bufferKeys.get(key);
        if (bufferIndex === undefined) {
          bufferIndex = buffers.length;
          bufferKeys.set(key, bufferIndex);
          const preKey = precomputeKey(sampler);
          const timeMul = Math.max(0.25, Math.min(4, sampler.timeMul ?? 1));
          const stretchPitch = Math.max(-24, Math.min(24, sampler.pitchShift ?? 0));
          const useStretch = sampler.stretchMode === 'stretch' || sampler.stretchMode === 'auto';
          const needsTimeStretch = useStretch && (Math.abs(timeMul - 1) > 1e-3 || Math.abs(stretchPitch) > 1e-3);
          let work: StretchBuffer = preKey
            ? applyPrecomputed({ channels: rawChannels, sampleRate }, sampler)
            : { channels: rawChannels, sampleRate };
          if (needsTimeStretch) {
            if (Math.abs(timeMul - 1) > 1e-3) work = timeStretchTransientAware(work, 1 / timeMul);
            if (Math.abs(stretchPitch) > 1e-3) work = pitchShift(work, stretchPitch);
          }
          buffers.push({ sampleRate, channels: work.channels });
        }
        const swing = swingOffsetTicks(event.tick, project.swing);
        const when = (event.tick + swing) * secPerTick;
        notes.push({
          frame: Math.round(when * sampleRate),
          key: event.key,
          velocity: event.velocity,
          pan: event.pan ?? 0,
          lengthSeconds: Math.max(0.01, event.length * secPerTick),
          params: sampler,
          bufferIndex,
        });
      }
      if (notes.length === 0) continue;
      samplerJobs.push({
        channelId: channel.id,
        contextSampleRate: sampleRate,
        totalFrames,
        buffers,
        notes,
        slices: channel.kind === 'slicer' ? channel.slicer?.slices ?? null : null,
      });
      pooledSamplerIds.add(channel.id);
    }
    const samplerStemPromise = renderSamplerStems(samplerJobs);
    this.scheduleOfflineSynthAutomation(project, graph, sampleRate, secPerTick, pooledSynthIds);

    // Automation runs over the whole arrangement in the offline bounce.
    for (const clip of project.automationClips) {
      const target = clip.target;
      if (target.kind === 'fxParam' || target.kind === 'fxGain') {
        const strip = graph.trackStrips[target.track ?? 0];
        const track = project.mixerTracks[target.track ?? 0];
        const index = track?.fx.findIndex((candidate) => candidate.id === target.fxId) ?? -1;
        if (!strip || index < 0) continue;
        const base = clip.start * secPerTick;
        const schedule = (param: AudioParam, map?: (raw: number) => number): void => {
          const toValue = (normalised: number): number => {
            const raw = denormalizeValue(target, normalised, project);
            return map ? map(raw) : raw;
          };
          try {
            param.setValueAtTime(toValue(valueAt(clip, 0)), base);
            for (let i = 1; i < clip.points.length; i += 1) {
              const point = clip.points[i]!;
              param.linearRampToValueAtTime(toValue(point.value), base + point.tick * secPerTick);
            }
          } catch {
            // Some nodes reject ramps before they are scheduled; skip them.
          }
        };
        if (target.kind === 'fxGain') {
          const gainNode = strip.gains[index];
          if (gainNode) schedule(gainNode.gain);
          continue;
        }
        const unit = strip.units[index];
        const targets = unit?.automationTargets?.[target.paramKey ?? ''] ?? [];
        for (const entry of targets) schedule(entry.param, entry.map);
        continue;
      }
      if (target.kind === 'masterFxParam' || target.kind === 'masterFxGain') {
        const automation = graph.masterFxAutomation(target.fxId ?? 0);
        const base = clip.start * secPerTick;
        const schedule = (param: AudioParam, map?: (raw: number) => number): void => {
          const toValue = (normalised: number): number => {
            const raw = denormalizeValue(target, normalised, project);
            return map ? map(raw) : raw;
          };
          try {
            param.setValueAtTime(toValue(valueAt(clip, 0)), base);
            for (let i = 1; i < clip.points.length; i += 1) {
              const point = clip.points[i]!;
              param.linearRampToValueAtTime(toValue(point.value), base + point.tick * secPerTick);
            }
          } catch {
            // skip unsupported ramps
          }
        };
        if (target.kind === 'masterFxGain') {
          if (automation.gain) schedule(automation.gain);
          continue;
        }
        for (const entry of automation.targets[target.paramKey ?? ''] ?? []) schedule(entry.param, entry.map);
        continue;
      }
      const resolved = this.automationParamForGraph(project, graph, clip.target);
      if (!resolved) continue;
      const baseTime = clip.start * secPerTick;
      const first = denormalizeValue(clip.target, valueAt(clip, 0), project);
      resolved.param.setValueAtTime(resolved.muted ? 0 : first, baseTime);
      if (resolved.muted) continue;
      for (let i = 1; i < clip.points.length; i += 1) {
        const point = clip.points[i]!;
        resolved.param.linearRampToValueAtTime(
          denormalizeValue(clip.target, point.value, project),
          baseTime + point.tick * secPerTick,
        );
      }
    }

    for (const clip of project.audioClips) {
      const buffer = this.clipBuffer(offline, clip);
      if (!buffer || clip.offset >= buffer.duration) continue;
      const duration = Math.min(clip.length * secPerTick, buffer.duration - clip.offset);
      if (duration <= 0.005) continue;
      const source = offline.createBufferSource();
      source.buffer = buffer;
      const gain = offline.createGain();
      const when = clip.start * secPerTick;
      const curve = this.fadeCurve(clip, 0, clip.length * secPerTick, duration);
      if (curve) {
        try {
          gain.gain.setValueCurveAtTime(curve, when, Math.max(0.005, duration));
        } catch {
          gain.gain.value = clip.gain;
        }
      } else {
        gain.gain.value = clip.gain;
      }
      const target =
        graph.trackStrips[Math.max(0, Math.min(graph.trackStrips.length - 1, clip.track))]?.input ?? graph.masterIn;
      source.connect(gain).connect(target);
      source.start(when, clip.offset, duration);
    }
    // Synth notes go to the worklet in one batch per channel before rendering
    // starts, exactly like the live scheduler. Posting individual noteOn/noteOff
    // messages during an offline bounce races the render thread (notes can be
    // clamped to the current frame or arrive after rendering has finished), which
    // made exports drop or move notes at the end of the song.
    const synthBatches = new Map<Id, SynthBatchEvent[]>();
    for (const event of events) {
      const channel = project.channels.find((c) => c.id === event.channelId);
      if (!channel) continue;
      if (pooledSamplerIds.has(channel.id)) continue;
      const samplerPatch = channel.kind === 'sampler' ? samplerParamsAt(project, channel.id, event.tick) : {};
      const effective = Object.keys(samplerPatch).length > 0 ? { ...channel, sampler: { ...channel.sampler, ...samplerPatch } } : channel;
      const swing = swingOffsetTicks(event.tick, project.swing);
      const when = (event.tick + swing) * secPerTick;
      const lengthSeconds = Math.max(0.01, event.length * secPerTick);
      const strip = effective.kind === 'synth' ? graph.channelStrips.get(channel.id) : null;
      if (strip?.synth) {
        if (pooledSynthIds.has(channel.id)) continue;
        const note = event.key + effective.synth.octave * 12;
        let batch = synthBatches.get(channel.id);
        if (!batch) {
          batch = [];
          synthBatches.set(channel.id, batch);
        }
        batch.push({ on: true, note, velocity: event.velocity, when, pan: event.pan ?? 0 });
        batch.push({ on: false, note, when: when + lengthSeconds });
        continue;
      }
      triggerChannelNote(
        { ctx: offline, graph, bank },
        effective,
        event.key,
        event.velocity,
        when,
        lengthSeconds,
        event.pan ?? 0,
      );
    }
    for (const [channelId, batch] of synthBatches) {
      graph.channelStrips.get(channelId)?.synth?.port.postMessage({ type: 'notes', events: batch });
    }
    // Wait for the worker-rendered synth stems and feed each one into its
    // channel strip input, exactly where the synth worklet node would feed it.
    const [synthStems, samplerStems] = await Promise.all([stemPromise, samplerStemPromise]);
    for (const [channelId, stem] of synthStems) {
      synthStems.delete(channelId);
      const strip = graph.channelStrips.get(channelId);
      if (!strip) continue;
      const buffer = offline.createBuffer(2, totalFrames, sampleRate);
      buffer.getChannelData(0).set(stem.left);
      buffer.getChannelData(1).set(stem.right);
      const source = offline.createBufferSource();
      source.buffer = buffer;
      source.connect(strip.input);
      source.start(0);
    }
    for (const [channelId, stem] of samplerStems) {
      samplerStems.delete(channelId);
      const strip = graph.channelStrips.get(channelId);
      if (!strip) continue;
      // Sampler stems are rendered at the sample's native rate; the offline
      // context resamples the single stem buffer just like it would the sample.
      const buffer = offline.createBuffer(2, stem.left.length, stem.sampleRate);
      buffer.getChannelData(0).set(stem.left);
      buffer.getChannelData(1).set(stem.right);
      const source = offline.createBufferSource();
      source.buffer = buffer;
      source.connect(strip.input);
      source.start(0);
    }
    this.scheduleOfflineSidechain(project, graph, events, secPerTick, seconds);
    const rendered = await offline.startRendering();
    graph.dispose();
    return rendered;
  }
}
