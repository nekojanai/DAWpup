import type { AppCtx } from '../app/actions';
import { el } from './dom';
import { openMenu, type MenuItem } from './menu';

export class HintBar {
  readonly root: HTMLElement;
  private readonly app: AppCtx;
  private readonly hintEl: HTMLSpanElement;
  private readonly statusEl: HTMLSpanElement;
  private toastUntil = 0;
  private lastHint = '';
  private readonly toastHistory: string[] = [];

  constructor(app: AppCtx) {
    this.app = app;
    this.root = el('footer', { className: 'hintbar' });
    this.hintEl = el('span', { className: 'hint-text', text: '' });
    this.statusEl = el('span', { className: 'hint-status', text: '' });
    this.statusEl.title = 'Click for recent notifications';
    this.statusEl.style.cursor = 'pointer';
    this.statusEl.addEventListener('click', (event) => {
      const items: MenuItem[] = this.toastHistory
        .slice()
        .reverse()
        .map((message) => ({ label: message, disabled: true }));
      if (items.length === 0) items.push({ label: 'No notifications yet', disabled: true });
      items.push({ separator: true }, { label: 'Clear notifications', action: () => this.toastHistory.splice(0) });
      openMenu(items, event.clientX, event.clientY);
    });
    this.root.append(this.hintEl, this.statusEl);
  }

  setToast(message: string): void {
    this.statusEl.textContent = message;
    this.toastUntil = performance.now() + 4200;
    this.toastHistory.push(message);
    if (this.toastHistory.length > 30) this.toastHistory.shift();
  }

  frame(now: number): void {
    const hint = this.app.store.hint;
    if (hint !== this.lastHint) {
      this.lastHint = hint;
      this.hintEl.textContent = hint || 'Welcome to DAWpup - hover any control for help. Press Space to play.';
    }
    if (this.toastUntil > 0 && now > this.toastUntil) {
      this.toastUntil = 0;
      this.statusEl.textContent = '';
    }
  }
}
