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
var VERSION = '4';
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

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      // addAll is all-or-nothing; one 404 would leave us with no cache at
      // all, so each entry is added independently.
      return Promise.all(PRECACHE.map(function (url) {
        return cache.add(new Request(url, { cache: 'reload' }))['catch'](function () {
          /* a missing optional asset must not abort the install */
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

  // Navigations: try the network so a fresh deploy is picked up, fall
  // back to the cached shell when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)['catch'](function () {
        return caches.match('index.html')
          .then(function (hit) { return hit || caches.match('./'); });
      })
    );
    return;
  }

  // Everything else: cache first, exact URL including any ?v=, so a bumped
  // asset misses the cache and goes to the network as intended.
  event.respondWith(
    caches.match(req).then(function (hit) {
      var live = fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy); });
        }
        return res;
      })['catch'](function () { return hit; });
      return hit || live;
    })
  );
});

