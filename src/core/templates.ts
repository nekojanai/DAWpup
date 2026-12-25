import { createChannel, createPattern, createProject, normalizeProject } from './project';
import { addNote } from './notes';
import { createFx } from './fx';
import { allocId } from './util';
import { TICKS_PER_BAR, TICKS_PER_STEP } from './constants';
import type { Channel, FxType, Pattern, Project } from './types';
import { SAMPLE_KITS } from './sampleKits';

export type TemplateId = 'empty' | 'demo' | 'dnb' | 'kit-808' | 'kit-trap';

export interface ProjectTemplate {
  id: TemplateId;
  name: string;
  description: string;
}

export const PROJECT_TEMPLATES: ProjectTemplate[] = [
  { id: 'empty', name: 'Empty project', description: 'One synth channel and one pattern - a clean slate' },
  { id: 'demo', name: 'DAWpup demo song', description: 'The bundled demo arrangement with drums, bass, lead and pads' },
  { id: 'dnb', name: 'DnB starter', description: '174 BPM drum and bass loop: 2-step drums, reese bass and a hook' },
  { id: 'kit-808', name: '808 starter', description: '808 kit with a trap beat and a sub bass line' },
  { id: 'kit-trap', name: 'Trap starter', description: 'Trap kit with a beat, shaker rolls and a zap hook' },
];

function addSteps(
  project: Project,
  pattern: Pattern,
  channel: Channel,
  steps: number[],
  velocity = 0.8,
): void {
  for (const step of steps) {
    addNote(project, pattern, channel.id, {
      key: channel.rootKey,
      start: step * TICKS_PER_STEP,
      length: TICKS_PER_STEP,
      velocity,
    });
  }
}

function addLine(
  project: Project,
  pattern: Pattern,
  channel: Channel,
  notes: Array<[number, number, number]>,
  velocity = 0.85,
): void {
  for (const [step, key, length] of notes) {
    addNote(project, pattern, channel.id, {
      key,
      start: step * TICKS_PER_STEP,
      length: Math.max(1, length * TICKS_PER_STEP),
      velocity,
    });
  }
}

function makeClip(project: Project, pattern: Pattern, track: number, startBar: number, bars: number): void {
  project.clips.push({
    id: allocId(project),
    patternId: pattern.id,
    track,
    start: startBar * TICKS_PER_BAR,
    length: bars * TICKS_PER_BAR,
  });
}

function addFx(project: Project, trackIndex: number, types: FxType[]): void {
  const track = project.mixerTracks[trackIndex];
  if (!track) return;
  for (const type of types) track.fx.push(createFx(type, allocId(project)));
}

function blankProject(name: string, bpm: number): Project {
  const project = normalizeProject({
    schemaVersion: 1,
    name,
    bpm,
    channels: [],
    patterns: [],
    clips: [],
    audioClips: [],
    automationClips: [],
    loop: { enabled: true, start: 0, end: 16 * TICKS_PER_BAR },
  } as unknown as Record<string, unknown>);
  // normalizeProject guarantees a default channel and pattern; templates build their own.
  project.channels = [];
  project.patterns = [];
  project.clips = [];
  return project;
}

function addKit(project: Project, kitId: string): Channel[] {
  const kit = SAMPLE_KITS.find((candidate) => candidate.id === kitId);
  const channels: Channel[] = [];
  if (!kit) return channels;
  kit.channels.forEach((entry, index) => {
    channels.push(
      createChannel(project, {
        name: entry.name,
        kind: 'sampler',
        sampleId: entry.sampleId,
        rootKey: entry.rootKey,
        mixerTrack: index,
        sampler: { ...entry.sampler, pitchLock: entry.pitchLock ?? true },
      }),
    );
  });
  return channels;
}

function buildEmpty(): Project {
  const project = blankProject('Untitled', 128);
  createChannel(project, { name: 'Synth' });
  const pattern = createPattern(project, 'Pattern 1');
  project.selectedPatternId = pattern.id;
  return project;
}

