import { el } from './dom';
import { openMenu, type MenuItem } from './menu';
import { C, font, onThemeChange } from './theme';
import { clamp, logMap, logUnmap } from '../core/util';
import { promptText } from './dialog';

export interface KnobOptions {
  label: string;
  value: number;
  min: number;
  max: number;
  def: number;
  curve?: 'lin' | 'log';
  size?: number;
  format?: (value: number) => string;
  /** Quantization step in value units (undefined/0 = continuous). */
  step?: number;
  /** Vertical drag pixels for a full-range sweep (default 150; Ctrl = 4x). */
  dragPixels?: number;
  onChange?: (value: number) => void;
  onStart?: () => void;
  onCommit?: (value: number) => void;
  /** Adds an "Automate this parameter" entry to the right-click menu. */
  onAutomate?: () => void;
  /** Label shown in the automation entry (defaults to "this parameter"). */
  automateLabel?: string;
}

/**
 * other-DAW-style rotary control: drag vertically, Ctrl for fine movement, Alt-click or
 * middle-click to reset, right-click for the value menu.
 */
export class Knob {
  readonly el: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private value: number;
  private dragging = false;
  private startY = 0;
  private startValue = 0;
  private wheelTimer: number | null = null;
  private readonly size: number;

  constructor(private readonly options: KnobOptions) {
    this.size = options.size ?? 42;
    this.value = options.value;
    this.canvas = el('canvas', { className: 'knob-canvas' });
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(this.size * dpr);
    this.canvas.height = Math.round(this.size * dpr);
    this.canvas.style.width = `${this.size}px`;
    this.canvas.style.height = `${this.size}px`;
    this.ctx = this.canvas.getContext('2d')!;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.el = el('div', { className: 'knob', title: `${options.label}: ${this.text}` }, [this.canvas]);
    this.el.append(el('div', { className: 'knob-label', text: options.label }));
    // Repaint with the new palette on theme switches; self-clears once detached.
    const off = onThemeChange(() => {
      if (this.el.isConnected) this.draw();
      else off();
    });
    this.attach();
    this.draw();
  }

  get valueOf(): number {
    return this.value;
  }

  setValue(value: number, silent = false): void {
    this.value = this.quantize(clamp(value, this.options.min, this.options.max));
    this.el.title = `${this.options.label}: ${this.text}${this.options.onAutomate ? ' · right-click to automate' : ''}`;
    this.draw();
    if (!silent) this.options.onChange?.(this.value);
  }

  private quantize(value: number): number {
    const step = this.options.step;
    if (!step || step <= 0) return value;
    const snapped = Math.round((value - this.options.min) / step) * step + this.options.min;
    return clamp(Number(snapped.toFixed(10)), this.options.min, this.options.max);
  }

  private get norm(): number {
    if (this.options.curve === 'log' && this.options.min > 0) {
      return logUnmap(this.value, this.options.min, this.options.max);
    }
    return (this.value - this.options.min) / (this.options.max - this.options.min);
  }

  private valueFromNorm(norm: number): number {
    const t = clamp(norm, 0, 1);
    if (this.options.curve === 'log' && this.options.min > 0) {
      return logMap(t, this.options.min, this.options.max);
    }
    return this.options.min + t * (this.options.max - this.options.min);
  }

  private get text(): string {
    if (this.options.format) return this.options.format(this.value);
    if (Math.abs(this.value) >= 100) return this.value.toFixed(0);
    return this.value.toFixed(2);
  }

