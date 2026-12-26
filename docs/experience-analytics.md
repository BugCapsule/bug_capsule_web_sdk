# Experience Analytics (web) · unreleased

Opt-in session analytics and masked session recording for `@bugcapsule/web`.
It ships as two separate entry points so the core SDK does not grow for apps
that do not use it:

| Entry | What | Size added to an app that already ships `@bugcapsule/web` (min+gzip) |
|---|---|---|
| `@bugcapsule/web/experience` | sessions, screen visits, taps and gestures, scroll, navigation, errors, long tasks, custom events, client outcomes, batching and offline queue | 27.6 KiB (budget 28,416 B; raised by D71 for the linear soft-hyphen pass, by D76 for the linear secret rules and local-data deletion, by D84 for the linear search over long letter and digit runs, by D91 for the unload-stash guard, and by D161 b for the EA-24p linear PAIR scan, with no wording cuts) |
| `@bugcapsule/web/experience-recording` | masked DOM recording; loaded with a dynamic `import()` only for sessions sampled for recording | 5.8 KiB (budget 6.2 KiB) |

Sizes are checked by `npm run test:size` (`scripts/check-bundle-size.mjs`),
measured 2026-12-24. The core `@bugcapsule/web` bundle is 64.5 KiB gzip
(budget 70.2 KiB); the hooks this feature needs in the core add about
0.2 KiB.

**Status.** Not released. It needs a BugCapsule backend that serves the
`experience` block in `/v1/sdk/config` and the `POST /v1/experience/batch` and
`POST /v1/experience/recording` endpoints (server flag
`EXPERIENCE_ANALYTICS_ENABLED`, plus `EXPERIENCE_RECORDING_ENABLED` for
recording, and the project setting). Against a backend without them the SDK
stays off (no `experience` block), or turns itself off for the page on a
`404`. `test/browser/experience-contract.spec.ts` checks every payload of a
broad session against the backend's own validators when a backend checkout is
present (`BUGCAPSULE_BACKEND_DIR`, default `../bug_capsule_backend`).

Visual recording is called *recording* everywhere. *Replay* in BugCapsule
means executable Capsule replay (`bugcapsule replay`), which is unrelated and
unchanged.

## What has to be true before anything is captured

All of these, checked again whenever they change:

1. `BugCapsule.init(…)` ran and BugCapsule collection is on
   (`setCollectionEnabled(false)` and `enabled: false` stop Experience
   Analytics too, and delete its queue). Switching collection on again after
   it was switched off in the same page takes effect on the next page load,
   for Experience Analytics as for capsule capture (the same rule as on
   Android and iOS); a page that started with collection off starts both at
   once when it is switched on.
2. The app called `experience.start()`.
3. The user granted the **analytics** purpose:
   `experience.setConsent({ analytics: true })`. It is off until granted and
   persisted in `localStorage` (`bugcapsule:<storageName>:ea.consent.*`).
4. The project config fetched in this page session (or a cached one still
   within its TTL) has `experience.enabled: true`. Until the config arrives,
   events wait in memory (at most 200) and nothing is sent; if it says off,
   they are discarded.
5. This session was selected by the analytics sample rate
   (`min(app cap, project rate)`).

Recording additionally needs the **recording** purpose (which requires
analytics), `recording: { enabled: true }` in `start()`, recording enabled in
the project, and the session to be selected by the recording sample rate or a
recording rule. Analytics, recording and Capsule capture are sampled
independently; analytics is the only denominator for reports.

## API

```ts
import { BugCapsule } from '@bugcapsule/web';
import { experience } from '@bugcapsule/web/experience';

await BugCapsule.init({ token: 'bcsdk.v1.…', release: 'shop@2.3.0' });

// From your consent banner (can also be called before init):
experience.setConsent({ analytics: true, recording: false });

await experience.start({
  recording: { enabled: true },           // still needs project + consent + sampling
  propertyAllowlist: ['plan', 'step'],    // optional: further narrows the project allowlist
  screenName: (path) => (path.startsWith('/p/') ? '/product/:slug' : null),
});

experience.identify('user-123');          // links this session from now on (hashed server-side)
experience.setScreenName('checkout/payment');
experience.track('checkout_started', { plan: 'pro', step: 1 });
experience.outcome('payment', 'success', { value: 42, currency: 'EUR' });
experience.reset();                       // logout: ends the session, new device id
experience.stop();                        // stops and deletes queued data
```

