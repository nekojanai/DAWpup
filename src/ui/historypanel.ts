import type { AppCtx } from '../app/actions';
import { el } from './dom';
import { iconButton } from './icons';

/**
 * Snapshot history browser. Undo is snapshot-based, so the list is positional
 * rather than labelled: clicking a step rewinds to that state by undoing the
 * newer snapshots one at a time.
 */
export class HistoryPanel {
  readonly root: HTMLDivElement;
  private readonly app: AppCtx;
  private readonly list: HTMLDivElement;
  private readonly count: HTMLElement;
  private readonly off: () => void;
  private signature = '';

  constructor(app: AppCtx) {
    this.app = app;
    this.root = el('div', { className: 'history-panel' });
    const head = el('div', { className: 'history-head', attrs: { 'data-window-head': '1' } });
    this.count = el('span', { className: 'history-count', text: 'No history' });
    const undo = el('button', { className: 'btn tiny-btn', text: 'Undo', type: 'button' });
    const redo = el('button', { className: 'btn tiny-btn', text: 'Redo', type: 'button' });
    const close = iconButton('close', { className: 'tiny', title: 'Close history' });
    undo.addEventListener('click', () => this.app.store.undo() && this.render());
    redo.addEventListener('click', () => this.app.store.redo() && this.render());
    close.addEventListener('click', () => this.app.closeHistory?.());
    head.append(this.count, undo, redo, close);
    this.list = el('div', { className: 'history-list' });
    this.root.append(head, this.list);
    // The app loop polls the depth signature; store events fire per pointer move
    // during gestures, which would rebuild this DOM far too often.
    this.off = () => {};
    this.render();
  }

  dispose(): void {
    this.off();
  }

  frame(): void {
    const signature = `${this.app.store.history.depth.undo}:${this.app.store.history.depth.redo}`;
    if (signature !== this.signature) this.render();
  }

  render(): void {
    const store = this.app.store;
    this.signature = `${store.history.depth.undo}:${store.history.depth.redo}`;
    this.count.textContent =
      store.history.depth.undo + store.history.depth.redo === 0
        ? 'No history yet'
        : `${store.history.depth.undo} undo · ${store.history.depth.redo} redo`;
    this.list.innerHTML = '';
    if (store.history.depth.undo === 0 && store.history.depth.redo === 0) {
      this.list.append(el('div', { className: 'history-empty', text: 'Edit the project to build history' }));
      return;
    }
    // Newest undo step first. Step 1 is the latest state before the current one.
    const undoLabels = store.undoLabels();
    for (let step = 1; step <= undoLabels.length; step += 1) {
      const item = el('button', {
        className: 'history-item',
        type: 'button',
        text: `${step}. ${undoLabels[step - 1] ?? 'Edit'}`,
      });
      item.addEventListener('click', () => {
        for (let i = 0; i < step; i += 1) if (!store.undo()) break;
        this.render();
      });
      this.list.append(item);
    }
    if (store.history.depth.redo > 0) {
      this.list.append(el('div', { className: 'history-separator', text: 'Redo available' }));
      const redoLabels = store.redoLabels();
      for (let step = 1; step <= redoLabels.length; step += 1) {
        const item = el('button', {
          className: 'history-item is-redo',
          type: 'button',
          text: `Redo ${step}. ${redoLabels[step - 1] ?? 'Edit'}`,
        });
        item.addEventListener('click', () => {
          for (let i = 0; i < step; i += 1) if (!store.redo()) break;
          this.render();
        });
        this.list.append(item);
      }
    }
  }
}
