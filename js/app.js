/* ------------------------------------------------------------------
 * app.js — UI, state machine, and settings.
 *
 * The one rule that shapes everything here: on iOS, both the microphone
 * and the speech synthesiser must be started from inside a real user
 * gesture. So every path that eventually needs audio runs through a tap
 * handler, and nothing important is deferred into a timer or a promise
 * before the audio call is made.
 * ------------------------------------------------------------------ */

(function () {
  'use strict';

  var STORAGE_KEY = 'voiceAssistant.settings.v1';

  var defaults = {
    brain: 'local',
    apiKey: '',
    lang: 'en-US',
    voiceURI: '',        // '' means auto — resolved to the best-ranked voice
    rate: 1,
    pitch: 1,
    speak: true,
    handsFree: false,
    location: false,        // opt-in, always
    locationPrecise: false  // approximate (~1 km) unless asked otherwise
  };

  var settings = loadSettings();

  /* state: 'idle' | 'listening' | 'thinking' | 'speaking' */
  var state = 'idle';
  var history = [];          // [{role:'user'|'assistant', content}]
  var handsFreeFailures = 0;

  var el = {};

  /* ============================== boot =============================== */

  document.addEventListener('DOMContentLoaded', function () {
    // Runs before anything else so a wedged worker can always be cleared.
    if (maybePurgeServiceWorker()) return;

    cache();
    applySettingsToForm();
    wire();
    checkSupport();
    populateVoices();
    registerServiceWorker();

    addMessage('system',
      Speech.recognition.supported
        ? '— E.D.I.T.H. online. Tap the reticle to speak. —'
        : '— E.D.I.T.H. online. Voice input unavailable; use the keyboard. —');
  });

  function cache() {
    [
      'statusText', 'settingsBtn', 'notices', 'chat', 'transcript',
      'composer', 'textInput', 'sendBtn', 'micBtn', 'hint',
      'sheet', 'sheetBackdrop', 'sheetClose', 'brainSelect', 'brainNote',
      'keyField', 'apiKeyInput', 'langSelect', 'voiceSelect', 'voiceNote',
      'testVoiceBtn', 'rateInput', 'rateValue', 'pitchInput', 'pitchValue',
      'speakToggle', 'handsFreeToggle', 'clearBtn',
      'locationToggle', 'locationDetail', 'locationPrecision',
      'locationStatus', 'locateBtn', 'forgetLocationBtn'
    ].forEach(function (id) { el[id] = document.getElementById(id); });
  }

  function wire() {
    el.micBtn.addEventListener('click', onMicTap);

    el.composer.addEventListener('submit', function (e) {
      e.preventDefault();
      var text = el.textInput.value.trim();
      if (!text) return;
      // Typing counts as a gesture too — use it to unlock audio playback.
      Speech.tts.unlock();
      el.textInput.value = '';
      el.textInput.blur();
      submit(text);
    });

    el.settingsBtn.addEventListener('click', openSheet);
    el.sheetClose.addEventListener('click', closeSheet);
    el.sheetBackdrop.addEventListener('click', closeSheet);

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !el.sheet.hidden) closeSheet();
    });

    el.brainSelect.addEventListener('change', function () {
      settings.brain = el.brainSelect.value;
      saveSettings();
      applyBrainVisibility();
    });

    el.apiKeyInput.addEventListener('change', function () {
      settings.apiKey = el.apiKeyInput.value.trim();
      saveSettings();
    });

    el.langSelect.addEventListener('change', function () {
      settings.lang = el.langSelect.value;
      settings.voiceURI = '';        // previous voice may not speak this language
      saveSettings();
      populateVoices();
    });

    el.voiceSelect.addEventListener('change', function () {
      settings.voiceURI = el.voiceSelect.value;
      saveSettings();
      describeVoice();
      previewVoice();          // a change event is a gesture, so this is allowed
    });

    el.testVoiceBtn.addEventListener('click', previewVoice);

    el.rateInput.addEventListener('input', function () {
      settings.rate = parseFloat(el.rateInput.value);
      el.rateValue.textContent = settings.rate.toFixed(2).replace(/0$/, '') + '×';
      saveSettings();
    });
    el.rateInput.addEventListener('change', previewVoice);

    el.pitchInput.addEventListener('input', function () {
      settings.pitch = parseFloat(el.pitchInput.value);
      el.pitchValue.textContent = settings.pitch.toFixed(2);
      saveSettings();
    });
    el.pitchInput.addEventListener('change', previewVoice);

    el.speakToggle.addEventListener('change', function () {
      settings.speak = el.speakToggle.checked;
      saveSettings();
      if (!settings.speak) Speech.tts.cancel();
    });

    el.handsFreeToggle.addEventListener('change', function () {
      settings.handsFree = el.handsFreeToggle.checked;
      handsFreeFailures = 0;
      saveSettings();
    });

    /* Position. The toggle requests a fix immediately so the browser's
       permission prompt lands on the tap that asked for it, and a refusal
       flips the switch back rather than leaving it on and broken. */
    el.locationToggle.addEventListener('change', function () {
      if (!el.locationToggle.checked) {
        settings.location = false;
        saveSettings();
        Geo.forget();
        applyLocationVisibility();
        return;
      }

      if (!Geo.supported) {
        el.locationToggle.checked = false;
        notice('This device cannot provide a position.');
        return;
      }

      settings.location = true;
      saveSettings();
      applyLocationVisibility();
      requestFix(true);
    });

    el.locationPrecision.addEventListener('change', function () {
      settings.locationPrecise = el.locationPrecision.value === 'precise';
      saveSettings();
      // The stored fix was rounded (or not) under the old setting, so it
      // cannot be reused under the new one.
      Geo.forget();
      refreshLocationStatus();
      if (settings.location) requestFix(true);
    });

    el.locateBtn.addEventListener('click', function () { requestFix(true); });

    el.forgetLocationBtn.addEventListener('click', function () {
      Geo.forget();
      refreshLocationStatus();
      notice('Stored position deleted.');
    });

    el.clearBtn.addEventListener('click', function () {
      history = [];
      el.chat.innerHTML = '';
      addMessage('system', '— Log purged. —');
      closeSheet();
    });

    // Backgrounding the app mid-utterance leaves iOS synthesis in a bad
    // state; stop cleanly instead.
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        Speech.tts.cancel();
        if (Speech.recognition.listening) Speech.recognition.abort();
        setState('idle');
      }
    });

    Speech.recognition.on({
      onstart: function () {
        setState('listening');
        showTranscript('');
      },
      onpartial: function (text) {
        showTranscript(text);
      },
      onfinal: function (text) {
        hideTranscript();
        submit(text);
      },
      onerror: function (code, message) {
        if (code === 'no-speech') {
          setHint('I did not hear anything.');
          return;
        }
        notice(message, code === 'not-allowed' || code === 'service-not-allowed');
        if (settings.handsFree) disableHandsFree();
      },
      onend: function (gotResult) {
        hideTranscript();
        // If a result came in, submit() already moved us to 'thinking'.
        if (!gotResult && state === 'listening') setState('idle');
      }
    });
  }

  /* ============================ interaction ========================== */

  function onMicTap() {
    // Tapping while the reply is playing means "be quiet".
    if (state === 'speaking') {
      Speech.tts.cancel();
      setState('idle');
      return;
    }

    if (state === 'listening') {
      Speech.recognition.stop();
      return;
    }

    if (state === 'thinking') return;

    if (!Speech.recognition.supported) return;

    // Both of these must happen inside this gesture, synchronously.
    Speech.tts.unlock();
    Speech.recognition.start(settings.lang);
  }

  function submit(text) {
    setState('thinking');
    addMessage('user', text);
    history.push({ role: 'user', content: text });

    var pending = addPending();

    Assistant.reply(text, history.slice(0, -1), settings).then(function (result) {
      pending.remove();
      addMessage('ai', result.text);

      if (result.source !== 'error' && result.source !== 'system') {
        history.push({ role: 'assistant', content: result.text });
      }

      if (settings.speak) {
        speakReply(result.text);
      } else {
        setState('idle');
        finishTurn();
      }
    });
  }

  var PREVIEW_LINE = 'Systems online. This is how I will sound.';

  /** Audition the current voice settings. Always called from a gesture. */
  function previewVoice() {
    if (!Speech.tts.supported) return;
    Speech.tts.unlock();
    el.testVoiceBtn.setAttribute('data-playing', '1');
    Speech.tts.speak(PREVIEW_LINE, {
      voiceURI: settings.voiceURI,
      lang: settings.lang,
      rate: settings.rate,
      pitch: settings.pitch,
      onend: function () { el.testVoiceBtn.removeAttribute('data-playing'); }
    });
  }

  function speakReply(text) {
    setState('speaking');
    Speech.tts.speak(text, {
      voiceURI: settings.voiceURI,
      lang: settings.lang,
      rate: settings.rate,
      pitch: settings.pitch,
      onend: function () {
        if (state === 'speaking') setState('idle');
        finishTurn();
      }
    });
  }

  /**
   * Hands-free continuation. iOS normally requires a gesture to open the
   * mic, so this restart is best-effort: two consecutive failures and we
   * turn the mode off rather than leaving the user tapping at a dead app.
   */
  function finishTurn() {
    if (!settings.handsFree || !Speech.recognition.supported) return;
    if (state !== 'idle') return;

    window.setTimeout(function () {
      if (state !== 'idle' || !settings.handsFree) return;
      var started = Speech.recognition.start(settings.lang);
      if (started) {
        handsFreeFailures = 0;
      } else if (++handsFreeFailures >= 2) {
        disableHandsFree();
      }
    }, 350);   // let the audio session settle after speaking
  }

  function disableHandsFree() {
    if (!settings.handsFree) return;
    settings.handsFree = false;
    handsFreeFailures = 0;
    el.handsFreeToggle.checked = false;
    saveSettings();
    notice('Safari declined to reopen the microphone unprompted. ' +
           'Continuous listening disengaged — tap the reticle for each turn.');
  }

  /* ============================== render ============================= */

  function setState(next) {
    state = next;

    el.micBtn.setAttribute('data-state', next);
    el.statusText.setAttribute('data-state', next);
    el.micBtn.setAttribute('aria-pressed', next === 'listening' ? 'true' : 'false');

    var status = {
      idle: 'STANDBY',
      listening: 'LISTENING',
      thinking: 'PROCESSING',
      speaking: 'RESPONDING'
    };
    el.statusText.textContent = status[next] || 'STANDBY';

    var labels = {
      idle: 'Start listening',
      listening: 'Stop listening',
      thinking: 'Processing',
      speaking: 'Mute response'
    };
    el.micBtn.setAttribute('aria-label', labels[next] || 'Microphone');

    var hints = {
      idle: Speech.recognition.supported
        ? 'Awaiting input'
        : 'Keyboard input only',
      listening: 'Listening — tap to end',
      thinking: 'Processing',
      speaking: 'Responding — tap to mute'
    };
    setHint(hints[next] || '');

    el.micBtn.disabled = !Speech.recognition.supported || next === 'thinking';
    el.sendBtn.disabled = next === 'thinking';
  }

  function setHint(text) { el.hint.textContent = text; }

  function showTranscript(text) {
    el.transcript.hidden = false;
    el.transcript.textContent = text || '…';
  }

  function hideTranscript() {
    el.transcript.hidden = true;
    el.transcript.textContent = '';
  }

  var LABELS = { user: 'OPERATOR', ai: 'E.D.I.T.H.', system: '' };

  function addMessage(kind, text) {
    var node = document.createElement('div');
    node.className = 'msg msg--' + kind;
    // Rendered by CSS via content: attr(data-label) — no HTML injection.
    node.setAttribute('data-label', LABELS[kind] || '');
    node.textContent = text;          // textContent, never innerHTML
    el.chat.appendChild(node);
    scrollToBottom();
    return node;
  }

  function addPending() {
    var node = document.createElement('div');
    node.className = 'msg msg--ai msg--pending';
    node.setAttribute('data-label', LABELS.ai);
    var bar = document.createElement('span');
    bar.className = 'scanbar';
    node.appendChild(bar);
    el.chat.appendChild(node);
    scrollToBottom();
    return {
      remove: function () {
        if (node.parentNode) node.parentNode.removeChild(node);
      }
    };
  }

  function scrollToBottom() {
    // rAF so it runs after layout; iOS otherwise scrolls to a stale height.
    window.requestAnimationFrame(function () {
      el.chat.scrollTop = el.chat.scrollHeight;
    });
  }

  function notice(text, isError) {
    var node = document.createElement('div');
    node.className = 'notice' + (isError ? ' notice--error' : '');
    node.textContent = text;
    el.notices.appendChild(node);
    window.setTimeout(function () {
      if (node.parentNode) node.parentNode.removeChild(node);
    }, 9000);
  }

  /* ============================= support ============================= */

  function checkSupport() {
    if (!Speech.recognition.supported) {
      notice('No speech recognition in this browser. Keyboard input still ' +
             'works, and on iOS the microphone key on the keyboard dictates ' +
             'straight into the field.');
    } else if (!Speech.recognition.secure) {
      notice('Voice input requires https. Over plain http or a file:// URL ' +
             'the microphone stays locked.', true);
    }

    if (!Speech.tts.supported) {
      notice('No speech synthesis in this browser. Responses will be text only.');
      el.speakToggle.checked = false;
      el.speakToggle.disabled = true;
      settings.speak = false;
    }

    setState('idle');
  }

  /* ============================= position ============================ */

  function applyLocationVisibility() {
    el.locationDetail.hidden = !settings.location;
    refreshLocationStatus();
  }

  function refreshLocationStatus() {
    el.locationStatus.textContent = Geo.supported
      ? Geo.summary()
      : 'Not available on this device.';
  }

  /** Ask for a fix. Must be called from a gesture the first time. */
  function requestFix(force) {
    if (!settings.location || !Geo.supported) return;

    el.locationStatus.textContent = 'Acquiring…';

    Geo.describe({ precise: settings.locationPrecise, force: !!force })
      .then(function () {
        refreshLocationStatus();
      })['catch'](function (err) {
        refreshLocationStatus();
        notice((err && err.message) || 'Positioning failed.',
               err && err.code === 1);
        // A denied permission is not something the user can fix from here,
        // so don't leave the switch claiming we have access.
        if (err && err.code === 1) {
          settings.location = false;
          el.locationToggle.checked = false;
          saveSettings();
          applyLocationVisibility();
        }
      });
  }

  /* ========================== offline shell ========================== */

  /**
   * Registers the worker that lets the installed app run with no network.
   * Same secure-context requirement as the microphone, so this quietly
   * does nothing over http or file://.
   */
  /**
   * Escape hatch: loading the app with ?nosw=1 tears out the worker and
   * every cache, then reloads clean. This exists because a broken worker
   * in an iOS home-screen app is otherwise unrecoverable from the phone —
   * there is no address bar, no console, and no reload button.
   * @returns {boolean} true if a purge is under way (skip normal boot)
   */
  function maybePurgeServiceWorker() {
    if (location.search.indexOf('nosw=1') === -1) return false;
    if (!('serviceWorker' in navigator)) return false;

    var done = function () {
      location.replace(location.pathname);   // drop the query, reload clean
    };

    navigator.serviceWorker.getRegistrations().then(function (regs) {
      return Promise.all(regs.map(function (r) { return r.unregister(); }));
    }).then(function () {
      return window.caches ? caches.keys().then(function (names) {
        return Promise.all(names.map(function (n) { return caches['delete'](n); }));
      }) : null;
    }).then(done)['catch'](done);

    return true;
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (!window.isSecureContext && location.hostname !== 'localhost') return;
    if (location.search.indexOf('nosw=1') !== -1) return;   // purge in progress

    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js')['catch'](function (e) {
        if (window.console) console.warn('[sw] registration failed', e);
      });
    });
  }

  /* ============================= settings ============================ */

  function loadSettings() {
    var stored = {};
    try {
      stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}') || {};
    } catch (e) { stored = {}; }

    var merged = {};
    Object.keys(defaults).forEach(function (k) {
      merged[k] = (stored[k] === undefined) ? defaults[k] : stored[k];
    });
    return merged;
  }

  function saveSettings() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (e) { /* private mode / quota — settings just won't persist */ }
  }

  function applySettingsToForm() {
    el.brainSelect.value = settings.brain;
    el.apiKeyInput.value = settings.apiKey;
    el.langSelect.value = settings.lang;
    el.rateInput.value = settings.rate;
    el.rateValue.textContent = Number(settings.rate).toFixed(2).replace(/0$/, '') + '×';
    el.pitchInput.value = settings.pitch;
    el.pitchValue.textContent = Number(settings.pitch).toFixed(2);
    el.speakToggle.checked = !!settings.speak;
    el.handsFreeToggle.checked = !!settings.handsFree;
    el.locationToggle.checked = !!settings.location;
    el.locationPrecision.value = settings.locationPrecise ? 'precise' : 'approx';
    applyBrainVisibility();
    applyLocationVisibility();
  }

  function applyBrainVisibility() {
    var isClaude = settings.brain === 'claude';
    el.keyField.hidden = !isClaude;
    el.brainNote.textContent = isClaude
      ? 'Queries transmit from this device to api.anthropic.com on ' +
        Assistant.MODEL + '.'
      : 'No key, no network. Handles time, date, arithmetic, coin flips ' +
        'and dice rolls.';
  }

  /* Voices are grouped by quality tier rather than dumped in one flat
     list, because platforms mix broadcast-quality voices in with novelty
     ones and give you no signal about which is which. */
  var TIER_LABELS = {
    good: 'Recommended',
    ok: 'Standard',
    novelty: 'Novelty — you have been warned'
  };

  function populateVoices() {
    if (!Speech.tts.supported) {
      el.voiceSelect.innerHTML = '<option>Not available</option>';
      el.voiceSelect.disabled = true;
      el.testVoiceBtn.disabled = true;
      return;
    }

    Speech.tts.onVoicesReady(function () {
      var list = Speech.tts.voices(settings.lang);      // already rank-sorted
      if (!list.length) list = Speech.tts.voices();

      el.voiceSelect.innerHTML = '';

      var auto = document.createElement('option');
      auto.value = '';
      auto.textContent = 'Auto — best available';
      el.voiceSelect.appendChild(auto);

      var groups = {};
      list.forEach(function (v) {
        var tier = Speech.tts.tier(v);
        if (!groups[tier]) {
          var g = document.createElement('optgroup');
          g.label = TIER_LABELS[tier];
          el.voiceSelect.appendChild(g);
          groups[tier] = g;
        }
        var opt = document.createElement('option');
        opt.value = v.voiceURI;
        opt.textContent = v.name + ' — ' + v.lang;
        groups[tier].appendChild(opt);
      });

      // Drop a stored choice that no longer exists for this language, so
      // we fall back to auto rather than to silence.
      var stillValid = list.some(function (v) { return v.voiceURI === settings.voiceURI; });
      if (!stillValid && settings.voiceURI) {
        settings.voiceURI = '';
        saveSettings();
      }
      el.voiceSelect.value = settings.voiceURI;
      describeVoice();
    });
  }

  /** Tell the user which voice "auto" actually landed on. */
  function describeVoice() {
    if (!Speech.tts.supported) return;
    var chosen = settings.voiceURI
      ? null
      : Speech.tts.best(settings.lang);

    if (chosen) {
      el.voiceNote.textContent = 'Auto selected ' + chosen.name +
        '. Pick one manually if you would rather.';
    } else {
      el.voiceNote.textContent = 'Changing the voice plays a sample.';
    }
  }

  /* ============================== sheet ============================== */

  function openSheet() {
    populateVoices();
    refreshLocationStatus();
    el.sheet.hidden = false;
  }

  function closeSheet() {
    settings.apiKey = el.apiKeyInput.value.trim();
    saveSettings();
    el.sheet.hidden = true;
  }
})();
