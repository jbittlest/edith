/* ------------------------------------------------------------------
 * speech.js — Web Speech API wrapper hardened for iOS 16 Safari.
 *
 * The quirks this file exists to absorb:
 *
 *  RECOGNITION (webkitSpeechRecognition)
 *   1. Only the webkit-prefixed constructor exists on iOS.
 *   2. start() must happen inside a user gesture. Called from a timer,
 *      a promise chain resolved later, or an onend handler, iOS may
 *      silently refuse.
 *   3. continuous = true is not honoured. Recognition is one utterance,
 *      then it ends itself. Treat every listen as single-shot.
 *   4. Reusing one SpeechRecognition instance across sessions goes stale
 *      on Safari, so a fresh instance is built for every start().
 *   5. onend does not always fire after abort(). A watchdog resets state.
 *   6. Recognition routes audio through Apple's dictation service: it
 *      needs a network connection, and it fails with 'service-not-allowed'
 *      when Dictation is off in iOS Settings.
 *   7. It also requires a secure context (https or localhost).
 *
 *  SYNTHESIS (speechSynthesis)
 *   8. Audio is locked until the first speak() that happens inside a
 *      user gesture. unlock() burns one silent utterance to do that.
 *   9. getVoices() is empty on first call; voices arrive via voiceschanged.
 *  10. Long utterances get truncated / stall. Text is split into short
 *      chunks and queued one at a time.
 *  11. onend occasionally never fires. Every chunk gets a duration-based
 *      watchdog so the queue can't wedge.
 *  12. Synthesis stalls when the tab is backgrounded; resume() is nudged
 *      periodically while speaking.
 *  13. Recognition and synthesis must not overlap or the mic hears the
 *      reply. The caller is responsible for ordering; cancel() is cheap.
 * ------------------------------------------------------------------ */

