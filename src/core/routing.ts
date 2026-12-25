import type { MixerTrack } from './types';

/**
 * Mixer send routing helpers. Post-fader sends are allowed to form a DAG only:
 * a cycle would feed a bus back into itself and howl.
 */
export function sendCreatesCycle(tracks: MixerTrack[], from: number, to: number): boolean {
  if (from === to) return true;
  if (from < 0 || to < 0 || from >= tracks.length || to >= tracks.length) return true;
  const seen = new Set<number>();
  const stack = [to];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === from) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    // Sidechain sends control a detector only; they never route audible audio,
    // so they cannot close an audio feedback loop.
    for (const send of tracks[current]?.sends ?? []) {
      if (!send.sidechain) stack.push(send.track);
    }
  }
  return false;
}

export function clampSendAmount(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  return amount < 0 ? 0 : amount > 1 ? 1 : amount;
}

/** Detector high-pass cutoff clamped to the audible control range (20 = off). */
export function clampDetectorHpf(value: number): number {
  if (!Number.isFinite(value)) return 20;
  return Math.max(20, Math.min(2000, value));
}

/** Remove self-sends, duplicates and cycle-forming sends from a track list. */
export function sanitizeSends(tracks: MixerTrack[]): void {
  const accepted: MixerTrack['sends'][] = tracks.map(() => []);
  const graph: MixerTrack[] = tracks.map((track, index) => ({ ...track, sends: accepted[index]! }));
  for (let from = 0; from < tracks.length; from += 1) {
    for (const send of tracks[from]!.sends) {
      if (send.track === from || send.track < 0 || send.track >= tracks.length) continue;
      if (accepted[from]!.some((existing) => existing.track === send.track && Boolean(existing.sidechain) === Boolean(send.sidechain))) continue;
      if (!send.sidechain && sendCreatesCycle(graph, from, send.track)) continue;
      accepted[from]!.push({ ...send, amount: clampSendAmount(send.amount), sidechain: send.sidechain === true });
    }
  }
  tracks.forEach((track, index) => {
    track.sends = accepted[index]!;
  });
}

/** other-DAW-style: add or update an audio send from `from` to `to` (keeps existing routes). */
export function routeToTrack(
  tracks: MixerTrack[],
  from: number,
  to: number,
  amount = 1,
  nextId = Date.now(),
): boolean {
  if (from === to || from < 0 || to < 0 || from >= tracks.length || to >= tracks.length) return false;
  if (sendCreatesCycle(tracks, from, to)) return false;
  const src = tracks[from]!;
  const existing = src.sends.find((s) => s.track === to && !s.sidechain);
  if (existing) {
    existing.amount = clampSendAmount(amount);
  } else {
    src.sends.push({ id: nextId, track: to, amount: clampSendAmount(amount), sidechain: false });
  }
  return true;
}

/** other-DAW-style: route `from` exclusively to `to` (disables Master route & removes other audio sends). */
export function routeToTrackOnly(
  tracks: MixerTrack[],
  from: number,
  to: number,
  amount = 1,
  nextId = Date.now(),
): boolean {
  if (from === to || from < 0 || to < 0 || from >= tracks.length || to >= tracks.length) return false;
  if (sendCreatesCycle(tracks, from, to)) return false;
  const src = tracks[from]!;
  src.routeToMaster = false;
  src.sends = src.sends.filter((s) => s.sidechain === true);
  src.sends.push({ id: nextId, track: to, amount: clampSendAmount(amount), sidechain: false });
  return true;
}

/** other-DAW-style: sidechain `from` into `to` (detector signal only, keeps existing audio routes). */
export function sidechainToTrack(
  tracks: MixerTrack[],
  from: number,
  to: number,
  amount = 1,
  nextId = Date.now(),
): boolean {
  if (from === to || from < 0 || to < 0 || from >= tracks.length || to >= tracks.length) return false;
  const src = tracks[from]!;
  const existing = src.sends.find((s) => s.track === to && s.sidechain === true);
  if (existing) {
    existing.amount = clampSendAmount(amount);
  } else {
    src.sends.push({ id: nextId, track: to, amount: clampSendAmount(amount), sidechain: true });
  }
  return true;
}

/** other-DAW-style: sidechain `from` exclusively into `to` (disables Master route & removes other sends). */
export function sidechainToTrackOnly(
  tracks: MixerTrack[],
  from: number,
  to: number,
  amount = 1,
  nextId = Date.now(),
): boolean {
  if (from === to || from < 0 || to < 0 || from >= tracks.length || to >= tracks.length) return false;
  const src = tracks[from]!;
  src.routeToMaster = false;
  src.sends = [{ id: nextId, track: to, amount: clampSendAmount(amount), sidechain: true }];
  return true;
}

/** Remove any audio/sidechain route from `from` to `to`. */
export function unrouteTrack(tracks: MixerTrack[], from: number, to: number, sidechain?: boolean): void {
  const src = tracks[from];
  if (!src) return;
  src.sends = src.sends.filter((s) => {
    if (s.track !== to) return true;
    if (sidechain === undefined) return false;
    return Boolean(s.sidechain) !== sidechain;
  });
}

/**
 * DAW Stereo Separation / Polarity / Swap 2x2 gain matrix.
 * sep: -1 = 100% mono merge, 0 = identity, +1 = 100% wide (mid/side).
 */
export function stereoMatrixGains(
  stereoSep: number,
  reversePolarity: boolean,
  swapStereo: boolean,
): { ll: number; rl: number; lr: number; rr: number } {
  const sep = Math.max(-1, Math.min(1, stereoSep));
  const w = 1 + sep;
  const sign = reversePolarity ? -1 : 1;
  const same = ((1 + w) * 0.5) * sign;
  const cross = ((1 - w) * 0.5) * sign;
  return swapStereo ? { ll: cross, rl: same, lr: same, rr: cross } : { ll: same, rl: cross, lr: cross, rr: same };
}

/** List all track indices currently sidechained into `destIndex`. */
export function sidechainSourcesFor(tracks: MixerTrack[], destIndex: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < tracks.length; i += 1) {
    if (i === destIndex) continue;
    if (tracks[i]!.sends.some((s) => s.track === destIndex && s.sidechain === true)) {
      out.push(i);
    }
  }
  return out;
}
