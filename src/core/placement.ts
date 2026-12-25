export type FxPlacementMode = 'auto' | 'right' | 'below';
export type FxPlacement = 'right' | 'below';

/**
 * Auto keeps the insert panel beside the strips when the mixer is wider than it
 * is tall, and under them when it is taller than it is wide.
 */
export function resolveFxPlacement(mode: FxPlacementMode, width: number, height: number): FxPlacement {
  if (mode === 'right' || mode === 'below') return mode;
  return width > height ? 'right' : 'below';
}

export function cycleFxPlacement(mode: FxPlacementMode): FxPlacementMode {
  return mode === 'auto' ? 'right' : mode === 'right' ? 'below' : 'auto';
}

export function fxPlacementLabel(mode: FxPlacementMode): string {
  return mode === 'auto' ? 'Auto' : mode === 'right' ? 'Right' : 'Below';
}
