import { SNAP_OPTIONS, TICKS_PER_BAR, TICKS_PER_BEAT, TICKS_PER_STEP, LOW_NOTE, HIGH_NOTE, MIN_NOTE_LENGTH } from '../core/constants';
import type { SnapValue } from '../core/notes';
import { patternLengthTicks, snapTick } from '../core/notes';
import { copyNotes, duplicateOffset, pasteNotes } from '../core/clipboard';
import { applyResize, grabbedEdge, moveDelta, resizedSpan } from '../core/noteedit';
import { notesInMarquee } from '../core/selection';
import { isTypingKey } from '../core/keyboard';
import { chopNotes, humanizeNotes, legatoNotes, quantizeNotes, sliceNotesAt } from '../core/noteops';
import { inScale, scaleDefinitions, scaleLabel, type ScaleName } from '../core/scales';
import { openMenu, type MenuItem } from './menu';
import { installPinch } from './gestures';
import type { Channel, Note } from '../core/types';
import { clamp, isBlackKey, noteName } from '../core/util';
import type { AppCtx } from '../app/actions';
import { Panel, label, roundRect } from './canvas';
import { el } from './dom';
import { iconButton, iconTextButton } from './icons';
import { C, mix, rgba } from './theme';
import { formatBarBeat } from './format';
import { promptText } from './dialog';

const LAY = {
  keyboardW: 58,
  rulerH: 22,
  velocityH: 68,
  noteH: 12,
};

type Tool = 'draw' | 'paint' | 'delete' | 'mute' | 'select';
type DragKind = 'move' | 'resize' | 'resize-left' | 'marquee' | 'velocity' | 'pan' | 'erase' | 'mute' | 'paint' | 'stretch' | 'vscroll' | 'vzoom' | 'hscroll' | null;

/** Deterministic PRNG so Humanize can remember/reproduce a seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface DragState {
  kind: DragKind;
  startX: number;
  startY: number;
  startTick: number;
  anchorId: number | null;
  original: Map<number, { start: number; length: number; key: number }>;
  marquee: { tickA: number; tickB: number; keyA: number; keyB: number } | null;
  panStart: { scrollX: number; topKey: number; noteH: number };
  /** Selection box starts from the pre-drag selection. */
  additive: boolean;
  baseSelection: Set<number>;
  moved: boolean;
  /** Ctrl-click on a note: toggled on release when the pointer didn't move. */
  pressNoteId: number | null;
  /** Notes already erased/toggled so a drag over them doesn't repeat. */
  visited: Set<number>;
  /** Tick:key cells already painted by a Paint drag. */
  paintedCells: Set<string>;
  /** +1/-1: which end cap of the vertical scrollbar a zoom drag grabbed. */
  zoomDir: number;
}

export class PianoRollPanel extends Panel {
  private readonly app: AppCtx;
  private tool: Tool = 'draw';
  private pxPerTick = 0.4;
  private scrollX = 0;
  private topKey = 84;
  private velocityLane = true;
  private scale: ScaleName = 'off';
  private scaleRoot = 0;
  private ghostNotes = false;
  private noteNames = false;
  private ghostOpacity = 0.3;
  private quantizeStrength = 1;
  private legatoOverlap = 0;
  private humanizeLevel: 'subtle' | 'normal' | 'loose' = 'normal';
  private humanizeSeed = 1;
  private viewSaveTimer: number | null = null;
  private verticalWheelAccum = 0;
  private drag: DragState | null = null;
  private hover: { tick: number; key: number; noteId: number | null; edge: 'left' | 'right' | null } | null = null;
  /** Row height in CSS px - changed by the right-hand scrollbar edges (vertical zoom). */
  private noteH = 12;
  private snap: SnapValue = '1/16';
  private noteLengthSnap: SnapValue = '1/16';
  private channelSelect: HTMLSelectElement;
  private snapSelect: HTMLSelectElement;
  private noteLengthSelect: HTMLSelectElement;
  private toolButtons: Record<Tool, HTMLButtonElement> = {} as Record<Tool, HTMLButtonElement>;
  private velocityBtn: HTMLButtonElement;
  private lastChannelId: number | null = null;
  private lastSelectionSignature = '';
  private lastInsert: { x: number; y: number; tick: number; key: number; noteId: number; noteStart: number; noteKey: number } | null = null;
  /** FL-style: the last placed note sets the length/velocity for the next one. */
  private lastNoteLength: number | null = null;
  private lastNoteVelocity: number | null = null;
  private lastDragDebug: Record<string, number | string> | null = null;
  constructor(app: AppCtx) {
    const channelSelect = el('select', { className: 'pr-select', title: 'Target channel' });
    const snapSelect = el('select', { className: 'pr-select', title: 'Piano roll snap' });
    for (const option of SNAP_OPTIONS) {
      if (option.label === 'None') continue;
      const opt = document.createElement('option');
      opt.value = option.label;
      opt.textContent = option.label;
      opt.title = option.ticks === 0 ? 'No snapping' : `Snap to ${option.label} note grid`;
      snapSelect.append(opt);
    }
    const noteLengthSelect = el('select', { className: 'pr-select pr-note-length', title: 'Note length (new notes)' });
    for (const option of SNAP_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = option.label;
      opt.textContent = option.label === 'None' ? 'Len: auto' : `Len: ${option.label}`;
      opt.title = option.ticks === 0 ? 'New notes use the piano roll snap' : `New notes are ${option.label} long`;
      noteLengthSelect.append(opt);
    }
    const drawBtn = iconTextButton('pencil', 'Draw', { className: 'tool-btn is-active', title: 'Draw (P): click adds, drag moves, right-click/right-drag deletes, Ctrl+drag selects' });
    const paintBtn = iconTextButton('brush', 'Paint', { className: 'tool-btn', title: 'Paint (B): drag to paint a run of notes, right-drag deletes' });
    const deleteBtn = iconTextButton('erase', 'Delete', { className: 'tool-btn', title: 'Delete (D): click or drag notes to delete them' });
    const muteBtn = el('button', { className: 'tool-btn', text: 'M Mute', title: 'Mute (T): click or drag notes to mute/unmute, right-click deletes', type: 'button' });
    const selectBtn = iconTextButton('select', 'Select', { className: 'tool-btn', title: 'Select (E): drag a box, Shift adds/removes notes' });
    const velBtn = el('button', { className: 'tool-btn is-active', text: 'VEL', title: 'Velocity lane', type: 'button' });
    const toolsBtn = iconTextButton('gear', 'Tools', { className: 'tool-btn', title: 'Quantize, humanize, legato, slice, scale and ghost notes' });
    toolsBtn.addEventListener('click', (event) => openMenu(this.toolsMenu(), event.clientX, event.clientY));
    const zoomOut = iconButton('minus', { className: 'tiny', title: 'Zoom out' });
    const zoomIn = iconButton('plus', { className: 'tiny', title: 'Zoom in' });
    const closeBtn = iconButton('close', { className: 'tiny', title: 'Close piano roll (Esc)' });

    super({
      title: 'Piano Roll',
      className: 'pianoroll-panel',
      actions: [channelSelect, snapSelect, noteLengthSelect, drawBtn, paintBtn, deleteBtn, muteBtn, selectBtn, velBtn, toolsBtn, zoomOut, zoomIn, closeBtn],
    });
    this.app = app;
    installPinch(this.overlayCanvas, {
      zoom: (factor) => this.zoomBy(factor),
      pan: (dx, dy) => {
        this.scrollX = Math.max(0, this.scrollX - dx / Math.max(0.02, this.pxPerTick));
        this.topKey = clamp(this.topKey + dy / this.noteH, 12, HIGH_NOTE - 1);
        this.markDirty();
      },
    });
    this.channelSelect = channelSelect;
    this.snapSelect = snapSelect;
    this.noteLengthSelect = noteLengthSelect;
    this.velocityBtn = velBtn;
    this.toolButtons = { draw: drawBtn, paint: paintBtn, delete: deleteBtn, mute: muteBtn, select: selectBtn };
    const settings = app.store.settings;
    this.tool = settings.pianoTool;
    this.velocityLane = settings.pianoVelocityLane;
    this.scale = settings.pianoScale;
    this.scaleRoot = settings.pianoScaleRoot;
    this.ghostNotes = settings.ghostNotes;
    this.noteNames = settings.pianoNoteNames;
    this.ghostOpacity = settings.pianoGhostOpacity;
    this.quantizeStrength = settings.pianoQuantizeStrength;
    this.legatoOverlap = settings.pianoLegatoOverlap;
    this.humanizeLevel = settings.pianoHumanizeLevel;
    this.humanizeSeed = settings.pianoHumanizeSeed;
    this.snap = settings.pianoRollSnap;
    this.noteLengthSnap = settings.pianoRollNoteLength;
    snapSelect.value = this.snap;
    noteLengthSelect.value = this.noteLengthSnap;

    channelSelect.addEventListener('change', () => {
      const id = Number(channelSelect.value);
      if (Number.isFinite(id)) app.store.openPianoRoll(id);
    });
    snapSelect.addEventListener('change', () => {
      this.snap = snapSelect.value as SnapValue;
      app.store.updateSettings({ pianoRollSnap: this.snap });
    });
    noteLengthSelect.addEventListener('change', () => {
      this.noteLengthSnap = noteLengthSelect.value as SnapValue;
      // Picking a length explicitly overrides the last placed note.
      this.lastNoteLength = null;
      app.store.updateSettings({ pianoRollNoteLength: this.noteLengthSnap });
    });
    for (const [tool, btn] of Object.entries(this.toolButtons)) {
      btn.addEventListener('click', () => this.setTool(tool as Tool));
    }
    velBtn.addEventListener('click', () => {
      this.velocityLane = !this.velocityLane;
      app.store.updateSettings({ pianoVelocityLane: this.velocityLane });
      this.syncToggles();
      this.markDirty();
    });
    zoomIn.addEventListener('click', () => this.zoomBy(1.3));
    zoomOut.addEventListener('click', () => this.zoomBy(1 / 1.3));
    closeBtn.addEventListener('click', () => app.store.closePianoRoll());

    app.store.on((topic) => {
      if (topic === 'status') return;
      if (topic === 'transport') {
        this.markOverlay();
        return;
      }
      if (topic === 'selection') {
        // Clip/channel selections share the 'selection' topic with note
        // selection; only repaint when the visible lane or its note selection
        // actually changed.
        const selection = `${this.targetChannelId()}|${[...app.store.selectedNoteIds].join(',')}`;
        if (selection === this.lastSelectionSignature) {
          this.markOverlay();
          return;
        }
        this.lastSelectionSignature = selection;
      }
      const channelId = this.targetChannelId();
      if (channelId !== this.lastChannelId) {
        this.lastChannelId = channelId;
        if (channelId === null || !this.loadChannelView(channelId)) this.zoomToFit();
        this.markDirty();
      }
      this.syncToggles();
      this.syncSettings();
      this.refreshChannelSelect();
      this.markDirty();
    });
    this.refreshChannelSelect();
  }

  /** Restore a channel's saved zoom/scroll window (returns false when none). */
  private loadChannelView(channelId: number): boolean {
    try {
      const raw = localStorage.getItem('dawpup.pianoroll.view.v1');
      if (!raw) return false;
      const map = JSON.parse(raw) as Record<string, { pxPerTick?: number; scrollX?: number; topKey?: number; noteH?: number }>;
      const view = map[String(channelId)];
      if (!view) return false;
      if (typeof view.pxPerTick === 'number' && Number.isFinite(view.pxPerTick)) this.pxPerTick = clamp(view.pxPerTick, 0.02, 3);
      if (typeof view.scrollX === 'number' && Number.isFinite(view.scrollX)) this.scrollX = Math.max(0, view.scrollX);
      if (typeof view.topKey === 'number' && Number.isFinite(view.topKey)) this.topKey = clamp(view.topKey, 12, HIGH_NOTE - 1);
      if (typeof view.noteH === 'number' && Number.isFinite(view.noteH)) this.noteH = clamp(view.noteH, 6, 24);
      return true;
    } catch {
      return false;
    }
  }

