import { serializeProject } from '../core/project';
import type { Project } from '../core/types';

const STORAGE_KEY = 'dawpup.autosave.v1';

export function saveAutosave(project: Project): void {
  try {
    localStorage.setItem(STORAGE_KEY, serializeProject(project, false));
  } catch {
    // Storage quota or private mode: autosave is best-effort.
  }
}

export function readAutosave(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearAutosave(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function createAutosaver(save: (project: Project) => void, delayMs = 1200): (project: Project) => void {
  let timer: number | null = null;
  let pending: Project | null = null;
  return (project: Project) => {
    pending = project;
    if (timer !== null) clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      if (pending) save(pending);
    }, delayMs);
  };
}
