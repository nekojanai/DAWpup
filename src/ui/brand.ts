import { el } from './dom';
import logoSvg from '../../logo.svg?raw';

export const APP_VERSION = '0.2';

/**
 * Inline logo markup: the black/green dog stays as drawn; the body gets a
 * theme-coloured outer outline (drawn behind the fill) so it reads on dark
 * chrome as well as light.
 */
const LOGO_MARKUP = logoSvg.replace(/stroke="#[0-9a-fA-F]{6}"/, 'stroke="currentColor"');

/** Shared logo + wordmark used in the toolbar and the About page. */
export function brandMark(hero = false): HTMLElement {
  const mark = el('span', { className: `brand ${hero ? 'brand--hero' : ''}`.trim() });
  const logo = el('span', { className: 'brand-logo' });
  logo.innerHTML = LOGO_MARKUP;
  mark.append(logo, el('span', { className: 'brand-word', text: 'DAWpup' }));
  return mark;
}
