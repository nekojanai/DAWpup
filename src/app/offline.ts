/**
 * Service-worker registration + install/update plumbing for the offline PWA.
 *
 * The DAW itself never needs the network once the shell is cached, so this
 * module only handles: registering the worker, exposing an "offline ready"
 * signal, offering an update path, and reporting connectivity in the hint bar.
 */

export interface OfflineStatus {
  /** True once a service worker controls the page (i.e. assets are cached). */
  ready: boolean;
  /** True while the browser reports no connectivity. */
  offline: boolean;
  /** A new build is cached and waiting to activate. */
  updateReady: boolean;
  /** Whether service workers are supported/registered at all. */
  supported: boolean;
}

type Listener = (status: OfflineStatus) => void;

const status: OfflineStatus = {
  ready: false,
  offline: typeof navigator !== 'undefined' ? navigator.onLine === false : false,
  updateReady: false,
  supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
};

const listeners = new Set<Listener>();
let registration: ServiceWorkerRegistration | null = null;

function emit(): void {
  for (const listener of listeners) listener({ ...status });
}

export function onOfflineStatus(listener: Listener): () => void {
  listeners.add(listener);
  listener({ ...status });
  return () => listeners.delete(listener);
}

export function offlineStatus(): OfflineStatus {
  return { ...status };
}

/** Ask the waiting worker to take over; reloads once it does. */
export function applyUpdate(): void {
  const waiting = registration?.waiting;
  if (!waiting) {
    window.location.reload();
    return;
  }
  waiting.postMessage({ type: 'skip-waiting' });
  waiting.addEventListener('statechange', () => {
    if (waiting.state === 'activated') window.location.reload();
  });
}

export function registerServiceWorker(): void {
  if (!status.supported) return;
  // The worker now reloads automatically when a waiting build is activated;
  // it updates on every page load, so no manual "apply update" click is needed.

  const updateOnline = (): void => {
    status.offline = navigator.onLine === false;
    emit();
  };
  window.addEventListener('online', updateOnline);
  window.addEventListener('offline', updateOnline);

  let reloadingForUpdate = false;
  let hadController = Boolean(navigator.serviceWorker.controller);

  window.addEventListener('load', () => {
    void navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registered) => {
        registration = registered;
        status.ready = true;
        emit();

        const activateWaiting = (worker: ServiceWorker, autoReload: boolean): void => {
          if (!autoReload) {
            status.updateReady = true;
            emit();
            return;
          }
          reloadingForUpdate = true;
          worker.postMessage({ type: 'skip-waiting' });
        };

        if (registered.waiting && hadController) activateWaiting(registered.waiting, true);
        registered.addEventListener('updatefound', () => {
          const installing = registered.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              activateWaiting(installing, true);
            }
          });
        });
      })
      .catch(() => {
        // Registration failures (private mode, insecure origin) must never break
        // the app: it simply runs online-only.
        status.supported = false;
        emit();
      });
  });

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    status.ready = true;
    status.updateReady = false;
    emit();
    // A new commit-hashed bundle took over (new SW activated): reload once so the
    // page picks up the new index.html and JS hash instead of staying on stale DOM.
    if (hadController && reloadingForUpdate) {
      reloadingForUpdate = false;
      window.location.reload();
    }
    hadController = true;
  });
}
