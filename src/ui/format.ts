import { BEATS_PER_BAR, TICKS_PER_BAR, TICKS_PER_BEAT, TICKS_PER_STEP } from '../core/constants';

/** bar:beat:step, 1-based, like other DAWs' song position readout. */
export function formatPosition(tick: number): string {
  const t = Math.max(0, Math.round(tick));
  const bar = Math.floor(t / TICKS_PER_BAR) + 1;
  const beat = Math.floor((t % TICKS_PER_BAR) / TICKS_PER_BEAT) + 1;
  const step = Math.floor((t % TICKS_PER_BEAT) / TICKS_PER_STEP) + 1;
  return `${bar}:${beat}:${String(step).padStart(2, '0')}`;
}

export function formatBarBeat(tick: number): string {
  const t = Math.max(0, Math.round(tick));
  const bar = Math.floor(t / TICKS_PER_BAR) + 1;
  const beat = Math.floor((t % TICKS_PER_BAR) / TICKS_PER_BEAT) + 1;
  return `${bar}:${beat}`;
}

export function formatBars(tick: number): string {
  return `${Math.max(1, Math.ceil(tick / TICKS_PER_BAR))} bar${Math.ceil(tick / TICKS_PER_BAR) === 1 ? '' : 's'}`;
}

export function stepLabel(step: number): string {
  const beat = Math.floor(step / 4) + 1;
  return `${beat}.${(step % 4) + 1}`;
}

export const BEATS = BEATS_PER_BAR;
