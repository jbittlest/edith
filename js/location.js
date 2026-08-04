/* ------------------------------------------------------------------
 * location.js — device position, with the privacy edges made explicit.
 *
 * Design rules this file follows:
 *
 *  1. Opt-in only. Nothing here runs until the operator switches location
 *     on in Configuration. There is no silent first fix.
 *  2. Precision is the operator's choice. In "approximate" mode the
 *     coordinates are rounded to 2 decimal places (~1.1 km) *before*
 *     anything is stored, spoken, geocoded or sent to an API. The precise
 *     value is discarded, not merely hidden.
 *  3. The cached fix is local. It lives in localStorage so the app can
 *     answer offline, and turning location off deletes it.
 *  4. Reverse geocoding is a network call to a third party. It is only
 *     ever made with coordinates at the chosen precision, and failure
 *     degrades to plain coordinates rather than an error.
 *
 * iOS notes:
 *  - Requires a secure context, same as the microphone.
 *  - Needs Settings → Privacy & Security → Location Services → Safari
 *    Websites to be enabled, on top of the per-site prompt.
 *  - A home-screen PWA gets its own separate permission.
 *  - getCurrentPosition can hang indefinitely on a bad fix, so every call
 *    carries an explicit timeout.
 * ------------------------------------------------------------------ */

