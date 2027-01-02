/** Two-finger pinch/pan for canvas editors, installed as capture listeners. */

export interface PinchHandlers {
  /** Called with an incremental zoom factor (>1 zooms in). */
  zoom: (factor: number) => void;
  /** Called with the incremental centre movement in CSS pixels. */
  pan: (dx: number, dy: number) => void;
}

export function installPinch(canvas: HTMLElement, handlers: PinchHandlers): () => void {
  const points = new Map<number, { x: number; y: number }>();
  let pinch: { distance: number; cx: number; cy: number } | null = null;
  canvas.style.touchAction = 'none';

  const current = (): [{ x: number; y: number }, { x: number; y: number }] | null => {
    const entries = [...points.values()];
    return entries.length >= 2 ? [entries[0]!, entries[1]!] : null;
  };
  const begin = (): void => {
    const pair = current();
    if (!pair) {
      pinch = null;
      return;
    }
    pinch = {
      distance: Math.max(1, Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y)),
      cx: (pair[0].x + pair[1].x) / 2,
      cy: (pair[0].y + pair[1].y) / 2,
    };
  };

  const down = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch') return;
    points.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (points.size === 2) begin();
  };
  const move = (event: PointerEvent): void => {
    if (!points.has(event.pointerId)) return;
    points.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (points.size < 2 || !pinch) return;
    const pair = current();
    if (!pair) return;
    const distance = Math.max(1, Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y));
    const cx = (pair[0].x + pair[1].x) / 2;
    const cy = (pair[0].y + pair[1].y) / 2;
    handlers.zoom(distance / pinch.distance);
    handlers.pan(cx - pinch.cx, cy - pinch.cy);
    pinch = { distance, cx, cy };
    event.preventDefault();
    event.stopPropagation();
  };
  const up = (event: PointerEvent): void => {
    points.delete(event.pointerId);
    if (points.size < 2) pinch = null;
  };
  canvas.addEventListener('pointerdown', down, { capture: true });
  canvas.addEventListener('pointermove', move, { capture: true });
  canvas.addEventListener('pointerup', up, { capture: true });
  canvas.addEventListener('pointercancel', up, { capture: true });
  return () => {
    canvas.removeEventListener('pointerdown', down, { capture: true });
    canvas.removeEventListener('pointermove', move, { capture: true });
    canvas.removeEventListener('pointerup', up, { capture: true });
    canvas.removeEventListener('pointercancel', up, { capture: true });
  };
}
