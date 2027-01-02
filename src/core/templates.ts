import { createChannel, createPattern, createProject, normalizeProject } from './project';
import { addNote } from './notes';
import { createFx } from './fx';
import { allocId } from './util';
import { TICKS_PER_BAR, TICKS_PER_STEP } from './constants';
import type { Channel, FxType, Pattern, Project } from './types';
import { SAMPLE_KITS } from './sampleKits';

export type TemplateId = 'empty' | 'demo' | 'dnb' | 'kit-808' | 'kit-trap' | 'house' | 'acid-techno';

export interface ProjectTemplate {
  id: TemplateId;
  name: string;
  description: string;
}

export const PROJECT_TEMPLATES: ProjectTemplate[] = [
  { id: 'empty', name: 'Empty project', description: 'One synth channel and one pattern - a clean slate' },
  { id: 'demo', name: 'DAWpup demo song', description: 'The bundled demo arrangement with drums, bass, lead and pads' },
  { id: 'dnb', name: 'DnB starter', description: '174 BPM liquid drum and bass loop: 2-step drums, rolling 808/reese sub bass and pads' },
  { id: 'kit-808', name: '808 starter', description: '140 BPM trap: 808 kit, syncopated beat, 1/32 hat rolls and an 808 sub bass line' },
  { id: 'kit-trap', name: 'Trap starter', description: '140 BPM dark trap: punchy kit, shaker rolls, laser FX and an acid dark lead' },
  { id: 'house', name: 'House starter', description: '124 BPM deep house: four-on-the-floor 909 drums, offbeat open hats, chord stabs and bass' },
  { id: 'acid-techno', name: 'Acid Techno starter', description: '132 BPM acid techno: driving 909 kick, squelching Acid 303 bassline and hypnotic synth stab' },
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
  const pad = createChannel(project, {
    name: 'Jungle Pad',
    mixerTrack: 5,
    color: '#9b7ad6',
    rootKey: 60,
    synth: {
      model: 'supersaw',
      wave: 'saw',
      cutoff: 2400,
      resonance: 0.15,
      envAmount: 0.45,
      attack: 0.4,
      hold: 0.2,
      decay: 0.9,
      sustain: 0.75,
      release: 1.2,
      gain: 0.35,
      detune: 18,
      octave: 0,
    },
  });
  const bass = createChannel(project, {
    name: 'Sub + Reese',
    mixerTrack: 3,
    color: '#5b9bd5',
    rootKey: 45,
    synth: {
      model: 'wavetable',
      wave: 'saw',
      wtTable: 8,
      wtPos: 0.42,
      wtWarpMode: 0,
      wtWarp: 0.25,
      wtSub: 0.65,
      wtNoise: 0,
      wtUnison: 3,
      cutoff: 380,
      resonance: 0.28,
      envAmount: 0.55,
      attack: 0.003,
      hold: 0,
      decay: 0.24,
      sustain: 0.62,
      release: 0.1,
      gain: 0.88,
      detune: 16,
      octave: -1,
    },
  });
  const lead = createChannel(project, {
    name: 'Liquid Hook',
    mixerTrack: 4,
    color: '#d06fa8',
    rootKey: 72,
    synth: {
      model: 'wavetable',
      wave: 'saw',
      wtTable: 2,
      wtPos: 0.28,
      wtWarpMode: 1,
      wtWarp: 0.35,
      wtSub: 0.15,
      wtNoise: 0.04,
      wtUnison: 2,
      cutoff: 3400,
      resonance: 0.24,
      envAmount: 0.65,
      attack: 0.004,
      hold: 0,
      decay: 0.22,
      sustain: 0.48,
      release: 0.24,
      gain: 0.48,
      detune: 9,
      octave: 0,
    },
  });

  addFx(project, 0, ['compressor']);
  addFx(project, 1, ['compressor', 'reverb']);
  addFx(project, 3, ['wavefolder', 'ott']);
  addFx(project, 4, ['chorus', 'reverb', 'delay']);
  addFx(project, 5, ['chorus', 'reverb']);

  const beat = createPattern(project, 'Beat');
  const bassPattern = createPattern(project, 'Bass');
  const hook = createPattern(project, 'Hook');
  project.selectedPatternId = beat.id;

  // 174 BPM Liquid DnB 2-step: kick 1 + 3.5, snare 2 + 4, crisp 16th ghost snares, rolling hats and rides.
  const kickSteps: number[] = [];
  const snareSteps: number[] = [];
  const ghostSteps: number[] = [];
  const openSteps: number[] = [];
  const rideSteps: number[] = [];
  for (let bar = 0; bar < 4; bar += 1) {
    const base = bar * 16;
    kickSteps.push(base, base + 10);
    if (bar % 2 === 1) kickSteps.push(base + 14);
    snareSteps.push(base + 4, base + 12);
    ghostSteps.push(base + 7, base + 15);
    for (let step = 0; step < 16; step += 1) {
      if (step === 4 || step === 12) continue;
      const accent = step % 4 === 2 ? 0.58 : step % 2 === 1 ? 0.34 : 0.44;
      addNote(project, beat, hatClosed.id, {
        key: hatClosed.rootKey,
        start: (base + step) * TICKS_PER_STEP,
        length: TICKS_PER_STEP,
        velocity: accent,
      });
    }
    openSteps.push(base + 6, base + 14);
    for (let step = 2; step < 16; step += 4) rideSteps.push(base + step);
  }
  addSteps(project, beat, kick, kickSteps, 0.95);
  addSteps(project, beat, snare, snareSteps, 0.9);
  addSteps(project, beat, snare, ghostSteps, 0.32);
  addSteps(project, beat, hatOpen, openSteps, 0.55);
  addSteps(project, beat, ride, rideSteps, 0.3);

  // F-minor liquid DnB rolling bass (E1/F1/A1/Bb1/B2/C2/Rolling skip pattern).
  addLine(
    project,
    bassPattern,
    bass,
    [
      [0, 29, 3], [4, 29, 3], [8, 32, 2], [11, 36, 2], [14, 34, 2],
      [16, 29, 3], [20, 29, 3], [24, 32, 2], [27, 36, 2], [30, 32, 2],
      [32, 27, 3], [36, 27, 3], [40, 30, 2], [43, 34, 2], [46, 36, 2],
      [48, 29, 3], [52, 29, 3], [56, 32, 2], [59, 36, 2], [62, 39, 2],
    ],
    0.94,
  );

  // Syncopated DnB hook in F minor.
  addLine(
    project,
    hook,
    lead,
    [
      [0, 77, 2], [3, 80, 2], [6, 77, 1.5], [8, 75, 2.5], [12, 72, 2], [14, 75, 1.5],
      [16, 77, 2], [19, 84, 2], [22, 80, 1.5], [24, 77, 2.5], [28, 75, 2], [30, 72, 1.5],
      [32, 75, 2], [35, 77, 2], [38, 75, 1.5], [40, 72, 2.5], [44, 68, 2], [46, 72, 1.5],
      [48, 77, 2], [51, 80, 2], [54, 84, 1.5], [56, 87, 3], [60, 84, 2], [62, 80, 1.5],
    ],
    0.82,
  );

  const chords: number[][] = [
    [53, 56, 60, 65],
    [49, 53, 56, 60],
    [56, 60, 63, 68],
    [51, 55, 58, 63],
  ];
  for (let bar = 0; bar < 4; bar += 1) {
    for (const key of chords[bar % chords.length]!) {
      addNote(project, hook, pad.id, {
        key,
        start: bar * 16 * TICKS_PER_STEP,
        length: 16 * TICKS_PER_STEP,
        velocity: 0.42,
      });
    }
  }

  for (let bar = 0; bar < 16; bar += 4) makeClip(project, beat, 0, bar, 4);
  for (let bar = 0; bar < 16; bar += 4) makeClip(project, bassPattern, 2, bar, 4);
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
    name: '808 Sub Bass',
    mixerTrack: 5,
    color: '#5b9bd5',
    rootKey: 33,
    synth: {
      model: 'acid',
      wave: 'square',
      cutoff: 320,
      resonance: 0.45,
      envAmount: 0.45,
      attack: 0.004,
      hold: 0,
      decay: 0.3,
      sustain: 0.72,
      release: 0.1,
      gain: 0.8,
      detune: 2,
      octave: -1,
    },
  });

  addFx(project, 0, ['wavefolder']);
  addFx(project, 5, ['wavefolder', 'ott']);
  addFx(project, 2, ['reverb']);

  const beat = createPattern(project, 'Beat');
  const bassPattern = createPattern(project, 'Bass');
  project.selectedPatternId = beat.id;

  // Classic Trap 140 BPM beat: 808 start + syncopated kicks, tight snare/clap on 2 & 4,
  // hi-hats with 1/32nd and 1/32-triplet rolls, open hat accents.
  const kickSteps: number[] = [];
  const snareSteps: number[] = [];
  const clapSteps: number[] = [];
  const openSteps: number[] = [];
  for (let bar = 0; bar < 4; bar += 1) {
    const base = bar * 16;
    kickSteps.push(base, base + 7, base + 10);
    if (bar % 2 === 1) kickSteps.push(base + 14);
    snareSteps.push(base + 4, base + 12);
    clapSteps.push(base + 4, base + 12);
    openSteps.push(base + 14);
  }
  addSteps(project, beat, kick, kickSteps, 0.95);
  addSteps(project, beat, snare, snareSteps, 0.85);
  addSteps(project, beat, clap, clapSteps, 0.5);
  addSteps(project, beat, hatOpen, openSteps, 0.4);

  // 16th hats on beats 1-2, 1/32nd rolls on 3-4 and every 4th bar.
  for (let bar = 0; bar < 4; bar += 1) {
    const base = bar * 16;
    for (let step = 0; step < 8; step += 1) {
      addNote(project, beat, hatClosed.id, {
        key: hatClosed.rootKey,
        start: (base + step) * TICKS_PER_STEP,
        length: TICKS_PER_STEP,
        velocity: step % 4 === 0 ? 0.42 : 0.34,
      });
    }
    for (let step = 8; step < 16; step += 1) {
      const subdivisions = bar === 3 && step >= 12 ? 3 : 2;
      const stepTicks = TICKS_PER_STEP / subdivisions;
      for (let k = 0; k < subdivisions; k += 1) {
        addNote(project, beat, hatClosed.id, {
          key: hatClosed.rootKey,
          start: (base + step) * TICKS_PER_STEP + k * stepTicks,
          length: stepTicks,
          velocity: (k === 0 ? 0.44 : 0.3) + (bar === 3 ? 0.08 : 0),
        });
      }
    }
  }

  // 808 bass line in F minor with authentic octave glides.
  addLine(
    project,
    bassPattern,
    sub,
    [
      [0, 29, 16], [16, 29, 6], [22, 29, 2], [24, 32, 6], [30, 34, 2],
      [32, 27, 14], [46, 29, 2], [48, 29, 8], [56, 32, 4], [60, 34, 4],
    ],
    0.92,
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
  const darkLead = createChannel(project, {
    name: 'Dark Lead',
    mixerTrack: 5,
    color: '#d06fa8',
    rootKey: 72,
    synth: {
      model: 'acid',
      wave: 'square',
      cutoff: 1400,
      resonance: 0.5,
      envAmount: 0.7,
      attack: 0.003,
      hold: 0,
      decay: 0.25,
      sustain: 0.35,
      release: 0.18,
      gain: 0.55,
      detune: 4,
      octave: 0,
    },
  });

  addFx(project, 5, ['reverb', 'delay']);
  addFx(project, 0, ['compressor']);

  const beat = createPattern(project, 'Beat');
  const leadPattern = createPattern(project, 'Lead');
  project.selectedPatternId = beat.id;

  const kickSteps: number[] = [];
  const snareSteps: number[] = [];
  const rideSteps: number[] = [];
  const zapSteps: number[] = [];
  for (let bar = 0; bar < 4; bar += 1) {
    const base = bar * 16;
    kickSteps.push(base, base + 7, base + 10);
    if (bar % 2 === 1) kickSteps.push(base + 14);
    snareSteps.push(base + 4, base + 12);
    for (let step = 0; step < 16; step += 2) rideSteps.push(base + step);
    if (bar % 2 === 1) zapSteps.push(base + 15);
  }
  addSteps(project, beat, kick, kickSteps, 0.95);
  addSteps(project, beat, snare, snareSteps, 0.86);
  addSteps(project, beat, ride, rideSteps, 0.28);
  addSteps(project, beat, zap, zapSteps, 0.55);

  for (let bar = 0; bar < 4; bar += 1) {
    const base = bar * 16;
    for (let step = 0; step < 16; step += 1) {
      addNote(project, beat, shaker.id, {
        key: shaker.rootKey,
        start: (base + step) * TICKS_PER_STEP,
        length: TICKS_PER_STEP * 0.75,
        velocity: step % 2 === 0 ? 0.36 : 0.24,
      });
    }
  }

  addLine(
    project,
    leadPattern,
    darkLead,
    [
      [0, 72, 4], [6, 75, 2], [10, 74, 4], [14, 70, 2],
      [16, 68, 4], [22, 72, 2], [26, 75, 4], [30, 72, 2],
      [32, 65, 4], [38, 68, 2], [42, 72, 4], [46, 74, 2],
      [48, 75, 4], [54, 72, 2], [58, 70, 4], [62, 68, 2],
    ],
    0.82,
  );

  for (let bar = 0; bar < 16; bar += 4) makeClip(project, beat, 0, bar, 4);
  for (let bar = 4; bar < 16; bar += 4) makeClip(project, leadPattern, 2, bar, 4);
  return project;
}

