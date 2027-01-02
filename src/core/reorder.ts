/**
 * Move one item within a list. `insertAt` is an insertion slot in the *original*
 * list (0..length): dropping after item i uses i + 1. Returns a fresh array and
 * treats invalid indexes as a no-op.
 */
export function moveItem<T>(items: readonly T[], from: number, insertAt: number): T[] {
  const copy = [...items];
  if (items.length < 2) return copy;
  if (!Number.isFinite(from) || !Number.isFinite(insertAt)) return copy;
  const source = Math.trunc(from);
  if (source < 0 || source >= items.length) return copy;
  const slot = Math.max(0, Math.min(items.length, Math.trunc(insertAt)));
  if (slot === source || slot === source + 1) return copy;
  const [item] = copy.splice(source, 1);
  const target = slot > source ? slot - 1 : slot;
  copy.splice(target, 0, item as T);
  return copy;
}