var Geo = (function () {
  'use strict';

  var STORAGE_KEY = 'voiceAssistant.lastFix.v1';
  var FRESH_MS = 5 * 60 * 1000;      // a fix younger than this is reused
  var GEOCODE_URL = 'https://api.bigdatacloud.net/data/reverse-geocode-client';

  var api = {
    supported: !!(navigator && navigator.geolocation),

    secure: window.isSecureContext === true ||
            location.protocol === 'https:' ||
            location.hostname === 'localhost' ||
            location.hostname === '127.0.0.1',

    /**
     * Resolve a position.
     * @param {Object} opts { precise:boolean, maxAgeMs:number, force:boolean }
     * @returns {Promise<Object>} fix, or rejects with {code, message}
     */
    get: function (opts) {
      opts = opts || {};
      var precise = !!opts.precise;
      var self = this;

      if (!this.supported) {
        return Promise.reject({ code: 'unsupported',
          message: 'This browser cannot provide a position.' });
      }
      if (!this.secure) {
        return Promise.reject({ code: 'insecure',
          message: 'Positioning needs a secure connection. Open this page over https.' });
      }

      var cached = this.lastKnown();
      var maxAge = opts.maxAgeMs == null ? FRESH_MS : opts.maxAgeMs;
      if (!opts.force && cached && (Date.now() - cached.timestamp) < maxAge &&
          cached.precise === precise) {
        return Promise.resolve(cached);
      }

      return new Promise(function (resolve, reject) {
        navigator.geolocation.getCurrentPosition(
          function (pos) {
            var fix = self._shape(pos, precise);
            self._store(fix);
            resolve(fix);
          },
          function (err) {
            // Rather than fail outright, fall back to a stale fix if we
            // have one — a five-minute-old position still answers most
            // questions better than an error does.
            if (cached) {
              var stale = {};
              for (var k in cached) if (cached.hasOwnProperty(k)) stale[k] = cached[k];
              stale.stale = true;
              resolve(stale);
              return;
            }
            reject({ code: err && err.code, message: api.describeError(err) });
          },
          {
            enableHighAccuracy: precise,
            timeout: 12000,
            maximumAge: opts.force ? 0 : maxAge
          }
        );
      });
    },

    /**
     * A fix plus a human place name. Never rejects on geocode failure —
     * the coordinates alone are still a useful answer.
     */
    describe: function (opts) {
      var self = this;
      return this.get(opts).then(function (fix) {
        if (fix.place) return fix;                     // already geocoded
        return self._reverseGeocode(fix).then(function (place) {
          if (place) {
            fix.place = place;
            self._store(fix);
          }
          return fix;
        })['catch'](function () { return fix; });
      });
    },

    lastKnown: function () {
      try {
        var raw = window.localStorage.getItem(STORAGE_KEY);
        if (!raw) return null;
        var fix = JSON.parse(raw);
        return (fix && typeof fix.lat === 'number') ? fix : null;
      } catch (e) { return null; }
    },

    /** Delete the stored position. Called when location is switched off. */
    forget: function () {
      try { window.localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
    },

    /** One-line summary for the settings panel. */
    summary: function () {
      var fix = this.lastKnown();
      if (!fix) return 'No position stored.';
      var age = Math.round((Date.now() - fix.timestamp) / 60000);
      var when = age < 1 ? 'just now' : age + ' min ago';
      var where = fix.place || (fix.lat.toFixed(fix.precise ? 5 : 2) + ', ' +
                                fix.lon.toFixed(fix.precise ? 5 : 2));
      return where + ' — ' + when +
             (fix.precise ? '' : ' (approximate)');
    },

    /**
     * Compact context line for the model. Deliberately terse, and only
     * ever built from the already-rounded stored fix.
     */
    promptContext: function () {
      var fix = this.lastKnown();
      if (!fix) return '';

      var digits = fix.precise ? 5 : 2;
      var parts = [
        'Operator position: ' + fix.lat.toFixed(digits) + ', ' + fix.lon.toFixed(digits)
      ];
      if (fix.place) parts.push('(' + fix.place + ')');
      if (fix.accuracy) parts.push('accurate to about ' + Math.round(fix.accuracy) + ' m');
      if (!fix.precise) parts.push('deliberately rounded to roughly 1 km');

      var tz = api.timezone();
      if (tz) parts.push('timezone ' + tz);

      var age = Math.round((Date.now() - fix.timestamp) / 60000);
      parts.push('recorded ' + (age < 1 ? 'moments' : age + ' minutes') + ' ago');

      return parts.join(', ') + '. Use this only when the question actually ' +
             'depends on where the operator is. Do not recite it back or ' +
             'mention having it otherwise.';
    },

    timezone: function () {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      } catch (e) { return ''; }
    },

    describeError: function (err) {
      var code = err && err.code;
      if (code === 1) {
        return 'Location permission was denied. Allow it in Settings → ' +
               'Privacy & Security → Location Services → Safari Websites, ' +
               'then reload.';
      }
      if (code === 2) {
        return 'No position available. GPS may be blocked indoors or ' +
               'Location Services may be off.';
      }
      if (code === 3) return 'Positioning timed out. Try again with a clearer view of the sky.';
      return 'Positioning failed.';
    },

    /* ---------------------------- internals --------------------------- */

    /* Rounding happens here, once, before storage — so an approximate fix
       never exists in memory at full precision beyond this function. */
    _shape: function (pos, precise) {
      var c = pos.coords;
      var round = function (n) {
        if (typeof n !== 'number' || isNaN(n)) return null;
        return precise ? n : Math.round(n * 100) / 100;
      };
      return {
        lat: round(c.latitude),
        lon: round(c.longitude),
        accuracy: precise ? c.accuracy : Math.max(c.accuracy || 0, 1100),
        altitude: (typeof c.altitude === 'number' && !isNaN(c.altitude)) ? c.altitude : null,
        speed: (typeof c.speed === 'number' && !isNaN(c.speed)) ? c.speed : null,
        heading: (typeof c.heading === 'number' && !isNaN(c.heading)) ? c.heading : null,
        precise: precise,
        place: null,
        timestamp: Date.now(),
        stale: false
      };
    },

    _store: function (fix) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fix));
      } catch (e) { /* private mode — we just lose offline answers */ }
    },

    /* BigDataCloud's client-side endpoint: keyless, CORS-enabled, and
       intended for exactly this. Only the rounded coordinates are sent. */
    _reverseGeocode: function (fix) {
      if (!window.fetch || fix.lat == null) return Promise.resolve(null);

      var url = GEOCODE_URL +
        '?latitude=' + encodeURIComponent(fix.lat) +
        '&longitude=' + encodeURIComponent(fix.lon) +
        '&localityLanguage=en';

      // Don't let a slow geocode hold up the answer.
      var timeout = new Promise(function (resolve) {
        window.setTimeout(function () { resolve(null); }, 6000);
      });

      var request = fetch(url, { mode: 'cors' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d) return null;

          var city = d.city || d.locality || '';
          var region = d.principalSubdivision || '';
          // ISO country names arrive as "United States of America (the)",
          // which is unbearable read aloud.
          var country = String(d.countryName || '').replace(/\s*\(the\)\s*$/i, '');

          // A person answering "where am I" says "San Jose, California" —
          // the country is only worth the breath when there's no region.
          var bits = region ? [city, region] : [city, country];

          bits = bits.filter(function (x) { return !!x; });

          // De-duplicate "Singapore, Singapore"
          var seen = {};
          bits = bits.filter(function (b) {
            if (seen[b]) return false;
            seen[b] = 1;
            return true;
          });
          return bits.length ? bits.join(', ') : (country || null);
        })['catch'](function () { return null; });

      return Promise.race([request, timeout]);
    }
  };

  return api;
})();
