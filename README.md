# E.D.I.T.H.

A voice-in / voice-out assistant that is nothing but HTML, CSS and JavaScript,
skinned as the amber heads-up display from *Spider-Man: Far From Home*. No
build step, no bundler, no server. Drop it on GitHub Pages and open it on a
phone.

Built and tuned for **iOS 16 Safari**, which is the fussiest target for the Web
Speech API. It also runs fine in desktop Chrome/Edge/Safari and Android Chrome.

```
index.html
css/styles.css
js/speech.js        Web Speech wrappers + all the iOS workarounds
js/location.js      geolocation, with the privacy edges made explicit
js/assistant.js     reply generation (offline core + Claude uplink)
js/app.js           UI, state machine, settings
sw.js               service worker — offline shell
icons/              app icons
manifest.webmanifest
.nojekyll           only matters if you ever use GitHub Pages
```

> E.D.I.T.H. and Spider-Man are Marvel/Disney property. This is a personal fan
> skin — fine for your own phone, not something to publish commercially or put
> a brand on.

---

## Publishing it

**The one hard requirement is HTTPS.** The microphone and the service worker
are both gated on a secure context, so `file://` and plain `http://192.168.x.x`
will not work no matter what else you do. Every option below gives you HTTPS
for free.

There is no build step, so "deploying" means uploading a folder. Git is not
required, and neither is GitHub.

### Option 1 — Netlify Drop (no git, browser only)

The whole thing is drag-and-drop, which means it works from a Chromebook with
nothing installed.

1. Get the files onto the machine you're uploading from. This project lives
   inside OneDrive, so on the Chromebook open **onedrive.com → Desktop** and
   download either the `voice-assistant` folder or the prepared
   `edith-webapp.zip` sitting next to it.
2. Go to **app.netlify.com/drop**.
3. Drag the folder (or the zip) onto the drop area.
4. You get a live `https://something-random.netlify.app` URL in a few seconds.

Netlify may ask you to sign in — the free tier is fine, and signing in is worth
it anyway: it's what lets you re-deploy over the same URL later and rename the
subdomain to something you'd actually type. Without an account you can end up
with a live site you can't update.

If you use the zip rather than the folder, note that `index.html` has to sit at
the **root** of the zip, not inside a nested directory. `edith-webapp.zip` is
already built that way.

### Option 2 — Cloudflare Pages (direct upload)

Free account, no git, persistent URL. **dash.cloudflare.com → Workers & Pages →
Create → Pages → Upload assets.** Drag the folder, done. You get
`https://<project>.pages.dev`. Slightly more setup than Netlify Drop, but the
project is properly yours from the start and re-uploading is one click.

### Option 3 — Neocities

Free account with a browser-based file manager and HTTPS on
`https://<name>.neocities.org`. Slower to upload (file by file, or one zip it
unpacks for you), but it's a very different corner of the internet from the
other two, so it's the one most likely to survive an aggressive network filter.

### If all three are blocked

Filters usually block the *hosting dashboards*, not the resulting sites. So
upload from a device that isn't on the restricted network — this Windows
machine, or a phone on cellular — and then just open the URL on the Chromebook.
The published site is an ordinary HTTPS page and will almost certainly load fine.

### Getting it onto the phone

Open the URL in **Safari** (not Chrome — on iOS only Safari can install to the
home screen), then **Share → Add to Home Screen**. You get a standalone app
with no browser chrome, its own icon, and the offline shell described below.

Two things to know about the iOS home-screen app:

- It has a **separate storage bucket and a separate microphone permission**
  from Safari. You'll be asked for mic access again on first use, and your
  settings start fresh.
- It's still the same code. Nothing about the install changes how it behaves.

### Local development

```bash
python3 -m http.server 8080
```

Then `http://localhost:8080` — localhost counts as a secure context, so both
the mic and the service worker work there.

To test a local build on your actual phone, use a tunnel that terminates TLS
for you: `cloudflared tunnel --url http://localhost:8080` or `ngrok http 8080`.

---

## Offline, and how updates reach the phone

