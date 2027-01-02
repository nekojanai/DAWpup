import { el } from './dom';
import { showDialog } from './dialog';

interface Shortcut {
  keys: string;
  action: string;
}

interface Section {
  title: string;
  items: Shortcut[];
}

const SECTIONS: Section[] = [
  {
    title: 'Transport',
    items: [
      { keys: 'Space', action: 'Play / pause' },
      { keys: 'Ctrl+Space', action: 'Pause / resume' },
      { keys: 'L', action: 'Pattern / song mode' },
      { keys: 'Ctrl+M', action: 'Metronome' },
      { keys: 'Ctrl+T', action: 'Typing keyboard to piano' },
      { keys: 'Ctrl+R', action: 'Export audio…' },
      { keys: 'Ctrl+S', action: 'Save to this browser' },
    ],
  },
  {
    title: 'Windows',
    items: [
      { keys: 'F7', action: 'Open piano roll' },
      { keys: 'F9', action: 'Toggle pattern rail' },
      { keys: 'Alt+F8', action: 'Toggle browser' },
      { keys: 'Ctrl+F', action: 'Filter channels in the Channel Rack' },
      { keys: 'Alt+S', action: 'Solo / unsolo selected channels' },
      { keys: 'Alt+B', action: 'Bypass / enable all master inserts' },
      { keys: 'View menu', action: 'Toggle every global window / reset layout' },
    ],
  },
  {
    title: 'Piano roll',
    items: [
      { keys: 'P / B / D / T / E', action: 'Draw / Paint / Delete / Mute / Select tool' },
      { keys: 'Alt+drag note', action: 'Resize from the nearest edge (anywhere on the note)' },
      { keys: 'Drag note edge', action: 'Resize left/right edge' },
      { keys: 'Right-drag', action: 'Erase notes' },
      { keys: 'Ctrl+drag', action: 'Marquee select in any tool' },
      { keys: 'Shift+drag', action: 'Constrain pitch (move) / stretch (new note)' },
      { keys: 'Ctrl+click note', action: 'Toggle selection' },
      { keys: 'Alt+wheel note', action: 'Velocity' },
      { keys: 'Ctrl+wheel / Shift+wheel', action: 'Zoom / vertical scroll' },
      { keys: 'Middle-drag', action: 'Pan the roll' },
      { keys: 'Ctrl+C / X / V / D', action: 'Copy / cut / paste / duplicate notes' },
      { keys: 'Delete', action: 'Delete selected notes' },
      { keys: 'Arrows (+Shift)', action: 'Nudge pitch / time' },
    ],
  },
  {
    title: 'Channel rack & patterns',
    items: [
      { keys: 'Click channel button', action: 'Select; switches the piano roll to that channel' },
      { keys: 'Double-click channel button', action: 'Channel settings' },
      { keys: 'Right-click channel button', action: 'Channel menu (piano roll, settings, colours…)' },
      { keys: 'Right-drag selector', action: 'Multi-select channels' },
      { keys: 'Ctrl+N', action: 'New pattern' },
      { keys: 'Wheel pattern selector', action: 'Previous / next pattern' },
      { keys: 'Right-click pattern selector', action: 'Pattern menu (new/clone/rename/delete, rail)' },
    ],
  },
  {
    title: 'Mixer & automation',
    items: [
      { keys: 'Right-click strip', action: 'Send / sidechain routing, automation, rename' },
      { keys: 'Double-click insert', action: 'Open insert editor' },
      { keys: 'Right-click any knob', action: 'Automate that parameter' },
      { keys: '+ Auto (playlist)', action: 'Every automatable value in the project' },
    ],
  },
  {
    title: 'Files & workflow',
    items: [
      { keys: 'Ctrl+Z / Ctrl+Shift+Z', action: 'Undo / redo' },
      { keys: 'F7 / Esc', action: 'Open / close piano roll' },
      { keys: 'Shift+wheel (rack)', action: 'Reorder channels' },
      { keys: '? / F1', action: 'This shortcut list' },
    ],
  },
];

export function openShortcutsDialog(spacebarMode: 'pause' | 'stop' = 'pause'): void {
  const body = el('div', { className: 'shortcuts' });
  for (const section of SECTIONS) {
    const block = el('section', { className: 'shortcut-section' });
    block.append(el('h4', { text: section.title }));
    const grid = el('div', { className: 'shortcut-grid' });
    for (const item of section.items) {
      const action = item.keys === 'Space' && spacebarMode === 'stop' ? 'Play / stop' : item.action;
      grid.append(el('kbd', { className: 'shortcut-key', text: item.keys }), el('span', { className: 'shortcut-action', text: action }));
    }
    block.append(grid);
    body.append(block);
  }
  const close = el('button', { className: 'btn primary', text: 'Close', type: 'button' });
  const dialog = showDialog('Keyboard shortcuts', [body], [close]);
  dialog.backdrop.querySelector('.dialog')?.classList.add('dialog-wide');
  close.addEventListener('click', () => dialog.close());
  requestAnimationFrame(() => close.focus());
}
