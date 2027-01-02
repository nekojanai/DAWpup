import { el } from './dom';
import { showDialog } from './dialog';
import { APP_VERSION, brandMark } from './brand';
import type { AudioEngine } from '../audio/engine';
import { playClicker } from '../audio/clicker';
import { icon } from './icons';

declare const __BUILD_HASH__: string;

/**
 * Help > About: brand, build identity and the GitHub link. `startup` marks the
 * automatic dialog opened on app start: its clicker waits one second after the
 * first gesture so the audio context is fully awake before it plays.
 */
export function openAboutDialog(engine?: AudioEngine, startup = false): void {
  const body = el('div', { className: 'about' });
  const hero = el('div', { className: 'about-hero' });
  hero.append(brandMark(true));
  body.append(hero);

  const meta = el('div', { className: 'about-meta' });
  meta.append(el('span', { className: 'about-version', text: `v${APP_VERSION}-greenline-${__BUILD_HASH__}` }));
  body.append(meta);

  const linkRow = (label: string, text: string, href: string): HTMLElement => {
    const row = el('div', { className: 'about-github' });
    const link = el('a', {
      className: 'about-link',
      attrs: { href, target: '_blank', rel: 'noopener noreferrer' },
    }, [text, icon('globe', 11)]);
    row.append(el('span', { className: 'about-label', text: label }), link);
    return row;
  };
  body.append(linkRow('GitHub', 'GitHub', 'https://dawpup.nekojanai.moe/github'));
  body.append(linkRow('Source', 'Source code', 'https://dawpup.nekojanai.moe/source'));
  body.append(linkRow('Web', 'nekojanai.moe', `https://dawpup.nekojanai.moe/?v=${__BUILD_HASH__}`));
  body.append(linkRow('Feedback', 'Tangled issues', 'https://dawpup.nekojanai.moe/feedback'));

  const clickerBtn = el('button', { className: 'btn', text: 'Play clicker noise', type: 'button' });
  const updateClicker = (): void => {
    const now = Date.now();
    const stats = readClickerStats();
    stats.recent = stats.recent.filter((t) => now - t < CLICKER_WINDOW_MS);
    const cooling = stats.recent.length >= CLICKER_LIMIT;
    clickerBtn.disabled = cooling;
    if (cooling) {
      const until = stats.recent[stats.recent.length - CLICKER_LIMIT]! + CLICKER_WINDOW_MS;
      const remaining = Math.max(1, Math.ceil((until - now) / 1000));
      clickerBtn.textContent = `Play clicker noise (${remaining}s)`;
      clickerBtn.title = `Cooling down - clicked ${stats.total} times`;
    } else {
      clickerBtn.textContent = stats.total > 0 ? `Play clicker noise (${stats.total})` : 'Play clicker noise';
      clickerBtn.title = `Played ${stats.total} times`;
    }
  };
  clickerBtn.addEventListener('click', () => {
    const now = Date.now();
    const stats = readClickerStats();
    stats.recent = stats.recent.filter((t) => now - t < CLICKER_WINDOW_MS);
    if (stats.recent.length >= CLICKER_LIMIT) {
      updateClicker();
      return;
    }
    stats.recent.push(now);
    stats.total += 1;
    writeClickerStats(stats);
    if (engine) playClicker(engine);
    updateClicker();
  });
  updateClicker();
  const timer = window.setInterval(updateClicker, 1000);
  const close = el('button', { className: 'btn primary', text: 'Close', type: 'button' });
  const dialog = showDialog('About DAWpup', [body], [clickerBtn, close], () => window.clearInterval(timer));
  dialog.backdrop.querySelector('.dialog')?.classList.add('dialog-wide', 'dialog-about');
  close.addEventListener('click', () => dialog.close());
  if (engine) playClicker(engine, startup ? { delaySeconds: 1 } : undefined);
  requestAnimationFrame(() => close.focus());
}

const CLICKER_KEY = 'dawpup.clicker.clicks.v1';
const CLICKER_LIMIT = 5;
const CLICKER_WINDOW_MS = 60_000;

interface ClickerStats {
  total: number;
  recent: number[];
}

function readClickerStats(): ClickerStats {
  try {
    const raw = localStorage.getItem(CLICKER_KEY);
    if (!raw) return { total: 0, recent: [] };
    const parsed = JSON.parse(raw) as Partial<ClickerStats>;
    return {
      total: typeof parsed.total === 'number' ? parsed.total : 0,
      recent: Array.isArray(parsed.recent) ? parsed.recent.filter((t): t is number => typeof t === 'number') : [],
    };
  } catch {
    return { total: 0, recent: [] };
  }
}

function writeClickerStats(stats: ClickerStats): void {
  try {
    localStorage.setItem(CLICKER_KEY, JSON.stringify(stats));
  } catch {
    // storage unavailable
  }
}