`sw.js` precaches the whole shell on first load. Because the local core needs
no network at all, the installed app keeps answering with the phone in airplane
mode — only the Claude uplink needs connectivity, and it already fails with a
clear message rather than hanging.

The trade-off is the one every service worker has: **a cached app will happily
keep running the old build.** Two mechanisms handle that, and you need to touch
both when you change a file:

| Where | What to do |
|---|---|
| `sw.js` | Bump `var VERSION = '4'`. This names the cache *and* builds the precache list, so the worker stores the exact versioned URLs the page requests. |
| `index.html` | Bump the matching `?v=4` on the `css/` and `js/` tags. |

Keep those two numbers identical. They are deliberately coupled: because the
worker precaches `js/app.js?v=4` rather than `js/app.js`, a bump is a genuine
cache miss that falls through to the network. An earlier revision matched with
`ignoreSearch`, which meant a stale worker cheerfully served old assets to a
freshly-bumped page and the two mechanisms cancelled each other out.

Navigations are network-first, so once you've bumped those and re-uploaded, the
phone picks up the new build the next time it's launched with a connection.
Skip the bump and it may not, which is the single most confusing thing about
shipping a PWA.

To wipe the slate during development: Safari → Settings → Advanced → Website
Data, or in desktop DevTools use Application → Service Workers → Unregister.

---

## The theme

Dark only, deliberately — a light mode fights the HUD conceit, so the palette
is fixed rather than following `prefers-color-scheme`.

| Token | Value | Used for |
|---|---|---|
| `--bg` | `#0a0806` | warm near-black, with a faint amber vignette |
| `--gold` | `#ffb32b` | rules, labels, mic reticle, E.D.I.T.H.'s left edge |
| `--gold-soft` | `#ffe08a` | operator echo, input text |
| `--text` | `#f4e6cb` | E.D.I.T.H.'s reply prose |
| `--text-dim` | `#b39a6c` | entry labels, hints, status |
| `--danger` | `#ff5a4d` | listening state, security advisory |
| `--ok` | `#6ee7a8` | responding state |

Decisions worth knowing about:

- **Monospace for chrome, sans for prose.** Every label, status readout, hint
  and your own echoed input is monospace with wide letter-spacing. E.D.I.T.H.'s
  actual replies use the system sans, because a paragraph of monospace on a
  phone is a slog. Cohesive where it counts, readable where it matters.
- **Log entries, not chat bubbles.** No rounded corners anywhere. Each entry is
  a flat block with a 2px accent edge — gold on the left for E.D.I.T.H., dim
  gold on the right for you — under a small `OPERATOR` / `E.D.I.T.H.` label.
  The label is drawn by CSS from a `data-label` attribute, so nothing is ever
  injected as HTML.
- **The HUD frame is inert.** Corner brackets, scanlines and the drifting sweep
  live in a fixed overlay with `pointer-events: none`, so they sit above the
  interface without ever swallowing a tap.
- **State reads out in four places at once** — the status word in the header
  (`STANDBY` / `LISTENING` / `PROCESSING` / `RESPONDING`), the diamond next to
  it, the mic ring colour, and the hint line. Listening turns the reticle red
  and spins it; responding turns it green.
- **Contrast was checked, not assumed.** Reply text is 16:1 against the
  background, and the dimmest thing on screen — the 10px labels — is 7.4:1,
  comfortably past what WCAG asks of text that small.
- `prefers-reduced-motion` kills the sweep, the pulse, the reticle spin and the
  scan bar.

The persona carries into the copy, not just the colours: settings is
*Configuration*, clearing the log is *Purge log*, the API key field opens with
a *SECURITY ADVISORY*, and both the offline core and the Claude system prompt
are written in the same clipped, faintly dry register. Ask it "who are you" and
it will tell you what the acronym stands for.

---

## Where the answers come from

Configuration → **Response source**:

- **Local core** (default). Rule-based and completely offline: time, date,
  arithmetic, coin flips, dice, a couple of jokes. No key, no network. This
  exists so the app is useful the second it loads and so you can test the whole
  voice loop without spending anything.
