import { el } from './dom';
import { icon } from './icons';

export interface MenuItem {
  label?: string;
  action?: () => void;
  checked?: boolean;
  disabled?: boolean;
  separator?: boolean;
  hint?: string;
  submenu?: MenuItem[];
  shortcut?: string;
}

interface Panel {
  el: HTMLDivElement;
  depth: number;
  /** Row that owns this submenu (null for the root menu). */
  owner: HTMLDivElement | null;
}

let panels: Panel[] = [];
let cleanup: (() => void) | null = null;
let keyboardPanel = 0;
let keyboardIndex = 0;
const BASE_Z = 1000;

function actionableRows(panel: Panel): HTMLElement[] {
  return [...panel.el.querySelectorAll<HTMLElement>('.menu-item:not(.is-disabled)')];
}

function paintKeyboardHighlight(): void {
  panels.forEach((panel, panelIndex) => {
    actionableRows(panel).forEach((row, rowIndex) => {
      row.classList.toggle('is-kbd', panelIndex === keyboardPanel && rowIndex === keyboardIndex);
    });
  });
}

function resetKeyboard(): void {
  keyboardPanel = 0;
  keyboardIndex = 0;
  paintKeyboardHighlight();
}

export function closeMenu(): void {
  for (const panel of panels) panel.el.remove();
  panels = [];
  cleanup?.();
  cleanup = null;
}

/** Closes every panel deeper than `depth`. */
function closeDeeperThan(depth: number): void {
  const keep: Panel[] = [];
  for (const panel of panels) {
    if (panel.depth > depth) panel.el.remove();
    else keep.push(panel);
  }
  panels = keep;
}

function insideAnyPanel(node: Node | null): boolean {
  if (!node) return false;
  return panels.some((panel) => panel.el.contains(node));
}

/**
 * Position a panel next to its owner row, flipping left when it would run off
 * the right edge and clamping vertically. Panels are siblings of the root menu
 * rather than children, so opening a submenu never stretches the parent.
 */
function positionPanel(panelEl: HTMLDivElement, owner: HTMLDivElement, depth: number): void {
  panelEl.style.position = 'fixed';
  panelEl.style.zIndex = String(BASE_Z + depth);
  const rect = owner.getBoundingClientRect();
  const menuRect = panelEl.getBoundingClientRect();
  const gap = 2;
  let left = rect.right + gap;
  if (left + menuRect.width > window.innerWidth - 4) {
    left = rect.left - menuRect.width - gap;
  }
  if (left < 4) left = 4;
  let top = rect.top - 5;
  if (top + menuRect.height > window.innerHeight - 4) {
    top = Math.max(4, window.innerHeight - menuRect.height - 4);
  }
  panelEl.style.left = `${Math.round(left)}px`;
  panelEl.style.top = `${Math.round(top)}px`;
}

function openSubmenu(owner: HTMLDivElement, items: MenuItem[], depth: number): void {
  closeDeeperThan(depth);
  const existing = panels.find((panel) => panel.owner === owner);
  if (existing) return;
  const menu = renderMenu(items, depth + 1);
  menu.style.position = 'fixed';
  document.body.append(menu);
  panels.push({ el: menu, depth: depth + 1, owner });
  positionPanel(menu, owner, depth + 1);
  menu.addEventListener('mouseleave', (event) => {
    const to = event.relatedTarget as Node | null;
    if (insideAnyPanel(to)) return;
    closeDeeperThan(depth);
  });
}

function renderMenu(items: MenuItem[], depth = 0): HTMLDivElement {
  const menu = el('div', { className: 'menu', attrs: { role: 'menu' } });
  if (depth > 0) menu.classList.add('menu-sub');
  for (const item of items) {
    if (item.separator) {
      menu.append(el('div', { className: 'menu-sep', attrs: { role: 'separator' } }));
      continue;
    }
    const row = el('div', {
      className: `menu-item ${item.disabled ? 'is-disabled' : ''} ${item.checked ? 'is-checked' : ''}`.trim(),
      title: item.hint ?? '',
      attrs: {
        role: item.submenu?.length ? 'menuitem' : 'menuitem',
        'aria-disabled': item.disabled ? 'true' : 'false',
        ...(item.checked === undefined ? {} : { 'aria-checked': item.checked ? 'true' : 'false' }),
        ...(item.submenu?.length ? { 'aria-haspopup': 'menu' } : {}),
      },
    });
    const check = el('span', { className: 'menu-check' }, item.checked ? [icon('check', 11)] : []);
    const text = el('span', { className: 'menu-label', text: item.label ?? '' });
    row.append(check, text);
    if (item.shortcut) row.append(el('span', { className: 'menu-shortcut', text: item.shortcut }));
    if (item.submenu?.length) {
      row.append(el('span', { className: 'menu-arrow' }, [icon('chevron-right', 10)]));
      row.addEventListener('mouseenter', () => {
        if (item.disabled) return;
        openSubmenu(row, item.submenu!, depth);
      });
      row.addEventListener('mouseleave', (event) => {
        const to = event.relatedTarget as Node | null;
        if (insideAnyPanel(to)) return;
        closeDeeperThan(depth);
      });
      row.addEventListener('click', (event) => {
        event.stopPropagation();
        if (item.disabled) return;
        openSubmenu(row, item.submenu!, depth);
      });
    } else if (!item.disabled) {
      row.addEventListener('click', (event) => {
        event.stopPropagation();
        closeMenu();
        item.action?.();
      });
    }
    menu.append(row);
  }
  return menu;
}

