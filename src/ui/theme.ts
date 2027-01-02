/** Visual tokens shared by CSS and canvas drawing. */
export const C = {
  bg0: '#121315',
  bg1: '#17181b',
  bg2: '#1e2024',
  bg3: '#25282d',
  bg4: '#2e3238',
  bg5: '#3a3f47',
  line: '#34383f',
  lineSoft: '#2a2d33',
  text: '#d9dce1',
  dim: '#8d939c',
  faint: '#626873',
  accent: '#7cff4f',
  accentDeep: '#3f9e1f',
  accent2: '#6fb3e0',
  green: '#8ed081',
  red: '#e06c5a',
  blue: '#5b9bd5',
  purple: '#9b7ad6',
  teal: '#4fc3c7',
  lcd: '#b8f28a',
  lcdBg: '#0f150d',
  black: '#0b0c0d',
  white: '#ffffff',
  /** Alternating canvas row tint (track/row zebra striping). */
  zebra: '#191b1e',
  /** Disabled / inactive control fill. */
  off: '#2a2c30',
  /** Grid lines inside canvas editors. */
  grid: '#23262b',
  gridStrong: '#31353c',
  /** Piano-roll key rows. */
  keyWhite: '#191b1f',
  keyBlack: '#15171a',
  /** Piano-roll keyboard strip. */
  kbWhite: '#d7d9dd',
  kbBlack: '#232529',
  kbLabel: '#1b1c1f',
  /** Step-sequencer cell fill. */
  stepOn: '#2b2e34',
  stepOff: '#232529',
  /** LCD / scope / waveform plate behind audio graphics. */
  scopeBg: '#0b0f0c',
  waveBg: '#0d1110',
  /** Automation envelope colours. */
  envelope: '#8ed0ff',
  envelopePoint: '#d7efff',
  envelopeEdge: '#2b6c94',
};

export type ThemeName = 'dark' | 'midnight' | 'light';

const DEFAULT_PALETTE = { ...C };

const THEME_OVERRIDES: Record<ThemeName, Partial<typeof C>> = {
  dark: {},
  midnight: {
    bg0: '#05070a',
    bg1: '#0a0d12',
    bg2: '#0f131a',
    bg3: '#151a23',
    bg4: '#1c2330',
    bg5: '#27303f',
    line: '#232b38',
    lineSoft: '#181f2a',
    text: '#d7e2ef',
    dim: '#8797aa',
    faint: '#5a6878',
    accent: '#64ff8a',
    accentDeep: '#1f9e4d',
    accent2: '#6aa8e0',
    lcd: '#7dffa6',
    lcdBg: '#06120a',
    black: '#000000',
    zebra: '#0d1117',
    off: '#1b222c',
    grid: '#161d26',
    gridStrong: '#202935',
    keyWhite: '#0e141c',
    keyBlack: '#0a0f16',
    kbWhite: '#c9d4e2',
    kbBlack: '#1b222c',
    kbLabel: '#0a0f16',
    stepOn: '#1d2632',
    stepOff: '#151c26',
    scopeBg: '#04080c',
    waveBg: '#060a0e',
    envelope: '#7fc4ff',
    envelopePoint: '#cfe8ff',
    envelopeEdge: '#1f5b82',
  },
  light: {
    bg0: '#eceff1',
    bg1: '#f5f7f8',
    bg2: '#ffffff',
    bg3: '#e6eaee',
    bg4: '#d8dde3',
    bg5: '#c5ccd4',
    line: '#c3cad2',
    lineSoft: '#d8dde3',
    text: '#1c2229',
    dim: '#56606b',
    faint: '#68727d',
    accent: '#177a34',
    accentDeep: '#0d6b2d',
    accent2: '#2a6ea8',
    green: '#2f8f4e',
    red: '#c0392b',
    blue: '#2a6ea8',
    purple: '#6b4fa0',
    teal: '#1f8a8a',
    lcd: '#1f7a3a',
    lcdBg: '#e8f5e9',
    black: '#1c2229',
    white: '#ffffff',
    zebra: '#e9edf1',
    off: '#cdd4db',
    grid: '#dfe4e9',
    gridStrong: '#c8cfd7',
    keyWhite: '#fbfcfd',
    keyBlack: '#e4e9ee',
    kbWhite: '#ffffff',
    kbBlack: '#4a545f',
    kbLabel: '#3d4752',
    stepOn: '#b9c2cc',
    stepOff: '#d3dae1',
    scopeBg: '#f2f5f7',
    waveBg: '#f2f5f7',
    envelope: '#1d6fa5',
    envelopePoint: '#0d4c73',
    envelopeEdge: '#7fb4d4',
  },
};

