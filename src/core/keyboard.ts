// other DAWs' typing-keyboard-to-piano layout. Kept in core so the editors can
// tell a musical keystroke from an editing shortcut without importing the input
// manager (and creating a cycle).

/** Semitone offset above the current keyboard octave for each typing key. */
export const TYPING_KEYS: Record<string, number> = {
  z: 0, s: 1, x: 2, d: 3, c: 4, v: 5, g: 6, b: 7, h: 8, n: 9, j: 10, m: 11,
  q: 12, '2': 13, w: 14, '3': 15, e: 16, r: 17, '5': 18, t: 19, '6': 20, y: 21, '7': 22, u: 23,
};

/** Semitone offset for `key`, or null when it is not a piano key. */
export function typingOffset(key: string): number | null {
  const offset = TYPING_KEYS[key.toLowerCase()];
  return offset === undefined ? null : offset;
}

export function isTypingKey(key: string): boolean {
  return typingOffset(key) !== null;
}