| Method | Notes |
|---|---|
| `start(options?)` | After `BugCapsule.init`. Returns `status()`. Does nothing during Capsule replay. |
| `stop()` | Stops capture, removes listeners, aborts uploads and deletes queued batches and chunks, the unload stash and the session. On a page where `start()` did not run, it deletes the queued records (IndexedDB), stash and session directly. Tabs of the site running Experience Analytics drop their unsent data too and keep capturing. Called while `start()` is still pending, that `start()` does not start; a `start()` called after `stop()` starts. The device id stays (as with consent withdrawal). |
| `setConsent({ analytics?, recording? }, { storageName? })` | Persisted at once, whether or not `start()` (or `BugCapsule.init`) ran. Withdrawing `analytics` stops everything in the same call, aborts in-flight requests and deletes the queue, the unload stash and the session; before `start()` it deletes the queued records (IndexedDB), stash and session directly. Tabs of the site running Experience Analytics drop their unsent data and stop (they read the same consent). The pseudonymous device id and the daily budget counters stay. Withdrawing `recording` stops the recorder and deletes queued chunks. |
| `consent()` | The persisted choice. |
| `identify(userId)` | 1-200 characters. Sent with batches of this session from the call on, and only when the project turned identity on (`identity.enabled`, default off); not stored on its own: it travels in the session block of each batch, so it stays on the device in queued batches (IndexedDB `bugcapsule-experience`) and in the unload stash (localStorage `bugcapsule:<storageName>:ea.stash`) until they are sent or deleted (`stop()`, `clearLocalData()`, withdrawing `analytics`). The session record keeps only a local salted hash, used to detect account switches. The server stores a keyed hash of the id (HMAC-SHA-256 with a per-project salt), not the id. A different id than the current one ends the session and starts a new one: users are never merged. Called while the remote config is still pending, it is kept at its position among the waiting events: earlier events are never linked, and `identity.identify` is emitted where it was called. Called before capture started (no consent yet), it is applied, with its `identity.identify` event, when capture starts. |
| `reset()` | Ends the session (`session.end` reason `reset`), rotates the anonymous device id, clears the identity. Events queued before stay attributed to the session they were recorded in. Called while the remote config is still pending, the events waiting for it are dropped (counted in `dropped`) so nothing of the previous identity reaches the next one. |
| `setScreenName(name)` | A pattern or a readable name (`checkout/payment`, `Sign in with Google`), never an id: ids are normalized away (`order/12345` → `order/:id`) and secrets replaced (`Card 4111 1111 1111 1111` → `:redacted`). Spaces and case are kept. Starts a new screen visit. |
| `track(name, props?)` | Name `^[A-Za-z0-9_.:\- ]{1,100}$`. Properties: ≤ 50 keys `^[A-Za-z_][A-Za-z0-9_.]{0,63}$`, values string (≤ 256; scrubbed on the device with the core redactor plus the backend's free-text rules: card numbers, credentials, emails, secret-named tokens such as `api_token_abc123`, named one-time codes such as `otp 123456`), finite number, boolean or null. Keys not on the allowlist (`value`, `currency`, `step` are always allowed) and sensitive-looking keys are dropped, with a `console.debug` message. Never throws. |
| `outcome(name, status, props?)` | `status`: `success`, `failure`, `abandoned`. Always untrusted (`trusted: false`); send trusted outcomes from your server (`POST /v1/experience/outcomes`). |
| `setLayoutVersion(v)` | Part of `layoutRev` (`<version>:<dir>:<orientation>:<width bucket>`); also read from `<html data-bugcapsule-layout>`. |
| `flush()` | Seals buffered events, closes the current recording chunk and uploads. |
| `status()` | `{ state, sessionId, recording, consent, stats }`; `state` is one of `off`, `consent_required`, `pending`, `active`, `sampled_out`, `disabled`, `collection_disabled`, `not_configured`, `unsupported`. |
| `pending()` | Queued batches/chunks and buffered events on this device. |

`BugCapsule.clearLocalData()` also deletes the Experience Analytics queue,
sequence counters, unload stash, session and anonymous id, on every page:
with no engine (before `experience.start()` or `init`) it deletes the queued
records and those localStorage/sessionStorage keys directly.

Other open tabs of the site: `clearLocalData()`, `stop()` and withdrawing
`analytics` in one tab reach every tab of the same site that runs Experience
Analytics (a localStorage `storage` event). Those tabs delete their own unsent
data (buffered events, sealed batches, the unload stash) and never write it
back. After `clearLocalData()` they also drop the user id, take a new device id
and start a new session; after `stop()` they drop unsent data only; after a
consent withdrawal they stop. Otherwise they keep running and send new events as
usual (the queue database is never deleted, so no tab loses its connection to
it). A tab whose localStorage is blocked is not reached; it drops that data at
its next load (the queue records are gone).

## What is captured automatically

| Event | When |
|---|---|
| `session.start` / `session.end` | New session; `session.end` on `reset`, account switch and inactivity rollover (`timeout`). A session can end without `session.end` (tab closed); the server closes it. |
| `screen.view` / `screen.leave` | Initial page, History API (`pushState`, `replaceState`), `popstate`, `hashchange`, `setScreenName`, back/forward cache restore. `screen.leave` carries active dwell (visible time, idle gaps over 30 s excluded). |
| `nav.change`, `nav.reload` | Kind `push`, `replace`, `pop`, `link`. Setting `location.hash` fires `popstate` first, so it is reported as `pop`. |
| `ui.tap` | Pointer down→up within 500 ms and 10 px (`props.gesture` `click` for a mouse, `tap` for touch/pen; `pointers: 1`); trusted keyboard clicks (`keyboard: true`). Mouse drags (text selection, sliders), cancelled pointers and multi-touch are not taps. |
| `ui.double_tap` | Second tap within 300 ms and 20 px, emitted in addition to the second `ui.tap`. |
| `ui.long_press` | Pointer held ≥ 500 ms without moving. |
| `ui.swipe` | Touch/pen moved ≥ 30 px within 1 s (direction, distance). |
| `ui.response` | For each tap, the first reaction and its real delay `afterMs` (`dom`, `dialog`, `focus`, `navigation`, `network`), or `none` with `afterMs` = the window, with `props.forSeq`. The window is the project's `friction.deadClick.slowMs` (or `friction.platforms.web.deadClick.slowMs`, which overrides it; android, ios and flutter overrides are for their tap rules and ignored) when the config carries it, else 3 s (the backend default), clamped to 1-30 s, so the server can tell slow responses from dead clicks. A DOM change counts only in the clicked element, its ancestors up to 3 levels, the subtree of its ancestor 2 levels up (never `body`), or elements named by `aria-controls`; a dialog opening anywhere answers the latest click. Nodes that were already changing within 2 s before the click (clocks, carousels, live counters) are ignored for that click. Requests the app starts within the window count as `network`, including polling (a known source of missed dead clicks). Rage and dead clicks are derived by the server. |
| `ui.scroll` | When scrolling settles (500 ms): viewport, scroll offsets and the visit's max depth. |
| `ui.input` | Off unless the project enables `autocapture.inputs`: focus, change, submit, never values or labels. |
| `error` | Uncaught errors, unhandled rejections and `BugCapsule.reportError`; `errorEventId` of the monitoring event and the Capsule id when one was scheduled. No message text. |
| `freeze` | Long tasks ≥ 1000 ms (Chromium only: other browsers have no long-task API). |
| `app.lifecycle` | Tab hidden / foreground. |

Every event has an `eventId` (stable across retries), `seq` (unique per
session, allocated in an IndexedDB transaction so tabs sharing a session never
reuse one), `t` (ms since session start) and `ts` (wall clock). UI events
carry `element` (`key`, `tag`, `role`, normalized `box`, `interactive`,
`repeatable`), `pos` (viewport-,
element- and document-normalized), `view` (size, DPR, orientation, scroll)
and `layoutRev`.

**Element key**: `data-bugcapsule-id` > `data-bugcapsule-action` >
`data-testid` > a non-dynamic `id` > tag + role + a hash of a short structural
path (`button:1a2b3c4d`, `a[link]:0f3e9b21`). That fallback uses only common
HTML/SVG tag names; a custom or other element is keyed as `div` with its role
(`div[button]:60fa8166`), and `element.tag` keeps the real tag. Never text. `element.label` (visible text ≤ 40 chars, scrubbed) is only
sent when both the project (`capture.elementText`) and the app
(`captureElementText: true`) turn it on, and never for inputs or sensitive
elements. Mark steppers/carousels `data-bugcapsule-repeatable` so repeated
clicks are not taken for rage clicks.

**Screen key** (the backend's canonical rules, D46; the shared vectors in
the backend's `test/fixtures/experience/privacy-vectors.json` run in this
SDK's tests): the route path with the query and plain fragments dropped. A
hash router (`location.hash` starting with `#/` or `#!/`) is keyed by its
fragment route (`/app#/orders/42` → `/orders/:id`). Every event that carries a
screen key also carries `routeMode` (`hash` or `path`). Segments are
percent-decoded and Unicode NFC. Whitespace runs become one space, never
`-`, and case is kept (`/ar/صفحة الدفع`, `Sign in with Google`). App screen
names keep `#` and `?` as text (`Order #A12 Summary`). Ids (numbers in any
script, UUIDs, hashes, dates, long opaque tokens) become `:id`.

Secrets become `:redacted`; they are checked first, the same way as on the
backend:
- card numbers anywhere in the segment or name, with any 1-3 character
  separators (spaces of every kind, tabs, dots, `+`, `/`, dashes), digits in
  any script (Arabic-Indic, full-width) and up to two percent-encodings,
  13-19 digits passing Luhn. An HTML or JS whitespace escape (`&nbsp;`,
  `&#32;`, `&#160;`, `&#x20;`, `&#xa0;`, `\u0020`, `\u00a0`, `\x20`) counts as
  one separator character;
- named one-time codes (`otp-482913`, `Code 482913`);
- password-like tokens: 8 or more characters with a letter, a digit and a
  symbol, so `hunter2-Pa55word!` but not `Step 2: Payment`;
- decorated spelled passwords (`Pa55word`; the plain word `password` is kept);
- what follows a secret name and a separator, by position rather than by
  spelling: a name such as password, token, secret, api key, pin, otp, code,
  session, card, csrf, refresh, access, sig, key or signature (also as the last
  `-`/`_`/`.` part, or in `[…]`), then 1-6 characters without letters or digits
  that include `:`, `=`, `：`, `＝`, `->` or `=>`, or an encoded `=`/`:`
  (`&#61;`, `&#x3d;`, `&equals;`, `\u003d`, `\x3d`, `&#58;`, `&#x3a;`,
  `&colon;`, `\u003a`) (`password:hunter2x`, `refresh_token := …`,
  `user[password]=…`, `"password": "…"`). Invisible format characters (RLM,
  LRM, zero-width space, word joiner, BOM) around the separator are ignored and
  are never the value. In screen and element keys the rest of the segment
  becomes `:redacted` (`testid:password::redacted`); a value that starts with
  `/` is the next segment (`/fz/password:/:redacted/next`). In property values
  and labels the next value becomes `[REDACTED]`; an unquoted value ends before
  the next secret pair, which is redacted on its own
  (`password=x/token="v"` → `password=[REDACTED]/token="[REDACTED]"`; the
  characters between the two pairs may be `/ = : > ; | + # ?`, a tab or an
  invisible format character), and a
  value that ends in a mark right before a quoted string takes that string too.
  Up to three punctuation characters, or a string prefix letter, between the
  separator and an opening quote stay and the quoted value goes
  (`password=("…")`, `{"password": ["…"]}`, `password=r"…"`, `token=@"…"`).
  Digits glued to a name do not hide it (`pin1234=5678`). Keys and values encoded up to
  three times are checked for these pairs. A bare name is kept, and semantic key
  prefixes such as `testid:` or `key:` are not secret names. Names the app
  passes in `redactKeys` are secret names too, in property values, labels,
  screen keys and element keys (`data-testid="favcolor:blue"` is sent as
  `testid:favcolor::redacted`);
- an auth scheme (`Bearer`, `Basic`, `Token`, `Digest`, `ApiKey`, in any
  casing) followed by a token-shaped value (`Bearer abc123def456`), and the value
  after an `Authorization` name in any code spelling (`Authorization: …`,
  `addHeader("Authorization", "…")`). A value that is, or ends in, a scheme word
  takes the token after it too (`password=x/Bearer …`, `Authorization: x mode=Bearer …`).
  A plain word after a scheme is kept (`Token balance`,
  `Basic Settings`);
- emails, international phone numbers, JWTs, API keys (`sk_live_…`, `ghp_…`,
  `AKIA…`) and secret-named tokens (`CANARY-SECRET-7f3a`).

Property values go through the same rules and are redacted before they are
cut. A card is found even when its digits are glued to digits of another
script. An element label is not sent at all when the rules would redact
anything in it, and is otherwise cut at 40 characters. Keys are at most 200 UTF-16 units and property
values 256; a cut never splits a `:redacted`, `[REDACTED]` or `:id` marker,
and a key or value the SDK sent normalizes to itself on the backend. An integer property that is a card number is
sent as `[REDACTED]`, a string property, label or URL-valued property over
1,024 UTF-16 units is sent as `[REDACTED]` before any rule runs, and a string
over 8192 characters is dropped. Keys are cut to 1,024 units before they are
normalized (and to 200 after). The cost of every rule is linear in the input
(permanent unit gates: at most 50 ms per value, the 7,600-slash route under
100 ms, at most 20 ms per value for long runs of soft hyphens or `_ . -`
around a separator, and at most 10 ms per value for runs of up to 1,024 characters that are both
whitespace and format characters, such as U+FEFF, and at most 20 ms of CPU per value for long whitespace, quote or
format-character runs after a code word (`otp`, `cvv`, …) or `Authorization`, and for long email-like runs, at 1,024
units and at 8,192 per recorded attribute; and at most 20 ms of CPU per value for long runs of letters or digits in
any script, with or without soft hyphens, after a separator, at 1,024 units and at 8,192 and 16,384 per recorded
attribute); recorded attribute values keep a 200,000-unit bound instead of the
1,024 cap, and soft-hyphen values stay linear up to it (at most 100 ms at 199,000 units); at 199,000 units a long
letter or digit run after `=` costs at most 40 ms (or 2x) more than the same text after a space. Custom
event and outcome names that carry a secret are not sent (the backend
rejects them). A route pattern reported by the React Router integration
replaces the key of the visit it started, and `screenName(path)` overrides
both.

**Context**: OS and version, browser and major version, device class,
locale, time zone, app version/build, text direction. No user-agent string,
IP, fingerprint or advertising id. Attribution: `utm_source`, `utm_medium`,
`utm_campaign`, `utm_content`, `utm_term` and the referrer host, only on the
session's first batch, only the keys the project allows.

## Sessions

One session per browser profile and origin while there is activity: tabs and
page loads within the inactivity timeout (project setting, default 30 min)
share it, so an external payment redirect that comes back in time continues
the same session. State is in `localStorage` (`…:ea.session`); without
IndexedDB the session is per tab instead.

Events of a closing page that could not be queued (queuing is asynchronous)
are kept in `localStorage` (≤ 32 KiB) and sent by the next page load of the
same origin.

## Recording (masked DOM)

An original serializer, no third-party recording library. On the device,
before anything is queued:

- All text becomes `*` runs of the same length (whitespace kept). There is
  no unmasked mode on the web yet.
- Input, textarea and select values are never read; typing is recorded as
  "input in field N" without content or length.
- Password, OTP (`autocomplete=one-time-code`), card and other credential
  fields, `data-bugcapsule-sensitive`, the SDK's `sensitiveSelector` and the
  project's mask selectors become boxes without content.
- Scripts, `noscript`, templates, comments, event-handler attributes and every
  URL attribute are dropped; links keep `href="#"`. Images, iframes (any
  origin), canvas, video, audio, embeds and SVG become sized placeholders and
  are counted as unsupported regions; open shadow roots are not traversed.
- CSS is kept for layout. Comments are dropped and escapes (`u\72l(`,
  `@\69mport`, `url\(`) decoded first; then every fetching function
  (`url`, `src`, `image-set`, `image`, `cross-fade`, `element`, terminated or
  not: browsers close an unterminated `url(` at the end of the sheet),
  `@import`, `@namespace`, `expression(…)`, `behavior`/`-moz-binding` and
  `content:` strings are removed. If anything resource-like is left
  (`ur/**/l(https://…)`, `u\0rl(…)`, a bare `scheme://` or `//host.tld`) the
  whole sheet is recorded as empty (fails closed, the backend's rule). A sheet
  that needed changes is recorded decoded (escaped selectors in it may then
  not match); one that did not keeps its escapes. Text added to a `<style>` element goes through the same
  sanitizer. Cross-origin stylesheets cannot be read and are left out.

Chunks follow the `web.dom` format (header with `schema`, `sessionId`,
contiguous `chunkIndex`, `tStart`/`tEnd` on the session clock,
`screenVisitId`, `sha256` = SHA-256 of `JSON.stringify(data)`), gzip,
≤ 1 MiB. `data` holds `snapshot` (the masked node tree
`{id, tag, attrs, text, children}`; placeholders and masked boxes carry
`width`/`height`), `mutations` (`add {parent, before, node}`, `remove {id}`,
`attr {id, name, value}`, `text {id, text}`, `scroll {id, x, y}` with id 0
for the page, `viewport {w, h}`), `viewport` (`w`, `h`, `dir`, `lang`) and
`unsupported` (count of placeholder regions). Focus and typing are not
recorded. Tag names the server refuses (long or unusual custom elements)
are recorded as `div`; trees are cut at depth 150 and 45 000 nodes
(`truncated`). A chunk closes
every 10 s, at ~256 KiB, on a new screen visit and on `flush()`; a full
snapshot starts every visit and at least every 60 s. Mutations are processed
in idle callbacks; a burst of more than 5000 changes in one chunk is replaced
by a new snapshot. A session's chunks are uploaded only after the server
accepted a batch of that session saying it is recording; a chunk that
arrives first (409 `session_unknown`) is retried. At a session rollover
(`reset()`, account switch, inactivity) the open chunk is closed and still
stored for the session that ended.

Limits: project `maxBytesPerSession` (default 10 MiB), `maxDurationMinutes`
(default 60), `maxSessionsPerDevicePerDay` (default 5) and
`budgets.maxUploadBytesPerDevicePerDay` (default 20 MiB, recording uploads
only, so analytics stay complete). `blockSelectors` are masked like
`maskSelectors`. Rules can record or skip sessions by screen, URL, release
and platform; rules on later events (custom event, outcome, error, freeze)
keep the last `bufferSeconds` (default 30 s) in memory and upload them only
if the rule fires. Rules with a condition the web SDK cannot evaluate (such
as `friction`) are ignored, never widened. A `session.recording: "stop"`
response, a `403` or `507` on a chunk ends recording for the session and
deletes unsent chunks; analytics continue (the next session decides again). The device reports its recording state with the
client values (`recording`, `partial`, `not_sampled`, `rule_skipped`,
`disabled`, `consent_denied`, `unsupported_platform`); `budget_exceeded` is
set by the server only, so a device budget is reported as `not_sampled`
before any chunk and `partial` after.

Not recorded: canvas/WebGL/video pixels, iframe content, shadow DOM content,
images, cross-origin CSS, pointer movement (taps come from analytics events).
Very large DOMs are cut at 45 000 nodes (`truncated`).

## Uploads, offline and kill switch

- Batches go to `POST /v1/experience/batch` (gzip over 1 KiB; plain JSON
  with `keepalive` when the tab is hidden), at most 500 events and ~1 MiB per
  batch, every `flushIntervalSeconds` (default 10), at 50 buffered events and
  when the tab is hidden.
- Queue in IndexedDB (`bugcapsule-experience`): 200 batches / 5 MiB / 3 days
  and 20 chunks / 10 MiB / 1 day by default (`queue` option and the
  project's `budgets.offlineQueueMb` for batches). A batch or chunk over its
  age limit is never sent; it is deleted when Experience Analytics next starts on
  the site (or at the next write), not on a page that does not start it. The
  same limit applies to the unload stash: an event in it older than the batch
  age limit (by its `ts`) is deleted, never sent. Oldest are evicted first
  and the number of lost events is sent as top-level `dropped` in the next
  batch (a count since the previous batch).
- Every batch states the session's consent (`session.consent`: analytics
  `granted`; recording `granted`, `denied` or `unknown`).
- Status table (pinned by tests, the same on every SDK):

  | Answer | Batch | Recording chunk |
  | --- | --- | --- |
  | 2xx | sent | sent |
  | network error, 401, 408, 429, 5xx | kept; retry with backoff 2 s → 5 min (×2, ±20 % jitter) or a longer `Retry-After` | same |
  | 403 | capture stops, queue deleted (kill switch) | recording ends for the session, chunks deleted |
  | 404 | off for this page, queue kept | recording ends (`unsupported_platform`), chunks deleted |
  | 409 `session_unknown` | — | kept; retry after `Retry-After` or 30 s |
  | 409 other (`seq_conflict`, `chunk_conflict`) | dropped | dropped |
  | 400, 413, 422 | that batch dropped (counted as rejected), later batches go | that chunk dropped |
  | 507 | dropped | recording ends for the session, chunks deleted |
 Nothing is sent while
  `navigator.onLine` is false; the `online` event retries. Only one tab
  uploads at a time: Web Locks, or on insecure origins a lease record in
  IndexedDB with a 10 s lifetime renewed every 4 s, so a closed tab blocks
  others for at most 10 s.
- `403` from the batch endpoint, project `experience.enabled: false`, a
  missing `experience` block, the global `enabled: false` or a refused
  credential stop Experience Analytics and delete its queue. `404` turns it
  off for the page and keeps the queue.
- `uploadOn: 'unmetered'` holds recording uploads on cellular/Save-Data
  connections where the browser exposes them (Chromium).

## Measured overhead

Chromium 153 on an Apple Silicon Mac, synthetic page, 2026-12-19
(`test/browser/experience-perf.spec.ts`, output in
`test-results/experience-perf.json`). Not a guarantee for other devices.

| Measure | Result |
|---|---|
| Main thread, 1000 synthetic taps (each: `ui.tap`, double-tap pairing, dead-click watcher), analytics on minus off | ≈ 17-20 ms (≈ 0.02 ms per tap) |
| `experience.track()` × 1000 | ≈ 3-4 ms |
| Persisted queue size (offline) | ≈ 440 bytes per event uncompressed; the 5 MiB bound holds ≈ 12 000 events, older ones are evicted and counted |
| Synthetic 3-second session (20 clicks, 3 navigations, 5 custom events) | 57 events in ≈ 4.7 KB of batches; recording ≈ 4.5 KB gzip in 4 chunks (15.5 KB raw) |

## Supported browsers

The Playwright suite (`test/browser/experience.spec.ts`) runs on Chromium,
Firefox and WebKit. Recording needs `MutationObserver` and
`CompressionStream` (Chrome 80+, Firefox 113+, Safari 16.4+); without them the
session reports `unsupported_platform` and analytics continue. Long tasks
(`freeze`) are Chromium only.

## Known limitations

- When several tabs share a session, `seq` follows the order batches were
  queued, not the exact time across tabs; `t` gives the time.
- With IndexedDB unavailable (some private modes), sessions are per tab and
  the queue does not survive a reload.
- Events of a closed tab reach the server only when the origin is opened
  again (within the 3-day queue TTL).
- Hash changes are reported with `nav.change` kind `pop`.
- The client cannot mark outcomes as trusted; reports must use server
  outcomes for conversion when that matters.