/** Resolve a theme's full canvas palette without touching the DOM. */
export function paletteFor(name: ThemeName): typeof C {
  return { ...DEFAULT_PALETTE, ...THEME_OVERRIDES[name] };
}

type ThemeListener = () => void;
const themeListeners = new Set<ThemeListener>();

/**
 * Subscribe to theme switches. Canvas-drawn controls (knobs, HUD, previews)
 * register here so they repaint with the new palette instead of keeping the
 * colours they were first drawn with. Returns an unsubscribe function.
 */
export function onThemeChange(listener: ThemeListener): () => void {
  themeListeners.add(listener);
  return () => themeListeners.delete(listener);
}

let currentTheme: ThemeName = 'dark';

/** The palette currently applied (last call to applyTheme). */
export function activeTheme(): ThemeName {
  return currentTheme;
}

/** Switch the canvas palette and the CSS theme attribute together. */
export function applyTheme(name: ThemeName): void {
  Object.assign(C, paletteFor(name));
  currentTheme = name;
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = name;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', name === 'light' ? '#f5f7f8' : '#7cff4f');
  }
  for (const listener of [...themeListeners]) listener();
}

export function font(size: number, weight: 400 | 500 | 600 | 700 = 500, mono = false): string {
  return `${weight} ${size}px ${mono ? "'JetBrains Mono', ui-monospace, monospace" : "'Inter', 'Segoe UI', system-ui, sans-serif"}`;
}

function clampByte(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : Math.round(n);
}

export function parseHex(color: string): { r: number; g: number; b: number } {
  const value = color.trim();
  if (value.startsWith('rgb')) {
    const numbers = value
      .slice(value.indexOf('(') + 1, value.lastIndexOf(')'))
      .split(',')
      .map((part) => Number.parseFloat(part));
    return {
      r: clampByte(Number.isFinite(numbers[0]) ? numbers[0]! : 0),
      g: clampByte(Number.isFinite(numbers[1]) ? numbers[1]! : 0),
      b: clampByte(Number.isFinite(numbers[2]) ? numbers[2]! : 0),
    };
  }
  const hex = value.replace('#', '');
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  return {
    r: parseInt(full.slice(0, 2), 16) || 0,
    g: parseInt(full.slice(2, 4), 16) || 0,
    b: parseInt(full.slice(4, 6), 16) || 0,
  };
}

export function rgba(hex: string, alpha: number): string {
  const { r, g, b } = parseHex(hex);
  return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, alpha))})`;
}

/** Mix two hex colours: t=0 gives a, t=1 gives b. */
export function mix(a: string, b: string, t: number): string {
  const ca = parseHex(a);
  const cb = parseHex(b);
  const f = Math.max(0, Math.min(1, t));
  return `rgb(${clampByte(ca.r + (cb.r - ca.r) * f)},${clampByte(ca.g + (cb.g - ca.g) * f)},${clampByte(
    ca.b + (cb.b - ca.b) * f,
  )})`;
}

export function lighten(hex: string, amount: number): string {
  return mix(hex, C.white, amount);
}

export function darken(hex: string, amount: number): string {
  return mix(hex, C.black, amount);
}
