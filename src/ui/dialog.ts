import { el } from './dom';
import { iconButton } from './icons';

/**
 * In-app dialogs. Native `alert`/`confirm`/`prompt` pause the whole page, look
 * nothing like the DAW and can't be styled, so DAWpup never uses them.
 */
export interface PromptOptions {
  title: string;
  label?: string;
  value?: string;
  placeholder?: string;
  confirmLabel?: string;
  /** Return an error message to block submission, or null when valid. */
  validate?: (value: string) => string | null;
  onAccept: (value: string) => void;
}

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
}

let activeDialog: { backdrop: HTMLDivElement; restore: HTMLElement | null; onClose: (() => void) | null } | null = null;

export function closeDialog(): void {
  if (!activeDialog) return;
  const { backdrop, restore, onClose } = activeDialog;
  activeDialog = null;
  backdrop.remove();
  restore?.focus();
  onClose?.();
}

export function isDialogOpen(): boolean {
  return activeDialog !== null;
}

/** Open a dialog with arbitrary content. The returned close() runs the onClose hook. */
export function showDialog(
  title: string,
  body: HTMLElement[],
  footer: HTMLElement[],
  onClose?: () => void,
): { close: () => void; backdrop: HTMLDivElement } {
  const backdrop = shell(title, body, footer, onClose);
  return { close: () => closeDialog(), backdrop };
}

function shell(title: string, body: HTMLElement[], footer: HTMLElement[], onClose?: () => void): HTMLDivElement {
  closeDialog();
  const backdrop = el('div', { className: 'dialog-backdrop' });
  const win = el('div', { className: 'dialog', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': title } });
  const head = el('div', { className: 'dialog-head' });
  head.append(el('div', { className: 'dialog-title', text: title }));
  // Dialogs can be dragged around by their title bar like other floating windows.
  head.addEventListener('pointerdown', (event) => {
    if ((event.target as HTMLElement).closest('button, input, select, textarea')) return;
    event.preventDefault();
    const rect = win.getBoundingClientRect();
    win.style.position = 'fixed';
    win.style.left = `${rect.left}px`;
    win.style.top = `${rect.top}px`;
    win.style.width = `${rect.width}px`;
    win.style.margin = '0';
    const grabX = event.clientX - rect.left;
    const grabY = event.clientY - rect.top;
    const move = (moveEvent: PointerEvent): void => {
      const x = Math.max(0, Math.min(window.innerWidth - rect.width, moveEvent.clientX - grabX));
      const y = Math.max(0, Math.min(window.innerHeight - 40, moveEvent.clientY - grabY));
      win.style.left = `${x}px`;
      win.style.top = `${y}px`;
    };
    const end = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  });
  const closeBtn = iconButton('close', { className: 'tiny', title: 'Close (Esc)' });
  closeBtn.addEventListener('click', () => closeDialog());
  head.append(closeBtn);
  const content = el('div', { className: 'dialog-body' }, body);
  const foot = el('div', { className: 'dialog-foot' }, footer);
  win.append(head, content, foot);
  backdrop.append(win);
  document.body.append(backdrop);
  activeDialog = { backdrop, restore: document.activeElement as HTMLElement | null, onClose: onClose ?? null };
  backdrop.addEventListener('pointerdown', (event) => {
    if (event.target === backdrop) closeDialog();
  });
  win.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDialog();
    }
  });
  return backdrop;
}

export function promptText(options: PromptOptions): void {  const input = el('input', { className: 'dialog-input', attrs: { type: 'text', spellcheck: 'false' } });
  input.value = options.value ?? '';
  if (options.placeholder) input.placeholder = options.placeholder;
  const error = el('div', { className: 'dialog-error' });
  const row = el('label', { className: 'dialog-field' });
  if (options.label) row.append(el('span', { className: 'dialog-label', text: options.label }));
  row.append(input);

  const submit = (): void => {
    const message = options.validate?.(input.value) ?? null;
    if (message) {
      error.textContent = message;
      input.focus();
      return;
    }
    const value = input.value;
    closeDialog();
    options.onAccept(value);
  };

  const cancel = el('button', { className: 'btn', text: 'Cancel', type: 'button' });
  cancel.addEventListener('click', () => closeDialog());
  const accept = el('button', { className: 'btn primary', text: options.confirmLabel ?? 'OK', type: 'button' });
  accept.addEventListener('click', submit);

  const backdrop = shell(options.title, [row, error], [cancel, accept]);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  });
  requestAnimationFrame(() => {
    input.focus();
    input.select();
    void backdrop;
  });
}

export function confirmAction(options: ConfirmOptions): void {
  const cancel = el('button', { className: 'btn', text: 'Cancel', type: 'button' });
  cancel.addEventListener('click', () => closeDialog());
  const accept = el('button', {
    className: `btn ${options.danger ? 'danger' : 'primary'}`,
    text: options.confirmLabel ?? 'Confirm',
    type: 'button',
  });
  accept.addEventListener('click', () => {
    closeDialog();
    options.onConfirm();
  });
  const body = el('div', { className: 'dialog-message', text: options.message });
  shell(options.title, [body], [cancel, accept]);
  requestAnimationFrame(() => accept.focus());
}