function buildHouse(): Project {
  const project = blankProject('House starter', 124);
  const channels = addKit(project, 'kit-909');
  const kick = channels[0]!;
  const snare = channels[1]!;
  const clap = channels[2]!;
  const hatClosed = channels[3]!;
  const hatOpen = channels[4]!;

  const bass = createChannel(project, {
    name: 'Deep Bass',
    mixerTrack: 8,
    color: '#5b9bd5',
    rootKey: 45,
    synth: {
      model: 'pluck',
      wave: 'saw',
      cutoff: 650,
      resonance: 0.25,
      envAmount: 0.55,
      attack: 0.003,
      hold: 0,
      decay: 0.22,
      sustain: 0.45,
      release: 0.12,
      gain: 0.85,
      detune: 3,
      octave: -1,
    },
  });

  const stab = createChannel(project, {
    name: 'Chord Stab',
    mixerTrack: 9,
    color: '#d06fa8',
    rootKey: 60,
    synth: {
      model: 'supersaw',
      wave: 'saw',
      cutoff: 3200,
      resonance: 0.18,
      envAmount: 0.65,
      attack: 0.004,
      hold: 0,
      decay: 0.25,
      sustain: 0.25,
      release: 0.28,
      gain: 0.42,
      detune: 14,
      octave: 0,
    },
  });

  addFx(project, 8, ['chorus', 'ott']);
  addFx(project, 9, ['chorus', 'reverb', 'delay']);

  const beat = createPattern(project, 'Beat');
  const bassPattern = createPattern(project, 'Bass');
  const chords = createPattern(project, 'Chords');
  project.selectedPatternId = beat.id;

  for (let bar = 0; bar < 4; bar += 1) {
    const base = bar * 16;
    for (let step = 0; step < 16; step += 4) {
      addNote(project, beat, kick.id, { key: kick.rootKey, start: (base + step) * TICKS_PER_STEP, length: TICKS_PER_STEP, velocity: 0.95 });
      addNote(project, beat, hatOpen.id, { key: hatOpen.rootKey, start: (base + step + 2) * TICKS_PER_STEP, length: TICKS_PER_STEP, velocity: 0.55 });
    }
    addSteps(project, beat, clap, [base + 4, base + 12], 0.75);
    addSteps(project, beat, snare, [base + 4, base + 12], 0.4);
    for (let step = 0; step < 16; step += 1) {
      if (step % 4 === 2) continue;
      addNote(project, beat, hatClosed.id, {
        key: hatClosed.rootKey,
        start: (base + step) * TICKS_PER_STEP,
        length: TICKS_PER_STEP,
        velocity: step % 2 === 0 ? 0.42 : 0.28,
      });
    }
  }

  addLine(
    project,
    bassPattern,
    bass,
    [
      [2, 33, 2], [6, 33, 2], [10, 36, 2], [14, 33, 2],
      [18, 33, 2], [22, 33, 2], [26, 38, 2], [30, 36, 2],
      [34, 31, 2], [38, 31, 2], [42, 34, 2], [46, 31, 2],
      [50, 33, 2], [54, 33, 2], [58, 36, 2], [62, 38, 2],
    ],
    0.88,
  );

  const chordNotes: number[][] = [
    [57, 60, 64], [53, 57, 60], [60, 64, 67], [55, 59, 62],
  ];
  for (let bar = 0; bar < 4; bar += 1) {
    for (const hit of [2, 6, 10, 14]) {
      for (const key of chordNotes[bar % chordNotes.length]!) {
        addNote(project, chords, stab.id, {
          key,
          start: (bar * 16 + hit) * TICKS_PER_STEP,
          length: 2 * TICKS_PER_STEP,
          velocity: 0.68,
        });
      }
    }
  }

  for (let bar = 0; bar < 16; bar += 4) makeClip(project, beat, 0, bar, 4);
  for (let bar = 0; bar < 16; bar += 4) makeClip(project, bassPattern, 2, bar, 4);
  for (let bar = 4; bar < 16; bar += 4) makeClip(project, chords, 3, bar, 4);
  return project;
}

