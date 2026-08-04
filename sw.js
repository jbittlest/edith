/* ------------------------------------------------------------------
 * sw.js — offline shell for E.D.I.T.H.
 *
 * The local core needs no network at all, so once this is installed the
 * app keeps working with the phone in airplane mode. Only the Claude
 * uplink needs connectivity, and it already fails gracefully.
 *
 * Versioning: bump CACHE below whenever you change any cached file.
 * The new worker precaches fresh copies, deletes the old cache, and
 * takes over immediately. That is the cache-busting mechanism — the
 * ?v= query strings in index.html are just a belt-and-braces fallback
 * for browsers that never register a worker.
 * ------------------------------------------------------------------ */

/* Bump VERSION here and the matching ?v= in index.html together. They are
   deliberately the same number: the precache list below stores the exact
   versioned URLs the page asks for, so a bump is a genuine cache miss that
   falls through to the network. (An earlier revision matched with
   ignoreSearch, which meant a stale worker happily served old assets to a
   freshly-bumped page — the two mechanisms cancelled out.) */
var VERSION = '7';
var CACHE = 'edith-v' + VERSION;
var Q = '?v=' + VERSION;

var PRECACHE = [
  './',
  'index.html',
  'css/styles.css' + Q,
  'js/speech.js' + Q,
  'js/location.js' + Q,
  'js/assistant.js' + Q,
  'js/app.js' + Q,
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png'
];

/* The shell is useless without these; icons are cosmetic. If a critical
   entry cannot be cached we deliberately fail the install, so the worker
   never activates and the site simply runs from the network. A worker that
   activates with a broken cache is far worse than no worker at all. */
var CRITICAL = {
  './': 1, 'index.html': 1,
  'css/styles.css': 1, 'js/speech.js': 1, 'js/location.js': 1,
  'js/assistant.js': 1, 'js/app.js': 1
};

function isCritical(url) {
  return !!CRITICAL[url.split('?')[0]];
}

function addToCache(cache, url) {
  // Safari has been inconsistent about the Request cache option; fall back
  // to a plain add rather than letting a constructor throw kill the install.
  var req;
  try {
    req = new Request(url, { cache: 'reload' });
  } catch (e) {
    req = url;
  }
  return cache.add(req);
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return Promise.all(PRECACHE.map(function (url) {
        return addToCache(cache, url)['catch'](function (err) {
          if (isCritical(url)) throw err;   // abort the whole install
          /* a missing icon is not worth failing over */
        });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(names.map(function (name) {
        if (name !== CACHE) return caches['delete'](name);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;

  if (req.method !== 'GET') return;

  // Never touch cross-origin traffic: the Anthropic API must always hit
  // the network, and the CDN import is better left to the browser cache.
  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  // The diagnostics page must never be served from cache — a stale copy of
  // the tool you are using to debug staleness is its own little nightmare.
  if (url.pathname.indexOf('diag.html') !== -1) return;

  // Navigations: try the network so a fresh deploy is picked up, fall
  // back to the cached shell when offline.
  //
  // CRITICAL: every branch must resolve to a real Response. Handing
  // respondWith(undefined) produces a network error, which a home-screen
  // app on iOS renders as a blank white screen with no way to recover —
  // the worker is already installed, so the user cannot even reload their
  // way out of it. Always return something.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then(function (res) {
        return (res && (res.ok || res.type === 'opaqueredirect'))
          ? res
          : shellOrNotice();
      })['catch'](shellOrNotice)
    );
    return;
  }

  // Everything else: cache first, exact URL including any ?v=, so a bumped
  // asset misses the cache and goes to the network as intended.
  event.respondWith(
    caches.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy); });
        }
        return res;
      })['catch'](function () {
        // Same rule as above — a missing script must fail as a readable
        // error, not as undefined.
        return new Response('/* offline: asset unavailable */', {
          status: 504,
          statusText: 'Offline',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      });
    })
  );
});

/** The cached shell, or a legible page explaining why there isn't one. */
function shellOrNotice() {
  return caches.match('index.html')
    .then(function (hit) { return hit || caches.match('./'); })
    .then(function (hit) { return hit || offlineNotice(); });
}

function offlineNotice() {
  var html = '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    '<title>E.D.I.T.H. offline</title><style>' +
    'body{margin:0;padding:32px 22px;background:#0a0806;color:#f4e6cb;' +
    'font:16px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}' +
    'h1{color:#ffb32b;font-size:15px;letter-spacing:.2em;margin:0 0 18px}' +
    'a{color:#ffb32b}p{margin:0 0 14px}' +
    '</style></head><body>' +
    '<h1>E.D.I.T.H. — NO CONNECTION</h1>' +
    '<p>The app could not reach the network and has no offline copy stored ' +
    'yet. The offline copy is saved on the first successful load.</p>' +
    '<p>Open this page once with a connection, then it will work offline.</p>' +
    '<p><a href="?nosw=1">Reset the offline cache</a></p>' +
    '</body></html>';

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

