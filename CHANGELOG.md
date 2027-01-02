# Changelog

## Unreleased

### FX inserts
- **OTT** - Xfer-style 3-band multiband up/down compressor (LR4 88.3 Hz / 2.5 kHz crossover, stereo-linked RMS, fixed -30 dB threshold, soft knee) with a dedicated editor: Depth, Time, In Gain, Out Gain, Upward/Downward, H/M/L band gains and live per-band dB meters; presets include OTT Default / OTT (Bass) / Glue / Pump / Smash.
- **Gross Beat** - DAW-style time/volume mapping editor: 2-bar rolling-buffer `dawpup-grossbeat` worklet driven by editable 1-bar Time and Volume envelopes (4-beat × 8-beat mapping panel with safety/reverse guides and playback locator), Time/Volume slot grids (Repeat/Reverse/Speed/Gates/Tremolo etc.), ATT/REL/TNS, snap buttons, and per-envelope point editing.
- **Love Filter** - resonant LFO-swept filter with Lowpass/Bandpass/Highpass modes, drive and mix; presets Sweep / Acid / Vowel / Wobble.
- **Limiter** - added Input gain and automation targets; master ceiling unchanged.
- FX browser search now matches compact aliases (`lovefilter`, `grossbeat`) and every insert editor uses a DAW-style preset bar (previous/next preset buttons, search, save options).

### Persistence & window management
- Pattern rail and History panel now restore their saved visibility across reloads; closing them persists.
- Playlist snap select follows the global snap, persists, and syncs with the toolbar and piano-roll snap selects.
- Mixer FX placement lives in `AppSettings` (profile export/import included).
- Floating windows are clamped inside the workspace (never behind the toolbar or hint bar) on open/restore/drag/resize.
- View > **Reset layout** docks slot panels to defaults and closes floating extras.
- `F9` toggles the pattern rail; shortcuts dialog gained a Windows section.
- Typing-keyboard toggle persists across reloads; Play/Pause now pauses in place while Stop keeps rewind-to-zero.

### Misc
- Double-click a mixer strip name to rename the track.
- Window-rect clamping, profile round-trip and FX worklet tests added.
