import { el } from '../ui/dom';
import { icon, setButtonIcon } from '../ui/icons';
import { openMenu, type MenuItem } from '../ui/menu';
import { clampWindowRect } from '../core/windowrect';

/**
 * other-DAW-style window management.
 *
 * Panels normally live in workspace slots (left / center / right). A slot stacks
 * its panels vertically and each pair has a draggable tile divider. Panels can
 * be floated, dragged anywhere, resized, maximised, attached to another slot by
 * dragging onto it or from the window menu, and docked again. Geometry and slot
 * assignment are persisted.
 */
export type SlotId = 'left' | 'center' | 'right';

interface WindowRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ManagedPanel {
  id: string;
  label: string;
  root: HTMLElement;
  home: HTMLElement;
  next: Node | null;
  floating: boolean;
  rect: WindowRect;
  restored: WindowRect | null;
  maximized: boolean;
  resizeHandle: HTMLDivElement | null;
  toggle: HTMLButtonElement | null;
  /** Slot the panel currently occupies, null while floating or drawer-hosted. */
  slot: SlotId | null;
  lastSlot: SlotId | null;
  pane: HTMLDivElement | null;
}

interface SavedLayout {
  [id: string]: { floating: boolean; x: number; y: number; w: number; h: number; maximized: boolean; visible?: boolean };
}

interface SavedSlot {
  panels: string[];
  ratios: number[];
}

type SavedSlots = Partial<Record<SlotId, SavedSlot>>;

const STORAGE_KEY = 'dawpup.windows.v1';
const SLOTS_KEY = 'dawpup.slots.v1';
const MIN_W = 300;
const MIN_H = 150;
const MIN_RATIO = 0.18;
const SLOT_IDS: SlotId[] = ['left', 'center', 'right'];
const DEFAULT_SLOT: Record<string, SlotId> = {
  browser: 'left',
  rack: 'left',
  patterns: 'left',
  playlist: 'center',
  mixer: 'center',
};