- **Claude uplink**. Paste an Anthropic API key and requests go from the phone
  straight to `api.anthropic.com`.

### Read this before using the Claude option

You asked for a pure front-end app, so this is built the only way that can
work: the key is kept in `localStorage` and sent from the browser. The
consequences are real and worth stating plainly.

- **The key is exposed.** Anyone with the unlocked phone, any browser extension
  running in the page, or anyone who can inspect the network traffic can read
  it. It is not hidden by minification or by being in `localStorage`.
- **Never commit a key to the repo**, and never hand this page to someone else
  with your key already in it. The key belongs to whoever is holding the phone.
- Use a **dedicated key with a spend limit** set in the Anthropic Console, and
  rotate it if the device is lost or shared.

That's fine for a personal build on your own phone. It is not fine for anything
public. The fix, when you want one, is about twenty lines of server: a
Cloudflare Worker / Vercel function / small Node service that holds the key,
exposes one `POST /chat` route, and forwards to the API. Then
`js/assistant.js` calls your route instead of Anthropic directly, and the
`dangerouslyAllowBrowser` flag disappears. Everything else in this app stays
exactly as it is.

### API details

`js/assistant.js` uses the official `@anthropic-ai/sdk`, imported as an ES
module from a CDN so there's no npm install:

```js
const { default: Anthropic } = await import('https://esm.sh/@anthropic-ai/sdk');
const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
```

The import is dynamic, so the SDK is only fetched the first time you actually
send a message to Claude — the offline brain never pulls it. Pin the version if
you want reproducibility: `https://esm.sh/@anthropic-ai/sdk@0.70.0`.

Model is `claude-opus-5`. Two request choices worth knowing about:

- `output_config: { effort: 'low' }` — latency matters a lot when someone is
  waiting to *hear* an answer. Raise it to `high` if you'd rather have depth.
- `betas: ['server-side-fallback-2026-07-01']` with `fallbacks: 'default'` —
  Opus 5's safety classifiers can decline a request outright. This opts into
  Anthropic re-serving such a request on its recommended fallback model within
  the same call, instead of you getting an empty reply. Delete both lines if
  you'd rather see the refusal; if the beta isn't available to your key, the
  code automatically retries without it.

