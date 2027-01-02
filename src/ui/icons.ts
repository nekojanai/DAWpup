/**
 * Hand-drawn UI icon set. Every icon shares one 16x16 viewBox and a single
 * stroke weight so sizes stay coherent across the app (12-14 px in buttons).
 */

export type IconName =
  | 'play'
  | 'pause'
  | 'stop'
  | 'record'
  | 'mic'
  | 'metronome'
  | 'keyboard'
  | 'chevron-left'
  | 'chevron-right'
  | 'minus'
  | 'plus'
  | 'close'
  | 'check'
  | 'more'
  | 'dots-vertical'
  | 'search'
  | 'star'
  | 'music'
  | 'wave'
  | 'route'
  | 'triangle-up'
  | 'freeze'
  | 'swap'
  | 'pencil'
  | 'brush'
  | 'erase'
  | 'select'
  | 'gear'
  | 'window'
  | 'maximize'
  | 'fit'
  | 'follow'
  | 'kit'
  | 'fx'
  | 'globe';

const SVG_NS = 'http://www.w3.org/2000/svg';

const PATHS: Record<IconName, string> = {
  play: '<path d="M5.2 3.2v9.6l7-4.8z" fill="currentColor" stroke="none"/>',
  pause:
    '<rect x="4" y="3.2" width="3" height="9.6" rx="0.7" fill="currentColor" stroke="none"/><rect x="9" y="3.2" width="3" height="9.6" rx="0.7" fill="currentColor" stroke="none"/>',
  stop: '<rect x="4.2" y="4.2" width="7.6" height="7.6" rx="1" fill="currentColor" stroke="none"/>',
  record: '<circle cx="8" cy="8" r="4" fill="currentColor" stroke="none"/>',
  mic: '<rect x="5.8" y="2.2" width="4.4" height="7.4" rx="2.2"/><path d="M3.8 7.6a4.2 4.2 0 0 0 8.4 0M8 11.8V14M5.8 14h4.4"/>',
  metronome: '<path d="M6.7 2.4h2.6L12.3 13H3.7z"/><path d="M8 11.2 10.8 5"/>',
  keyboard:
    '<rect x="1.8" y="4" width="12.4" height="8" rx="1.2"/><path d="M4.4 7h1M7 7h1M9.6 7h1M12 7h.3M4.4 9.6h7.2"/>',
  'chevron-left': '<path d="M9.6 3.4 5 8l4.6 4.6"/>',
  'chevron-right': '<path d="M6.4 3.4 11 8l-4.6 4.6"/>',
  minus: '<path d="M3.4 8h9.2"/>',
  plus: '<path d="M8 3.4v9.2M3.4 8h9.2"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  check: '<path d="M3.4 8.6 6.5 11.6 12.6 4.6"/>',
  more:
    '<circle cx="3.6" cy="8" r="1.15" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.15" fill="currentColor" stroke="none"/><circle cx="12.4" cy="8" r="1.15" fill="currentColor" stroke="none"/>',
  'dots-vertical':
    '<circle cx="8" cy="3.6" r="1.15" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.15" fill="currentColor" stroke="none"/><circle cx="8" cy="12.4" r="1.15" fill="currentColor" stroke="none"/>',
  search: '<circle cx="7" cy="7" r="4"/><path d="M10 10l3.6 3.6"/>',
  star: '<path d="M8 2.3l1.75 3.6 3.95.55-2.85 2.8.67 3.95L8 11.3l-3.52 1.9.67-3.95L2.3 6.45l3.95-.55z" fill="currentColor" stroke="none"/>',
  music:
    '<path d="M6.2 12.2V3.9l6.1-1.5v8.4"/><circle cx="4.6" cy="12.2" r="1.7" fill="currentColor" stroke="none"/><circle cx="10.7" cy="10.8" r="1.7" fill="currentColor" stroke="none"/>',
  wave: '<path d="M1.6 8c1.4-4.8 2.9-4.8 4.3 0s2.9 4.8 4.3 0 2.9-4.8 4.2 0"/>',
  route: '<path d="M4.4 11.6 11.6 4.4M6.4 4.4h5.2v5.2"/>',
  'triangle-up': '<path d="M8 4.2l4.8 7.6H3.2z" fill="currentColor" stroke="none"/>',
  freeze:
    '<path d="M8 2v12M3.6 4.6l8.8 6.8M12.4 4.6 3.6 11.4"/><path d="M6.2 2.6 8 4l1.8-1.4M6.2 13.4 8 12l1.8 1.4"/>',
  swap: '<path d="M3 5.6h9.2M10 3.2l2.4 2.4L10 8M13 10.4H3.8M6 8l-2.4 2.4L6 12.8"/>',
  pencil: '<path d="M3 13l.8-3.1 7.4-7.4 2.3 2.3L6.1 12.2z"/><path d="M9.7 4.1l2.3 2.3"/>',
  brush: '<path d="M3.8 12.8c2.1.5 4.1-.5 4.1-2.6L12.6 3.6l.6.6-6.1 6c0 2.1-1.1 3.1-3.3 2.6z"/>',
  erase: '<path d="M3.4 9.6 8 5l4.6 4.6-3 3H5.8z"/><path d="M2.4 12.8h11.2"/>',
  select: '<rect x="2.8" y="4" width="10.4" height="8" rx="1" stroke-dasharray="2.2 2.2"/>',
  gear: '<circle cx="8" cy="8" r="2.1"/><path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.15 1.15M10.95 10.95l1.15 1.15M12.1 3.9l-1.15 1.15M5.05 10.95 3.9 12.1"/>',
  window: '<rect x="2.8" y="4.6" width="7.6" height="7.6" rx="1"/><path d="M5.4 4.6V3.2a.6.6 0 0 1 .6-.6h6.6a.6.6 0 0 1 .6.6v6.6a.6.6 0 0 1-.6.6h-1.4"/>',
  maximize: '<rect x="3.4" y="3.4" width="9.2" height="9.2" rx="1"/>',
  fit: '<path d="M3 6.4V3h3.4M13 6.4V3h-3.4M3 9.6V13h3.4M13 9.6V13h-3.4"/>',
  follow: '<path d="M3 4.4v7.2M6.2 8h6.4M10.2 5.6 12.6 8l-2.4 2.4"/>',
  kit: '<rect x="3" y="3" width="4" height="4" rx="0.8"/><rect x="9" y="3" width="4" height="4" rx="0.8"/><rect x="3" y="9" width="4" height="4" rx="0.8"/><rect x="9" y="9" width="4" height="4" rx="0.8"/>',
  fx: '<path d="M3 4.4h10M3 8h10M3 11.6h10"/><circle cx="5.6" cy="4.4" r="1.5" fill="currentColor" stroke="none"/><circle cx="10.4" cy="8" r="1.5" fill="currentColor" stroke="none"/><circle cx="6.6" cy="11.6" r="1.5" fill="currentColor" stroke="none"/>',
  globe: '<circle cx="8" cy="8" r="5.2"/><path d="M2.8 8h10.4M8 2.8c-1.6 1.5-2.4 3.3-2.4 5.2s.8 3.7 2.4 5.2c1.6-1.5 2.4-3.3 2.4-5.2S9.6 4.3 8 2.8z"/>',
};

