import type { BuiltinSampleId } from './drums';

/**
 * Bundled real drum-machine recordings (CC0 / public domain) served from
 * `public/samples/`. Missing ids fall back to the procedural recipes in
 * `drums.ts`, which are also used for synthetic FX (zap, sweep).
 *
 * Sources and licenses are listed in `public/samples/CREDITS.md`.
 */
export const BUILTIN_SAMPLE_URLS: Partial<Record<BuiltinSampleId, string>> = {
  // TR-808 (Michael Fischer sample set, CC0)
  kick: '/samples/tr808/kick.wav',
  kick808: '/samples/tr808/kick-long.wav',
  snare: '/samples/tr808/snare.wav',
  snare808: '/samples/tr808/snare-long.wav',
  clap: '/samples/tr808/clap.wav',
  hatClosed: '/samples/tr808/hat-closed.wav',
  hatOpen: '/samples/tr808/hat-open.wav',
  shaker: '/samples/tr808/shaker.wav',
  rim: '/samples/tr808/rim.wav',
  tom: '/samples/tr808/tom-low.wav',
  conga: '/samples/tr808/conga-low.wav',
  cowbell: '/samples/tr808/cowbell.wav',

  // TR-909 (Beat Tab, CC0)
  kick909: '/samples/tr909/kick.wav',
  snare909: '/samples/tr909/snare.wav',
  clap909: '/samples/tr909/clap.wav',
  hat909Closed: '/samples/tr909/hat-closed.wav',
  hat909Open: '/samples/tr909/hat-open.wav',
  rim909: '/samples/tr909/rim.wav',
  tom909: '/samples/tr909/tom.wav',
  crash909: '/samples/tr909/crash.wav',
  ride: '/samples/tr909/ride.wav',

  // TR-707 (Beat Tab, CC0)
  kick707: '/samples/tr707/kick.wav',
  snare707: '/samples/tr707/snare.wav',
  hat707: '/samples/tr707/hat.wav',
  clap707: '/samples/tr707/clap.wav',
  rim707: '/samples/tr707/rim.wav',
  tom707: '/samples/tr707/tom.wav',

  // TR-606 (Beat Tab, CC0)
  kick606: '/samples/tr606/kick.wav',
  snare606: '/samples/tr606/snare.wav',
  hat606: '/samples/tr606/hat.wav',
  tom606: '/samples/tr606/tom.wav',

  // LinnDrum LM-2 (oramics/sampled, public domain)
  kickLinn: '/samples/lm2/kick.wav',
  snareLinn: '/samples/lm2/snare.wav',
  hatLinn: '/samples/lm2/hat.wav',
  tomLinn: '/samples/lm2/tom.wav',
  rideLinn: '/samples/lm2/ride.wav',

  // Roland CR-78 (oramics/sampled, public domain)
  kickCR78: '/samples/cr78/kick.wav',
  snareCR78: '/samples/cr78/snare.wav',
  hatCR78: '/samples/cr78/hat.wav',
  rimCR78: '/samples/cr78/rim.wav',
  congaCR78: '/samples/cr78/conga.wav',
  tambourineCR78: '/samples/cr78/tambourine.wav',

  // Breaks (Sonic Pi CC0 loops, pitched to 170 BPM and tiled to 2 bars)
  amenBreak: '/samples/breaks/amen.wav',
  thinkBreak: '/samples/breaks/breakbeat.wav',
};

let preload: Promise<Map<string, AudioBuffer>> | null = null;
let preloaded: Map<string, AudioBuffer> | null = null;

/**
 * Decode the bundled pack in the background using an OfflineAudioContext so the
 * first Play does not wait for the network or decoder. Safe to call repeatedly.
 */
export function preloadSamplePack(): Promise<Map<string, AudioBuffer>> {
  if (preload) return preload;
  preload = (async () => {
    const map = new Map<string, AudioBuffer>();
    try {
      const ctx = new OfflineAudioContext(1, 1, 44100);
      const entries = Object.entries(BUILTIN_SAMPLE_URLS) as Array<[BuiltinSampleId, string]>;
      await Promise.all(
        entries.map(async ([id, url]) => {
          try {
            const response = await fetch(url);
            if (!response.ok) return;
            map.set(id, await ctx.decodeAudioData(await response.arrayBuffer()));
          } catch {
            // Keep the procedural fallback for this id.
          }
        }),
      );
    } catch {
      // No OfflineAudioContext here; loadPack will decode on the live context.
    }
    preloaded = map;
    return map;
  })();
  return preload;
}

/** Already-decoded pack, or null while the background preload is still running. */
export function preloadedSamplePack(): Map<string, AudioBuffer> | null {
  return preloaded;
}