export function openMenu(items: MenuItem[], x: number, y: number): void {
  closeMenu();
  const menu = renderMenu(items);
  menu.style.position = 'fixed';
  menu.style.left = `${Math.round(x)}px`;
  menu.style.top = `${Math.round(y)}px`;
  menu.style.zIndex = String(BASE_Z);
  document.body.append(menu);
  panels = [{ el: menu, depth: 0, owner: null }];

  // Keep the root menu inside the viewport.
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth - 4) menu.style.left = `${Math.max(4, window.innerWidth - rect.width - 4)}px`;
  if (rect.bottom > window.innerHeight - 4) menu.style.top = `${Math.max(4, window.innerHeight - rect.height - 4)}px`;

  menu.addEventListener('mouseleave', (event) => {
    const to = event.relatedTarget as Node | null;
    if (insideAnyPanel(to)) return;
    closeDeeperThan(0);
  });

  const onPointerDown = (event: PointerEvent): void => {
    if (insideAnyPanel(event.target as Node | null)) return;
    closeMenu();
  };
  const onKey = (event: KeyboardEvent): void => {
    const panel = panels[keyboardPanel];
    const rows = panel ? actionableRows(panel) : [];
    if (event.key === 'Escape') {
      event.preventDefault();
      if (panels.length > 1) {
        closeDeeperThan(panels.length - 2);
        keyboardPanel = Math.max(0, panels.length - 1);
        keyboardIndex = 0;
        paintKeyboardHighlight();
      } else {
        closeMenu();
      }
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (rows.length === 0) return;
      keyboardIndex = (keyboardIndex + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      paintKeyboardHighlight();
      return;
    }
    if (event.key === 'ArrowRight') {
      const row = rows[keyboardIndex];
      if (!row?.querySelector('.menu-arrow')) return;
      event.preventDefault();
      row.click();
      keyboardPanel = Math.max(0, panels.length - 1);
      keyboardIndex = 0;
      paintKeyboardHighlight();
      return;
    }
    if (event.key === 'ArrowLeft') {
      if (keyboardPanel === 0) return;
      event.preventDefault();
      closeDeeperThan(keyboardPanel - 1);
      keyboardPanel = Math.max(0, panels.length - 1);
      keyboardIndex = 0;
      paintKeyboardHighlight();
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      const row = rows[keyboardIndex];
      if (!row) return;
      event.preventDefault();
      row.click();
      paintKeyboardHighlight();
    }
  };
  const onBlur = (): void => closeMenu();
  const onResize = (): void => closeMenu();
  // A fixed menu would detach from scrolled content; close it instead.
  const onScroll = (event: Event): void => {
    if (panels.some((panel) => panel.el === event.target)) return;
    closeMenu();
  };
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', onBlur);
  window.addEventListener('resize', onResize);
  window.addEventListener('scroll', onScroll, true);
  resetKeyboard();
  cleanup = () => {
    window.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('scroll', onScroll, true);
  };
}

export function attachMenu(element: HTMLElement, items: () => MenuItem[]): void {
  element.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    openMenu(items(), event.clientX, event.clientY);
  });
}

/**
 * Opens a parent menu, hovers the submenu row and reports the geometry of both
 * panels. Used by `?selftest=menu` to prove that a submenu is a separate
 * overlay and that opening it does not resize or stretch the parent menu.
 */
export function menuSelfTest(): Record<string, number> {
  closeMenu();
  openMenu(
    [
      { label: 'Parent with submenu', submenu: [{ label: 'Child one' }, { label: 'Child two' }] },
      { label: 'Another row' },
    ],
    40,
    40,
  );
  const root = panels[0]?.el;
  if (!root) return { ok: 0 };
  const before = root.getBoundingClientRect();
  const row = root.querySelector('.menu-item') as HTMLElement | null;
  row?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
  const sub = panels[1]?.el;
  const after = root.getBoundingClientRect();
  if (!sub) {
    closeMenu();
    return { ok: 0, rootWidthBefore: Math.round(before.width), rootHeightBefore: Math.round(before.height) };
  }
  const subRect = sub.getBoundingClientRect();
  const result = {
    ok: 1,
    rootWidthBefore: Math.round(before.width),
    rootWidthAfter: Math.round(after.width),
    rootHeightBefore: Math.round(before.height),
    rootHeightAfter: Math.round(after.height),
    submenuWidth: Math.round(subRect.width),
    submenuHeight: Math.round(subRect.height),
    submenuIsSibling: sub.parentElement === document.body ? 1 : 0,
    submenuLayeredRight: Math.round(subRect.left) >= Math.round(before.right) - 4 ? 1 : 0,
    panelCount: panels.length,
  };
  closeMenu();
  return result;
}
