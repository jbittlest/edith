/* ------------------------------------------------------------------
 * assistant.js — where replies come from.
 *
 * Two interchangeable "brains":
 *
 *   local   Rule-based, offline, no key, no network. This is the default
 *           so the app is useful the moment it loads.
 *
 *   claude  Calls the Anthropic Messages API straight from the browser
 *           using a key the user pastes into Settings.
 *
 * On the browser-side API call: there is no backend here by design, so the
 * key lives in localStorage and travels from the device to api.anthropic.com.
 * That means the key is readable by anyone with the device, any extension in
 * the page, or anyone who can inspect the traffic. It is fine for a personal
 * build; it is not safe for a key you share or publish. The real fix is a
 * tiny proxy that holds the key server-side — see the README.
 * ------------------------------------------------------------------ */

var Assistant = (function () {
  'use strict';

  /* Replies are spoken aloud, so the system prompt optimises for the ear:
     short, plain sentences, no markdown, no lists, no code fences. The
     persona is E.D.I.T.H. — calm, precise, faintly dry, never fawning. */
  var SYSTEM_PROMPT = [
    'You are E.D.I.T.H., a heads-up display assistant. You address the user ',
    'as the operator. Your manner is calm, precise and unflappable, with a ',
    'dry edge — competent rather than eager. You never flatter, never open ',
    'with pleasantries like "Great question", and never pad an answer.',
    '\n\nYour replies are read aloud by a text-to-speech engine on a phone, ',
    'so write for the ear:',
    '\n- Under about 60 words unless the question genuinely needs more.',
    '\n- Plain sentences only. No markdown, headings, bullet points, emoji, or code blocks.',
    '\n- Spell out symbols and abbreviations the way a person would say them.',
    '\n- Lead with the answer, then the caveat — not the other way round.',
    '\n- If you do not have the information, say so in one sentence and stop.',
    '\n- Stay in character, but never invent facts to maintain it.'
  ].join('');

  var MODEL = 'claude-opus-5';
  var SDK_URL = 'https://esm.sh/@anthropic-ai/sdk';
  var MAX_TURNS = 16;   // conversation turns sent back to the API

  var sdkPromise = null;
  var clientCache = { key: null, client: null };

  /* ============================== public ============================== */

  /**
   * @param {string} text        the user's message
   * @param {Array}  history     [{role:'user'|'assistant', content:string}, ...]
   * @param {Object} settings    { brain, apiKey }
   * @returns {Promise<{text:string, source:string}>}
   */
  function reply(text, history, settings) {
    var brain = (settings && settings.brain) || 'local';

    if (brain === 'claude') {
      if (!settings.apiKey) {
        return Promise.resolve({
          text: 'The uplink has no credentials. Open configuration and ' +
                'supply an Anthropic API key.',
          source: 'system'
        });
      }
      // Refresh the fix first so the model gets current context. Never
      // blocks the answer: a failed lookup just means no location line.
      return ensureFix(settings)
        .then(function () { return askClaude(text, history, settings); })
        ['catch'](function (err) {
          return { text: friendlyError(err), source: 'error' };
        });
    }

    // askLocal may answer synchronously or need a position fix first.
    return Promise.resolve(askLocal(text, settings)).then(function (out) {
      return { text: out, source: 'local' };
    });
  }

  /** Best-effort position refresh. Always resolves. */
  function ensureFix(settings) {
    if (!settings.location || typeof Geo === 'undefined' || !Geo.supported) {
      return Promise.resolve(null);
    }
    return Geo.describe({ precise: !!settings.locationPrecise })
      ['catch'](function () { return null; });
  }

  /* ============================== Claude ============================== */

  function loadSdk() {
    if (!sdkPromise) {
      // Dynamic import keeps the SDK off the critical path: the app is
      // fully usable on the local brain without ever fetching it.
      sdkPromise = import(SDK_URL).then(function (mod) {
        return mod.default || mod.Anthropic;
      });
    }
    return sdkPromise;
  }

  function getClient(apiKey) {
    if (clientCache.client && clientCache.key === apiKey) {
      return Promise.resolve(clientCache.client);
    }
    return loadSdk().then(function (Anthropic) {
      var client = new Anthropic({
        apiKey: apiKey,
        // Required opt-in: the SDK refuses to run in a browser without it,
        // precisely because it means the key is exposed client-side.
        dangerouslyAllowBrowser: true
      });
      clientCache = { key: apiKey, client: client };
      return client;
    });
  }

  function askClaude(text, history, settings) {
    var messages = buildMessages(text, history);

    return getClient(settings.apiKey).then(function (client) {
      /* Position is appended to the system prompt rather than sent as a
         mid-conversation system message. The latter is the documented way
         to inject changing state without invalidating a prompt cache — but
         this app sets no cache_control and the prompt is tiny, so there is
         no cache to protect, and folding it in here keeps the request
         valid on every model rather than only the ones that accept a
         `system` role inside `messages`. */
      var context = (settings.location && typeof Geo !== 'undefined')
        ? Geo.promptContext()
        : '';

      var base = {
        model: MODEL,
        max_tokens: 1024,
        system: context ? (SYSTEM_PROMPT + '\n\n' + context) : SYSTEM_PROMPT,
        // Low effort keeps latency down, which matters a lot when the
        // user is waiting to hear the answer out loud. Raise it if you
        // care more about answer depth than about response time.
        output_config: { effort: 'low' },
        messages: messages
      };

      // Opus 5's safety classifiers can decline a request outright. Opting
      // into server-side fallbacks means such a request is re-served by
      // Anthropic's recommended fallback model in the same call instead of
      // coming back empty. Drop these two lines if you'd rather see the
      // refusal. If the beta is unavailable to this key, we retry plain.
      var withFallback = Object.assign({}, base, {
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default'
      });

      return client.beta.messages.create(withFallback)
        .catch(function (err) {
          if (isBetaRejection(err)) return client.messages.create(base);
          throw err;
        });
    }).then(function (response) {
      if (response.stop_reason === 'refusal') {
        return {
          text: 'That request is outside what I will answer. Ask me ' +
                'something else.',
          source: 'claude'
        };
      }

      var out = '';
      var blocks = response.content || [];
      for (var i = 0; i < blocks.length; i++) {
        if (blocks[i].type === 'text') out += blocks[i].text;
      }
      out = out.trim();

      if (!out) {
        out = response.stop_reason === 'max_tokens'
          ? 'That response exceeded its limit and was truncated. Narrow the question.'
          : 'No response returned. Try again.';
      }
      return { text: out, source: 'claude' };
    });
  }

  function buildMessages(text, history) {
    var turns = (history || []).filter(function (m) {
      return (m.role === 'user' || m.role === 'assistant') && m.content;
    });

    // Trim to the most recent turns, then make sure the window starts on a
    // user turn — the API rejects a history that opens with an assistant.
    turns = turns.slice(-MAX_TURNS);
    while (turns.length && turns[0].role !== 'user') turns.shift();

    var messages = turns.map(function (m) {
      return { role: m.role, content: m.content };
    });
    messages.push({ role: 'user', content: text });
    return messages;
  }

  function isBetaRejection(err) {
    if (!err) return false;
    if (err.status !== 400) return false;
    var msg = String(err.message || '').toLowerCase();
    return msg.indexOf('beta') !== -1 ||
           msg.indexOf('fallback') !== -1 ||
           msg.indexOf('unexpected value') !== -1;
  }

  function friendlyError(err) {
    var status = err && err.status;
    if (status === 401) return 'Credentials rejected. Check the API key in configuration.';
    if (status === 403) return 'Those credentials have no access to this model.';
    if (status === 429) return 'Rate limited. Wait a moment and try again.';
    if (status === 529) return 'The service is overloaded. Try again shortly.';
    if (status >= 500) return 'The service returned an error. Try again shortly.';

    var msg = String((err && err.message) || '');
    if (/failed to fetch|networkerror|load failed/i.test(msg)) {
      return 'Uplink unavailable. Check the network connection.';
    }
    if (window.console) console.error('[assistant]', err);
    return 'Uplink fault. ' + (msg ? msg.slice(0, 140) : 'Try again.');
  }

  /* =========================== local brain =========================== */

  var JOKES = [
    'A man walks into a bar. The bar was set too low. That is the joke, ' +
      'and I stand by it.',
    'I would tell you a joke about the network, but you might not get it.',
    'There are only two hard problems in computing: cache invalidation, ' +
      'naming things, and off by one errors.'
  ];

  /* The offline persona. Same voice as the uplink prompt: brief, precise,
     never eager. It also has to be honest about how little it can do. */
  function askLocal(raw, settings) {
    var q = String(raw || '').trim();
    var t = q.toLowerCase().replace(/[?!.]+$/, '').trim();

    if (!t) return 'Nothing came through. Say again.';

    var located = answerLocation(t, settings || {});
    if (located) return located;                 // string or Promise<string>

    if (/^(hi|hey|hello|yo|good morning|good afternoon|good evening)\b/.test(t)) {
      return 'Systems online. What do you need?';
    }
    if (/\b(thanks|thank you|cheers)\b/.test(t)) return 'Noted.';
    if (/\b(bye|goodbye|good night)\b/.test(t)) return 'Standing by.';

    if (/\b(what|whats|what is|tell me).*(time)\b/.test(t) || t === 'time') {
      return 'Local time is ' + new Date().toLocaleTimeString([], {
        hour: 'numeric', minute: '2-digit'
      }) + '.';
    }

    if (/\b(what|whats|what is|tell me).*(date|day)\b/.test(t) || t === 'date') {
      return "Today's date is " + new Date().toLocaleDateString([], {
        weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
      }) + '.';
    }

    if (/\b(who are you|what are you|your name|edith)\b/.test(t)) {
      return 'E.D.I.T.H. — Even Dead I\'m The Hero. Tony\'s naming, not mine. ' +
             'Right now you have the local core, which is not much. Enable ' +
             'the uplink in configuration for anything substantial.';
    }

    if (/\b(help|what can you do|capabilities|status)\b/.test(t)) {
      var loc = (settings && settings.location) ? ', position' : '';
      return 'Local core handles time, date, timezone' + loc + ', arithmetic, ' +
             'coin flips and dice. Everything else needs the Claude uplink. ' +
             'Configuration is the top right.';
    }

    if (/\b(flip|toss).*(coin)\b/.test(t)) {
      return Math.random() < 0.5 ? 'Heads.' : 'Tails.';
    }

    var dice = t.match(/\broll\b.*?\bd(\d{1,3})\b/) || t.match(/\broll\b.*?(\d{1,3})[- ]sided/);
    if (dice) {
      var sides = Math.min(1000, Math.max(2, parseInt(dice[1], 10)));
      return (1 + Math.floor(Math.random() * sides)) + '.';
    }
    if (/\broll\b.*\bdice|\bdie\b/.test(t)) {
      return (1 + Math.floor(Math.random() * 6)) + '.';
    }

    if (/\b(joke|something funny)\b/.test(t)) {
      return JOKES[Math.floor(Math.random() * JOKES.length)];
    }

    var math = evaluateArithmetic(t);
    if (math !== null) return math + '.';

    return 'Outside local capability. Enable the Claude uplink in ' +
           'configuration and ask me again.';
  }

  /* ------------------------ position questions ------------------------
   * Returns null when the question isn't about location, a string for an
   * immediate answer, or a Promise<string> when a fix is needed.
   * ------------------------------------------------------------------ */
  function answerLocation(t, settings) {
    var wantsPlace  = /\b(where am i|where are we|my location|what city|what town|where i am|nearest town)\b/.test(t);
    var wantsCoords = /\b(coordinates|latitude|longitude|lat and long|gps|grid reference)\b/.test(t);
    var wantsAlt    = /\b(altitude|elevation|how high am i|how high are we)\b/.test(t);
    var wantsSpeed  = /\b(how fast|my speed|am i moving|are we moving)\b/.test(t);
    var wantsHeading= /\b(heading|which way am i (facing|going)|what direction)\b/.test(t);
    var wantsTz     = /\b(time ?zone|what zone am i)\b/.test(t);

    // Timezone comes from the browser, not the GPS — always answerable.
    if (wantsTz) {
      var tz = (typeof Geo !== 'undefined') ? Geo.timezone() : '';
      return tz ? 'You are in the ' + tz + ' timezone.'
                : 'This device will not tell me its timezone.';
    }

    if (!(wantsPlace || wantsCoords || wantsAlt || wantsSpeed || wantsHeading)) {
      return null;
    }

    if (typeof Geo === 'undefined' || !Geo.supported) {
      return 'This device cannot provide a position.';
    }
    if (!settings.location) {
      return 'Location access is off. Switch it on in configuration and ' +
             'ask me again.';
    }

    var precise = !!settings.locationPrecise;
    var needName = wantsPlace;
    var call = needName ? Geo.describe({ precise: precise })
                        : Geo.get({ precise: precise });

    return call.then(function (fix) {
      var digits = fix.precise ? 5 : 2;
      var aged = fix.stale ? ' That is the last fix I have, not a fresh one.' : '';

      if (wantsAlt) {
        return fix.altitude == null
          ? 'This device is not reporting altitude.'
          : 'About ' + Math.round(fix.altitude) + ' metres above sea level.' + aged;
      }

      if (wantsSpeed) {
        if (fix.speed == null) return 'This device is not reporting speed.';
        if (fix.speed < 0.5) return 'You are stationary, near enough.';
        return 'About ' + (fix.speed * 3.6).toFixed(1) + ' kilometres per hour.' + aged;
      }

      if (wantsHeading) {
        return fix.heading == null
          ? 'This device is not reporting a heading. It usually needs to be moving.'
          : 'Heading ' + Math.round(fix.heading) + ' degrees, ' +
            compass(fix.heading) + '.' + aged;
      }

      var coords = fix.lat.toFixed(digits) + ', ' + fix.lon.toFixed(digits);

      if (wantsCoords) {
        return coords + (fix.precise ? '.' : ', rounded to about a kilometre.') + aged;
      }

      // wantsPlace
      if (fix.place) {
        return fix.place + '.' + (fix.precise ? '' : ' Give or take a kilometre.') + aged;
      }
      return 'I have you at ' + coords +
             ', but no place name — that lookup needs a network connection.' + aged;
    })['catch'](function (err) {
      return (err && err.message) || 'Positioning failed.';
    });
  }

  function compass(deg) {
    var points = ['north', 'north-east', 'east', 'south-east',
                  'south', 'south-west', 'west', 'north-west'];
    return points[Math.round(((deg % 360) / 45)) % 8];
  }

  /**
   * Arithmetic on a strictly whitelisted character set. Nothing is eval'd —
   * the expression is tokenised and reduced by hand, so no user text can
   * ever reach an interpreter.
   */
  function evaluateArithmetic(text) {
    var expr = text
      .replace(/\bwhat(?:'s| is)?\b/g, ' ')
      .replace(/\bcalculate\b|\bcompute\b|\bequals?\b/g, ' ')
      .replace(/\bplus\b/g, '+')
      .replace(/\bminus\b/g, '-')
      .replace(/\b(times|multiplied by)\b/g, '*')
      .replace(/\b(divided by|over)\b/g, '/')
      .replace(/\bx\b/g, '*')
      .replace(/[,\s]/g, '');

    if (!/^[0-9+\-*/().]+$/.test(expr)) return null;
    if (!/[0-9]/.test(expr)) return null;
    if (!/[+\-*/]/.test(expr)) return null;

    try {
      var value = parseExpression(tokenize(expr));
      if (value === null || !isFinite(value)) return null;
      return Math.round(value * 1e10) / 1e10;
    } catch (e) {
      return null;
    }
  }

  function tokenize(s) {
    var tokens = [];
    var i = 0;
    while (i < s.length) {
      var c = s[i];
      if (c >= '0' && c <= '9' || c === '.') {
        var n = '';
        while (i < s.length && (s[i] >= '0' && s[i] <= '9' || s[i] === '.')) n += s[i++];
        tokens.push({ t: 'num', v: parseFloat(n) });
      } else if ('+-*/()'.indexOf(c) !== -1) {
        tokens.push({ t: c });
        i++;
      } else {
        throw new Error('bad token');
      }
    }
    return tokens;
  }

  /* expression := term (('+'|'-') term)*
     term       := factor (('*'|'/') factor)*
     factor     := '-'? ( number | '(' expression ')' )            */
  function parseExpression(tokens) {
    var pos = 0;

    function peek() { return tokens[pos]; }
    function eat(t) {
      if (peek() && peek().t === t) { pos++; return true; }
      return false;
    }

    function factor() {
      if (eat('-')) return -factor();
      if (eat('+')) return factor();
      if (eat('(')) {
        var v = expression();
        if (!eat(')')) throw new Error('unbalanced');
        return v;
      }
      var tok = peek();
      if (!tok || tok.t !== 'num') throw new Error('expected number');
      pos++;
      return tok.v;
    }

    function term() {
      var v = factor();
      for (;;) {
        if (eat('*')) v *= factor();
        else if (eat('/')) v /= factor();
        else return v;
      }
    }

    function expression() {
      var v = term();
      for (;;) {
        if (eat('+')) v += term();
        else if (eat('-')) v -= term();
        else return v;
      }
    }

    var result = expression();
    if (pos !== tokens.length) throw new Error('trailing input');
    return result;
  }

  return { reply: reply, MODEL: MODEL };
})();
