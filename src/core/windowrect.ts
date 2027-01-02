/** Clamp a floating window rect inside a workspace area (toolbar/hintbar safe). */
export interface WindowRectLike {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AreaLike {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function clampWindowRect(rect: WindowRectLike, area: AreaLike, minW = 300, minH = 150): WindowRectLike {
  const maxW = Math.max(minW, area.w);
  const maxH = Math.max(minH, area.h);
  const w = Math.min(Math.max(rect.w, minW), maxW);
  const h = Math.min(Math.max(rect.h, minH), maxH);
  const x = Math.min(Math.max(rect.x, area.x), Math.max(area.x, area.x + area.w - w));
  const y = Math.min(Math.max(rect.y, area.y), Math.max(area.y, area.y + area.h - h));
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}