function buildAcidTechno(): Project {
  const project = blankProject('Acid Techno starter', 132);
  const channels = addKit(project, 'kit-909');
  const kick = channels[0]!;
  const snare = channels[1]!;
  const clap = channels[2]!;
  const hatClosed = channels[3]!;
  const hatOpen = channels[4]!;

  const acid = createChannel(project, {
    name: 'Acid 303',
    mixerTrack: 8,
    color: '#e6a23c',
    rootKey: 45,
    synth: {
      model: 'acid',
      wave: 'saw',
      cutoff: 420,
      resonance: 0.84,
      envAmount: 0.88,
      attack: 0.002,
      hold: 0,
      decay: 0.24,
      sustain: 0.16,
      release: 0.08,
      gain: 0.72,
      detune: 2,
      octave: -1,
    },
  });

  const stab = createChannel(project, {
    name: 'Hypno Stab',
    mixerTrack: 9,
    color: '#9b7ad6',
    rootKey: 60,
    synth: {
      model: 'wavetable',
      wave: 'saw',
      wtTable: 2,
      wtPos: 0.45,
      wtWarpMode: 2,
      wtWarp: 0.35,
      wtSub: 0.1,
      wtUnison: 2,
      cutoff: 2200,
      resonance: 0.35,
      envAmount: 0.65,
      attack: 0.004,
      hold: 0,
      decay: 0.18,
      sustain: 0.15,
      release: 0.2,
      gain: 0.4,
      detune: 12,
      octave: 0,
    },
  });

  addFx(project, 8, ['wavefolder', 'ott', 'delay']);
  addFx(project, 9, ['delay', 'reverb']);

  const beat = createPattern(project, 'Beat');
  const acidPattern = createPattern(project, 'Acid');
  const stabPattern = createPattern(project, 'Stab');
  project.selectedPatternId = beat.id;

  for (let bar = 0; bar < 4; bar += 1) {
    const base = bar * 16;
    for (let step = 0; step < 16; step += 4) {
      addNote(project, beat, kick.id, { key: kick.rootKey, start: (base + step) * TICKS_PER_STEP, length: TICKS_PER_STEP, velocity: 0.96 });
      addNote(project, beat, hatOpen.id, { key: hatOpen.rootKey, start: (base + step + 2) * TICKS_PER_STEP, length: TICKS_PER_STEP, velocity: 0.56 });
    }
    addSteps(project, beat, clap, [base + 4, base + 12], 0.72);
    addSteps(project, beat, snare, [base + 4, base + 12], 0.35);
    for (let step = 0; step < 16; step += 1) {
      if (step % 4 === 2) continue;
      addNote(project, beat, hatClosed.id, {
        key: hatClosed.rootKey,
        start: (base + step) * TICKS_PER_STEP,
        length: TICKS_PER_STEP,
        velocity: step % 2 === 0 ? 0.44 : 0.3,
      });
    }
  }

  addLine(
    project,
    acidPattern,
    acid,
    [
      [0, 41, 2], [2, 41, 1], [3, 45, 2], [6, 41, 2], [8, 48, 2], [11, 46, 2], [14, 41, 2],
      [16, 41, 2], [18, 44, 1], [19, 48, 2], [22, 41, 2], [24, 46, 2], [27, 45, 2], [30, 41, 2],
      [32, 39, 2], [34, 39, 1], [35, 43, 2], [38, 39, 2], [40, 46, 2], [43, 44, 2], [46, 39, 2],
      [48, 41, 2], [50, 41, 1], [51, 45, 2], [54, 48, 2], [56, 46, 2], [59, 45, 2], [62, 44, 2],
    ],
    0.92,
  );

  for (let bar = 0; bar < 4; bar += 1) {
    for (const hit of [2, 6, 10, 14]) {
      addNote(project, stabPattern, stab.id, {
        key: hit === 14 ? 72 : 65,
        start: (bar * 16 + hit) * TICKS_PER_STEP,
        length: 2 * TICKS_PER_STEP,
        velocity: 0.65,
      });
    }
  }

  for (let bar = 0; bar < 16; bar += 4) makeClip(project, beat, 0, bar, 4);
  for (let bar = 0; bar < 16; bar += 4) makeClip(project, acidPattern, 2, bar, 4);
  for (let bar = 4; bar < 16; bar += 4) makeClip(project, stabPattern, 3, bar, 4);
  return project;
}

/** Build a fresh project for a template id. Never returns a shared object. */
export function createFromTemplate(id: TemplateId): Project {
  if (id === 'demo') return createProject('DAWpup Demo');
  if (id === 'dnb') return buildDnb();
  if (id === 'kit-808') return buildKit808();
  if (id === 'kit-trap') return buildKitTrap();
  if (id === 'house') return buildHouse();
  if (id === 'acid-techno') return buildAcidTechno();
  return buildEmpty();
}
