import { addNote, quantizeRecordedNote, snapTicksFor } from '../core/notes';
import { typingOffset } from '../core/keyboard';
import type { AppCtx } from './actions';

/**
 * other DAWs' "typing keyboard to piano" layout: Z-M is the lower octave, Q-U the
 * upper one, with the number-row black keys. Notes are routed to the selected
 * channel and, while the transport is recording, captured into the selected
 * pattern with their velocity and held length.
 */

interface HeldNote {
  startTick: number;
  channelId: number;
  patternId: number;
  velocity: number;
}

export class InputManager {
  private readonly app: AppCtx;
  private midiAccess: MIDIAccess | null = null;
  private recordingHeld = new Map<number, HeldNote>();
  private liveNotes = new Map<number, number>();
  private typingHeld = new Map<string, number>();

  constructor(app: AppCtx) {
    this.app = app;
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.releaseAll);
    document.addEventListener('visibilitychange', this.releaseAll);
    navigator.mediaDevices?.addEventListener?.('devicechange', this.onDeviceChange);

    app.store.on(() => {
      if (this.recordingHeld.size > 0 && (!app.store.transport.recording || !this.app.engine.isPlaying)) {
        this.flushRecording();
      }
    });
  }

  get isTypingEnabled(): boolean {
    return this.app.store.typingKeyboard;
  }

  /** If the chosen audio input disappears, fall back to the system default. */
  private readonly onDeviceChange = (): void => {
    const chosen = this.app.store.settings.inputDeviceId;
    if (!chosen) return;
    void navigator.mediaDevices
      .enumerateDevices()
      .then((devices) => {
        const inputs = devices.filter((device) => device.kind === 'audioinput');
        if (inputs.some((device) => device.deviceId === chosen)) return;
        this.app.store.updateSettings({ inputDeviceId: '' });
        this.app.toast('Audio input disconnected - using system default');
      })
      .catch(() => {
        // Enumeration is best-effort; keep the current choice.
      });
  };

  get isMidiEnabled(): boolean {
    return this.midiAccess !== null;
  }

  /** MIDI keys currently held on the typing keyboard or a MIDI device. */
  get heldNoteKeys(): number[] {
    return [...this.liveNotes.keys()];
  }

  toggleTyping(): void {
    const next = !this.app.store.typingKeyboard;
    this.app.store.typingKeyboard = next;
    this.app.store.updateSettings({ typingKeyboard: next });
    this.app.store.emit('transport');
    this.app.toast(`Typing keyboard ${next ? 'on - play Z-M / Q-U' : 'off'}`);
    if (!next) this.releaseTyping();
  }

  async enableMidi(): Promise<void> {
    if (this.midiAccess) {
      this.disableMidi();
      return;
    }
    const nav = navigator as Navigator & { requestMIDIAccess?: () => Promise<MIDIAccess> };
    if (!nav.requestMIDIAccess) {
      this.app.toast('Web MIDI is not available in this browser');
      return;
    }
    try {
      const access = await nav.requestMIDIAccess();
      this.midiAccess = access;
      this.bindMidiInputs();
      access.onstatechange = () => this.bindMidiInputs();
      this.app.store.midiEnabled = true;
      this.app.store.emit('transport');
      this.app.toast(`MIDI input on - ${access.inputs.size} device(s)`);
    } catch (error) {
      this.app.toast(`MIDI unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  disableMidi(): void {
    if (this.midiAccess) {
      this.midiAccess.inputs.forEach((input) => {
        input.onmidimessage = null;
      });
      this.midiAccess.onstatechange = null;
      this.midiAccess = null;
    }
    this.app.store.midiEnabled = false;
    this.app.store.emit('transport');
    this.app.toast('MIDI input off');
  }

  private bindMidiInputs(): void {
    if (!this.midiAccess) return;
    this.midiAccess.inputs.forEach((input) => {
      input.onmidimessage = (event: MIDIMessageEvent) => this.onMidiMessage(event);
    });
    const count = this.midiAccess.inputs.size;
    if (count > 0) this.app.toast(`MIDI ready - ${count} input(s) routed to the selected channel`);
  }

  private onMidiMessage(event: MIDIMessageEvent): void {
    const data = event.data;
    if (!data || data.length < 3) return;
    const status = data[0]! & 0xf0;
    const note = data[1]!;
    const velocity = data[2]!;
    if (status === 0x90 && velocity > 0) this.noteOn(note, Math.max(0.05, velocity / 127));
    else if (status === 0x80 || (status === 0x90 && velocity === 0)) this.noteOff(note);
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (!this.app.store.typingKeyboard) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const offset = typingOffset(event.key);
    if (offset === null || event.repeat) return;
    event.preventDefault();
    const note = 60 + this.app.store.keyboardOctave * 12 + offset;
    this.typingHeld.set(event.key.toLowerCase(), note);
    this.noteOn(note, 0.8);
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    const key = event.key.toLowerCase();
    const note = this.typingHeld.get(key);
    if (note === undefined) return;
    this.typingHeld.delete(key);
    this.noteOff(note);
  };

  private noteOn(note: number, velocity: number): void {
    const store = this.app.store;
    const channel = store.selectedChannel;
    if (!channel) return;
    this.app.engine.liveNoteOn(channel.id, note, velocity);
    this.liveNotes.set(note, channel.id);
    if (store.transport.recording && this.app.engine.isPlaying && !this.recordingHeld.has(note)) {
      this.recordingHeld.set(note, {
        startTick: this.app.engine.positionTicks(),
        channelId: channel.id,
        patternId: store.project.selectedPatternId,
        velocity,
      });
    }
  }

  private noteOff(note: number): void {
    const channelId = this.liveNotes.get(note) ?? this.app.store.selectedChannelId;
    if (channelId !== null && channelId !== undefined) this.app.engine.liveNoteOff(channelId, note);
    this.liveNotes.delete(note);
    const held = this.recordingHeld.get(note);
    if (held) {
      this.recordingHeld.delete(note);
      this.finalize(note, held, this.app.engine.positionTicks());
    }
  }

  /** Commit any notes still held; called when playback or recording stops. */
  flushRecording(): void {
    if (this.recordingHeld.size === 0) return;
    const endTick = this.app.engine.positionTicks();
    for (const [note, held] of [...this.recordingHeld]) {
      this.recordingHeld.delete(note);
      this.finalize(note, held, Math.max(endTick, held.startTick + 1));
    }
  }

  private finalize(note: number, held: HeldNote, endTick: number): void {
    const store = this.app.store;
    const pattern = store.project.patterns.find((p) => p.id === held.patternId);
    const channel = store.project.channels.find((c) => c.id === held.channelId);
    if (!pattern || !channel) return;
    let start = held.startTick;
    let length = Math.max(1, Math.round(endTick - held.startTick));
    if (store.recordQuantize) {
      const quantised = quantizeRecordedNote(start, length, snapTicksFor(store.snap));
      start = quantised.start;
      length = quantised.length;
    }
    store.edit((project) => {
      addNote(project, pattern, channel.id, { key: note, start, length, velocity: held.velocity });
    });
  }

  private releaseTyping(): void {
    for (const note of this.typingHeld.values()) this.noteOff(note);
    this.typingHeld.clear();
  }

  private readonly releaseAll = (): void => {
    this.releaseTyping();
    for (const note of [...this.liveNotes.keys()]) this.noteOff(note);
    this.flushRecording();
  };
}

