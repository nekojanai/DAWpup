import { el, makeCanvas, on } from './dom';
import { C, font } from './theme';

export interface PanelOptions {
  title: string;
  className?: string;
  /** Buttons/text rendered at the right end of the title bar. */
  actions?: HTMLElement[];
  /** Hide the title bar (the panel's header becomes a tool strip on its own). */
  hideHead?: boolean;
}

/**
 * A canvas panel with two layers:
 *   - content: the expensive scene, redrawn only when the model or the view changes
 *   - overlay: playhead, hover, marquee, meters - cheap, redrawn per frame
 *
 * That split is the core of DAWpup's UI performance story: playback never
 * repaints the pattern grid.
 */
export abstract class Panel {
  readonly root: HTMLDivElement;
  readonly head: HTMLDivElement;
  readonly body: HTMLDivElement;
  protected readonly contentCanvas: HTMLCanvasElement;
  protected readonly overlayCanvas: HTMLCanvasElement;
  protected ctx: CanvasRenderingContext2D;
  protected overlay: CanvasRenderingContext2D;
  protected width = 0;
  protected height = 0;
  protected dpr = 1;
  private measuredWidth = 0;
  private measuredHeight = 0;
  private sizeDirty = true;
  private contentDirty = true;
  private overlayDirty = true;
  private resizeObserver: ResizeObserver | null = null;

  constructor(options: PanelOptions) {
    this.root = el('div', { className: `panel ${options.className ?? ''}`.trim() });
    this.root.setAttribute('role', 'region');
    this.root.setAttribute('aria-label', options.title);
    this.head = el('div', { className: 'panel-head' });
    if (!options.hideHead) {
      const title = el('div', { className: 'panel-title', text: options.title });
      this.head.append(title);
      if (options.actions?.length) {
        const actions = el('div', { className: 'panel-actions' });
        for (const action of options.actions) actions.append(action);
        this.head.append(actions);
      }
      this.root.append(this.head);
    }
    this.body = el('div', { className: 'panel-body' });
    this.contentCanvas = makeCanvas('panel-canvas');
    this.overlayCanvas = makeCanvas('panel-canvas panel-overlay');
    this.overlayCanvas.tabIndex = 0;
    this.overlayCanvas.setAttribute('aria-label', `${options.title} editor`);
    this.body.append(this.contentCanvas, this.overlayCanvas);
    this.root.append(this.body);

    this.ctx = this.contentCanvas.getContext('2d')!;
    this.overlay = this.overlayCanvas.getContext('2d')!;

    this.resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry && entry.contentRect.width > 0 && entry.contentRect.height > 0) {
        this.measuredWidth = Math.max(1, Math.floor(entry.contentRect.width));
        this.measuredHeight = Math.max(1, Math.floor(entry.contentRect.height));
        this.sizeDirty = false;
      } else {
        this.sizeDirty = true;
      }
      this.markDirty();
    });
    this.resizeObserver.observe(this.body);
    this.setupInteraction(this.overlayCanvas);
  }

  mount(parent: HTMLElement): void {
    this.sizeDirty = true;
    parent.append(this.root);
  }

  destroy(): void {
    this.resizeObserver?.disconnect();
    this.root.remove();
  }

  markDirty(): void {
    this.contentDirty = true;
    this.overlayDirty = true;
  }

  markOverlay(): void {
    this.overlayDirty = true;
  }

  /** Called once per animation frame by the render loop. */
  frame(): void {
    if (!this.root.isConnected) return;
    if (this.sizeDirty || this.measuredWidth === 0 || this.measuredHeight === 0) {
      const rect = this.body.getBoundingClientRect();
      this.measuredWidth = Math.max(1, Math.floor(rect.width));
      this.measuredHeight = Math.max(1, Math.floor(rect.height));
      this.sizeDirty = false;
    }
    const width = this.measuredWidth;
    const height = this.measuredHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (width !== this.width || height !== this.height || dpr !== this.dpr) {
      this.width = width;
      this.height = height;
      this.dpr = dpr;
      for (const canvas of [this.contentCanvas, this.overlayCanvas]) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
      }
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.overlay.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.markDirty();
    }
    if (this.contentDirty) {
      this.contentDirty = false;
      this.ctx.save();
      this.ctx.clearRect(0, 0, width, height);
      this.drawContent(this.ctx, width, height);
      this.ctx.restore();
    }
    if (this.overlayDirty || this.wantsOverlayFrame()) {
      this.overlayDirty = false;
      this.overlay.save();
      this.overlay.clearRect(0, 0, width, height);
      this.drawOverlay(this.overlay, width, height);
      this.overlay.restore();
    }
  }

  protected abstract drawContent(ctx: CanvasRenderingContext2D, width: number, height: number): void;

  protected drawOverlay(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    void ctx;
    void width;
    void height;
  }

  /** Override to keep the overlay animating (playhead, meters). */
  protected wantsOverlayFrame(): boolean {
    return false;
  }

  /** Subclasses wire pointer/keyboard handlers on the overlay canvas. */
  protected setupInteraction(canvas: HTMLCanvasElement): void {
    void canvas;
  }

  protected localPoint(event: PointerEvent | MouseEvent | WheelEvent): { x: number; y: number } {
    const rect = this.overlayCanvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  /**
   * Cursors deliberately stay put. Changing the pointer mid-gesture (crosshair,
   * resize arrows) makes hit targets feel unstable and selections imprecise;
   * affordances are surfaced in the hint bar instead.
   */
  protected setCursor(_cursor: string): void {
    // intentionally no-op
  }
}

// ---- shared drawing helpers ------------------------------------------------

export function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  // The app uses square corners everywhere; keep the helper signature so all
  // callers stay declarative but ignore the requested radius.
  void r;
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.closePath();
}

export function label(
  ctx: CanvasRenderingContext2D,
  value: string,
  x: number,
  y: number,
  color = C.dim,
  size = 9,
  weight: 400 | 500 | 600 | 700 = 500,
  align: CanvasTextAlign = 'left',
  baseline: CanvasTextBaseline = 'middle',
): void {
  ctx.fillStyle = color;
  ctx.font = font(size, weight);
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  ctx.fillText(value, x, y);
}

export function truncate(ctx: CanvasRenderingContext2D, value: string, maxWidth: number): string {
  if (ctx.measureText(value).width <= maxWidth) return value;
  let end = value.length;
  while (end > 0 && ctx.measureText(`${value.slice(0, end)}…`).width > maxWidth) end -= 1;
  return `${value.slice(0, Math.max(0, end))}…`;
}

export function registerHoverHint(hint: () => string): () => void {
  let last = '';
  return () => {
    const next = hint();
    if (next !== last) last = next;
    return next;
  };
}

/** Attach a wheel handler that always prevents page scroll. */
export function wheel(canvas: HTMLCanvasElement, handler: (event: WheelEvent, point: { x: number; y: number }) => void): void {
  on(canvas, 'wheel', (event) => {
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    handler(event, { x: event.clientX - rect.left, y: event.clientY - rect.top });
  }, { passive: false });
}

export function dprScale(ctx: CanvasRenderingContext2D, dpr: number): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
