import { normalizeSettings, PROFILE_KIND, PROFILE_VERSION, readSettings, writeSettings, type AppSettings } from '../core/settings';

interface ProfileLayout {
  windows?: string;
  slots?: string;
  splitters?: string;
  fxPlacement?: string;
}

export interface DawpupProfile {
  kind: typeof PROFILE_KIND;
  version: typeof PROFILE_VERSION;
  exportedAt: string;
  appVersion: string;
  settings: AppSettings;
  layout: ProfileLayout;
  userFxPresets?: string;
}

export interface ProfileStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function systemStorage(): ProfileStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Collect settings, window/tile layout and browser-saved presets into a profile. */
export function buildProfile(storage: ProfileStorage | null = systemStorage()): DawpupProfile {
  const get = (key: string): string | undefined => {
    try {
      return storage?.getItem(key) ?? undefined;
    } catch {
      return undefined;
    }
  };
  return {
    kind: PROFILE_KIND,
    version: PROFILE_VERSION,
    exportedAt: new Date().toISOString(),
    appVersion: '0.2',
    settings: readSettings(),
    layout: {
      windows: get('dawpup.windows.v1'),
      slots: get('dawpup.windows.slots.v1'),
      splitters: get('dawpup.layout.v1'),
      fxPlacement: get('dawpup.fxPlacement.v1'),
    },
    userFxPresets: get('dawpup.fxPresets.v1'),
  };
}

export interface AppliedProfile {
  settings: AppSettings;
  warnings: string[];
  layoutKeys: string[];
}

/**
 * Validate a parsed profile and write its layout blobs. Settings are returned
 * for the caller to apply through the store (so the app re-renders live).
 */
export function applyProfileData(
  raw: unknown,
  storage: ProfileStorage | null = systemStorage(),
): AppliedProfile {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (value.kind !== PROFILE_KIND) throw new Error('Not a DAWpup profile');
  if (value.version !== PROFILE_VERSION) throw new Error(`Unsupported profile version: ${String(value.version)}`);
  const warnings: string[] = [];
  const settings = normalizeSettings(value.settings);
  const layoutKeys: string[] = [];
  const layout = (value.layout && typeof value.layout === 'object' ? value.layout : {}) as Record<string, unknown>;
  const targets: Array<[string, unknown]> = [
    ['dawpup.windows.v1', layout.windows],
    ['dawpup.windows.slots.v1', layout.slots],
    ['dawpup.layout.v1', layout.splitters],
    ['dawpup.fxPlacement.v1', layout.fxPlacement],
    ['dawpup.fxPresets.v1', value.userFxPresets],
  ];
  for (const [key, blob] of targets) {
    if (typeof blob !== 'string' || blob.length === 0) continue;
    try {
      JSON.parse(blob);
      storage?.setItem(key, blob);
      layoutKeys.push(key);
    } catch {
      warnings.push(`Ignored corrupt ${key}`);
    }
  }
  writeSettings(settings);
  return { settings, warnings, layoutKeys };
}