  private scheduleViewSave(): void {
    if (this.viewSaveTimer !== null) window.clearTimeout(this.viewSaveTimer);
    this.viewSaveTimer = window.setTimeout(() => {
      this.viewSaveTimer = null;
      const channelId = this.targetChannelId();
      if (channelId === null) return;
      try {
        const raw = localStorage.getItem('dawpup.pianoroll.view.v1');
        const map = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        map[String(channelId)] = {
          pxPerTick: this.pxPerTick,
          scrollX: this.scrollX,
          topKey: this.topKey,
          noteH: this.noteH,
        };
        localStorage.setItem('dawpup.pianoroll.view.v1', JSON.stringify(map));
      } catch {
        // View persistence is best-effort.
      }
    }, 300);
  }

  /** Keep the header controls in step with persisted settings (global snap, profile import). */
  private syncSettings(): void {
    const settings = this.app.store.settings;
    if (this.tool !== settings.pianoTool) this.tool = settings.pianoTool;
    if (this.velocityLane !== settings.pianoVelocityLane) this.velocityLane = settings.pianoVelocityLane;
    if (this.scale !== settings.pianoScale) this.scale = settings.pianoScale;
    if (this.scaleRoot !== settings.pianoScaleRoot) this.scaleRoot = settings.pianoScaleRoot;
    if (this.ghostNotes !== settings.ghostNotes) this.ghostNotes = settings.ghostNotes;
    if (this.noteNames !== settings.pianoNoteNames) this.noteNames = settings.pianoNoteNames;
    if (this.ghostOpacity !== settings.pianoGhostOpacity) this.ghostOpacity = settings.pianoGhostOpacity;
    if (this.quantizeStrength !== settings.pianoQuantizeStrength) this.quantizeStrength = settings.pianoQuantizeStrength;
    if (this.legatoOverlap !== settings.pianoLegatoOverlap) this.legatoOverlap = settings.pianoLegatoOverlap;
    if (this.humanizeLevel !== settings.pianoHumanizeLevel) this.humanizeLevel = settings.pianoHumanizeLevel;
    if (this.humanizeSeed !== settings.pianoHumanizeSeed) this.humanizeSeed = settings.pianoHumanizeSeed;
    if (this.snap !== settings.pianoRollSnap) {
      this.snap = settings.pianoRollSnap;
      this.snapSelect.value = this.snap;
    }
    if (this.noteLengthSnap !== settings.pianoRollNoteLength) {
      this.noteLengthSnap = settings.pianoRollNoteLength;
      this.noteLengthSelect.value = this.noteLengthSnap;
    }
  }

  private setTool(tool: Tool): void {
    this.tool = tool;
    this.app.store.updateSettings({ pianoTool: tool });
    this.syncToggles();
    const hints: Record<Tool, string> = {
      draw: 'Draw (P) - left-click adds · drag moves · right-click/right-drag deletes · Ctrl+drag selects · Alt bypasses snap',
      paint: 'Paint (B) - drag to paint notes · right-click/right-drag deletes · Ctrl+drag selects · Alt bypasses snap',
      delete: 'Delete (D) - click or drag notes to delete · Ctrl+drag selects',
      mute: 'Mute (T) - click or drag notes to mute/unmute · right-click deletes · Ctrl+drag selects',
      select: 'Select (E) - drag a box · Shift adds/removes · click a note, drag to move · Ctrl+drag box',
    };
    this.app.store.setHint(hints[tool]);
    this.markDirty();
  }

  /** Test hook: force a tool from the keyboard self-test. */
  setToolForTest(tool: Tool): void {
    this.setTool(tool);
  }

  /** Tick under the playhead, folded into the pattern's timeline. */
  private playheadTick(): number {
    const patternTicks = this.patternTicks();
    const raw = this.app.engine.isPlaying ? this.app.engine.positionTicks() : this.app.store.transport.position;
    return ((raw % patternTicks) + patternTicks) % patternTicks;
  }

  /** Notes a Tools command applies to: the selection, or the whole lane. */
  private targetNotes(): Note[] {
    const store = this.app.store;
    const selected = this.notes().filter((note) => store.selectedNoteIds.has(note.id));
    return selected.length > 0 ? selected : this.notes();
  }

  private applyNoteOp(label: string, operation: (notes: Note[]) => number): void {
    const notes = this.targetNotes();
    if (notes.length === 0) {
      this.app.toast(`${label}: no notes in this lane`);
      return;
    }
    let changed = 0;
    this.app.store.edit(() => {
      changed = operation(notes);
    }, label);
    this.app.toast(`${label}: ${changed} note${changed === 1 ? '' : 's'} changed`);
    this.markDirty();
  }

  /** Apply Humanize with the remembered amount + seed, then advance the seed. */
  private humanizeNotesNow(): void {
    const snap = this.snapTicks() || TICKS_PER_STEP;
    const timingDiv = this.humanizeLevel === 'subtle' ? 12 : this.humanizeLevel === 'loose' ? 4 : 6;
    const velocity = this.humanizeLevel === 'subtle' ? 0.06 : this.humanizeLevel === 'loose' ? 0.22 : 0.12;
    const rng = mulberry32(this.humanizeSeed);
    this.applyNoteOp('Humanize', (target) => humanizeNotes(target, Math.max(1, Math.round(snap / timingDiv)), velocity, rng));
    this.humanizeSeed = ((this.humanizeSeed * 1664525 + 1013904223) % 1_000_000_000) + 1;
    this.app.store.updateSettings({ pianoHumanizeSeed: this.humanizeSeed });
  }

  private toolsMenu(): MenuItem[] {
    const notes = this.targetNotes();
    const snap = this.snapTicks() || TICKS_PER_STEP;
    return [
      {
        label: `Quantize ${notes.length} note${notes.length === 1 ? '' : 's'} to 1/${Math.max(1, Math.round(TICKS_PER_BEAT / snap))} · ${Math.round(this.quantizeStrength * 100)}%`,
        shortcut: 'Q',
        disabled: notes.length === 0,
        action: () => this.applyNoteOp('Quantize', (target) => quantizeNotes(target, snap, this.quantizeStrength)),
      },
      {
        label: `Quantize strength · ${Math.round(this.quantizeStrength * 100)}%`,
        submenu: [1, 0.75, 0.5, 0.25].map((strength) => ({
          label: `${Math.round(strength * 100)}%`,
          checked: Math.abs(this.quantizeStrength - strength) < 0.01,
          action: () => {
            this.quantizeStrength = strength;
            this.app.store.updateSettings({ pianoQuantizeStrength: strength });
          },
        })),
      },
      {
        label: `Humanize (timing + velocity) · ${this.humanizeLevel}`,
        shortcut: 'H',
        disabled: notes.length === 0,
        action: () => this.humanizeNotesNow(),
      },
      {
        label: 'Humanize amount',
        submenu: (['subtle', 'normal', 'loose'] as const).map((level) => ({
          label: level === 'subtle' ? 'Subtle' : level === 'loose' ? 'Loose' : 'Normal',
          checked: this.humanizeLevel === level,
          action: () => {
            this.humanizeLevel = level;
            this.app.store.updateSettings({ pianoHumanizeLevel: level });
          },
        })),
      },
      {
        label: `Humanize seed · ${this.humanizeSeed}`,
        submenu: [
          {
            label: 'Reroll seed',
            action: () => {
              this.humanizeSeed = ((this.humanizeSeed * 1664525 + 1013904223) % 1_000_000_000) + 1;
              this.app.store.updateSettings({ pianoHumanizeSeed: this.humanizeSeed });
              this.app.toast(`Humanize seed: ${this.humanizeSeed}`);
            },
          },
          {
            label: 'Reset seed to 1',
            action: () => {
              this.humanizeSeed = 1;
              this.app.store.updateSettings({ pianoHumanizeSeed: 1 });
            },
          },
        ],
      },
      {
        label: 'Legato (extend to next note per key)',
        shortcut: 'J',
        disabled: notes.length === 0,
        action: () => this.applyNoteOp('Legato', (target) => legatoNotes(target, MIN_NOTE_LENGTH, this.legatoOverlap)),
      },
      {
        label: `Legato overlap · ${this.legatoOverlap} ticks`,
        submenu: [0, 12, 24, 48].map((overlap) => ({
          label: overlap === 0 ? 'None (butt-join)' : `${overlap} ticks`,
          checked: this.legatoOverlap === overlap,
          action: () => {
            this.legatoOverlap = overlap;
            this.app.store.updateSettings({ pianoLegatoOverlap: overlap });
          },
        })),
      },
      {
        label: 'Slice notes at playhead',
        shortcut: 'S',
        disabled: notes.length === 0,
        action: () => this.sliceAtPlayhead(),
      },
      {
        label: `Quick chop (snap ${this.snap})`,
        shortcut: 'U',
        disabled: notes.length === 0,
        action: () => this.quickChop(),
      },
      {
        label: 'Chop… (set chop size)',
        disabled: notes.length === 0,
        action: () => this.chopWithDialog(),
      },
      {
        label: 'Chop to…',
        disabled: notes.length === 0,
        submenu: [
          { label: '1 bar', action: () => this.chopNotesBy(TICKS_PER_BAR) },
          { label: '1/2 bar', action: () => this.chopNotesBy(TICKS_PER_BAR / 2) },
          { label: '1/4 bar', action: () => this.chopNotesBy(TICKS_PER_BAR / 4) },
          { label: '1/8 bar', action: () => this.chopNotesBy(TICKS_PER_BAR / 8) },
          { label: '1/16 bar', action: () => this.chopNotesBy(TICKS_PER_BAR / 16) },
        ],
      },
      { separator: true },
      {
        label: 'Ghost notes from other channels',
        checked: this.ghostNotes,
        action: () => {
          this.ghostNotes = !this.ghostNotes;
          this.app.store.updateSettings({ ghostNotes: this.ghostNotes });
          this.markDirty();
        },
      },
      {
        label: 'Note names on blocks',
        checked: this.noteNames,
        action: () => {
          this.noteNames = !this.noteNames;
          this.app.store.updateSettings({ pianoNoteNames: this.noteNames });
          this.markDirty();
        },
      },
      {
        label: `Ghost opacity · ${Math.round(this.ghostOpacity * 100)}%`,
        submenu: [0.1, 0.25, 0.5, 0.75, 1].map((opacity) => ({
          label: `${Math.round(opacity * 100)}%`,
          checked: Math.abs(this.ghostOpacity - opacity) < 0.01,
          action: () => {
            this.ghostOpacity = opacity;
            this.app.store.updateSettings({ pianoGhostOpacity: opacity });
            this.markDirty();
          },
        })),
      },
      {
        label: 'Zoom to selection',
        disabled: notes.length === 0,
        action: () => this.zoomToSelection(),
      },
      {
        label: `Scale highlight · ${scaleLabel(this.scale, this.scaleRoot)}`,
        submenu: scaleDefinitions().map((def) => ({
          label: def.label,
          checked: this.scale === def.name,
          action: () => {
            this.scale = def.name;
            this.app.store.updateSettings({ pianoScale: def.name });
            this.markDirty();
          },
        })),
      },
    ];
  }

  private sliceAtPlayhead(): void {
    const channel = this.targetChannel();
    if (!channel) return;
    const store = this.app.store;
    const lane = store.pattern.lanes[String(channel.id)];
    if (!lane) return;
    const tick = this.playheadTick();
    let slices = 0;
    store.edit((project) => {
      slices = sliceNotesAt(lane.notes, tick, () => project.nextId++, MIN_NOTE_LENGTH);
    }, 'Slice notes at playhead');
    this.app.toast(slices > 0 ? `Sliced ${slices} note${slices === 1 ? '' : 's'} at the playhead` : 'No notes cross the playhead');
    this.markDirty();
    this.markOverlay();
  }

