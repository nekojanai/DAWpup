type ElProps = {
  className?: string;
  text?: string;
  title?: string;
  html?: string;
  id?: string;
  style?: Partial<CSSStyleDeclaration>;
  attrs?: Record<string, string>;
  type?: string;
};

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElProps = {},
  children: Array<Node | string> = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.className) node.className = props.className;
  if (props.id) node.id = props.id;
  if (props.text !== undefined) node.textContent = props.text;
  if (props.html !== undefined) node.innerHTML = props.html;
  if (props.title !== undefined) node.title = props.title;
  if (props.style) Object.assign(node.style, props.style);
  if (props.attrs) for (const [key, value] of Object.entries(props.attrs)) node.setAttribute(key, value);
  if (props.type && 'type' in node) (node as HTMLButtonElement).type = props.type as 'button';
  for (const child of children) node.append(child);
  return node;
}

export function button(label: string, opts: { className?: string; title?: string; onClick?: () => void } = {}): HTMLButtonElement {
  const node = el('button', { className: `btn ${opts.className ?? ''}`.trim(), text: label, title: opts.title });
  node.type = 'button';
  if (opts.onClick) node.addEventListener('click', opts.onClick);
  return node;
}

export function clear(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function on<K extends keyof HTMLElementEventMap>(
  node: HTMLElement | Window | Document,
  type: K,
  handler: (event: HTMLElementEventMap[K]) => void,
  options?: AddEventListenerOptions,
): void {
  node.addEventListener(type, handler as EventListener, options);
}

export function text(value: string, className?: string): HTMLSpanElement {
  return el('span', { className, text: value });
}

export function makeCanvas(className: string): HTMLCanvasElement {
  return el('canvas', { className });
}