The system prompt does two jobs: it establishes the persona (calm, precise,
faintly dry, addresses you as "the operator", never opens with "Great
question"), and it tells the model to write for the ear — short plain
sentences, no markdown, no bullet lists — because everything it returns gets
handed to a speech synthesiser. It also carries an explicit instruction to stay
in character *without inventing facts to maintain it*, so the voice never costs
you accuracy.

---

## The iOS 16 quirks, and what was done about them

This is the actual reason the code looks the way it does. All of it lives in
`js/speech.js` unless noted.

### Speech recognition

| Quirk | Handling |
|---|---|
| Only `webkitSpeechRecognition` exists — no unprefixed constructor | Feature-detect both, use whichever is present |
| `start()` must run inside a user gesture | `onMicTap` in `app.js` calls it synchronously; nothing is awaited first |
| `continuous = true` is not honoured — recognition is one utterance and ends | Every listen is treated as single-shot; hands-free mode is a *restart* loop, not continuous mode |
| Reusing one `SpeechRecognition` object across sessions goes stale | A fresh instance is constructed on every `start()` |
| `onend` sometimes never fires (especially after `abort()`) | A 15-second watchdog force-resets the listening state |
| `InvalidStateError` if `start()` lands while the mic is still releasing | `start()` is wrapped in try/catch and reports "microphone is busy" |
| Requires a secure context | Checked up front, with an explicit message instead of a silent no-op |
| Uses Apple's dictation service — needs network, and needs Dictation enabled | `service-not-allowed` and `network` map to specific instructions rather than "unknown error" |
| Interim results are unreliable on iOS | The live transcript strip is treated as a nicety; the final result is what drives the app |

### Speech synthesis

| Quirk | Handling |
|---|---|
| Audio is locked until the first `speak()` inside a user gesture | `Speech.tts.unlock()` speaks a zero-volume placeholder on the first mic tap or first send |
| `getVoices()` is empty on first call | `onVoicesReady()` waits on `voiceschanged` *and* polls, because Safari sometimes populates without firing the event |
| Long utterances get truncated or stall the queue | Text is split on sentence boundaries into ≤180-character chunks, spoken one at a time |
| `onend` occasionally never fires, wedging the queue | Every chunk gets a duration-estimated timeout that advances the queue anyway |
| Synthesis stalls when the tab is backgrounded | `resume()` is nudged every 4s while speaking; backgrounding the page cancels cleanly |
| The mic hears the reply if both run at once | The state machine is strictly `listening → thinking → speaking → idle`; the two never overlap |

### Layout and touch

| Quirk | Handling |
|---|---|
| `100vh` is wrong and jumps as the URL bar hides | `height: -webkit-fill-available` with a `100dvh` override |
| Notch and home indicator overlap fixed bars | `viewport-fit=cover` plus `env(safe-area-inset-*)` padding on both bars |
| Safari zooms the page when focusing an input under 16px | The composer input is exactly 16px |
| Grey flash on tap, long-press callouts on the big mic button | `-webkit-tap-highlight-color: transparent`, `-webkit-touch-callout: none` |
| Rubber-band scrolling drags the whole page | `overscroll-behavior: contain` on the chat, `none` on the body |
| CSS nesting, `@container` and `@layer` are not in Safari 16.0 | None are used; `-webkit-` prefixes on `backdrop-filter`, `transform`, `animation`, `appearance` |

### Fallbacks when recognition is missing entirely

The text composer is always present and always works — it isn't a degraded
mode, it's the primary alternative. If `SpeechRecognition` is absent the mic
button disables itself and a notice points out that **the microphone key on the
iOS keyboard dictates directly into the text box**, which gets you the same
speech-to-text result through a different route. If `speechSynthesis` is
missing, replies still appear as text and the "speak replies" toggle disables
itself.

---

## Continuous listening

Off by default, and honest about why. iOS wants a gesture to open the mic, so
restarting it automatically after a reply is best-effort. The app tries, and if
Safari refuses twice in a row it disengages the mode and tells you, rather than
leaving you tapping a reticle that silently does nothing. On desktop browsers
it works reliably.

---

## Position

Off by default. Switch on **Position access** in Configuration and the app can
answer where you are, your coordinates, altitude, speed and heading. Timezone
works without it — that comes from the browser, not the GPS.

With the Claude uplink on, a one-line position summary is appended to the
system prompt, so location-dependent questions land properly instead of getting
a generic answer. The prompt tells the model to use it only when the question
actually depends on it and not to recite it back unprompted.

### Where your position actually goes

Worth being precise about, because "give it GPS" quietly means "send my
location somewhere" in most apps:

| Situation | What leaves the device |
|---|---|
| Local core, no place-name question | **Nothing.** The fix is used and stored locally. |
| You ask "where am I" | Coordinates go to BigDataCloud's public geocoder to get a place name. |
| Claude uplink on | The position summary is in every request to Anthropic. |

Three things reduce the blast radius:

- **Approximate is the default.** Coordinates are rounded to 2 decimal places
  (~1.1 km) *inside the callback that receives them* — before storage, before
  geocoding, before any request. The precise value is discarded, not hidden, so
  there is no full-precision copy sitting in localStorage. Reported accuracy is
  widened to match rather than claiming a precision the stored value no longer
  has.
- **Nothing happens until you opt in**, and turning the switch off deletes the
  stored fix. There's also a **Forget** button.
- **A denied permission turns the switch back off** instead of leaving it on
  and silently broken.

Precise mode exists and is one tap away — it's the right choice if you're
actually using this for navigation. It's just not the default.

### iOS specifics

Needs HTTPS, same as the microphone. Beyond the per-site prompt, iOS also
requires **Settings → Privacy & Security → Location Services → Safari
Websites**, and a home-screen PWA gets its own separate permission again. Every
call carries a 12-second timeout because `getCurrentPosition` will otherwise
hang indefinitely on a bad fix indoors. If a lookup fails and there's a stored
fix, the app answers from that and says it's not fresh, rather than erroring.

---

## Picking a voice that isn't awful

Platforms expose every voice they have in one flat list with no quality signal,
and the "default" is frequently one of the worst — on Apple devices that list
includes genuine novelty voices (Zarvox, Bad News, Trinoids) that are miserable
to be read to by. So the app does not trust the platform default.

`rankVoice()` in `js/speech.js` scores every voice and the app picks the winner:

| Signal | Effect |
|---|---|
| Name contains `premium`, `enhanced`, `natural` or `neural` | **+120** — the platforms label their good voices, so use it |
| Name starts with `Google` | +70 |
| On a list of known-good names (Samantha, Ava, Zoe, Alex, Aria…) | +55 |
| Exact locale match (`en-US` vs `en-US`) | +30, or +12 for same language, different region |
| Platform default | +8 |
| Name contains `compact` | **−60** — these are the low-quality on-device fallbacks |
| Known novelty voice | **−500** — never auto-selected, ever |

Novelty matching is whole-word, so "Fred" is banished but "Frederica" scores
normally.

The picker groups the results into **Recommended / Standard / Novelty — you
have been warned**, and the first entry is **Auto — best available**, which
resolves through the ranking at speak time. Selecting a voice, or releasing the
rate or pitch slider, plays a one-line sample immediately, and there's a
**Test** button to re-hear it.

**The single biggest win on iOS is free and not installed by default.**
Settings → Accessibility → Spoken Content → Voices → English, then download a
**Premium** or **Enhanced** voice (Ava, Zoe and Evan are the good ones). Reload
the page and they appear at the top of Recommended and get auto-selected. The
difference between a Premium voice and the stock one is not subtle.

If the voice still grates after all that, the Web Speech API is the ceiling —
it can only use voices the OS has. Genuinely better output means a network TTS
service (ElevenLabs, OpenAI, Google Cloud TTS), which trades the app's
offline-capable, key-free simplicity for an audio round-trip and a second
credential. Worth it if you'll listen to this daily; overkill otherwise.

---

## Customising

- **Offline replies** — `askLocal()` in `js/assistant.js`. Add a pattern, return
  a string. Keep the voice consistent with `SYSTEM_PROMPT` or the two sources
  will feel like different characters.
- **Personality / reply length** — `SYSTEM_PROMPT` at the top of
  `js/assistant.js`.
- **Colours** — the `:root` block at the top of `css/styles.css`. Swapping
  `--gold` and `--gold-soft` for another hue re-skins the whole thing; nothing
  downstream hard-codes a colour.
- **Entry labels** — the `LABELS` map in `js/app.js` (`OPERATOR`, `E.D.I.T.H.`).
- **HUD intensity** — `.hud__scan` opacity and the `.hud__sweep` animation in
  `css/styles.css`. Delete the `.hud` element from `index.html` for a flat look.
- **Voice ranking** — the `PREFERRED` and `NOVELTY` lists plus `rankVoice()` in
  `js/speech.js`. Add a name you like to `PREFERRED` and it floats to the top.
- **Sample line** — `PREVIEW_LINE` in `js/app.js`, spoken when you audition a
  voice.
- **Offline cache** — the `PRECACHE` list in `sw.js`. Add any file you want
  available with no connection, and bump `VERSION`.
- **Position answers** — `answerLocation()` in `js/assistant.js`. Returns `null`
  for non-location questions, a string, or a `Promise<string>` when it needs a
  fix.
- **Rounding** — `_shape()` in `js/location.js`. Two decimal places is ~1.1 km;
  three is ~110 m if you want a middle setting.
- **Geocoder** — `_reverseGeocode()` in `js/location.js`. Swap `GEOCODE_URL` for
  a different provider; it must be keyless and CORS-enabled to work from a
  static page.
- **Chunk size for speech** — `MAX_CHUNK` in `js/speech.js`. 180 is a
  conservative value that iOS handles reliably; larger works on desktop.

---

## Licence

MIT. Do what you like with it.