function buildDnb(): Project {
  const project = blankProject('DnB starter', 174);
  const kick = createChannel(project, { name: 'Kick', sampleId: 'kick909', rootKey: 36, mixerTrack: 0, color: '#e6a23c' });
  const snare = createChannel(project, { name: 'Snare', sampleId: 'snare909', rootKey: 38, mixerTrack: 1, color: '#d96a5a' });
  const hatClosed = createChannel(project, { name: 'Hat Closed', sampleId: 'hat909Closed', rootKey: 42, mixerTrack: 2, color: '#b8b04a' });
  const hatOpen = createChannel(project, { name: 'Hat Open', sampleId: 'hat909Open', rootKey: 46, mixerTrack: 2, color: '#b8b04a' });
  const ride = createChannel(project, { name: 'Ride', sampleId: 'ride', rootKey: 51, mixerTrack: 2, color: '#b8b04a' });
  const bass = createChannel(project, {
    name: 'Reese',
    mixerTrack: 3,
    color: '#5b9bd5',
    rootKey: 45,
    synth: {
      wave: 'saw',
      cutoff: 620,
      resonance: 0.3,
      envAmount: 0.5,
      attack: 0.004,
      hold: 0,
      decay: 0.18,
      sustain: 0.5,
      release: 0.08,
      gain: 0.85,
      detune: 12,
      octave: -1,
    },
  });
  const lead = createChannel(project, {
    name: 'Hook',
    mixerTrack: 4,
    color: '#d06fa8',
    rootKey: 72,
    synth: {
      wave: 'square',
      cutoff: 5200,
      resonance: 0.2,
      envAmount: 0.5,
      attack: 0.005,
      hold: 0,
      decay: 0.2,
      sustain: 0.4,
      release: 0.2,
      gain: 0.45,
      detune: 8,
      octave: 0,
    },
  });
  const pad = createChannel(project, {
    name: 'Atmos',
    mixerTrack: 5,
    color: '#9b7ad6',
    rootKey: 60,
    synth: {
      wave: 'triangle',
      cutoff: 1800,
      resonance: 0.1,
      envAmount: 0.2,
      attack: 0.5,
      hold: 0,
      decay: 1.0,
      sustain: 0.7,
      release: 1.2,
      gain: 0.3,
      detune: 14,
      octave: 0,
    },
  });

  addFx(project, 3, ['ott', 'limiter']);
  addFx(project, 4, ['reverb', 'delay']);
  addFx(project, 5, ['reverb']);

  const beat = createPattern(project, 'Beat');
  const bassPattern = createPattern(project, 'Bass');
  const hook = createPattern(project, 'Hook');
  project.selectedPatternId = beat.id;

  const kickSteps: number[] = [];
  const snareSteps: number[] = [];
  const ghostSteps: number[] = [];
  const hatSteps: number[] = [];
  const openSteps: number[] = [];
  const rideSteps: number[] = [];
  for (let bar = 0; bar < 4; bar += 1) {
    const base = bar * 16;
    kickSteps.push(base, base + 10);
    if (bar % 2 === 1) kickSteps.push(base + 15);
    snareSteps.push(base + 4, base + 12);
    ghostSteps.push(base + 7, base + 15);
    for (let step = 0; step < 16; step += 2) hatSteps.push(base + step);
    openSteps.push(base + 14);
    for (let step = 0; step < 16; step += 4) rideSteps.push(base + step);
  }
  addSteps(project, beat, kick, kickSteps, 0.95);
  addSteps(project, beat, snare, snareSteps, 0.85);
  addSteps(project, beat, snare, ghostSteps, 0.3);
  addSteps(project, beat, hatClosed, hatSteps, 0.45);
  addSteps(project, beat, hatOpen, openSteps, 0.4);
  addSteps(project, beat, ride, rideSteps, 0.28);

  // F-minor reese riff.
  addLine(
    project,
    bassPattern,
    bass,
    [
      [0, 33, 6], [6, 33, 2], [8, 36, 4], [12, 36, 2], [14, 38, 2],
      [16, 33, 6], [22, 33, 2], [24, 36, 4], [28, 38, 2], [30, 40, 2],
      [32, 31, 6], [38, 31, 2], [40, 34, 4], [44, 36, 2], [46, 38, 2],
      [48, 33, 6], [54, 33, 2], [56, 36, 4], [60, 38, 4],
    ],
    0.9,
  );

  addLine(
    project,
    hook,
    lead,
    [
      [0, 76, 2], [3, 79, 2], [6, 76, 2], [8, 74, 3], [12, 72, 2], [14, 74, 2],
      [16, 76, 2], [19, 81, 2], [22, 79, 2], [24, 76, 3], [28, 74, 2], [30, 72, 2],
      [32, 74, 2], [35, 77, 2], [38, 74, 2], [40, 72, 3], [44, 69, 2], [46, 72, 2],
      [48, 76, 2], [51, 79, 2], [54, 81, 2], [56, 84, 4], [60, 79, 2],
    ],
    0.8,
  );

  const chords: number[][] = [
    [53, 56, 60],
    [49, 53, 56],
    [56, 60, 63],
    [51, 55, 58],
  ];
  for (let bar = 0; bar < 4; bar += 1) {
    for (const key of chords[bar % chords.length]!) {
      addNote(project, hook, pad.id, {
        key,
        start: bar * 16 * TICKS_PER_STEP,
        length: 16 * TICKS_PER_STEP,
        velocity: 0.4,
      });
    }
  }

  for (let bar = 0; bar < 16; bar += 4) makeClip(project, beat, 0, bar, 4);
  for (let bar = 4; bar < 16; bar += 4) makeClip(project, bassPattern, 2, bar, 4);
  for (let bar = 8; bar < 16; bar += 4) makeClip(project, hook, 3, bar, 4);
  return project;
}