export function isIconName(value: string): value is IconName {
  return Object.prototype.hasOwnProperty.call(PATHS, value);
}

/** Create an inline SVG icon. `size` is the square edge in CSS pixels. */
export function icon(name: IconName, size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('ui-icon');
  svg.setAttribute('data-icon', name);
  svg.innerHTML = PATHS[name];
  return svg;
}

/** Square icon-only button with the app's standard icon sizing. */
export function iconButton(
  name: IconName,
  opts: { className?: string; title?: string; onClick?: () => void; size?: number } = {},
): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = `btn icon-btn ${opts.className ?? ''}`.trim();
  node.append(icon(name, opts.size ?? 12));
  if (opts.title) {
    node.title = opts.title;
    node.setAttribute('aria-label', opts.title);
  }
  if (opts.onClick) node.addEventListener('click', opts.onClick);
  return node;
}

/** Button with a leading icon and a text label. */
export function iconTextButton(
  name: IconName,
  label: string,
  opts: { className?: string; title?: string; size?: number; onClick?: (event: MouseEvent) => void } = {},
): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = `icon-text-btn ${opts.className ?? ''}`.trim();
  node.append(icon(name, opts.size ?? 11), document.createTextNode(label));
  if (opts.title) node.title = opts.title;
  if (opts.onClick) node.addEventListener('click', opts.onClick as EventListener);
  return node;
}

/** Replace a button's icon (e.g. play <-> pause) without touching its handler. */
export function setButtonIcon(node: HTMLButtonElement, name: IconName, size = 12): void {
  const current = node.querySelector('svg.ui-icon');
  if (current && current.getAttribute('data-icon') === name) return;
  const svg = icon(name, size);
  svg.setAttribute('data-icon', name);
  if (current) current.replaceWith(svg);
  else {
    node.textContent = '';
    node.append(svg);
  }
}