  private draw(): void {
    const ctx = this.ctx;
    const size = this.size;
    const cx = size / 2;
    const cy = size / 2;
    const radius = size / 2 - 5;
    ctx.clearRect(0, 0, size, size);
    const start = Math.PI * 0.75;
    const end = Math.PI * 2.25;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.strokeStyle = C.bg5;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, start, end);
    ctx.stroke();
    ctx.strokeStyle = C.accent;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, start, start + (end - start) * this.norm);
    ctx.stroke();
    // pointer
    const angle = start + (end - start) * this.norm;
    ctx.strokeStyle = C.text;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(angle) * radius * 0.45, cy + Math.sin(angle) * radius * 0.45);
    ctx.lineTo(cx + Math.cos(angle) * radius * 0.82, cy + Math.sin(angle) * radius * 0.82);
    ctx.stroke();
    ctx.fillStyle = C.bg4;
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 0.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = C.dim;
    ctx.font = font(8, 500, true);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(this.text, cx, cy);
  }

  private typeInValue(): void {
    promptText({
      title: `Set ${this.options.label}`,
      label: `${this.options.label} (${this.options.min} – ${this.options.max})`,
      value: this.value.toFixed(3),
      confirmLabel: 'Set',
      validate: (value) => {
        const parsed = Number.parseFloat(value);
        if (!Number.isFinite(parsed)) return 'Enter a number';
        return parsed < this.options.min || parsed > this.options.max
          ? `Range is ${this.options.min} – ${this.options.max}`
          : null;
      },
      onAccept: (value) => {
        this.setValue(Number.parseFloat(value));
        this.options.onCommit?.(this.value);
      },
    });
  }

  private attach(): void {
    this.canvas.addEventListener('pointerdown', (event) => {
      if (event.button === 2) return;
      event.preventDefault();
      this.canvas.setPointerCapture(event.pointerId);
      if (event.button === 1 || event.altKey) {
        this.setValue(this.options.def);
        this.options.onCommit?.(this.value);
        return;
      }
      this.dragging = true;
      this.startY = event.clientY;
      this.startValue = this.norm;
      this.options.onStart?.();
    });
    this.canvas.addEventListener('pointermove', (event) => {
      if (!this.dragging) return;
      const dragPixels = this.options.dragPixels ?? 150;
      const speed = event.ctrlKey ? dragPixels * 4 : dragPixels;
      const delta = (this.startY - event.clientY) / speed;
      this.value = this.quantize(this.valueFromNorm(this.startValue + delta));
      this.el.title = `${this.options.label}: ${this.text}${this.options.onAutomate ? ' · right-click to automate' : ''}`;
      this.draw();
      this.options.onChange?.(this.value);
    });
    const end = (): void => {
      if (!this.dragging) return;
      this.dragging = false;
      this.options.onCommit?.(this.value);
    };
    this.canvas.addEventListener('pointerup', end);
    this.canvas.addEventListener('pointercancel', end);
    this.el.addEventListener(
      'wheel',
      (event) => {
        if (this.dragging) return;
        event.preventDefault();
        event.stopPropagation();
        const direction = event.deltaY < 0 ? 1 : -1;
        const step = event.shiftKey ? 0.002 : 0.01;
        this.options.onStart?.();
        this.setValue(this.valueFromNorm(this.norm + direction * step));
        this.el.title = `${this.options.label}: ${this.text}${this.options.onAutomate ? ' · right-click to automate' : ''}`;
        if (this.wheelTimer !== null) window.clearTimeout(this.wheelTimer);
        this.wheelTimer = window.setTimeout(() => {
          this.wheelTimer = null;
          this.options.onCommit?.(this.value);
        }, 220);
      },
      { passive: false },
    );
    this.canvas.addEventListener('dblclick', (event) => {
      event.preventDefault();
      this.typeInValue();
    });
    this.canvas.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const items: MenuItem[] = [
        { label: 'Reset to default', action: () => { this.setValue(this.options.def); this.options.onCommit?.(this.value); } },
        { label: 'Type in value…', action: () => this.typeInValue() },
      ];
      if (this.options.onAutomate) {
        items.push(
          { separator: true },
          {
            label: `Automate ${this.options.automateLabel ?? this.options.label}…`,
            action: () => this.options.onAutomate?.(),
          },
        );
      }
      openMenu(items, event.clientX, event.clientY);
    });
  }
}
