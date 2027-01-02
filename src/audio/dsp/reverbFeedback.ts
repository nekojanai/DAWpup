/** Highest comb feedback Reverb 2 allows: keeps the tail decaying instead of growing. */
export const REVERB_MAX_FEEDBACK = 0.98;

/**
 * Comb feedback for Reverb 2. Base 0.7 plus the Size and Decay contributions
 * (Mode B adds 5%), clamped below 1 so high Size + Decay settings can never
 * make each echo louder than the one before it.
 */
export function reverbFeedback(size: number, decay: number, modeB: boolean): number {
  const raw = 0.7 + (size * 0.28 + decay * 0.08) * (modeB ? 1.05 : 1);
  return Math.min(REVERB_MAX_FEEDBACK, raw);
}
