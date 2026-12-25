#!/usr/bin/env node
/**
 * Build a single self-contained HTML file from the Vite production build.
 *
 * Output: dist/dawpup-standalone.html - one file that can be sent to friends and
 * opened directly (file://) or hosted anywhere. Everything is inlined: CSS, the
 * main module bundle, the AudioWorklet modules (wrapped in Blob URLs at
 * runtime) and the lazily imported MP3 encoder chunk.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const dist = resolve('dist');
const htmlPath = join(dist, 'index.html');
if (!existsSync(htmlPath)) {
  console.error('[standalone] dist/index.html missing - run `npm run build` first');
  process.exit(1);
}

let html = readFileSync(htmlPath, 'utf8');
const jsMatch = html.match(/<script type="module"[^>]*src="\/(assets\/index-[^"]+\.js)"[^>]*><\/script>/);
const cssMatch = html.match(/<link rel="stylesheet"[^>]*href="\/(assets\/index-[^"]+\.css)"[^>]*>/);
if (!jsMatch || !cssMatch) {
  console.error('[standalone] could not locate the main JS/CSS assets in dist/index.html');
  process.exit(1);
}

const mainJsPath = join(dist, jsMatch[1]);
const mainCssPath = join(dist, cssMatch[1]);
let js = readFileSync(mainJsPath, 'utf8');
const css = readFileSync(mainCssPath, 'utf8');

// Locate worklet chunks referenced by the main bundle (plain "/assets/..." strings).
const worklets = {};
for (const kind of ['synth', 'fx', 'recorder']) {
  const re = new RegExp(`/assets/${kind}\\.worklet-[A-Za-z0-9_-]+\\.js`);
  const match = js.match(re);
  if (!match) {
    console.error(`[standalone] missing ${kind} worklet reference in bundle`);
    process.exit(1);
  }
  const file = match[0].slice(1); // strip leading slash
  worklets[kind] = readFileSync(join(dist, file), 'utf8');
  // Replace the whole quoted literal (the bundle stores the URL as a string).
  js = js.split(`"${match[0]}"`).join(`__dawpupBlobUrl(__DAWPUP_ASSET_SRC.${kind})`);
}

// Locate the lazy MP3 encoder chunk imported via `import("./lamejs-XXXX.js")`.
let lamejs = null;
const lameMatch = js.match(/import\("\.\/(lamejs-[A-Za-z0-9_-]+\.js)"\)/);
if (lameMatch) {
  lamejs = readFileSync(join(dist, 'assets', lameMatch[1]), 'utf8');
  js = js.replace(lameMatch[0], 'import(__dawpupBlobUrl(__DAWPUP_ASSET_SRC.lamejs))');
} else {
  console.warn('[standalone] lamejs chunk not found - MP3 export will be unavailable');
}

const safeJson = (text) => JSON.stringify(text).replace(/<\/script/gi, '<\\/script');
const prelude = [
  '<script>',
  `window.__DAWPUP_ASSET_SRC = {`,
  `  synth: ${safeJson(worklets.synth)},`,
  `  fx: ${safeJson(worklets.fx)},`,
  `  recorder: ${safeJson(worklets.recorder)},`,
  `  lamejs: ${safeJson(lamejs ?? '')}`,
  `};`,
  `window.__dawpupBlobUrl = function (src) { return URL.createObjectURL(new Blob([src], { type: 'text/javascript' })); };`,
  '</script>',
].join('\n');

const inlineJs = js.replace(/<\/script/gi, '<\\/script');
const inlineCss = css.replace(/<\/style/gi, '<\\/style');

// Strip external PWA/icon links that cannot resolve from a single file, and
// inline the favicon as a data URI so the browser doesn't request /favicon.ico.
let faviconLink = '';
try {
  const svg = readFileSync(join(dist, 'favicon.svg'), 'utf8');
  faviconLink = `<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(svg)}" type="image/svg+xml" />`;
} catch {
  // no favicon in the build - fine
}
// NOTE: replacements use functions, not strings - minified JS contains `$&`/`$'`
// sequences that String.replace would otherwise expand into the matched tag.
html = html
  .replace(/<link rel="icon"[^>]*>\s*/g, '')
  .replace(/<link rel="apple-touch-icon"[^>]*>\s*/g, '')
  .replace(/<link rel="manifest"[^>]*>\s*/g, '')
  .replace('</head>', () => `${faviconLink}\n  </head>`)
  .replace(jsMatch[0], () => `${prelude}\n<script type="module">\n${inlineJs}\n</script>`)
  .replace(cssMatch[0], () => `<style>\n${inlineCss}\n</style>`);

const outPath = join(dist, 'dawpup-standalone.html');
writeFileSync(outPath, html, 'utf8');
const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(0);
console.log(`[standalone] wrote ${outPath} (${kb} KB)`);
