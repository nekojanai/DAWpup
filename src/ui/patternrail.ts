import { Panel, label, roundRect } from './canvas';
import { el } from './dom';
import { openMenu, type MenuItem } from './menu';
import { C, rgba } from './theme';
import { patternLengthBars } from '../core/notes';
import type { AppCtx } from '../app/actions';
import { addPattern, clonePattern, deletePattern, renamePattern } from '../app/actions';

const ROW_H = 30;

/**
 * other-DAW-style pattern rail: a compact, always-available list of patterns. Click a
 * row to switch, double-click to rename, right-click for the pattern menu and
 * scroll over the list to step through patterns. It floats by default and can be
 * docked like every other panel.
 */
export class PatternRailPanel extends Panel {
  private readonly app: AppCtx;
  private hover = -1;
  private newBtn: HTMLButtonElement;
  private renameInput: HTMLInputElement;
  private renamingId: number | null = null;

  constructor(ctx: AppCtx) {
    const newBtn = el('button', { className: 'btn tiny-btn', text: '+ New', title: 'Create a new pattern', type: 'button' });
    const cloneBtn = el('button', { className: 'btn tiny-btn', text: 'Clone', title: 'Clone the selected pattern', type: 'button' });
    const renameInput = el('input', {
      className: 'rail-rename',
      type: 'text',
      title: 'Pattern name - Enter to rename, Esc to cancel',
      attrs: { 'aria-label': 'Rename pattern' },
    }) as HTMLInputElement;
    super({ title: 'Patterns', className: 'pattern-rail-panel', actions: [newBtn, cloneBtn] });
    this.app = ctx;
    this.newBtn = newBtn;
    this.renameInput = renameInput;
    this.root.append(renameInput);
    const cancelRename = (): void => {
      this.renamingId = null;
      renameInput.style.display = 'none';
    };
    const commitRename = (): void => {
      const id = this.renamingId;
      if (id === null) return;
      const value = renameInput.value.trim();
      this.renamingId = null;
      renameInput.style.display = 'none';
      if (value) renamePattern(this.app, id, value);
    };
    renameInput.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        commitRename();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        cancelRename();
      }
    });
    renameInput.addEventListener('blur', commitRename);
    newBtn.addEventListener('click', () => this.createPattern());
    cloneBtn.addEventListener('click', () => this.clone());
    ctx.store.on((topic) => {
      if (topic === 'pattern' || topic === 'all') this.markDirty();
    });
  }

  /** Focus the rail (e.g. after opening it from the toolbar). */
  focusRail(): void {
    this.markDirty();
    this.newBtn.focus({ preventScroll: true });
  }

  private createPattern(): void {
    addPattern(this.app);
    this.app.store.setHint('New pattern created - rename it from the pattern rail or the Patterns menu');
    this.markDirty();
  }

  private clone(): void {
    clonePattern(this.app);
    this.markDirty();
  }

  private rename(patternId: number): void {
    const pattern = this.app.store.project.patterns.find((p) => p.id === patternId);
    if (!pattern) return;
    const index = this.app.store.project.patterns.findIndex((p) => p.id === patternId);
    if (index < 0) return;
    this.renamingId = patternId;
    this.renameInput.value = pattern.name;
    this.renameInput.style.display = 'block';
    this.renameInput.style.top = `${26 + 4 + index * ROW_H + 2}px`;
    this.renameInput.focus();
    this.renameInput.select();
  }

  private menu(patternId: number, x: number, y: number): void {
    const index = this.app.store.project.patterns.findIndex((p) => p.id === patternId);
    const items: MenuItem[] = [
      { label: 'New pattern', shortcut: 'Ctrl+N', action: () => this.createPattern() },
      { label: 'Clone pattern', action: () => this.clone() },
      { label: 'Rename pattern…', action: () => this.rename(patternId) },
      { label: 'Delete pattern', disabled: this.app.store.project.patterns.length <= 1, action: () => deletePattern(this.app, patternId) },
      { separator: true },
      {
        label: index >= 0 ? `Pattern ${index + 1} · ${patternLengthBars(this.app.store.project.patterns[index]!)} bars` : 'Pattern',
        disabled: true,
      },
    ];
    openMenu(items, x, y);
  }

  private rowAt(y: number): number {
    const index = Math.floor((y - 4) / ROW_H);
    return index >= 0 && index < this.app.store.project.patterns.length ? index : -1;
  }

  protected override setupInteraction(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('pointermove', (event) => {
      const index = this.rowAt(this.localPoint(event).y);
      if (index !== this.hover) {
        this.hover = index;
        this.markDirty();
      }
    });
    canvas.addEventListener('pointerleave', () => {
      this.hover = -1;
      this.markDirty();
    });
    canvas.addEventListener('pointerdown', (event) => {
      if (event.button === 2) {
        event.preventDefault();
        const index = this.rowAt(this.localPoint(event).y);
        if (index >= 0) {
          const pattern = this.app.store.project.patterns[index]!;
          this.menu(pattern.id, event.clientX, event.clientY);
        }
        return;
      }
      if (event.button !== 0) return;
      const index = this.rowAt(this.localPoint(event).y);
      if (index < 0) return;
      const pattern = this.app.store.project.patterns[index]!;
      this.app.store.setPattern(pattern.id);
      this.markDirty();
    });
    canvas.addEventListener('dblclick', (event) => {
      const index = this.rowAt(this.localPoint(event).y);
      if (index < 0) return;
      this.rename(this.app.store.project.patterns[index]!.id);
    });
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());
    canvas.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        const patterns = this.app.store.project.patterns;
        if (patterns.length === 0) return;
        const current = patterns.findIndex((p) => p.id === this.app.store.project.selectedPatternId);
        const direction = event.deltaY > 0 ? 1 : -1;
        const next = patterns[(current + direction + patterns.length) % patterns.length]!;
        this.app.store.setPattern(next.id);
        this.markDirty();
      },
      { passive: false },
    );
  }

  protected override drawContent(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const store = this.app.store;
    const patterns = store.project.patterns;
    ctx.fillStyle = C.bg1;
    ctx.fillRect(0, 0, width, height);
    if (patterns.length === 0) {
      label(ctx, 'No patterns - use + New', width / 2, height / 2, C.faint, 11, 500, 'center');
      return;
    }
    const selectedId = store.project.selectedPatternId;
    for (let index = 0; index < patterns.length; index += 1) {
      const pattern = patterns[index]!;
      const y = 4 + index * ROW_H;
      if (y > height) break;
      const selected = pattern.id === selectedId;
      const hovered = index === this.hover;
      if (selected) {
        ctx.fillStyle = rgba(C.accent, 0.12);
        ctx.fillRect(0, y, width, ROW_H - 2);
        ctx.fillStyle = C.accent;
        ctx.fillRect(0, y, 3, ROW_H - 2);
      } else if (hovered) {
        ctx.fillStyle = rgba(C.text, 0.06);
        ctx.fillRect(0, y, width, ROW_H - 2);
      }
      // Pattern colour chip.
      ctx.fillStyle = pattern.color;
      ctx.beginPath();
      ctx.arc(16, y + (ROW_H - 2) / 2, 4, 0, Math.PI * 2);
      ctx.fill();
      label(ctx, String(index + 1), 28, y + (ROW_H - 2) / 2, selected ? C.accent : C.faint, 9, 600);
      label(
        ctx,
        pattern.name,
        46,
        y + (ROW_H - 2) / 2,
        selected ? C.text : C.dim,
        11,
        selected ? 600 : 500,
      );
      const barsCount = patternLengthBars(pattern);
      const bars = `${barsCount} bar${barsCount === 1 ? '' : 's'}`;
      ctx.font = '9px ui-monospace, monospace';
      const barsWidth = ctx.measureText(bars).width;
      label(ctx, bars, width - barsWidth - 8, y + (ROW_H - 2) / 2, C.faint, 9, 500);
      if (selected) {
        ctx.strokeStyle = rgba(C.accent, 0.35);
        ctx.lineWidth = 1;
        roundRect(ctx, 0.5, y + 0.5, width - 1, ROW_H - 3, 2);
        ctx.stroke();
      }
    }
    if (patterns.length * ROW_H + 8 > height) {
      label(ctx, 'scroll to step patterns', width / 2, height - 7, C.faint, 8, 500, 'center');
    }
  }

  protected override drawOverlay(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    // Selection is drawn on the content layer; keep the overlay empty.
    void ctx;
    void width;
    void height;
  }
}
