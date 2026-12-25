import type { Project } from './types';
import { deepClone } from './util';

const MAX_UNDO = 120;

interface HistoryEntry {
  project: Project;
  label: string;
}

/**
 * Snapshot-based undo. The project model is small (a few hundred KB even for a
 * dense song), so whole-project snapshots are both simpler and safer than
 * bespoke inverse operations. Snapshots are taken once per gesture, not per
 * pointer move, and carry a human-readable label for the history panel.
 */
export class History {
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private gesture: { snapshot: Project; dirty: boolean; label: string } | null = null;

  /** Record a snapshot that has already been applied (atomic edit). */
  record(before: Project, label = 'Edit'): void {
    this.undoStack.push({ project: before, label });
    if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    this.redoStack = [];
  }

  begin(project: Project, label = 'Edit'): void {
    if (!this.gesture) this.gesture = { snapshot: deepClone(project), dirty: false, label };
  }

  markDirty(): void {
    if (this.gesture) this.gesture.dirty = true;
  }

  end(): void {
    if (!this.gesture) return;
    if (this.gesture.dirty) {
      this.undoStack.push({ project: this.gesture.snapshot, label: this.gesture.label });
      if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
      this.redoStack = [];
    }
    this.gesture = null;
  }

  get inGesture(): boolean {
    return this.gesture !== null;
  }

  get undoDepth(): number {
    return this.undoStack.length;
  }

  get redoDepth(): number {
    return this.redoStack.length;
  }

  /** Newest-first labels, matching what the history panel shows. */
  undoLabels(): string[] {
    return this.undoStack.map((entry) => entry.label).reverse();
  }

  redoLabels(): string[] {
    return this.redoStack.map((entry) => entry.label).reverse();
  }

  undo(current: Project): Project | null {
    this.end();
    const previous = this.undoStack.pop();
    if (!previous) return null;
    this.redoStack.push({ project: deepClone(current), label: previous.label });
    if (this.redoStack.length > MAX_UNDO) this.redoStack.shift();
    return previous.project;
  }

  redo(current: Project): Project | null {
    this.end();
    const next = this.redoStack.pop();
    if (!next) return null;
    this.undoStack.push({ project: deepClone(current), label: next.label });
    if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    return next.project;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.gesture = null;
  }

  get depth(): { undo: number; redo: number } {
    return { undo: this.undoStack.length, redo: this.redoStack.length };
  }
}