var Speech = (function () {
  'use strict';

  var SRClass = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  var synth = window.speechSynthesis || null;

  /* ============================ Recognition ============================ */

  var rec = {
    supported: !!SRClass,
    /* A secure context is mandatory for the mic on iOS. file:// counts as
       insecure; GitHub Pages is https so this passes in production. */
    secure: window.isSecureContext === true ||
            location.protocol === 'https:' ||
            location.hostname === 'localhost' ||
            location.hostname === '127.0.0.1',
    listening: false,

    _inst: null,
    _watchdog: null,
    _gotResult: false,
    _handlers: {},

    /**
     * @param {Object} handlers
     *   onstart()            – mic is live
     *   onpartial(text)      – interim transcript (may never fire on iOS)
     *   onfinal(text)        – final transcript for this utterance
     *   onerror(code, msg)   – normalised error
     *   onend(gotResult)     – always fires exactly once per listen
     */
    on: function (handlers) {
      this._handlers = handlers || {};
      return this;
    },

    /**
     * MUST be invoked synchronously from a user gesture on iOS.
     * @param {string} lang BCP-47 tag, e.g. "en-US"
     * @returns {boolean} whether start was attempted
     */
    start: function (lang) {
      if (!this.supported || this.listening) return false;

      if (!this.secure) {
        this._fail('insecure-context',
          'The microphone needs a secure connection. Open this page over https.');
        return false;
      }

      var self = this;
      var r;

      // Quirk 4: build a fresh instance every time.
      try {
        r = new SRClass();
      } catch (e) {
        this._fail('unavailable', 'Speech recognition could not be started.');
        return false;
      }

      r.lang = lang || 'en-US';
      // Quirk 3: iOS ignores continuous mode; asking for it only causes
      // inconsistent end behaviour, so keep every listen single-shot.
      r.continuous = false;
      r.interimResults = true;
      r.maxAlternatives = 1;

      this._gotResult = false;

      r.onstart = function () {
        self.listening = true;
        self._emit('onstart');
      };

      r.onresult = function (event) {
        var finalText = '';
        var interimText = '';

        for (var i = event.resultIndex; i < event.results.length; i++) {
          var result = event.results[i];
          var text = result[0] ? result[0].transcript : '';
          if (result.isFinal) finalText += text;
          else interimText += text;
        }

        if (interimText) self._emit('onpartial', interimText.trim());

        if (finalText.trim()) {
          self._gotResult = true;
          self._emit('onfinal', finalText.trim());
        }
      };

      r.onerror = function (event) {
        var code = event && event.error ? event.error : 'unknown';
        // 'aborted' and 'no-speech' are ordinary outcomes on iOS, not faults.
        if (code === 'aborted') return;
        self._emit('onerror', code, rec.describe(code));
      };

      r.onend = function () {
        self._cleanup();
        self._emit('onend', self._gotResult);
      };

      try {
        r.start();
      } catch (e) {
        // Thrown when a previous instance has not fully released the mic.
        this._cleanup();
        this._fail('busy', 'The microphone is still busy. Try again in a moment.');
        return false;
      }

      this._inst = r;

      // Quirk 5: guarantee we leave the listening state even if onend
      // never arrives. iOS ends dictation on its own well inside this.
      this._watchdog = window.setTimeout(function () {
        if (self.listening) self.stop();
      }, 15000);

      return true;
    },

    /** Stop and keep whatever has been transcribed so far. */
    stop: function () {
      if (!this._inst) return;
      try { this._inst.stop(); } catch (e) { /* already stopped */ }
    },

    /** Stop and discard the current utterance. */
    abort: function () {
      if (!this._inst) return;
      var inst = this._inst;
      // Detach first: iOS may or may not fire onend after abort(), and we
      // do not want a late one double-firing the caller's handler.
      inst.onstart = inst.onresult = inst.onerror = inst.onend = null;
      this._cleanup();
      try { inst.abort(); } catch (e) { /* already stopped */ }
      this._emit('onend', false);
    },

    describe: function (code) {
      switch (code) {
        case 'not-allowed':
          return 'Microphone access was denied. Allow it for this site in ' +
                 'Settings → Safari → Microphone, then reload.';
        case 'service-not-allowed':
          return 'iOS blocked the dictation service. Turn on Settings → ' +
                 'General → Keyboard → Enable Dictation and try again.';
        case 'no-speech':
          return 'I did not catch anything.';
        case 'audio-capture':
          return 'No microphone is available on this device.';
        case 'network':
          return 'Speech recognition needs a network connection.';
        case 'language-not-supported':
          return 'That language is not supported for dictation on this device.';
        default:
          return 'Speech recognition stopped unexpectedly.';
      }
    },

    _cleanup: function () {
      this.listening = false;
      this._inst = null;
      if (this._watchdog) {
        window.clearTimeout(this._watchdog);
        this._watchdog = null;
      }
    },

    _fail: function (code, message) {
      this._emit('onerror', code, message);
      this._emit('onend', false);
    },

    _emit: function (name) {
      var fn = this._handlers[name];
      if (typeof fn !== 'function') return;
      try {
        fn.apply(null, Array.prototype.slice.call(arguments, 1));
      } catch (e) {
        if (window.console) console.error('[speech] handler ' + name, e);
      }
    }
  };

  /* ============================= Synthesis ============================= */

  var tts = {
    supported: !!synth,
    speaking: false,
    unlocked: false,

    _voices: [],
    _queue: [],
    _current: null,
    _chunkTimer: null,
    _keepAlive: null,
    _onDone: null,
    _seq: 0,

    /**
     * Quirk 8. Call once from inside a real user gesture (the first mic tap
     * or the first send). Speaks a silent placeholder to open the audio
     * channel so later, non-gesture speak() calls are allowed.
     */
    unlock: function () {
      if (!this.supported || this.unlocked) return;
      try {
        var u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        u.rate = 10;          // get it out of the way immediately
        synth.speak(u);
        this.unlocked = true;
      } catch (e) { /* nothing more we can do */ }
    },

    /** Voices for a language prefix, e.g. "en", best-sounding first. */
    voices: function (langPrefix) {
      this._refreshVoices();
      var list = this._voices.slice();
      if (langPrefix) {
        var p = langPrefix.toLowerCase().split('-')[0];
        list = list.filter(function (v) {
          return (v.lang || '').toLowerCase().indexOf(p) === 0;
        });
      }
      var lang = langPrefix || '';
      return list.sort(function (a, b) {
        return rankVoice(b, lang) - rankVoice(a, lang);
      });
    },

    /** Highest-ranked voice for a language, or null. */
    best: function (lang) {
      var list = this.voices(lang);
      if (!list.length) list = this.voices();
      return list.length ? list[0] : null;
    },

    /** 'good' | 'ok' | 'novelty' — used to group the picker. */
    tier: function (voice) {
      if (isNovelty(voice)) return 'novelty';
      return rankVoice(voice, voice.lang) >= 60 ? 'good' : 'ok';
    },

    /** Fires cb once the voice list is populated (quirk 9). */
    onVoicesReady: function (cb) {
      var self = this;
      var fired = false;
      function fire() {
        if (fired) return;
        self._refreshVoices();
        if (!self._voices.length) return;
        fired = true;
        cb(self._voices.slice());
      }
      if (!this.supported) { cb([]); return; }
      this._refreshVoices();
      if (this._voices.length) { fire(); return; }
      if ('onvoiceschanged' in synth) synth.onvoiceschanged = fire;
      // Safari sometimes populates without ever firing the event.
      var tries = 0;
      var poll = window.setInterval(function () {
        fire();
        if (fired || ++tries > 20) window.clearInterval(poll);
      }, 150);
    },

    /**
     * Speak text, split into iOS-safe chunks.
     * @param {string} text
     * @param {Object} opts { voiceURI, lang, rate, pitch, onstart, onend }
     */
    speak: function (text, opts) {
      if (!this.supported) { if (opts && opts.onend) opts.onend(); return; }
      opts = opts || {};

      this.cancel();

      var chunks = splitForSpeech(String(text || ''));
      if (!chunks.length) { if (opts.onend) opts.onend(); return; }

      this._seq++;
      this._queue = chunks;
      this._opts = opts;
      this._onDone = opts.onend || null;
      this.speaking = true;
      if (opts.onstart) opts.onstart();

      this._startKeepAlive();
      this._next(this._seq);
    },

    cancel: function () {
      this._queue = [];
      this._onDone = null;
      this._seq++;
      this._clearChunkTimer();
      this._stopKeepAlive();
      this.speaking = false;
      if (this.supported) {
        try { synth.cancel(); } catch (e) { /* ignore */ }
      }
    },

    _next: function (seq) {
      var self = this;
      if (seq !== this._seq) return;                 // superseded by a new call

      if (!this._queue.length) {
        this.speaking = false;
        this._stopKeepAlive();
        var done = this._onDone;
        this._onDone = null;
        if (done) done();
        return;
      }

      var chunk = this._queue.shift();
      var opts = this._opts || {};
      var u = new SpeechSynthesisUtterance(chunk);

      var voice = this._findVoice(opts.voiceURI, opts.lang);
      if (voice) u.voice = voice;
      u.lang = (voice && voice.lang) || opts.lang || 'en-US';
      u.rate = clamp(opts.rate == null ? 1 : opts.rate, 0.5, 2);
      u.pitch = clamp(opts.pitch == null ? 1 : opts.pitch, 0, 2);
      u.volume = 1;

      var advanced = false;
      function advance() {
        if (advanced) return;
        advanced = true;
        self._clearChunkTimer();
        self._next(seq);
      }

      u.onend = advance;
      u.onerror = advance;

      // Quirk 11: assume ~13 characters per second at rate 1, then pad
      // generously. If onend never lands, the queue still moves on.
      var estimate = (chunk.length / (13 * u.rate)) * 1000 + 2500;
      this._chunkTimer = window.setTimeout(advance, Math.min(estimate, 30000));

      this._current = u;
      try {
        synth.speak(u);
      } catch (e) {
        advance();
      }
    },

    /* An empty uri means "auto": resolve to the best-ranked voice rather
       than letting the platform hand us whatever is first in the list,
       which is how people end up being read to by Zarvox. */
    _findVoice: function (uri, lang) {
      this._refreshVoices();
      if (uri) {
        for (var i = 0; i < this._voices.length; i++) {
          if (this._voices[i].voiceURI === uri) return this._voices[i];
        }
      }
      return this.best(lang);
    },

    _refreshVoices: function () {
      if (!this.supported) return;
      try {
        var list = synth.getVoices();
        if (list && list.length) this._voices = list;
      } catch (e) { /* ignore */ }
    },

    _clearChunkTimer: function () {
      if (this._chunkTimer) {
        window.clearTimeout(this._chunkTimer);
        this._chunkTimer = null;
      }
    },

    /* Quirk 12: nudge the engine so it does not stall mid-queue. resume()
       on an already-playing queue is a no-op, so this is safe. */
    _startKeepAlive: function () {
      var self = this;
      this._stopKeepAlive();
      this._keepAlive = window.setInterval(function () {
        if (!self.speaking) { self._stopKeepAlive(); return; }
        try { synth.resume(); } catch (e) { /* ignore */ }
      }, 4000);
    },

    _stopKeepAlive: function () {
      if (this._keepAlive) {
        window.clearInterval(this._keepAlive);
        this._keepAlive = null;
      }
    }
  };

  /* ------------------------------ helpers ----------------------------- */

  var MAX_CHUNK = 180;

  /** Split on sentence boundaries, then hard-wrap anything still too long. */
  function splitForSpeech(text) {
    var clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    if (clean.length <= MAX_CHUNK) return [clean];

    var sentences = clean.match(/[^.!?。！？]+[.!?。！？]*\s*/g) || [clean];
    var out = [];
    var buf = '';

    for (var i = 0; i < sentences.length; i++) {
      var s = sentences[i].trim();
      if (!s) continue;

      if (s.length > MAX_CHUNK) {
        if (buf) { out.push(buf); buf = ''; }
        out = out.concat(wrapWords(s));
        continue;
      }
      if ((buf + ' ' + s).trim().length > MAX_CHUNK) {
        out.push(buf);
        buf = s;
      } else {
        buf = buf ? buf + ' ' + s : s;
      }
    }
    if (buf) out.push(buf);
    return out;
  }

  function wrapWords(s) {
    var words = s.split(' ');
    var out = [];
    var buf = '';
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      if (w.length > MAX_CHUNK) {                    // one absurdly long token
        if (buf) { out.push(buf); buf = ''; }
        for (var j = 0; j < w.length; j += MAX_CHUNK) out.push(w.substr(j, MAX_CHUNK));
        continue;
      }
      if ((buf + ' ' + w).trim().length > MAX_CHUNK) {
        out.push(buf);
        buf = w;
      } else {
        buf = buf ? buf + ' ' + w : w;
      }
    }
    if (buf) out.push(buf);
    return out;
  }

  function clamp(n, lo, hi) {
    n = Number(n);
    if (isNaN(n)) return lo;
    return Math.min(hi, Math.max(lo, n));
  }

  /* ------------------------- voice ranking ---------------------------
   * Platforms expose wildly uneven voices under one flat list, and the
   * "default" is frequently one of the worst. Apple ships a pile of
   * novelty voices (Zarvox, Trinoids, Bad News…) that are genuinely
   * unpleasant to be read to by, and the "compact" variants are the
   * low-quality on-device fallbacks. So instead of trusting the platform
   * default, score every voice and pick the top one.
   * ------------------------------------------------------------------ */

  /* Apple novelty / gimmick voices. Never auto-selected. */
  var NOVELTY = [
    'albert', 'bad news', 'bahh', 'bells', 'boing', 'bubbles', 'cellos',
    'deranged', 'good news', 'hysterical', 'jester', 'junior', 'organ',
    'pipe organ', 'princess', 'ralph', 'superstar', 'trinoids', 'whisper',
    'wobble', 'zarvox', 'fred', 'grandma', 'grandpa', 'rocko', 'shelley',
    'sandy', 'flo', 'eddy', 'reed'
  ];

  /* Voices that consistently sound natural, across Apple / Google /
     Microsoft. Not exhaustive — just a strong head start. */
  var PREFERRED = [
    // Apple
    'samantha', 'alex', 'ava', 'allison', 'susan', 'tom', 'nicky', 'aaron',
    'zoe', 'evan', 'nathan', 'joelle', 'noelle', 'karen', 'daniel', 'moira',
    'tessa', 'fiona', 'serena', 'martha', 'arthur', 'rishi', 'siri',
    // Google
    'google us english', 'google uk english',
    // Microsoft
    'aria', 'jenny', 'guy', 'ryan', 'sonia', 'michelle'
  ];

  function nameOf(v) { return String((v && v.name) || '').toLowerCase(); }

  function isNovelty(v) {
    var n = nameOf(v);
    for (var i = 0; i < NOVELTY.length; i++) {
      // whole-word match so "Fred" doesn't drag down "Frederica"
      if (n === NOVELTY[i] || n.indexOf(NOVELTY[i] + ' ') === 0 ||
          n.indexOf(NOVELTY[i] + ' (') === 0) return true;
    }
    return false;
  }

  function rankVoice(v, wantLang) {
    var n = nameOf(v);
    var uri = String((v && v.voiceURI) || '').toLowerCase();
    var score = 0;

    if (isNovelty(v)) score -= 500;

    // Explicit quality tiers the platforms label for us.
    if (/premium|enhanced|natural|neural/.test(n + ' ' + uri)) score += 120;
    if (/compact|低品質/.test(n + ' ' + uri)) score -= 60;

    if (n.indexOf('google') === 0) score += 70;

    for (var i = 0; i < PREFERRED.length; i++) {
      if (n.indexOf(PREFERRED[i]) === 0) { score += 55; break; }
    }

    // Exact locale beats a same-language different-locale voice.
    var vl = String((v && v.lang) || '').toLowerCase().replace('_', '-');
    var wl = String(wantLang || '').toLowerCase().replace('_', '-');
    if (wl && vl === wl) score += 30;
    else if (wl && vl.split('-')[0] === wl.split('-')[0]) score += 12;

    if (v && v.default) score += 8;

    return score;
  }

  return {
    recognition: rec,
    tts: tts,
    _splitForSpeech: splitForSpeech,
    _rankVoice: rankVoice
  };
})();
