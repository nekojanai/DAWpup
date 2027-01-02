import { el } from '../ui/dom';

/**
 * Draggable splitters for the outer workspace (left/right slot widths) and the
 * piano-roll drawer height. Sizes persist in one layout record. Splits between
 * tiled panels inside a slot are owned by the WindowManager.
 */
export interface SplitterLayout {
  browserWidth: number;
  mixerWidth: number;
  drawerHeight: number;
}

const STORAGE_KEY = 'dawpup.layout.v1';

const DEFAULTS: SplitterLayout = {
  browserWidth: 460,
  mixerWidth: 426,
  drawerHeight: 368,
};

export function readSplitterLayout(): SplitterLayout {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    return { ...DEFAULTS, ...(JSON.parse(raw) as Partial<SplitterLayout>) };
  } catch {
    return { ...DEFAULTS };
  }
}

function save(layout: SplitterLayout): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // ignore storage failures
  }
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export interface SplitterTargets {
  /** The left dock slot. */
  browser: HTMLElement;
  /** The right dock slot. */
  mixer: HTMLElement;
  drawer: HTMLElement;
}

export function installSplitters(targets: SplitterTargets): void {
  const layout = readSplitterLayout();

  const applyLayout = (): void => {
    if (layout.browserWidth > 0) targets.browser.style.flex = `0 0 ${layout.browserWidth}px`;
    if (layout.mixerWidth > 0) targets.mixer.style.flex = `0 0 ${layout.mixerWidth}px`;
    if (layout.drawerHeight > 0) targets.drawer.style.height = `${layout.drawerHeight}px`;
  };
  applyLayout();

  const vertical = (
    target: HTMLElement,
    key: 'browserWidth' | 'mixerWidth',
    invert: boolean,
    min: number,
    max: number,
  ): HTMLElement => {
    const grip = el('div', { className: 'splitter splitter-v', title: 'Drag to resize · double-click to reset' });
    grip.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = target.getBoundingClientRect().width;
      const onMove = (move: PointerEvent): void => {
        const delta = (move.clientX - startX) * (invert ? -1 : 1);
        const width = clamp(startWidth + delta, min, max);
        target.style.flex = `0 0 ${width}px`;
        layout[key] = Math.round(width);
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        save(layout);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
    grip.addEventListener('dblclick', () => {
      layout[key] = DEFAULTS[key];
      target.style.flex = '';
      save(layout);
    });
    return grip;
  };

  const browserGrip = vertical(targets.browser, 'browserWidth', false, 180, 460);
  const mixerGrip = vertical(targets.mixer, 'mixerWidth', true, 280, 680);

  const drawerGrip = el('div', { className: 'drawer-grip', title: 'Drag to resize the piano roll · double-click to reset' });
  drawerGrip.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = targets.drawer.getBoundingClientRect().height || 320;
    const onMove = (move: PointerEvent): void => {
      const height = clamp(startHeight - (move.clientY - startY), 200, window.innerHeight * 0.8);
      targets.drawer.style.height = `${height}px`;
      layout.drawerHeight = Math.round(height);
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      save(layout);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
  drawerGrip.addEventListener('dblclick', () => {
    layout.drawerHeight = 0;
    targets.drawer.style.height = '';
    save(layout);
  });

  targets.browser.after(browserGrip);
  targets.mixer.before(mixerGrip);
  targets.drawer.prepend(drawerGrip);
}
