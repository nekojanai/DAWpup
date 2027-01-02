import type { Store } from '../core/store';
import type { AudioEngine } from '../audio/engine';
import { loadProject, serializeProject } from '../core/project';

const CHANNEL = 'dawpup-project-sync';

/**
 * Two-window project bridge used by detached panels. Both windows own a full
 * store; the popup applies incoming project snapshots without echoing them back.
 */
export class ProjectSync {
  private channel: BroadcastChannel | null = null;
  private applying = false;
  private timer: number | null = null;
  private off: (() => void) | null = null;
  private readonly store: Store;
  private readonly engine: AudioEngine;

  constructor(store: Store, engine: AudioEngine) {
    this.store = store;
    this.engine = engine;
    if (typeof BroadcastChannel === 'undefined') return;
    this.channel = new BroadcastChannel(CHANNEL);
    this.channel.onmessage = (event: MessageEvent) => {
      const data = event.data as { kind?: string; project?: string };
      if (data.kind !== 'project' || typeof data.project !== 'string') return;
      this.receive(data.project);
    };
    this.off = store.on((topic) => {
      if (this.applying || topic === 'status' || topic === 'transport') return;
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.broadcast();
    }, 250);
  }

  private broadcast(): void {
    if (!this.channel || this.applying) return;
    try {
      this.channel.postMessage({ kind: 'project', project: serializeProject(this.store.project, false) });
    } catch {
      // serialization failure: keep the local project
    }
  }

  private receive(json: string): void {
    if (this.applying) return;
    this.applying = true;
    try {
      const project = loadProject(json);
      this.store.loadProject(project);
      this.engine.sync(project);
    } catch {
      // A corrupt or older message is ignored; the next edit re-syncs.
    } finally {
      this.applying = false;
    }
  }

  /** Push the current project immediately (new popup handshake). */
  handshake(): void {
    this.broadcast();
  }

  dispose(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.off?.();
    this.off = null;
    this.channel?.close();
    this.channel = null;
  }
}