/** Default divider ratios per slot (used until the user drags a tile split). */
const DEFAULT_RATIOS: Partial<Record<SlotId, number[]>> = {
  left: [0.31, 0.3, 0.39], // Channel Rack / Patterns / Browser
  center: [0.45, 0.55], // Playlist / Mixer
  right: [1],
};

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function readLayout(): SavedLayout {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedLayout;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function readSlots(): SavedSlots {
  try {
    const raw = localStorage.getItem(SLOTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedSlots;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export class WindowManager {
  private readonly panels = new Map<string, ManagedPanel>();
  private readonly slots = new Map<SlotId, HTMLElement>();
  private readonly ratios: Record<SlotId, number[]> = { left: [], center: [], right: [] };
  private savedSlots: SavedSlots = readSlots();
  private slotsReady = false;
  private zCounter = 60;
  private saveTimer: number | null = null;
  private toolbarBottom = 93;
  private hintbarTop = 471;
  private dropTarget: SlotId | null = null;

  /** Called after a window floats/docks so the app can adjust host layout. */
  onChange: ((id: string, floating: boolean) => void) | null = null;
  /** Called from the window menu to open a panel in its own browser window. */
  onPopout: ((id: string) => void) | null = null;

  attachSlots(slots: Record<SlotId, HTMLElement>): void {
    for (const id of SLOT_IDS) {
      const element = slots[id];
      if (!element) continue;
      element.dataset.slot = id;
      element.classList.add('dock-slot');
      this.slots.set(id, element);
    }
  }

  register(id: string, label: string, root: HTMLElement, defaultSlot?: SlotId): void {
    if (this.panels.has(id)) return;
    const head = root.querySelector<HTMLElement>('.panel-head, .cs-head, [data-window-head]');
    if (!head) return;
    const entry: ManagedPanel = {
      id,
      label,
      root,
      home: root.parentElement ?? document.body,
      next: root.nextSibling,
      floating: false,
      rect: { x: 0, y: 0, w: 0, h: 0 },
      restored: null,
      maximized: false,
      resizeHandle: null,
      toggle: null,
      slot: null,
      lastSlot: defaultSlot ?? null,
      pane: null,
    };
    this.panels.set(id, entry);

    // Only slot-capable windows get the window menu button - for the others
    // (piano roll, history) the menu would only repeat their own close button.
    if (DEFAULT_SLOT[id]) {
      const toggle = el('button', {
        className: 'icon-btn tiny win-toggle',
        type: 'button',
        title: 'Window menu - float, dock, or attach to a slot',
        attrs: { 'aria-label': `Window options for ${label}` },
      }, [icon('window', 11)]);
      toggle.addEventListener('click', (event) => {
        event.stopPropagation();
        this.openWindowMenu(entry, event.clientX, event.clientY);
      });
      const actions = root.querySelector<HTMLElement>('.panel-actions');
      if (actions) actions.append(toggle);
      else head.append(toggle);
      entry.toggle = toggle;
    }

    this.installDrag(entry, head);
    head.addEventListener('dblclick', (event) => {
      if ((event.target as HTMLElement).closest('button, input, select, textarea, .knob')) return;
      if (entry.floating) this.toggleMaximize(id);
    });

    const saved = readLayout()[id];
    if (saved?.floating) {
      this.restoreFloating(entry, saved);
      if (saved.visible === false) entry.root.style.display = 'none';
      return;
    }

    if (defaultSlot) {
      const placement = this.findSavedPlacement(id, defaultSlot);
      this.place(entry, placement.slot, placement.index, false);
      if (saved?.visible === false) this.hidePanel(id);
    } else if (DEFAULT_SLOT[id]) {
      // A floating-by-default window (pattern rail) returns to the slot the
      // user attached it to last session, if any.
      for (const slotId of SLOT_IDS) {
        const index = this.savedSlots[slotId]?.panels.indexOf(id) ?? -1;
        if (index >= 0) {
          this.place(entry, slotId, index, false);
          if (saved?.visible === false) this.hidePanel(id);
          break;
        }
      }
    }
  }

  /** Apply saved divider ratios once every panel has registered. */
  finalizeSlots(): void {
    this.slotsReady = true;
    for (const slotId of this.slots.keys()) {
      const saved = this.savedSlots[slotId];
      const panes = this.panes(slotId);
      if (saved && saved.ratios.length === panes.length) {
        this.ratios[slotId] = saved.ratios.map((value) => (Number.isFinite(value) && value > 0 ? value : 1));
      }
      this.rebuildSlot(slotId);
    }
    this.saveSlots();
  }

  private findSavedPlacement(id: string, fallback: SlotId): { slot: SlotId; index: number } {
    for (const slotId of SLOT_IDS) {
      const saved = this.savedSlots[slotId];
      const index = saved?.panels.indexOf(id) ?? -1;
      if (index >= 0) return { slot: slotId, index };
    }
    return { slot: fallback, index: Number.MAX_SAFE_INTEGER };
  }

  private panes(slotId: SlotId): HTMLDivElement[] {
    const slot = this.slots.get(slotId);
    if (!slot) return [];
    return [...slot.children].filter(
      (node): node is HTMLDivElement => node instanceof HTMLElement && node.classList.contains('slot-pane'),
    );
  }

  private place(entry: ManagedPanel, slotId: SlotId, index = Number.MAX_SAFE_INTEGER, persist = true): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    this.stopFloating(entry);
    entry.root.style.display = '';
    if (entry.pane) {
      entry.pane.remove();
      entry.pane = null;
    }
    const pane = el('div', { className: 'slot-pane' });
    pane.dataset.panel = entry.id;
    pane.append(entry.root);
    const existing = this.panes(slotId);
    const target = Math.max(0, Math.min(index, existing.length));
    if (target >= existing.length) slot.append(pane);
    else existing[target]!.before(pane);
    entry.pane = pane;
    entry.slot = slotId;
    entry.lastSlot = slotId;
    this.syncToggle(entry);
    this.rebuildSlot(slotId);
    if (persist) {
      this.saveSlots();
      this.scheduleSave();
      this.onChange?.(entry.id, false);
    }
  }

  private rebuildSlot(slotId: SlotId): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    for (const split of [...slot.children]) {
      if (split instanceof HTMLElement && split.classList.contains('slot-split')) split.remove();
    }
    const panes = this.panes(slotId);
    const ratios = this.ratios[slotId];
    ratios.length = panes.length;
    for (let i = 0; i < panes.length; i += 1) {
      if (!Number.isFinite(ratios[i]) || ratios[i]! <= 0) ratios[i] = DEFAULT_RATIOS[slotId]?.[i] ?? 1;
      if (i < panes.length - 1) {
        const split = el('div', { className: 'slot-split', title: 'Drag to resize tiles · double-click to reset' });
        split.addEventListener('pointerdown', (event) => this.startTileResize(event, slotId, i));
        split.addEventListener('dblclick', () => {
          ratios[i] = 1;
          ratios[i + 1] = 1;
          this.rebuildSlot(slotId);
          this.saveSlots();
        });
        slot.insertBefore(split, panes[i + 1]!);
      }
    }
    this.applyRatios(slotId);
  }

  private applyRatios(slotId: SlotId): void {
    const panes = this.panes(slotId);
    const ratios = this.ratios[slotId];
    const grow = panes.map((_pane, index) => {
      const value = ratios[index];
      return Number.isFinite(value) && value! > 0 ? value! : 1;
    });
    // flex-grow sums below 1 leave free space unused, so normalise to 100.
    const total = grow.reduce((sum, value) => sum + value, 0) || 1;
    panes.forEach((pane, index) => {
      pane.style.flex = `${(grow[index]! / total) * 100} 1 0px`;
    });
  }

  private startTileResize(event: PointerEvent, slotId: SlotId, index: number): void {
    event.preventDefault();
    const slot = this.slots.get(slotId);
    if (!slot) return;
    const startY = event.clientY;
    const height = Math.max(1, slot.getBoundingClientRect().height);
    const start = [...this.ratios[slotId]];
    const total = start.reduce((sum, value) => sum + value, 0) || 1;
    const pair = (start[index] ?? 1) + (start[index + 1] ?? 1);
    const onMove = (move: PointerEvent): void => {
      const delta = ((move.clientY - startY) / height) * total;
      const first = clamp((start[index] ?? 1) + delta, MIN_RATIO, Math.max(MIN_RATIO, pair - MIN_RATIO));
      this.ratios[slotId][index] = first;
      this.ratios[slotId][index + 1] = pair - first;
      this.applyRatios(slotId);
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      this.saveSlots();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  private openWindowMenu(entry: ManagedPanel, x: number, y: number): void {
    const items: MenuItem[] = [];
    if (DEFAULT_SLOT[entry.id]) {
      items.push({
        label: entry.floating ? 'Dock window' : 'Float window',
        action: () => this.toggleFloat(entry.id),
      });
      items.push({ separator: true });
      for (const slotId of SLOT_IDS) {
        items.push({
          label: `Attach to ${slotId} slot`,
          disabled: !entry.floating && entry.slot === slotId,
          action: () => this.attach(entry.id, slotId),
        });
      }
    }
    if (entry.id === 'patterns') {
      items.push({ separator: true });
      items.push({ label: 'Close window', action: () => this.hidePanel(entry.id) });
    }
    if (entry.floating) {
      items.push({ separator: true });
      items.push({
        label: 'Reset position',
        action: () => {
          entry.rect = { x: 320, y: 120, w: 300, h: 380 };
          this.applyRect(entry);
          this.bringToFront(entry);
        },
      });
    }
    items.push({ separator: true });
    items.push({ label: 'Pop out to window', action: () => this.onPopout?.(entry.id) });
    openMenu(items, x, y);
  }

  /** Attach a panel to a slot, tiling it after the existing panes. */
  attach(id: string, slotId: SlotId): void {
    const entry = this.panels.get(id);
    if (!entry || !DEFAULT_SLOT[id]) return;
    this.clearDropHighlight();
    this.place(entry, slotId, Number.MAX_SAFE_INTEGER, true);
  }

  isFloating(id: string): boolean {
    return this.panels.get(id)?.floating ?? false;
  }

  slotOf(id: string): SlotId | null {
    return this.panels.get(id)?.slot ?? null;
  }

  lastSlotOf(id: string): SlotId | null {
    return this.panels.get(id)?.lastSlot ?? null;
  }

  toggleFloat(id: string): void {
    const entry = this.panels.get(id);
    if (!entry) return;
    if (entry.floating) this.dock(entry);
    else this.float(entry);
  }

  /** Float a registered panel at an explicit rect (or move/nudge it when already floating). */
  floatAt(id: string, rect: Partial<WindowRect>): void {
    const entry = this.panels.get(id);
    if (!entry) return;
    if (entry.floating) {
      entry.rect = clampWindowRect({ ...entry.rect, ...rect }, this.workspaceRect(), MIN_W, MIN_H);
      this.applyRect(entry);
      this.bringToFront(entry);
      this.scheduleSave();
      return;
    }
    this.float(entry, rect);
  }

  /** Hide a window; if it was tiled in a slot, free that pane too. */
  hidePanel(id: string): void {
    const entry = this.panels.get(id);
    if (!entry) return;
    entry.root.style.display = 'none';
    if (entry.pane) {
      const slotId = entry.slot;
      entry.pane.remove();
      entry.pane = null;
      entry.slot = null;
      if (slotId) {
        this.rebuildSlot(slotId);
        this.saveSlots();
      }
    }
    if (entry.resizeHandle) {
      entry.resizeHandle.remove();
      entry.resizeHandle = null;
    }
    this.scheduleSave();
    this.onChange?.(entry.id, entry.floating);
  }

  /** Reveal a panel hidden by hidePanel: back into its slot, or float it again. */
  showPanel(id: string): void {
    const entry = this.panels.get(id);
    if (!entry) return;
    if (entry.floating) {
      entry.root.style.display = '';
      this.applyRect(entry);
      this.bringToFront(entry);
      this.scheduleSave();
      return;
    }
    const slot = entry.lastSlot ?? DEFAULT_SLOT[id];
    if (slot) this.place(entry, slot, Number.MAX_SAFE_INTEGER, true);
    else entry.root.style.display = '';
  }

  /** View menu: show a hidden panel or hide a visible one. */
  togglePanel(id: string): void {
    if (this.isVisible(id)) this.hidePanel(id);
    else this.showPanel(id);
  }

  /** True when a registered panel is currently visible (docked or floating). */
  isVisible(id: string): boolean {
    const entry = this.panels.get(id);
    return Boolean(entry && !entry.root.style.display.includes('none') && (entry.floating || entry.slot));
  }

  private float(entry: ManagedPanel, rect?: Partial<WindowRect>): void {
    if (entry.floating) return;
    entry.root.style.display = '';
    const current = entry.root.getBoundingClientRect();
    const area = this.workspaceRect();
    const clamped = clampWindowRect(
      {
        x: rect?.x ?? current.left,
        y: rect?.y ?? current.top,
        w: rect?.w ?? Math.max(current.width, 520),
        h: rect?.h ?? Math.max(current.height, 320),
      },
      area,
      MIN_W,
      MIN_H,
    );
    entry.home = entry.root.parentElement ?? entry.home;
    entry.next = entry.root.nextSibling;
    if (entry.pane) {
      entry.pane.remove();
      entry.pane = null;
      if (entry.slot) {
        this.rebuildSlot(entry.slot);
        this.saveSlots();
      }
    }
    entry.slot = null;
    document.body.append(entry.root);
    entry.floating = true;
    entry.maximized = false;
    entry.rect = clamped;
    entry.root.classList.add('is-floating');
    this.applyRect(entry);
    this.installResize(entry);
    this.bringToFront(entry);
    this.syncToggle(entry);
    this.scheduleSave();
    this.onChange?.(entry.id, true);
  }

  private dock(entry: ManagedPanel): void {
    if (!entry.floating) return;
    if (DEFAULT_SLOT[entry.id]) {
      const slot = entry.lastSlot ?? DEFAULT_SLOT[entry.id]!;
      this.place(entry, slot, Number.MAX_SAFE_INTEGER, true);
      return;
    }
    this.stopFloating(entry);
    if (entry.next && entry.next.parentNode === entry.home) entry.home.insertBefore(entry.root, entry.next);
    else entry.home.append(entry.root);
    this.syncToggle(entry);
    this.scheduleSave();
    this.onChange?.(entry.id, false);
  }

  private stopFloating(entry: ManagedPanel): void {
    entry.floating = false;
    entry.maximized = false;
    entry.root.classList.remove('is-floating');
    entry.root.style.zIndex = '';
    this.clearRect(entry);
    if (entry.resizeHandle) {
      entry.resizeHandle.remove();
      entry.resizeHandle = null;
    }
  }

  private restoreFloating(entry: ManagedPanel, saved: { x: number; y: number; w: number; h: number; maximized: boolean }): void {
    this.float(entry, { x: saved.x, y: saved.y, w: saved.w, h: saved.h });
    if (saved.maximized) this.toggleMaximize(entry.id);
  }

  private applyRect(entry: ManagedPanel): void {
    const { x, y, w, h } = entry.rect;
    const style = entry.root.style;
    style.position = 'fixed';
    style.left = `${Math.round(x)}px`;
    style.top = `${Math.round(y)}px`;
    style.width = `${Math.round(w)}px`;
    style.height = `${Math.round(h)}px`;
    style.zIndex = String(entry.root.style.zIndex || ++this.zCounter);
  }

  private clearRect(entry: ManagedPanel): void {
    const style = entry.root.style;
    style.position = '';
    style.left = '';
    style.top = '';
    style.width = '';
    style.height = '';
  }

  private workspaceRect(): WindowRect {
    const top = this.toolbarBottom;
    const bottom = this.hintbarTop;
    return {
      x: 4,
      y: top + 4,
      w: Math.max(MIN_W, window.innerWidth - 8),
      h: Math.max(MIN_H, bottom - top - 8),
    };
  }

  toggleMaximize(id: string): void {
    const entry = this.panels.get(id);
    if (!entry || !entry.floating) return;
    if (!entry.maximized) {
      entry.restored = { ...entry.rect };
      const area = this.workspaceRect();
      entry.rect = area;
      entry.maximized = true;
    } else {
      entry.rect = entry.restored ?? entry.rect;
      entry.maximized = false;
    }
    this.applyRect(entry);
    this.scheduleSave();
  }

  private bringToFront(entry: ManagedPanel): void {
    this.zCounter += 1;
    entry.root.style.zIndex = String(this.zCounter);
  }

  /** Raise a window above the others (called whenever a window is opened or called upon). */
  front(id: string): void {
    const entry = this.panels.get(id);
    if (entry) this.bringToFront(entry);
  }

  private syncToggle(entry: ManagedPanel): void {
    if (!entry.toggle) return;
    setButtonIcon(entry.toggle, entry.floating ? 'maximize' : 'window', 11);
    entry.toggle.title = entry.floating ? 'Window menu - dock or attach to a slot' : 'Window menu - float or attach to a slot';
  }

  private slotAtPoint(x: number, y: number): SlotId | null {
    for (const slotId of SLOT_IDS) {
      const slot = this.slots.get(slotId);
      if (!slot) continue;
      const rect = slot.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return slotId;
    }
    return null;
  }

  private highlightDrop(slotId: SlotId | null): void {
    if (this.dropTarget === slotId) return;
    if (this.dropTarget) this.slots.get(this.dropTarget)?.classList.remove('is-drop-target');
    this.dropTarget = slotId;
    if (slotId) this.slots.get(slotId)?.classList.add('is-drop-target');
  }

  private clearDropHighlight(): void {
    this.highlightDrop(null);
  }

  private installDrag(entry: ManagedPanel, head: HTMLElement): void {
    head.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement).closest('button, input, select, textarea, .knob, .dialog')) return;
      this.bringToFront(entry);
      const startX = event.clientX;
      const startY = event.clientY;
      const initial = entry.root.getBoundingClientRect();
      let dragging = false;

      const onMove = (move: PointerEvent): void => {
        if (!dragging) {
          if (Math.hypot(move.clientX - startX, move.clientY - startY) < 5) return;
          dragging = true;
          if (!entry.floating) this.float(entry, { x: initial.left, y: initial.top, w: initial.width, h: initial.height });
        }
        if (entry.maximized) return;
        entry.rect = clampWindowRect(
          {
            ...entry.rect,
            x: initial.left + (move.clientX - startX),
            y: initial.top + (move.clientY - startY),
          },
          this.workspaceRect(),
          MIN_W,
          MIN_H,
        );
        this.applyRect(entry);
        if (DEFAULT_SLOT[entry.id]) this.highlightDrop(this.slotAtPoint(move.clientX, move.clientY));
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        const target = this.dropTarget;
        this.clearDropHighlight();
        if (dragging && target && DEFAULT_SLOT[entry.id]) {
          this.attach(entry.id, target);
          return;
        }
        if (dragging) this.scheduleSave();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  private installResize(entry: ManagedPanel): void {
    if (entry.resizeHandle) return;
    const handle = el('div', { className: 'win-resize', title: 'Drag to resize' });
    handle.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const startY = event.clientY;
      const startRect = { ...entry.rect };
      const onMove = (move: PointerEvent): void => {
        entry.maximized = false;
        entry.rect = clampWindowRect(
          {
            ...entry.rect,
            w: startRect.w + (move.clientX - startX),
            h: startRect.h + (move.clientY - startY),
          },
          this.workspaceRect(),
          MIN_W,
          MIN_H,
        );
        this.applyRect(entry);
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        this.scheduleSave();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
    entry.root.append(handle);
    entry.resizeHandle = handle;
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 250);
  }

  save(): void {
    const out: SavedLayout = {};
    for (const entry of this.panels.values()) {
      out[entry.id] = {
        floating: entry.floating,
        x: Math.round(entry.rect.x),
        y: Math.round(entry.rect.y),
        w: Math.round(entry.rect.w),
        h: Math.round(entry.rect.h),
        maximized: entry.maximized,
        visible: !entry.root.style.display.includes('none'),
      };
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
    } catch {
      // Layout persistence is best-effort.
    }
  }

  private saveSlots(): void {
    if (!this.slotsReady) return;
    const out: SavedSlots = {};
    for (const slotId of this.slots.keys()) {
      const panes = this.panes(slotId);
      out[slotId] = {
        panels: panes.map((pane) => pane.dataset.panel ?? ''),
        ratios: panes.map((_, index) => this.ratios[slotId][index] ?? 1),
      };
    }
    try {
      localStorage.setItem(SLOTS_KEY, JSON.stringify(out));
    } catch {
      // Layout persistence is best-effort.
    }
  }

  /** Called by the app once the toolbar/hint bar have real geometry. */
  measure(): void {
    const toolbar = document.querySelector('.toolbar')?.getBoundingClientRect();
    const hintbar = document.querySelector('.hintbar')?.getBoundingClientRect();
    this.toolbarBottom = toolbar?.bottom ?? 93;
    this.hintbarTop = hintbar?.top ?? window.innerHeight - 22;
    for (const entry of this.panels.values()) {
      if (!entry.floating || entry.root.style.display.includes('none')) continue;
      const area = this.workspaceRect();
      const clamped = clampWindowRect(entry.rect, area, MIN_W, MIN_H);
      if (clamped.x !== entry.rect.x || clamped.y !== entry.rect.y || clamped.w !== entry.rect.w || clamped.h !== entry.rect.h) {
        entry.rect = clamped;
        this.applyRect(entry);
        this.scheduleSave();
      }
    }
  }

  /** View > Reset layout: dock the slot panels to their defaults and close the extras. */
  resetLayout(): void {
    for (const slotId of SLOT_IDS) this.ratios[slotId] = [];
    for (const entry of this.panels.values()) {
      if (!DEFAULT_SLOT[entry.id]) continue;
      this.place(entry, DEFAULT_SLOT[entry.id]!, Number.MAX_SAFE_INTEGER, false);
    }
    for (const slotId of SLOT_IDS) this.rebuildSlot(slotId);
    this.save();
    this.saveSlots();
    for (const entry of this.panels.values()) this.onChange?.(entry.id, entry.floating);
  }

  countFloating(): number {
    let count = 0;
    for (const entry of this.panels.values()) if (entry.floating) count += 1;
    return count;
  }

  slotSummary(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const slotId of this.slots.keys()) {
      out[slotId] = this.panes(slotId).map((pane) => pane.dataset.panel ?? '');
    }
    return out;
  }
}