function buildKit808(): Project {
  const project = blankProject('808 starter', 140);
  const channels = addKit(project, 'kit-808');
  const kick = channels[0]!;
  const snare = channels[1]!;
  const clap = channels[2]!;
  const hatClosed = channels[3]!;
  const hatOpen = channels[4]!;

  const sub = createChannel(project, {
    name: 'Sub Bass',
    mixerTrack: 5,
    color: '#5b9bd5',
    rootKey: 33,
    synth: {
      wave: 'sine',
      cutoff: 400,
      resonance: 0.05,
      envAmount: 0.2,
      attack: 0.004,
      hold: 0,
      decay: 0.3,
      sustain: 0.7,
      release: 0.1,
      gain: 0.8,
      detune: 0,
      octave: -1,
    },
  });

  const beat = createPattern(project, 'Beat');
  const bassPattern = createPattern(project, 'Bass');
  project.selectedPatternId = beat.id;

  const kickSteps: number[] = [];
  const snareSteps: number[] = [];
  const clapSteps: number[] = [];
  const hatSteps: number[] = [];
  const openSteps: number[] = [];
  for (let bar = 0; bar < 4; bar += 1) {
    const base = bar * 16;
    kickSteps.push(base, base + 7, base + 10);
    if (bar % 2 === 1) kickSteps.push(base + 14);
    snareSteps.push(base + 4, base + 12);
    clapSteps.push(base + 4, base + 12);
    for (let step = 0; step < 16; step += 1) hatSteps.push(base + step);
    openSteps.push(base + 14);
  }
  addSteps(project, beat, kick, kickSteps, 0.95);
  addSteps(project, beat, snare, snareSteps, 0.85);
  addSteps(project, beat, clap, clapSteps, 0.5);
  addSteps(project, beat, hatClosed, hatSteps, 0.4);
  addSteps(project, beat, hatOpen, openSteps, 0.4);

  addLine(
    project,
    bassPattern,
    sub,
    [
      [0, 33, 6], [8, 33, 4], [14, 36, 2],
      [16, 33, 6], [24, 33, 4], [30, 38, 2],
      [32, 31, 6], [40, 31, 4], [46, 34, 2],
      [48, 33, 6], [56, 33, 4], [62, 36, 2],
    ],
    0.9,
  );

  for (let bar = 0; bar < 16; bar += 4) makeClip(project, beat, 0, bar, 4);
  for (let bar = 0; bar < 16; bar += 4) makeClip(project, bassPattern, 2, bar, 4);
  return project;
}

function buildKitTrap(): Project {
  const project = blankProject('Trap starter', 140);
  const channels = addKit(project, 'kit-trap');
  const kick = channels[0]!;
  const snare = channels[1]!;
  const shaker = channels[2]!;
  const ride = channels[3]!;
  const zap = channels[4]!;

  const beat = createPattern(project, 'Beat');
  project.selectedPatternId = beat.id;

  const kickSteps: number[] = [];
  const snareSteps: number[] = [];
  const shakerSteps: number[] = [];
  const rideSteps: number[] = [];
  const zapSteps: number[] = [];
  for (let bar = 0; bar < 4; bar += 1) {
    const base = bar * 16;
    kickSteps.push(base, base + 7, base + 10);
    if (bar % 2 === 1) kickSteps.push(base + 14);
    snareSteps.push(base + 4, base + 12);
    for (let step = 0; step < 16; step += 1) shakerSteps.push(base + step);
    for (let step = 0; step < 16; step += 2) rideSteps.push(base + step);
    if (bar % 2 === 1) zapSteps.push(base + 15);
  }
  addSteps(project, beat, kick, kickSteps, 0.95);
  addSteps(project, beat, snare, snareSteps, 0.85);
  addSteps(project, beat, shaker, shakerSteps, 0.35);
  addSteps(project, beat, ride, rideSteps, 0.25);
  addSteps(project, beat, zap, zapSteps, 0.55);

  for (let bar = 0; bar < 16; bar += 4) makeClip(project, beat, 0, bar, 4);
  return project;
}

/** Build a fresh project for a template id. Never returns a shared object. */
export function createFromTemplate(id: TemplateId): Project {
  if (id === 'demo') return createProject('DAWpup Demo');
  if (id === 'dnb') return buildDnb();
  if (id === 'kit-808') return buildKit808();
  if (id === 'kit-trap') return buildKitTrap();
  return buildEmpty();
}
