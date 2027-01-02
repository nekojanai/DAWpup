import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

function buildHash(): string {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'dev';
  }
}

const HASH = buildHash();
/** Set DAWUP_NO_ANALYTICS=1 for builds that must not load the Cloudflare beacon (homelab). */
const NO_ANALYTICS = process.env.DAWUP_NO_ANALYTICS === '1';

/**
 * Cache-busts the unhashed public files with the commit hash: HTML links,
 * manifest icon URLs and the service worker cache version all change on every
 * deploy, so browsers and the CDN always pick up the latest build.
 */
function cacheBustPlugin(hash: string): Plugin {
  return {
    name: 'dawpup-cachebust',
    transformIndexHtml(html) {
      let out = html.replace(
        /(href|src)="(\/(?:favicon\.svg|icons\/[^"?#]+|manifest\.webmanifest|offline\.html|sw\.js))"/g,
        (_match, attr: string, url: string) => `${attr}="${url}?v=${hash}"`,
      );
      if (NO_ANALYTICS) {
        out = out.replace(/\n\s*<!-- Cloudflare Web Analytics -->\s*\n\s*<script[^>]*data-cf-beacon[^>]*><\/script>/, '');
      }
      return out;
    },
    closeBundle() {
      const dist = join(process.cwd(), 'dist');
      try {
        const swPath = join(dist, 'sw.js');
        const sw = readFileSync(swPath, 'utf8').replace(/const VERSION = '[^']*';/, `const VERSION = 'dawpup-${hash}';`);
        writeFileSync(swPath, sw);
      } catch {
        // no service worker in this build
      }
      try {
        const manifestPath = join(dist, 'manifest.webmanifest');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { icons?: Array<{ src: string }> };
        for (const icon of manifest.icons ?? []) {
          if (icon.src.startsWith('/') && !icon.src.includes('?')) icon.src = `${icon.src}?v=${hash}`;
        }
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      } catch {
        // no manifest in this build
      }
    },
  };
}

export default defineConfig({
  define: {
    __BUILD_HASH__: JSON.stringify(HASH),
  },
  plugins: [cacheBustPlugin(HASH)],
  build: {
    target: 'es2022',
    // AudioWorklet modules are served as separate chunks; keep them external to
    // the main bundle so `addModule()` can fetch them directly.
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 900,
  },
  worker: {
    format: 'es',
  },
  server: {
    host: '127.0.0.1',
    port: 5199,
    strictPort: true,
    // Cross-origin isolation in dev so SharedArrayBuffer behaves the same as
    // in production (see public/_headers and nginx.conf).
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  },
  preview: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  },
});