  /** DAW Quick chop: cut every note into pieces of the current snap grid. */
  private quickChop(): void {
    this.chopNotesBy(this.snapTicks() || TICKS_PER_STEP);
  }

  private chopNotesBy(stepTicks: number): void {
    if (!Number.isFinite(stepTicks) || stepTicks <= 0) {
      this.app.toast('Chop: pick a snap value first');
      return;
    }
    const store = this.app.store;
    const pieces = this.targetNotes();
    if (pieces.length === 0) {
      this.app.toast('Chop: no notes in this lane');
      return;
    }
    let created = 0;
    store.edit((project) => {
      created = chopNotes(pieces, stepTicks, () => project.nextId++, MIN_NOTE_LENGTH);
    }, 'Chop');
    this.app.toast(created > 0 ? `Chopped into ${created} piece${created === 1 ? '' : 's'}` : 'Chop: notes are shorter than the chop size');
    this.markDirty();
  }

  private chopWithDialog(): void {
    const steps = Math.max(1, Math.round((this.snapTicks() || TICKS_PER_STEP) / TICKS_PER_STEP));
    promptText({
      title: 'Chop notes',
      label: 'Chop size in 1/16 steps (1 = one 16th, 4 = one beat)',
      value: String(steps),
      confirmLabel: 'Chop',
      validate: (value) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed >= 1 ? null : 'Enter a positive number of steps';
      },
      onAccept: (value) => this.chopNotesBy(Math.round(Number(value)) * TICKS_PER_STEP),
    });
  }

  private syncToggles(): void {
    for (const [tool, btn] of Object.entries(this.toolButtons)) btn.classList.toggle('is-active', tool === this.tool);
    this.velocityBtn.classList.toggle('is-active', this.velocityLane);
  }

  private refreshChannelSelect(): void {
    const channels = this.app.store.project.channels;
    const current = this.targetChannelId();
    if (this.channelSelect.options.length !== channels.length) {
      this.channelSelect.innerHTML = '';
      for (const channel of channels) {
        const opt = document.createElement('option');
        opt.value = String(channel.id);
        opt.textContent = channel.name;
        this.channelSelect.append(opt);
      }
    } else {
      channels.forEach((channel, index) => {
        const opt = this.channelSelect.options[index];
        if (opt && opt.textContent !== channel.name) opt.textContent = channel.name;
      });
    }
    if (current !== null) this.channelSelect.value = String(current);
  }

  private targetChannelId(): number | null {
    const store = this.app.store;
    return store.pianoRollChannelId ?? store.selectedChannelId;
  }

  private targetChannel(): Channel | undefined {
    const id = this.targetChannelId();
    return this.app.store.project.channels.find((c) => c.id === id);
  }

  private notes(): Note[] {
    const store = this.app.store;
    const channel = this.targetChannel();
    if (!channel) return [];
    return store.pattern.lanes[String(channel.id)]?.notes ?? [];
  }

  private patternTicks(): number {
    return patternLengthTicks(this.app.store.pattern);
  }

  private zoomToFit(): void {
    const width = this.width || 800;
    const ticks = this.patternTicks();
    this.pxPerTick = clamp((width - LAY.keyboardW - 24) / ticks, 0.03, 2);
    this.scrollX = 0;
    this.topKey = 79;
  }

  /** Test hook: current horizontal zoom. */
  zoomDebug(): number {
    return this.pxPerTick;
  }

  private zoomBy(factor: number): void {
    const centerTick = this.scrollX + (this.width / 2) / this.pxPerTick;
    this.pxPerTick = clamp(this.pxPerTick * factor, 0.02, 3);
    this.scrollX = Math.max(0, centerTick - (this.width - LAY.keyboardW) / 2 / this.pxPerTick);
    this.scheduleViewSave();
    this.markDirty();
  }

  /** Frame the selected notes (or the whole lane) horizontally and vertically. */
  private zoomToSelection(): void {
    const selected = this.notes().filter((note) => this.app.store.selectedNoteIds.has(note.id));
    const notes = selected.length > 0 ? selected : this.notes();
    if (notes.length === 0) {
      this.app.toast('Zoom to selection: no notes in this lane');
      return;
    }
    const minTick = Math.min(...notes.map((note) => note.start));
    const maxTick = Math.max(...notes.map((note) => note.start + note.length));
    const width = this.width || 800;
    const usable = Math.max(60, width - LAY.keyboardW - 24);
    this.pxPerTick = clamp(usable / Math.max(TICKS_PER_STEP, maxTick - minTick + TICKS_PER_STEP), 0.03, 3);
    this.scrollX = Math.max(0, minTick - TICKS_PER_STEP);
    const keys = notes.map((note) => note.key);
    const minKey = Math.min(...keys);
    const maxKey = Math.max(...keys);
    this.topKey = clamp(maxKey + 2, LOW_NOTE + 1, HIGH_NOTE - 1);
    const available = Math.max(40, (this.height || 300) - LAY.rulerH - LAY.velocityH - 8);
    this.noteH = clamp(available / Math.max(3, maxKey - minKey + 3), 6, 24);
    this.scheduleViewSave();
    this.markDirty();
  }

  private tickToX(tick: number): number {
    return LAY.keyboardW + (tick - this.scrollX) * this.pxPerTick;
  }

  private xToTick(x: number): number {
    return this.scrollX + (x - LAY.keyboardW) / this.pxPerTick;
  }

  private keyToY(key: number): number {
    return LAY.rulerH + (this.topKey - key) * this.noteH;
  }

  private yToKey(y: number): number {
    // Row-under-pointer, not nearest centre: rounding shifted half of every
    // lane by a semitone and made note insertion feel off by a few pixels.
    return this.topKey - Math.floor((y - LAY.rulerH) / this.noteH);
  }

  private visibleKeys(): number {
    const bottom = this.height - (this.velocityLane ? LAY.velocityH : 0);
    return Math.ceil((bottom - LAY.rulerH) / this.noteH);
  }

  /**
   * Right-hand vertical scrollbar: thumb position mirrors the visible key
   * window, dragging the thumb scrolls, dragging its top/bottom edge zooms the
   * row height (like other DAWs' vertical zoom handle).
   */
  private scrollbarGeometry(width: number, height: number): {
    x: number;
    w: number;
    trackY: number;
    trackH: number;
    thumbY: number;
    thumbH: number;
    minTop: number;
    maxTop: number;
  } {
    const gridBottom = height - (this.velocityLane ? LAY.velocityH : 0);
    const trackY = LAY.rulerH;
    const trackH = Math.max(1, gridBottom - LAY.rulerH);
    const total = HIGH_NOTE - LOW_NOTE + 1;
    const visible = Math.min(total, this.visibleKeys());
    const thumbH = Math.max(24, Math.min(trackH, (trackH * visible) / total));
    const minTop = 12;
    const maxTop = HIGH_NOTE - 1;
    const frac = clamp((maxTop - this.topKey) / Math.max(1, maxTop - minTop), 0, 1);
    const thumbY = trackY + frac * (trackH - thumbH);
    return { x: width - 10, w: 10, trackY, trackH, thumbY, thumbH, minTop, maxTop };
  }

  private drawScrollbar(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const geo = this.scrollbarGeometry(width, height);
    ctx.fillStyle = rgba(C.text, 0.05);
    ctx.fillRect(geo.x, geo.trackY, geo.w, geo.trackH);
    ctx.fillStyle = rgba(C.text, 0.06);
    ctx.fillRect(geo.x, geo.trackY, 1, geo.trackH);
    ctx.fillStyle = rgba(C.accent, 0.45);
    roundRect(ctx, geo.x + 2, geo.thumbY, geo.w - 4, geo.thumbH, 3);
    ctx.fill();
    // Zoom grips: brighter caps on the thumb ends.
    ctx.fillStyle = rgba(C.accent, 0.85);
    ctx.fillRect(geo.x + 3, geo.thumbY, geo.w - 6, 2);
    ctx.fillRect(geo.x + 3, geo.thumbY + geo.thumbH - 2, geo.w - 6, 2);
  }

  /**
   * Bottom horizontal scrollbar: thumb mirrors the visible tick window,
   * dragging it scrolls the piano roll horizontally.
   */
  private hScrollbarGeometry(width: number, height: number): {
    x: number;
    y: number;
    w: number;
    h: number;
    thumbX: number;
    thumbW: number;
    maxScrollX: number;
  } {
    const gridBottom = height - (this.velocityLane ? LAY.velocityH : 0);
    const barH = 8;
    const y = gridBottom - barH - 3;
    const x = LAY.keyboardW + 2;
    const w = Math.max(10, width - 12 - x);
    const visibleTicks = Math.max(1, (width - LAY.keyboardW) / Math.max(0.001, this.pxPerTick));
    const maxScrollX = Math.max(0, this.patternTicks() + 8 * TICKS_PER_BAR);
    const totalTicks = maxScrollX + visibleTicks;
    const thumbW = Math.max(24, Math.min(w, (w * visibleTicks) / totalTicks));
    const travel = Math.max(1, w - thumbW);
    const thumbX = x + (maxScrollX > 0 ? clamp(this.scrollX / maxScrollX, 0, 1) * travel : 0);
    return { x, y, w, h: barH, thumbX, thumbW, maxScrollX };
  }

  private drawHScrollbar(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const geo = this.hScrollbarGeometry(width, height);
    ctx.fillStyle = rgba(C.text, 0.05);
    ctx.fillRect(geo.x, geo.y, geo.w, geo.h);
    ctx.fillStyle = rgba(C.text, 0.06);
    ctx.fillRect(geo.x, geo.y, geo.w, 1);
    ctx.fillStyle = rgba(C.accent, 0.45);
    roundRect(ctx, geo.thumbX, geo.y + 1, geo.thumbW, geo.h - 2, 3);
    ctx.fill();
    ctx.fillStyle = rgba(C.accent, 0.85);
    ctx.fillRect(geo.thumbX + 2, geo.y + 1, 2, geo.h - 2);
    ctx.fillRect(geo.thumbX + geo.thumbW - 4, geo.y + 1, 2, geo.h - 2);
  }

  private noteRect(note: Note): { x: number; y: number; w: number; h: number } {
    return {
      x: this.tickToX(note.start),
      y: this.keyToY(note.key),
      w: Math.max(3, note.length * this.pxPerTick),
      h: this.noteH - 1,
    };
  }

  /** Bounds of the selected notes in tick/key space (null when nothing is selected). */
  private selectionBounds(): { startTick: number; endTick: number; minKey: number; maxKey: number; count: number } | null {
    const selected = this.app.store.selectedNoteIds;
    let startTick = Infinity;
    let endTick = -Infinity;
    let minKey = Infinity;
    let maxKey = -Infinity;
    let count = 0;
    for (const note of this.notes()) {
      if (!selected.has(note.id)) continue;
      count += 1;
      startTick = Math.min(startTick, note.start);
      endTick = Math.max(endTick, note.start + note.length);
      minKey = Math.min(minKey, note.key);
      maxKey = Math.max(maxKey, note.key);
    }
    if (count === 0) return null;
    return { startTick, endTick, minKey, maxKey, count };
  }

  /** FL-style stretch handle: a little arrow at the right edge of a multi-note selection. */
  private stretchHandleRect(): { x: number; y: number; w: number; h: number } | null {
    const bounds = this.selectionBounds();
    if (!bounds || bounds.count < 2) return null;
    const yTop = this.keyToY(bounds.maxKey);
    const yBottom = this.keyToY(bounds.minKey) + this.noteH;
    const h = Math.max(16, Math.min(30, yBottom - yTop));
    const cy = (yTop + yBottom) / 2 - h / 2;
    return { x: this.tickToX(bounds.endTick) + 4, y: cy, w: 10, h };
  }

  private snapTicks(): number {
    if (this.snap === 'None') return 0;
    return SNAP_OPTIONS.find((o) => o.label === this.snap)?.ticks ?? TICKS_PER_STEP;
  }

  /** Length for newly drawn notes: the last placed note wins (FL-style), else the persisted grid. */
  private noteLengthTicks(): number {
    if (this.lastNoteLength !== null) return Math.max(MIN_NOTE_LENGTH, Math.round(this.lastNoteLength));
    if (this.noteLengthSnap === 'None') return Math.max(MIN_NOTE_LENGTH, this.snapTicks() || TICKS_PER_BEAT);
    const ticks = SNAP_OPTIONS.find((o) => o.label === this.noteLengthSnap)?.ticks ?? TICKS_PER_STEP;
    return Math.max(MIN_NOTE_LENGTH, ticks);
  }

  private applySnap(tick: number, bypass: boolean): number {
    return bypass ? Math.round(tick) : snapTick(tick, this.snapTicks());
  }

  /** Grid cell under the pointer (floor): draw hover ghost and note insert use this. */
  private cellTick(tick: number, bypass: boolean): number {
    return bypass ? Math.round(tick) : snapTick(tick, this.snapTicks(), 'floor');
  }

  private noteAt(x: number, y: number): Note | null {
    const notes = this.notes();
    const key = this.yToKey(y);
    for (let i = notes.length - 1; i >= 0; i -= 1) {
      const note = notes[i]!;
      if (note.key !== key) continue;
      const rect = this.noteRect(note);
      if (x >= rect.x - 1 && x <= rect.x + rect.w + 1 && y >= rect.y && y <= rect.y + rect.h) return note;
    }
    return null;
  }

  protected override drawContent(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const store = this.app.store;
    const channel = this.targetChannel();
    const patternTicks = this.patternTicks();
    const gridBottom = height - (this.velocityLane ? LAY.velocityH : 0);

    ctx.fillStyle = C.bg1;
    ctx.fillRect(0, 0, width, height);

    // Keep the view sane when the pattern length changes. Auto length grows
    // with the last note, so allow scrolling a little past the pattern end.
    this.scrollX = clamp(this.scrollX, 0, Math.max(0, patternTicks + 8 * TICKS_PER_BAR));
    this.topKey = clamp(this.topKey, 12, HIGH_NOTE - 1);

    // ---- grid rows ------------------------------------------------------
    for (let i = 0; i <= this.visibleKeys(); i += 1) {
      const key = this.topKey - i;
      if (key < LOW_NOTE || key > HIGH_NOTE) continue;
      const y = this.keyToY(key);
      if (y > gridBottom) break;
      ctx.fillStyle = isBlackKey(key) ? C.keyBlack : C.keyWhite;
      ctx.fillRect(LAY.keyboardW, y, width - LAY.keyboardW, this.noteH);
      if (this.scale !== 'off' && inScale(key, this.scale, this.scaleRoot)) {
        ctx.fillStyle = rgba(C.accent, 0.055);
        ctx.fillRect(LAY.keyboardW, y, width - LAY.keyboardW, this.noteH);
      }
      if (key % 12 === 0) {
        ctx.fillStyle = rgba(C.text, 0.09);
        ctx.fillRect(LAY.keyboardW, y + this.noteH - 1, width - LAY.keyboardW, 1);
      } else {
        ctx.fillStyle = rgba(C.text, 0.035);
        ctx.fillRect(LAY.keyboardW, y + this.noteH - 1, width - LAY.keyboardW, 1);
      }
    }

    // ---- vertical grid --------------------------------------------------
    const minStepPx = this.pxPerTick * TICKS_PER_STEP;
    const drawSteps = minStepPx >= 7;
    const firstTick = Math.max(0, Math.floor(this.scrollX / TICKS_PER_STEP) * TICKS_PER_STEP);
    const endTick = this.xToTick(width) + TICKS_PER_BAR;
    for (let tick = firstTick; tick <= endTick; tick += TICKS_PER_STEP) {
      const x = this.tickToX(tick);
      if (x < LAY.keyboardW) continue;
      const isBar = tick % TICKS_PER_BAR === 0;
      const isBeat = tick % TICKS_PER_BEAT === 0;
      if (!isBeat && !drawSteps) continue;
      ctx.fillStyle = isBar ? rgba(C.text, 0.2) : isBeat ? rgba(C.text, 0.11) : rgba(C.text, 0.045);
      ctx.fillRect(Math.round(x), LAY.rulerH, 1, gridBottom - LAY.rulerH);
    }
    // Pattern end.
    const endX = this.tickToX(patternTicks);
    if (endX > LAY.keyboardW && endX < width) {
      ctx.fillStyle = rgba(C.accent, 0.25);
      ctx.fillRect(Math.round(endX), LAY.rulerH, 1, gridBottom - LAY.rulerH);
    }

    // ---- ruler ----------------------------------------------------------
    ctx.fillStyle = C.bg2;
    ctx.fillRect(0, 0, width, LAY.rulerH);
    ctx.fillStyle = C.lineSoft;
    ctx.fillRect(0, LAY.rulerH - 1, width, 1);
    for (let tick = firstTick; tick <= endTick; tick += TICKS_PER_BAR) {
      const x = this.tickToX(tick);
      if (x < LAY.keyboardW - 20) continue;
      const bars = Math.floor(tick / TICKS_PER_BAR) + 1;
      label(ctx, String(bars), x + 3, LAY.rulerH / 2, C.dim, 9, 600);
      ctx.fillStyle = rgba(C.text, 0.11);
      ctx.fillRect(Math.round(x), 0, 1, LAY.rulerH);
    }

    // ---- keyboard -------------------------------------------------------
    ctx.fillStyle = C.bg2;
    ctx.fillRect(0, LAY.rulerH, LAY.keyboardW, gridBottom - LAY.rulerH);
    for (let i = 0; i <= this.visibleKeys(); i += 1) {
      const key = this.topKey - i;
      if (key < LOW_NOTE || key > HIGH_NOTE) continue;
      const y = this.keyToY(key);
      if (y > gridBottom) break;
      ctx.fillStyle = isBlackKey(key) ? C.kbBlack : C.kbWhite;
      ctx.fillRect(0, y, LAY.keyboardW, this.noteH - 1);
      if (this.scale !== 'off' && inScale(key, this.scale, this.scaleRoot)) {
        ctx.fillStyle = rgba(C.accent, 0.22);
        ctx.fillRect(0, y, LAY.keyboardW, this.noteH - 1);
      }
      if (key % 12 === 0) {
        ctx.fillStyle = C.kbLabel;
        ctx.fillRect(LAY.keyboardW - 12, y, 12, this.noteH - 1);
        label(ctx, noteName(key), LAY.keyboardW - 15, y + this.noteH / 2, C.kbLabel, 8, 600, 'right');
      }
    }

    // ---- ghost notes from other channels --------------------------------
    if (this.ghostNotes) {
      const project = store.project;
      for (const [laneKey, lane] of Object.entries(store.pattern.lanes)) {
        const ghostChannel = project.channels.find((candidate) => String(candidate.id) === laneKey);
        if (channel && ghostChannel && ghostChannel.id === channel.id) continue;
        const ghostColor = ghostChannel?.color ?? C.faint;
        const fillAlpha = 0.04 + this.ghostOpacity * 0.25;
        const strokeAlpha = 0.15 + this.ghostOpacity * 0.5;
        for (const note of lane.notes) {
          const rect = this.noteRect(note);
          if (rect.y > gridBottom || rect.y + rect.h < LAY.rulerH) continue;
          if (rect.x + rect.w < LAY.keyboardW || rect.x > width) continue;
          roundRect(ctx, rect.x, rect.y, rect.w, rect.h, 2);
          ctx.fillStyle = rgba(ghostColor, fillAlpha);
          ctx.fill();
          ctx.strokeStyle = rgba(ghostColor, strokeAlpha);
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
    }

    // ---- notes ----------------------------------------------------------
    if (channel) {
      const color = channel.color;
      for (const note of this.notes()) {
        const rect = this.noteRect(note);
        if (rect.y > gridBottom || rect.y + rect.h < LAY.rulerH) continue;
        if (rect.x + rect.w < LAY.keyboardW || rect.x > width) continue;
        const selected = store.selectedNoteIds.has(note.id);
        const bright = 0.35 + note.velocity * 0.65;
        roundRect(ctx, rect.x, rect.y, rect.w, rect.h, 2);
        if (note.mute) {
          ctx.fillStyle = rgba(color, 0.12);
          ctx.fill();
          ctx.strokeStyle = rgba(color, 0.45);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(rect.x + 2, rect.y + rect.h - 2);
          ctx.lineTo(rect.x + rect.w - 2, rect.y + 2);
          ctx.stroke();
        } else {
          const grad = ctx.createLinearGradient(0, rect.y, 0, rect.y + rect.h);
          grad.addColorStop(0, rgba(mix(color, C.white, 0.25), Math.min(1, bright + 0.12)));
          grad.addColorStop(1, rgba(mix(color, C.black, 0.25), bright));
          ctx.fillStyle = grad;
          ctx.fill();
        }
        if (this.noteNames && rect.w > 24) {
          label(
            ctx,
            noteName(note.key),
            rect.x + 4,
            rect.y + rect.h / 2,
            selected ? C.white : rgba(C.white, 0.85),
            Math.min(9, Math.max(7, Math.round(rect.h - 4))),
            600,
          );
        }
        if (selected) {
          ctx.strokeStyle = C.white;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        } else {
          ctx.strokeStyle = 'rgba(0,0,0,0.45)';
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
    } else {
      label(ctx, 'Select a channel to edit its notes', width / 2, (gridBottom - LAY.rulerH) / 2, C.faint, 12, 500, 'center');
    }

    // ---- velocity lane --------------------------------------------------
    if (this.velocityLane) this.drawVelocityLane(ctx, width, height, channel);
  }

  private drawVelocityLane(ctx: CanvasRenderingContext2D, width: number, height: number, channel?: Channel): void {
    const top = height - LAY.velocityH;
    ctx.fillStyle = C.bg2;
    ctx.fillRect(0, top, width, LAY.velocityH);
    ctx.fillStyle = C.lineSoft;
    ctx.fillRect(0, top, width, 1);
    label(ctx, 'VELOCITY', 8, top + 12, C.dim, 9, 600);
    label(ctx, 'drag bars · Ctrl fine', 8, top + 25, C.faint, 8, 500);
    const barTop = top + 26;
    const barBottom = height - 6;
    const barH = barBottom - barTop;
    ctx.fillStyle = rgba(C.text, 0.035);
    ctx.fillRect(LAY.keyboardW, barTop, width - LAY.keyboardW, barH);
    if (!channel) return;
    const color = channel.color;
    for (const note of this.notes()) {
      const x = this.tickToX(note.start);
      if (x < LAY.keyboardW - 4 || x > width) continue;
      const h = Math.max(2, note.velocity * barH);
      ctx.fillStyle = note.mute ? rgba(color, 0.2) : rgba(color, 0.85);
      ctx.fillRect(x, barBottom - h, 4, h);
      ctx.fillStyle = 'rgba(255,255,255,0.3)';
      ctx.fillRect(x, barBottom - h, 4, 1);
    }
  }

  protected override drawOverlay(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const gridBottom = height - (this.velocityLane ? LAY.velocityH : 0);
    const store = this.app.store;
    const engine = this.app.engine;

    // Notes that are sounding right now light up, whether they come from the
    // sequencer or from the typing keyboard / MIDI.
    const channelId = this.targetChannelId();
    const sounding = channelId === null ? undefined : store.soundingByChannel.get(channelId);
    if (sounding && sounding.size > 0) {
      const pulse = 0.55 + 0.25 * Math.sin(performance.now() / 150);
      // Keys on the left keyboard strip light up too - typing keyboard, MIDI
      // and pattern/song playback all feed the same sounding set.
      for (const key of sounding) {
        if (key < LOW_NOTE || key > HIGH_NOTE) continue;
        const y = this.keyToY(key);
        if (y + this.noteH < LAY.rulerH || y > gridBottom) continue;
        ctx.fillStyle = rgba(C.accent, 0.55 + pulse * 0.3);
        ctx.fillRect(0, y, LAY.keyboardW, this.noteH - 1);
        ctx.fillStyle = rgba(C.accent, 0.1 + pulse * 0.06);
        ctx.fillRect(LAY.keyboardW, y, width - LAY.keyboardW, this.noteH - 1);
      }
      for (const note of this.notes()) {
        if (!sounding.has(note.key)) continue;
        const rect = this.noteRect(note);
        if (rect.y > gridBottom || rect.y + rect.h < LAY.rulerH) continue;
        ctx.fillStyle = rgba(C.accent, 0.18 + pulse * 0.12);
        ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
        ctx.save();
        ctx.shadowColor = C.accent;
        ctx.shadowBlur = 9;
        ctx.strokeStyle = rgba(C.accent, Math.min(1, pulse + 0.25));
        ctx.lineWidth = 1.5;
        roundRect(ctx, rect.x + 0.5, rect.y + 0.5, Math.max(2, rect.w - 1), rect.h - 1, 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Hover note outline, plus a bright bar on the edge that a drag would grab.
    if (this.hover?.noteId != null) {
      const note = this.notes().find((n) => n.id === this.hover!.noteId);
      if (note) {
        const rect = this.noteRect(note);
        ctx.strokeStyle = rgba(C.white, 0.6);
        ctx.lineWidth = 1;
        ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1);
        if (this.hover.edge) {
          const edgeW = 3;
          const edgeX = this.hover.edge === 'left' ? rect.x : rect.x + rect.w - edgeW;
          ctx.save();
          ctx.shadowColor = C.accent;
          ctx.shadowBlur = 8;
          ctx.fillStyle = rgba(C.accent, 0.95);
          ctx.fillRect(edgeX, rect.y, edgeW, rect.h);
          ctx.restore();
        }
      }
    }

    // Marquee.
    if (this.drag?.kind === 'marquee' && this.drag.marquee) {
      const m = this.drag.marquee;
      const x1 = this.tickToX(Math.min(m.tickA, m.tickB));
      const x2 = this.tickToX(Math.max(m.tickA, m.tickB));
      const y1 = this.keyToY(Math.max(m.keyA, m.keyB));
      const y2 = this.keyToY(Math.min(m.keyA, m.keyB)) + this.noteH;
      ctx.fillStyle = rgba(C.accent, 0.12);
      ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
      ctx.strokeStyle = rgba(C.accent, 0.7);
      ctx.strokeRect(x1 + 0.5, y1 + 0.5, x2 - x1, y2 - y1);
    }

    // Playhead.
    if (engine.isPlaying || store.transport.playing) {
      const patternTicks = this.patternTicks();
      const raw = engine.isPlaying ? engine.positionTicks() : store.transport.position;
      const tick = ((raw % patternTicks) + patternTicks) % patternTicks;
      const x = this.tickToX(tick);
      if (x >= LAY.keyboardW && x <= width) {
        const grad = ctx.createLinearGradient(x - 5, 0, x + 5, 0);
        grad.addColorStop(0, rgba(C.accent, 0));
        grad.addColorStop(0.5, rgba(C.accent, 0.4));
        grad.addColorStop(1, rgba(C.accent, 0));
        ctx.fillStyle = grad;
        ctx.fillRect(x - 5, LAY.rulerH, 10, gridBottom - LAY.rulerH);
        ctx.fillStyle = C.accent;
        ctx.fillRect(x - 0.75, LAY.rulerH, 1.5, gridBottom - LAY.rulerH);
        ctx.beginPath();
        ctx.moveTo(x - 5, LAY.rulerH);
        ctx.lineTo(x + 5, LAY.rulerH);
        ctx.lineTo(x, LAY.rulerH + 6);
        ctx.closePath();
        ctx.fill();
      }
    }

    // Hover ghost on empty grid in draw mode.
    if (this.tool === 'draw' && this.hover && this.hover.noteId === null && this.hover.key >= LOW_NOTE && this.hover.key <= HIGH_NOTE) {
      const x = this.tickToX(this.cellTick(this.hover.tick, false));
      const y = this.keyToY(this.hover.key);
      const w = Math.max(3, this.noteLengthTicks() * this.pxPerTick);
      if (y < gridBottom) {
        ctx.fillStyle = rgba(C.accent, 0.16);
        ctx.fillRect(x, y, w, this.noteH - 1);
        ctx.strokeStyle = rgba(C.accent, 0.5);
        ctx.strokeRect(x + 0.5, y + 0.5, w - 1, this.noteH - 2);
      }
    }

    // FL-style stretch handle for a multi-note selection.
    const stretchHandle = this.stretchHandleRect();
    if (stretchHandle && stretchHandle.y + stretchHandle.h > LAY.rulerH && stretchHandle.y < gridBottom) {
      ctx.save();
      ctx.shadowColor = C.accent;
      ctx.shadowBlur = 8;
      ctx.fillStyle = rgba(C.accent, 0.9);
      roundRect(ctx, stretchHandle.x, stretchHandle.y, stretchHandle.w, stretchHandle.h, 2);
      ctx.fill();
      ctx.restore();
      const cx = stretchHandle.x + stretchHandle.w / 2;
      const cy = stretchHandle.y + stretchHandle.h / 2;
      ctx.fillStyle = C.bg0;
      ctx.beginPath();
      ctx.moveTo(cx - 2.5, cy - 4);
      ctx.lineTo(cx + 3, cy);
      ctx.lineTo(cx - 2.5, cy + 4);
      ctx.closePath();
      ctx.fill();
    }

    // Vertical scrollbar with zoom grips on the right edge.
    this.drawScrollbar(ctx, width, height);
    // Horizontal scrollbar along the bottom of the grid.
    this.drawHScrollbar(ctx, width, height);

    // Position readout.
    const position = engine.isPlaying ? engine.positionTicks() : store.transport.position;
    label(ctx, formatBarBeat(position), width - 8, 11, C.faint, 9, 500, 'right');
  }

  protected override wantsOverlayFrame(): boolean {
    return this.app.engine.isPlaying || this.app.store.soundingKeys.size > 0;
  }

  protected override setupInteraction(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('pointerdown', (event) => this.onPointerDown(event));
    canvas.addEventListener('pointermove', (event) => this.onPointerMove(event));
    canvas.addEventListener('pointerup', () => this.finishDrag());
    canvas.addEventListener('pointercancel', () => this.finishDrag());
    canvas.addEventListener('dblclick', (event) => this.onDoubleClick(event));
    canvas.addEventListener('contextmenu', (event) => this.onContextMenu(event));
    canvas.addEventListener('wheel', (event) => this.onWheel(event), { passive: false });
    canvas.addEventListener('pointerleave', () => {
      if (this.drag) return;
      if (this.hover) {
        this.hover = null;
        this.markOverlay();
      }
    });
  }

  private onPointerDown(event: PointerEvent): void {
    const point = this.localPoint(event);
    const store = this.app.store;
    const channel = this.targetChannel();
    const gridBottom = this.height - (this.velocityLane ? LAY.velocityH : 0);
    const ctrl = event.ctrlKey || event.metaKey;
    try {
      this.overlayCanvas.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort (synthetic events may not be active).
    }

    if (event.button === 1) {
      this.beginDrag('pan', point, null);
      return;
    }

    // Right button is an eraser on the grid, but the velocity lane uses it to
    // draw velocities (left-drag still works there too).
    if (event.button === 2) {
      event.preventDefault();
      if (this.velocityLane && point.y > this.height - LAY.velocityH) {
        store.beginGesture();
        this.beginDrag('velocity', point, null);
        this.applyVelocityDrag(point.x, point.y);
        return;
      }
      this.startRightErase(point);
      return;
    }
    if (event.button !== 0) return;

    if (point.y < LAY.rulerH) {
      const tick = Math.max(0, this.applySnap(this.xToTick(point.x), false));
      this.app.engine.seek(tick);
      store.setTransport({ position: this.app.engine.isPlaying ? store.transport.position : tick });
      this.markOverlay();
      return;
    }
    // Bottom horizontal scrollbar: thumb drag scrolls, track click jumps.
    const hGeo = this.hScrollbarGeometry(this.width, this.height);
    if (point.y >= hGeo.y - 2 && point.y <= hGeo.y + hGeo.h + 2 && point.x >= hGeo.x - 2 && point.x <= hGeo.x + hGeo.w + 2) {
      const onThumb = point.x >= hGeo.thumbX - 2 && point.x <= hGeo.thumbX + hGeo.thumbW + 2;
      if (!onThumb) {
        const frac = clamp((point.x - hGeo.x - hGeo.thumbW / 2) / Math.max(1, hGeo.w - hGeo.thumbW), 0, 1);
        this.scrollX = clamp(frac * hGeo.maxScrollX, 0, hGeo.maxScrollX);
      }
      this.beginDrag('hscroll', point, null);
      this.markDirty();
      return;
    }
    // Right-hand vertical scrollbar: thumb drag scrolls, edge caps zoom rows.
    if (point.x >= this.width - 10 && point.y <= gridBottom) {
      const geo = this.scrollbarGeometry(this.width, this.height);
      const onThumb = point.y >= geo.thumbY - 2 && point.y <= geo.thumbY + geo.thumbH + 2;
      const topCap = Math.abs(point.y - geo.thumbY) <= 5;
      const bottomCap = Math.abs(point.y - (geo.thumbY + geo.thumbH)) <= 5;
      if (onThumb && (topCap || bottomCap)) {
        this.beginDrag('vzoom', point, null);
        this.drag!.zoomDir = bottomCap ? 1 : -1;
        return;
      }
      if (!onThumb) {
        // Track click: jump so the thumb centres on the pointer.
        const frac = clamp((point.y - geo.trackY - geo.thumbH / 2) / Math.max(1, geo.trackH - geo.thumbH), 0, 1);
        this.topKey = clamp(Math.round(geo.maxTop - frac * (geo.maxTop - geo.minTop)), geo.minTop, geo.maxTop);
        this.markDirty();
      }
      this.beginDrag('vscroll', point, null);
      return;
    }
    if (point.x < LAY.keyboardW && point.y < gridBottom && channel) {
      const key = this.yToKey(point.y);
      this.app.engine.audition(channel.id, key, 0.6);
      return;
    }
    if (this.velocityLane && point.y > this.height - LAY.velocityH) {
      store.beginGesture();
      this.beginDrag('velocity', point, null);
      this.applyVelocityDrag(point.x, point.y);
      return;
    }
    if (point.y > gridBottom) return;

    // Stretch handle: drag the selection's right edge to scale every selected note.
    const stretchHandle = this.stretchHandleRect();
    if (
      stretchHandle &&
      point.x >= stretchHandle.x - 3 &&
      point.x <= stretchHandle.x + stretchHandle.w + 3 &&
      point.y >= stretchHandle.y - 3 &&
      point.y <= stretchHandle.y + stretchHandle.h + 3
    ) {
      store.beginGesture();
      this.beginDrag('stretch', point, null);
      this.captureOriginals();
      return;
    }

    const note = this.noteAt(point.x, point.y);
    if (note) {
      // FL-style: clicking a note makes it the template for the next placed note.
      this.lastNoteLength = note.length;
      this.lastNoteVelocity = note.velocity;
      const rect = this.noteRect(note);
      // Alt anywhere on a note resizes from the nearest edge; without Alt only
      // the edge strips resize. Both anchor at the grab point (no jump).
      const edge = this.tool === 'select' ? null : grabbedEdge(rect.x, rect.w, point.x, event.altKey);
      if (this.tool === 'delete') {
        store.beginGesture();
        this.deleteNote(note);
        this.beginDrag('erase', point, null);
        this.drag!.visited.add(note.id);
        this.markDirty();
        return;
      }
      if (this.tool === 'mute') {
        store.beginGesture();
        this.toggleNoteMuted(note);
        this.beginDrag('mute', point, null);
        this.drag!.visited.add(note.id);
        this.markDirty();
        return;
      }
      if (ctrl) {
        // Ctrl+drag from a note starts a marquee; a Ctrl-click without movement toggles it.
        store.beginGesture();
        this.beginDrag('marquee', point, null, {
          additive: event.shiftKey,
          pressNoteId: note.id,
          baseSelection: new Set(store.selectedNoteIds),
        });
        this.drag!.marquee = {
          tickA: this.xToTick(point.x),
          tickB: this.xToTick(point.x),
          keyA: this.yToKey(point.y),
          keyB: this.yToKey(point.y),
        };
        this.markOverlay();
        return;
      }
      if (event.shiftKey) {
        if (store.selectedNoteIds.has(note.id)) store.selectedNoteIds.delete(note.id);
        else store.selectedNoteIds.add(note.id);
      } else if (!store.selectedNoteIds.has(note.id)) {
        store.selectedNoteIds = new Set([note.id]);
      }
      store.beginGesture();
      const dragKind: DragKind = edge === 'right' ? 'resize' : edge === 'left' ? 'resize-left' : 'move';
      this.beginDrag(dragKind, point, note.id);
      this.captureOriginals();
      store.emit('selection');
      this.markDirty();
      return;
    }

    // Empty grid: Ctrl builds a selection box in every tool; Select and Delete always do.
    if (ctrl || this.tool === 'select' || this.tool === 'delete') {
      store.beginGesture();
      this.beginDrag('marquee', point, null, {
        additive: event.shiftKey,
        baseSelection: new Set(store.selectedNoteIds),
      });
      this.drag!.marquee = {
        tickA: this.xToTick(point.x),
        tickB: this.xToTick(point.x),
        keyA: this.yToKey(point.y),
        keyB: this.yToKey(point.y),
      };
      if (!event.shiftKey) store.clearNoteSelection();
      this.markOverlay();
      return;
    }
    if (this.tool === 'mute') return;
    if (!channel) return;

    const tick = Math.max(0, this.cellTick(this.xToTick(point.x), event.altKey));
    const key = clamp(this.yToKey(point.y), LOW_NOTE, HIGH_NOTE);
    const length = this.noteLengthTicks();

    if (this.tool === 'paint') {
      store.beginGesture();
      const noteId = this.insertNote(channel.id, key, tick, length);
      store.selectedNoteIds = new Set([noteId]);
      this.beginDrag('paint', point, null);
      this.drag!.paintedCells.add(`${tick}:${key}`);
      this.app.engine.audition(channel.id, key, 0.3);
      this.markDirty();
      return;
    }

    // Draw: add the note, then move it with the same drag. Shift = stretch mode.
    store.beginGesture();
    const noteId = this.insertNote(channel.id, key, tick, length);
    const inserted = this.notes().find((n) => n.id === noteId);
    this.lastInsert = {
      x: point.x,
      y: point.y,
      tick,
      key,
      noteId,
      noteStart: inserted?.start ?? -1,
      noteKey: inserted?.key ?? -1,
    };
    store.selectedNoteIds = new Set([noteId]);
    if (event.shiftKey) {
      this.beginDrag('stretch', point, noteId);
      this.drag!.original.set(noteId, { start: tick, length, key });
    } else {
      this.beginDrag('move', point, noteId);
      this.captureOriginals();
    }
    store.touch('pattern');
    this.app.engine.audition(channel.id, key, 0.3);
    this.markDirty();
  }

  /** Insert a note directly; the caller owns the undo gesture. */
  private insertNote(channelId: number, key: number, tick: number, length: number): number {
    const store = this.app.store;
    const project = store.project;
    const pattern = store.pattern;
    const lane = pattern.lanes[String(channelId)] ?? (pattern.lanes[String(channelId)] = { notes: [] });
    const velocity = this.lastNoteVelocity ?? 0.78;
    const note: Note = { id: project.nextId, key, start: tick, length, velocity };
    project.nextId += 1;
    lane.notes.push(note);
    lane.notes.sort((a, b) => a.start - b.start || a.key - b.key);
    this.lastNoteLength = length;
    this.lastNoteVelocity = velocity;
    return note.id;
  }

  private beginDrag(
    kind: DragKind,
    point: { x: number; y: number },
    anchorId: number | null,
    options?: { additive?: boolean; pressNoteId?: number | null; baseSelection?: Set<number> },
  ): void {
    this.drag = {
      kind,
      startX: point.x,
      startY: point.y,
      startTick: this.xToTick(point.x),
      anchorId,
      original: new Map(),
      marquee: null,
      panStart: { scrollX: this.scrollX, topKey: this.topKey, noteH: this.noteH },
      additive: options?.additive ?? false,
      baseSelection: options?.baseSelection ?? new Set(),
      moved: false,
      pressNoteId: options?.pressNoteId ?? null,
      visited: new Set(),
      paintedCells: new Set(),
      zoomDir: 1,
    };
  }

  private captureOriginals(): void {
    if (!this.drag) return;
    for (const note of this.notes()) {
      if (this.app.store.selectedNoteIds.has(note.id)) {
        this.drag.original.set(note.id, { start: note.start, length: note.length, key: note.key });
      }
    }
  }

  private finishDrag(): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    const store = this.app.store;
    if (drag.kind === 'marquee') {
      if (!drag.moved && drag.pressNoteId !== null) {
        if (drag.baseSelection.has(drag.pressNoteId)) store.selectedNoteIds.delete(drag.pressNoteId);
        else store.selectedNoteIds.add(drag.pressNoteId);
        store.emit('selection');
      } else if (drag.moved) {
        this.applyMarqueeSelection(drag);
      }
    }
    if (drag.kind !== 'hscroll') store.endGesture();
    this.scheduleViewSave();
    this.markDirty();
  }

  private applyMarqueeSelection(drag: DragState): void {
    if (!drag.marquee) return;
    const store = this.app.store;
    const selected = notesInMarquee(this.notes(), drag.marquee);
    if (drag.additive) {
      const next = new Set(drag.baseSelection);
      for (const id of selected) next.add(id);
      store.selectedNoteIds = next;
    } else {
      store.selectedNoteIds = selected;
    }
    store.emit('selection');
    this.markOverlay();
  }

  private toggleNoteMuted(note: Note): void {
    note.mute = !note.mute;
    this.app.store.touch('pattern');
    this.markDirty();
  }

  private startRightErase(point: { x: number; y: number }): void {
    const store = this.app.store;
    store.beginGesture();
    this.beginDrag('erase', point, null);
    this.eraseAt(point.x, point.y);

    const erase = (event: PointerEvent | MouseEvent): void => {
      if (!this.drag || this.drag.kind !== 'erase') return;
      const local = this.localPoint(event);
      this.eraseAt(local.x, local.y);
    };
    const onPointer = (event: PointerEvent): void => {
      event.preventDefault();
      erase(event);
    };
    const onMouse = (event: MouseEvent): void => {
      if ((event.buttons & 2) === 0) return;
      event.preventDefault();
      erase(event);
    };
    const cleanup = (): void => {
      window.removeEventListener('pointermove', onPointer, true);
      window.removeEventListener('pointerup', cleanup, true);
      window.removeEventListener('pointercancel', cleanup, true);
      window.removeEventListener('mousemove', onMouse, true);
      window.removeEventListener('mouseup', cleanup, true);
      if (this.drag?.kind === 'erase') {
        this.drag = null;
        store.endGesture();
        this.markDirty();
      }
    };

    window.addEventListener('pointermove', onPointer, true);
    window.addEventListener('pointerup', cleanup, true);
    window.addEventListener('pointercancel', cleanup, true);
    window.addEventListener('mousemove', onMouse, true);
    window.addEventListener('mouseup', cleanup, true);
    this.markDirty();
  }

  private eraseAt(x: number, y: number): void {
    const hit = this.noteAt(x, y);
    if (!hit || !this.drag) return;
    if (this.drag.visited.has(hit.id)) return;
    this.drag.visited.add(hit.id);
    this.deleteNote(hit);
  }

  private deleteNote(note: Note): void {
    const store = this.app.store;
    const channel = this.targetChannel();
    if (!channel) return;
    const lane = store.pattern.lanes[String(channel.id)];
    if (!lane) return;
    lane.notes = lane.notes.filter((n) => n.id !== note.id);
    store.selectedNoteIds.delete(note.id);
    store.touch('pattern');
    store.emit('selection');
  }

  private onPointerMove(event: PointerEvent): void {
    const point = this.localPoint(event);
    const tick = this.xToTick(point.x);
    const key = this.yToKey(point.y);
    const hoverNote = this.noteAt(point.x, point.y);
    const previous = this.hover;
    let hoverEdge: 'left' | 'right' | null = null;
    if (hoverNote && this.tool !== 'select') {
      const rect = this.noteRect(hoverNote);
      hoverEdge = grabbedEdge(rect.x, rect.w, point.x, event.altKey);
    }
    this.hover = { tick, key, noteId: hoverNote?.id ?? null, edge: hoverEdge };
    if (
      !previous ||
      previous.noteId !== this.hover.noteId ||
      previous.edge !== hoverEdge ||
      Math.abs(previous.tick - tick) > 1 ||
      previous.key !== key
    ) {
      this.markOverlay();
    }
    this.updateHint(point.x, point.y);

    const gridBottom = this.height - (this.velocityLane ? LAY.velocityH : 0);
    if (!this.drag) {
      const hGeo = this.hScrollbarGeometry(this.width, this.height);
      if (point.y >= hGeo.y - 2 && point.y <= hGeo.y + hGeo.h + 2 && point.x >= hGeo.x - 2 && point.x <= hGeo.x + hGeo.w + 2) {
        const onThumb = point.x >= hGeo.thumbX - 2 && point.x <= hGeo.thumbX + hGeo.thumbW + 2;
        this.setCursor(onThumb ? 'ew-resize' : 'pointer');
      } else if (point.x >= this.width - 10 && point.y >= LAY.rulerH && point.y <= gridBottom) {
        const geo = this.scrollbarGeometry(this.width, this.height);
        const topCap = Math.abs(point.y - geo.thumbY) <= 5;
        const bottomCap = Math.abs(point.y - (geo.thumbY + geo.thumbH)) <= 5;
        this.setCursor(topCap || bottomCap ? 'ns-resize' : 'pointer');
      } else if (hoverNote) {
        this.setCursor(hoverEdge ? 'ew-resize' : 'move');
      } else if (this.tool === 'delete') this.setCursor('not-allowed');
      else this.setCursor('crosshair');
      return;
    }

    const drag = this.drag;
    const store = this.app.store;
    if (drag.kind === 'erase') {
      const hit = this.noteAt(point.x, point.y);
      if (hit && !drag.visited.has(hit.id)) {
        drag.visited.add(hit.id);
        this.deleteNote(hit);
        store.touch('pattern');
        this.markDirty();
      }
      return;
    }
    if (drag.kind === 'mute') {
      const hit = this.noteAt(point.x, point.y);
      if (hit && !drag.visited.has(hit.id)) {
        drag.visited.add(hit.id);
        this.toggleNoteMuted(hit);
      }
      return;
    }
    if (drag.kind === 'paint') {
      if (point.x <= LAY.keyboardW || point.y < LAY.rulerH || point.y > gridBottom) return;
      const channel = this.targetChannel();
      if (!channel) return;
      const tick = Math.max(0, this.cellTick(this.xToTick(point.x), event.altKey));
      const key = clamp(this.yToKey(point.y), LOW_NOTE, HIGH_NOTE);
      const cell = `${tick}:${key}`;
      if (drag.paintedCells.has(cell)) return;
      drag.paintedCells.add(cell);
      const occupied = this.notes().some((note) => note.start === tick && note.key === key);
      if (occupied) return;
      const length = this.noteLengthTicks();
      const noteId = this.insertNote(channel.id, key, tick, length);
      store.selectedNoteIds.add(noteId);
      store.emit('selection');
      store.touch('pattern');
      this.app.engine.audition(channel.id, key, 0.25);
      this.markDirty();
      return;
    }
    if (drag.kind === 'pan') {
      this.scrollX = Math.max(0, drag.panStart.scrollX - (point.x - drag.startX) / this.pxPerTick);
      this.topKey = clamp(drag.panStart.topKey + Math.round((point.y - drag.startY) / this.noteH), 12, HIGH_NOTE - 1);
      this.markDirty();
      return;
    }
    if (drag.kind === 'vscroll') {
      const geo = this.scrollbarGeometry(this.width, this.height);
      const span = Math.max(1, geo.maxTop - geo.minTop);
      const startFrac = clamp((geo.maxTop - drag.panStart.topKey) / span, 0, 1);
      const nextFrac = clamp(startFrac + (point.y - drag.startY) / Math.max(1, geo.trackH - geo.thumbH), 0, 1);
      this.topKey = clamp(Math.round(geo.maxTop - nextFrac * span), geo.minTop, geo.maxTop);
      this.markDirty();
      return;
    }
    if (drag.kind === 'hscroll') {
      const geo = this.hScrollbarGeometry(this.width, this.height);
      const travel = Math.max(1, geo.w - geo.thumbW);
      const next = drag.panStart.scrollX + ((point.x - drag.startX) / travel) * geo.maxScrollX;
      this.scrollX = clamp(next, 0, geo.maxScrollX);
      this.markDirty();
      return;
    }
    if (drag.kind === 'vzoom') {
      // Dragging a thumb end cap changes the row height (vertical zoom).
      const dy = point.y - drag.startY;
      const next = clamp(Math.round((drag.panStart.noteH + drag.zoomDir * dy * 0.08) * 2) / 2, 6, 24);
      if (next !== this.noteH) {
        this.noteH = next;
        this.topKey = clamp(this.topKey, 12, HIGH_NOTE - 1);
        this.markDirty();
      }
      return;
    }
    if (drag.kind === 'marquee' && drag.marquee) {
      drag.marquee.tickB = tick;
      drag.marquee.keyB = key;
      if (!drag.moved && Math.hypot(point.x - drag.startX, point.y - drag.startY) > 3) {
        drag.moved = true;
        if (!drag.additive) store.clearNoteSelection();
      }
      if (drag.moved) this.applyMarqueeSelection(drag);
      this.markOverlay();
      return;
    }
    if (drag.kind === 'velocity') {
      this.applyVelocityDrag(point.x, point.y);
      return;
    }
    if (drag.kind === 'move' || drag.kind === 'resize' || drag.kind === 'resize-left' || drag.kind === 'stretch') {
      if (drag.kind === 'stretch' && drag.anchorId === null) {
        // Selection stretch handle: scale every selected note around the
        // selection's left edge so the whole group fits the new right edge.
        let minStart = Infinity;
        let maxEnd = -Infinity;
        for (const o of drag.original.values()) {
          minStart = Math.min(minStart, o.start);
          maxEnd = Math.max(maxEnd, o.start + o.length);
        }
        if (Number.isFinite(minStart) && maxEnd > minStart) {
          drag.moved = true;
          const pointerTick = this.applySnap(this.xToTick(point.x), event.altKey);
          const scale = clamp((pointerTick - minStart) / (maxEnd - minStart), 0.05, 64);
          const notes = this.notes();
          for (const [id, o] of drag.original) {
            const note = notes.find((n) => n.id === id);
            if (!note) continue;
            note.start = Math.max(0, Math.round(minStart + (o.start - minStart) * scale));
            note.length = Math.max(MIN_NOTE_LENGTH, Math.round(o.length * scale));
          }
          store.touch('pattern');
          this.markDirty();
          this.markOverlay();
        }
        return;
      }
      if (drag.kind === 'stretch' && drag.anchorId !== null) {
        const anchor = this.notes().find((n) => n.id === drag.anchorId);
        if (anchor) {
          const endTick = Math.max(anchor.start + MIN_NOTE_LENGTH, this.applySnap(this.xToTick(point.x), event.altKey));
          anchor.length = Math.max(MIN_NOTE_LENGTH, endTick - anchor.start);
          store.touch('pattern');
          this.markDirty();
          return;
        }
      }
      drag.moved = true;
      this.applyNoteDrag(drag, point, event);
      store.touch('pattern');
      this.markDirty();
      this.markOverlay();
    }
  }

  private applyNoteDrag(drag: DragState, point: { x: number; y: number }, event: PointerEvent): void {
    const notes = this.notes();
    const anchor = drag.anchorId !== null ? notes.find((n) => n.id === drag.anchorId) : undefined;
    if (!anchor || !drag.original.has(anchor.id)) return;
    const originalAnchor = drag.original.get(anchor.id)!;
    const resizing = drag.kind === 'resize' || drag.kind === 'resize-left';
    const snap = (tick: number): number => this.applySnap(tick, resizing ? event.shiftKey : event.altKey);
    const pointerTick = this.xToTick(point.x);

    // Resize keeps the grabbed edge under the pointer relative to the press
    // point. `originalAnchor` is the note span at pointerdown, so the maths is
    // stable even when the note is shorter than the pointer travel.
    if (resizing) {
      const edge = drag.kind === 'resize' ? 'right' : 'left';
      const result = resizedSpan(originalAnchor, drag.startTick, pointerTick, snap, edge, MIN_NOTE_LENGTH);
      this.lastNoteLength = result.length;
      this.lastDragDebug = {
        kind: drag.kind ?? 'none',
        pressTick: Math.round(drag.startTick),
        pointerTick: Math.round(pointerTick),
        origStart: originalAnchor.start,
        origLength: originalAnchor.length,
        resultStart: result.start,
        resultLength: result.length,
      };
      for (const note of notes) {
        const original = drag.original.get(note.id);
        if (!original) continue;
        const next = applyResize(original, originalAnchor, result, edge, MIN_NOTE_LENGTH);
        note.start = next.start;
        note.length = next.length;
      }
      notes.sort((a, b) => a.start - b.start || a.key - b.key);
      return;
    }

    // Move: shift every selected note by the delta that keeps the grab point
    // under the cursor. Snapping applies to the anchor's start, never to the
    // raw pointer tick (which used to teleport the note's start to the cursor).
    const delta = moveDelta(originalAnchor, drag.startTick, pointerTick, snap);
    let deltaKey = 0;
    if (!event.shiftKey) {
      const targetKey = clamp(this.yToKey(point.y), LOW_NOTE, HIGH_NOTE);
      deltaKey = targetKey - originalAnchor.key;
    }
    const moveDeltaTicks = event.ctrlKey ? 0 : delta;
    // Clamp the shared delta (not each note) so the group stops as one block at
    // tick 0 instead of notes piling up on top of each other.
    let minStart = Infinity;
    for (const original of drag.original.values()) minStart = Math.min(minStart, original.start);
    const clampedDelta = Number.isFinite(minStart) ? Math.max(moveDeltaTicks, -minStart) : moveDeltaTicks;
    for (const note of notes) {
      const original = drag.original.get(note.id);
      if (!original) continue;
      note.start = Math.max(0, Math.round(original.start + clampedDelta));
      note.key = clamp(Math.round(original.key + deltaKey), LOW_NOTE, HIGH_NOTE);
    }
    notes.sort((a, b) => a.start - b.start || a.key - b.key);
  }

  private applyVelocityDrag(x: number, y: number): void {
    const notes = this.notes();
    const channel = this.targetChannel();
    if (!channel) return;
    const top = this.height - LAY.velocityH + 26;
    const bottom = this.height - 6;
    const velocity = clamp((bottom - y) / Math.max(1, bottom - top), 0.01, 1);
    const tick = this.xToTick(x);
    let best: Note | null = null;
    let bestDist = Infinity;
    for (const note of notes) {
      const dist = Math.abs(note.start - tick);
      if (dist < bestDist) {
        bestDist = dist;
        best = note;
      }
    }
    if (!best || bestDist > 30 / this.pxPerTick) {
      // Drag across multiple bars: apply to notes under the cursor tick.
      best = notes.find((note) => note.start >= tick - TICKS_PER_STEP && note.start < tick + TICKS_PER_STEP) ?? null;
    }
    if (!best) return;
    best.velocity = velocity;
    this.app.store.touch('pattern');
    this.markDirty();
  }

  private onDoubleClick(event: MouseEvent): void {
    const point = this.localPoint(event);
    const note = this.noteAt(point.x, point.y);
    if (!note) return;
    promptText({
      title: `Velocity - ${noteName(note.key)}`,
      label: 'Velocity (1–127)',
      value: String(Math.round(note.velocity * 127)),
      confirmLabel: 'Set',
      validate: (value) => {
        const parsed = Number.parseFloat(value);
        return Number.isFinite(parsed) && parsed >= 1 && parsed <= 127 ? null : 'Enter a velocity between 1 and 127';
      },
      onAccept: (value) => {
        const velocity = Number.parseFloat(value);
        const store = this.app.store;
        store.edit(() => {
          for (const candidate of this.notes()) {
            if (store.selectedNoteIds.has(candidate.id) || candidate.id === note.id) {
              candidate.velocity = clamp(velocity / 127, 0.01, 1);
            }
          }
        });
        this.markDirty();
      },
    });
  }

  private onContextMenu(event: MouseEvent): void {
    // Right-click is an editing gesture in the piano roll, never a menu.
    event.preventDefault();
  }

  private onWheel(event: WheelEvent): void {
    event.preventDefault();
    const pixelDelta = event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    if (event.altKey) {
      const point = this.localPoint(event);
      const note = this.noteAt(point.x, point.y);
      if (note) {
        const delta = -pixelDelta * 0.0004;
        const ids = this.app.store.selectedNoteIds.has(note.id)
          ? new Set(this.app.store.selectedNoteIds)
          : new Set([note.id]);
        this.app.store.edit(() => {
          for (const candidate of this.notes()) {
            if (ids.has(candidate.id)) candidate.velocity = clamp(candidate.velocity + delta, 0.01, 1);
          }
        });
        this.markDirty();
        return;
      }
    }
    if (event.ctrlKey || event.metaKey) {
      const point = this.localPoint(event);
      const anchorTick = this.xToTick(point.x);
      const factor = Math.exp(-pixelDelta * 0.0005);
      this.pxPerTick = clamp(this.pxPerTick * factor, 0.02, 3);
      this.scrollX = Math.max(0, anchorTick - (point.x - LAY.keyboardW) / this.pxPerTick);
    } else if (event.shiftKey) {
      // Vertical scroll: ~1.5 rows per wheel notch, accumulated for trackpads.
      this.verticalWheelAccum += pixelDelta * 0.015;
      const rows = Math.trunc(this.verticalWheelAccum);
      if (rows !== 0) {
        this.verticalWheelAccum -= rows;
        this.topKey = clamp(this.topKey + rows, 12, HIGH_NOTE - 1);
      }
    } else {
      // Horizontal scroll: ~12 CSS px per wheel notch (not a whole beat).
      this.scrollX = Math.max(0, this.scrollX + (pixelDelta * 0.12) / this.pxPerTick);
    }
    this.scheduleViewSave();
    this.markDirty();
  }

  /**
   * Synthetic right-button drag across two freshly added notes. Exercises the
   * real handlers (including window-level capture) without a physical mouse.
   */
  eraseSelfTest(): Record<string, number> {
    const store = this.app.store;
    const channel = this.targetChannel();
    if (!channel || this.width < 100) return { deleted: 0, before: 0, after: 0 };
    const pattern = store.pattern;
    const lane = pattern.lanes[String(channel.id)] ?? (pattern.lanes[String(channel.id)] = { notes: [] });
    const key = clamp(this.topKey - 8, LOW_NOTE, HIGH_NOTE - 1);
    const tickA = Math.max(0, this.xToTick(LAY.keyboardW + 60));
    const tickB = Math.max(tickA + TICKS_PER_STEP, this.xToTick(LAY.keyboardW + 180));
    const length = Math.max(MIN_NOTE_LENGTH, this.snapTicks());
    let idA = 0;
    let idB = 0;
    store.edit(() => {
      idA = store.project.nextId++;
      idB = store.project.nextId++;
      lane.notes.push(
        { id: idA, key, start: tickA, length, velocity: 0.8 },
        { id: idB, key, start: tickB, length, velocity: 0.8 },
      );
    });
    const noteA = lane.notes.find((note) => note.id === idA);
    const noteB = lane.notes.find((note) => note.id === idB);
    if (!noteA || !noteB) return { deleted: 0, before: 0, after: 0 };
    const rect = this.overlayCanvas.getBoundingClientRect();
    const pointFor = (note: Note): { x: number; y: number } => {
      const box = this.noteRect(note);
      return { x: rect.left + box.x + Math.min(4, box.w / 2), y: rect.top + box.y + Math.min(4, box.h / 2) };
    };
    const a = pointFor(noteA);
    const b = pointFor(noteB);
    const before = this.notes().length;
    const fire = (type: string, target: EventTarget, x: number, y: number, buttons: number): void => {
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 2,
          buttons,
          clientX: x,
          clientY: y,
          pointerId: 7,
          pointerType: 'mouse',
        }),
      );
    };
    fire('pointerdown', this.overlayCanvas, a.x, a.y, 2);
    fire('pointermove', window, b.x, b.y, 2);
    fire('pointerup', window, b.x, b.y, 0);
    const after = this.notes().length;
    store.edit(() => {
      lane.notes = lane.notes.filter((note) => note.id !== idA && note.id !== idB);
    });
    return { deleted: before - after, before, after };
  }

  /**
   * Synthetic left-drag across a fresh, long note. Proves the two regressions
   * the user hit: grabbing mid-note must not teleport the note's start to the
   * cursor, and Alt+drag anywhere must resize without moving the start.
   */
  dragSelfTest(): Record<string, number> {
    const store = this.app.store;
    const channel = this.targetChannel();
    if (!channel || this.width < 100) return { ok: 0 };
    const lane = store.pattern.lanes[String(channel.id)] ?? (store.pattern.lanes[String(channel.id)] = { notes: [] });
    const key = clamp(this.topKey - 6, LOW_NOTE, HIGH_NOTE - 1);
    const step = Math.max(1, this.snapTicks() || TICKS_PER_STEP);
    const startTick = Math.max(0, this.applySnap(this.xToTick(LAY.keyboardW + 40), false));
    const longLength = step * 12;
    const note: Note = { id: 0, key, start: startTick, length: longLength, velocity: 0.8 };
    store.edit(() => {
      note.id = store.project.nextId++;
      lane.notes.push(note);
    });
    const rect = this.overlayCanvas.getBoundingClientRect();
    const box = this.noteRect(note);
    const midX = rect.left + box.x + box.w / 2;
    const midY = rect.top + box.y + box.h / 2;
    const fire = (type: string, x: number, y: number, alt: boolean, buttons: number): void => {
      this.overlayCanvas.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons,
          clientX: x,
          clientY: y,
          pointerId: 11,
          pointerType: 'mouse',
          altKey: alt,
        }),
      );
    };
    const midTick = this.xToTick(box.x + box.w / 2);

    // Move: press in the middle, nudge by 2 ticks. The start must stay put, not
    // jump forward to the snapped pointer tick (the old behaviour).
    fire('pointerdown', midX, midY, false, 1);
    fire('pointermove', midX + 2 / this.pxPerTick, midY, false, 1);
    fire('pointerup', midX + 2 / this.pxPerTick, midY, false, 0);
    const afterMoveStart = note.start;
    const moveJumpTicks = Math.round(Math.abs(afterMoveStart - midTick));
    const moveSteps = Math.round((afterMoveStart - startTick) / step);

    // Alt+drag anywhere in the note resizes from the nearest edge (right half),
    // keeping the start fixed and growing the length by about two steps.
    const movedBox = this.noteRect(note);
    const grabX = rect.left + movedBox.x + movedBox.w * 0.75;
    const grabY = rect.top + movedBox.y + movedBox.h / 2;
    const startBeforeResize = note.start;
    const lengthBeforeResize = note.length;
    const resizePx = 2 * step * this.pxPerTick;
    fire('pointerdown', grabX, grabY, true, 1);
    fire('pointermove', grabX + resizePx, grabY, true, 1);
    fire('pointerup', grabX + resizePx, grabY, true, 0);
    const resizeGrowth = note.length - lengthBeforeResize;
    const resizeStartUnchanged = note.start === startBeforeResize ? 1 : 0;

    store.edit(() => {
      lane.notes = lane.notes.filter((candidate) => candidate.id !== note.id);
    });
    return {
      ok: 1,
      moveJumpTicks,
      moveSteps,
      resizeGrowth,
      resizeGrowthSteps: Math.round(resizeGrowth / step),
      resizeStartUnchanged,
      resizePressTick: Number(this.lastDragDebug?.pressTick ?? 0),
      resizePointerTick: Number(this.lastDragDebug?.pointerTick ?? 0),
      resizeOrigLength: Number(this.lastDragDebug?.origLength ?? 0),
      resizeResultLength: Number(this.lastDragDebug?.resultLength ?? 0),
    };
  }

  /** Debug snapshot used by the layout/pointer audit. */
  debug(): Record<string, unknown> {
    return {
      tool: this.tool,
      width: this.width,
      height: this.height,
      pxPerTick: this.pxPerTick,
      scrollX: this.scrollX,
      topKey: this.topKey,
      snapTicks: this.snapTicks(),
      velocityLane: this.velocityLane,
      lastInsert: this.lastInsert,
      xForTick0: this.tickToX(0),
      yForC4: this.keyToY(60),
    };
  }

  /** Global keyboard handling while the piano roll is open. */
  handleKey(event: KeyboardEvent): boolean {
    const store = this.app.store;
    const notes = this.notes();
    const selected = notes.filter((n) => store.selectedNoteIds.has(n.id));
    const ctrl = event.ctrlKey || event.metaKey;
    const shortcut = event.key.toLowerCase();

    // While the typing keyboard is armed its keys are musical notes. They must
    // not also switch editing tools: playing a D# used to select the Delete
    // tool, so "play a chord" turned into "delete something" on the next click.
    if (store.typingKeyboard && !ctrl && !event.altKey && isTypingKey(event.key)) return false;

    if (!ctrl && !event.altKey) {
      if (shortcut === 'q') {
        this.applyNoteOp('Quantize', (target) => quantizeNotes(target, this.snapTicks() || TICKS_PER_STEP, this.quantizeStrength));
        return true;
      }
      if (shortcut === 'h') {
        this.humanizeNotesNow();
        return true;
      }
      if (shortcut === 'j') {
        this.applyNoteOp('Legato', (target) => legatoNotes(target, MIN_NOTE_LENGTH, this.legatoOverlap));
        return true;
      }
      if (shortcut === 's') {
        this.sliceAtPlayhead();
        return true;
      }
      if (shortcut === 'u') {
        this.quickChop();
        return true;
      }
    }

    if (!ctrl && !event.altKey) {
      const toolByKey: Record<string, Tool | undefined> = {
        p: 'draw',
        b: 'paint',
        d: 'delete',
        t: 'mute',
        e: 'select',
      };
      const tool = toolByKey[shortcut];
      if (tool) {
        this.setTool(tool);
        return true;
      }
    }
    if (ctrl && (shortcut === 'c' || shortcut === 'x')) {
      const channel = this.targetChannel();
      if (!channel) return false;
      const clip = copyNotes(store.pattern, channel.id, store.selectedNoteIds);
      if (!clip) return false;
      store.clipboard = clip;
      if (shortcut === 'x') this.removeSelectedNotes();
      this.app.toast(shortcut === 'c' ? `Copied ${clip.notes.length} note(s)` : 'Cut notes');
      return true;
    }
    if (ctrl && shortcut === 'v') {
      const channel = this.targetChannel();
      const clip = store.clipboard;
      if (!channel || !clip || clip.kind !== 'notes') return false;
      const atTick = this.app.engine.isPlaying ? this.app.engine.positionTicks() : store.transport.position;
      let ids: number[] = [];
      store.edit((project) => {
        ids = pasteNotes(project, store.pattern, clip, {
          atTick,
          snapTicks: this.snapTicks(),
          targetChannelId: channel.id,
        });
      });
      store.selectedNoteIds = new Set(ids);
      store.emit('selection');
      this.app.toast(`Pasted ${ids.length} note(s)`);
      this.markDirty();
      return true;
    }
    if (ctrl && shortcut === 'd') {
      const channel = this.targetChannel();
      if (!channel || store.selectedNoteIds.size === 0) return false;
      const clip = copyNotes(store.pattern, channel.id, store.selectedNoteIds);
      if (!clip) return false;
      const offset = duplicateOffset(store.pattern, store.selectedNoteIds, channel.id);
      let ids: number[] = [];
      store.edit((project) => {
        ids = pasteNotes(project, store.pattern, clip, {
          atTick: clip.anchor + offset,
          snapTicks: 0,
          targetChannelId: channel.id,
        });
      });
      store.selectedNoteIds = new Set(ids);
      store.emit('selection');
      this.app.toast(`Duplicated ${ids.length} note(s)`);
      this.markDirty();
      return true;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (selected.length === 0) return false;
      store.beginGesture();
      const channel = this.targetChannel();
      if (channel) {
        const lane = store.pattern.lanes[String(channel.id)];
        if (lane) lane.notes = lane.notes.filter((n) => !store.selectedNoteIds.has(n.id));
        store.touch('pattern');
      }
      store.selectedNoteIds.clear();
      store.endGesture();
      this.markDirty();
      return true;
    }
    if (ctrl && shortcut === 'a') {
      store.selectedNoteIds = new Set(notes.map((n) => n.id));
      store.emit('selection');
      this.markDirty();
      return true;
    }
    if (event.key === 'Escape') {
      store.closePianoRoll();
      return true;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      if (selected.length === 0) return false;
      const semitones = event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0;
      const step = event.shiftKey ? this.snapTicks() || TICKS_PER_STEP : 1;
      const ticks = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0;
      store.edit(() => {
        for (const note of selected) {
          note.key = clamp(note.key + semitones, LOW_NOTE, HIGH_NOTE);
          note.start = Math.max(0, note.start + ticks);
        }
      });
      this.markDirty();
      return true;
    }
    return false;
  }

  private removeSelectedNotes(): void {
    const store = this.app.store;
    const channel = this.targetChannel();
    if (!channel) return;
    store.edit(() => {
      const lane = store.pattern.lanes[String(channel.id)];
      if (lane) lane.notes = lane.notes.filter((n) => !store.selectedNoteIds.has(n.id));
    });
    store.selectedNoteIds.clear();
    store.emit('selection');
    this.markDirty();
  }

  private updateHint(x: number, y: number): void {
    const note = this.noteAt(x, y);
    const channel = this.targetChannel();
    if (note) {
      this.app.store.setHint(
        `${noteName(note.key)} · velocity ${Math.round(note.velocity * 100)}% · ${(note.length / TICKS_PER_STEP).toFixed(2)} steps - drag to move (no jump), drag an edge or Alt+drag anywhere to resize, right-click deletes, Shift+click toggles selection`,
      );
    } else if (y < LAY.rulerH) {
      this.app.store.setHint('Song position - click to move the playhead');
    } else if (x < LAY.keyboardW) {
      const key = this.yToKey(y);
      this.app.store.setHint(`${noteName(key)} - click to preview ${channel?.name ?? ''}`);
    } else {
      this.app.store.setHint(
        'Piano roll - P Draw · B Paint · D Delete · T Mute · E Select · right-drag deletes · Ctrl+drag selects · Shift+click adds · middle-drag pans · Alt+wheel velocity',
      );
    }
  }
}
