# Voicesite

Voicesite saves public web pages for reading and listening. It keeps the original markup, article text, reader HTML, stylesheets and favicons. Images, fonts, media and other live resources still depend on their source sites.

**Snapshots are public.** Anyone with the original URL can look up its versions. Never submit a private link, password reset URL, personal document or sign-in token. Removing a recent item from a browser leaves its saved copy on the server.

## Run

Requires Node.js 24+ and pnpm.

```sh
pnpm install
pnpm dev
```

Open http://localhost:28767. For a network-accessible preview, run `HOST=0.0.0.0 pnpm start`. `PORT` overrides 28767; `ARCHIVE_DB` overrides `data/archive.sqlite3`. The existing legacy `data/library.sqlite3` and audio files are untouched. The previous Python service has been replaced by the Node service described below.

The three short home-page recordings work with the Node service alone. For on-demand narration, configure [local speech](#playback-and-saved-audio). The [Effect Studio](#effect-studio) also needs its processing environment. Browser capture requires Chrome or Chromium, Xvfb and xdotool.

## Use

- Enter a public URL or visit `http://localhost:28767/https://example.com/article?query=value`. A bare domain such as `/example.com/article` also works. Automatic capture reopens the latest saved copy. **Without scripts** makes a new capture with source scripts disabled. **Wait for page** requires an administrator.
- The viewer opens the saved layout. Use **Reader** for an article with adjustable text size. Select the page title to enter a different address. Press Escape to cancel editing.
- **Page options** lets you open the live site, save a fresh copy, browse versions, copy a version link or keep a shared page locally. An unchanged resave updates the latest timestamp. A changed page gets a new version. Reader extraction uses [Mozilla Readability](https://github.com/mozilla/readability) with a sanitized fallback.
- A version link retains the original query string and adds `#snapshot=<id>`. Legacy `/archive/<id>` links open the same snapshot and update the address bar.
- Saved pages with scripts can remember preferences such as dismissed popups. Open **Page options → Clear site cookies** to forget them for that site. This option appears when the site has saved cookies.
- **Your archive** holds up to 100 recent entries in this browser. Search by title or URL, sort, pin, remove, or undo a removal. Saving a page adds it to the list. Viewing a shared version adds it only if you choose **Add to your archive**. If local storage is unavailable, the list lasts until the page is reloaded.
- Try the three sample recordings or open their transcripts before saving anything. **Effect Studio** accepts your own short script.

## Read aloud

Footnote numbers, return links and section links stay inside the saved article in both layouts. In Original, publications such as Substack can display their own footnotes on hover when their scripts are available. Reader and script-free saves keep the links.

The player skips footnotes by default. Open **Reading settings** (the sliders button) and turn on **Read footnotes** to hear each note once at its first reference. The voice says “Footnote:” before the note, then continues with the article. The setting is remembered in this browser and applies to **Save full audio** too.

Press Play, select a word in the text, or drag the timeline to a new position. Seeking while paused stays paused. If you scroll away, select **Follow narration** to refresh the highlight, return to the spoken word and resume automatic scrolling. This also works while paused. Switching layouts keeps the current audio and maps the highlight to the corresponding words. Links remain navigable. Visible images are announced using their alt text when available.

Bella, Michael, Nicole and Eric are local Kokoro English voices. On mixed-script pages, the bundled phonemizer approximates some non-Latin pronunciations. Language and pronunciation can be wrong. Each view supports up to 100,000 words. The browser remembers the voice, speed, appearance and reader text size. Pages in **Your archive** also keep their last listening position locally. Reopening one restores the view and word without autoplay. Choose **Start over** to return to the beginning.

The speed controls adjust playback by 0.1×. Select the speed number for 0.25×–3× presets. The clock combines measured clip durations with an estimate of 180 words per minute for missing clips. The ≈ symbol indicates an estimate. Playback speed changes how fast the clock advances. On supported browsers, device media controls pause, resume and seek across the entire narration. Position updates continue while the tab plays audio in the background. Reduced-motion preferences are respected.

### Local image reading (disabled)

Automatic OCR and captioning are disabled in production. The retained image worker supports the following behavior when tested separately. RapidOCR checks each image locally with English recognition, including images with alt text. High-confidence embedded text is introduced as “Text in image” and read aloud, even for short labels or sparse text in photos. Existing nonblank alt text takes priority for the description; otherwise photos get “Image” followed by a BLIP caption of at most 25 words. Text-heavy images are read directly from OCR. Image highlighting and click-to-read work for both. Explicitly hidden/presentation images are skipped. Images smaller than 32 pixels on either side are skipped only if OCR finds no confident text. Empty alt text is eligible for analysis unless the image is explicitly marked decorative.

Install once using Python 3.11+:

```sh
python3.11 -m venv .venv-images
.venv-images/bin/pip install torch==2.6.0 torchvision==0.21.0 --index-url https://download.pytorch.org/whl/cpu
.venv-images/bin/pip install -r server/image-requirements.txt
.venv-images/bin/python server/setup-image-models.py
```

The setup downloads [BLIP base](https://huggingface.co/Salesforce/blip-image-captioning-base) weights and [RapidOCR](https://github.com/RapidAI/RapidOCR) resources. Inference runs on this server’s CPU, independently of Kokoro, and sends no images to an AI service. Images are fetched from their source with the same public-address/redirect protections as capture, or decoded from inline raster data. SVG and other unsupported formats fall back to “Image description unavailable.” Image input is limited to 6 MB and 20 million pixels; individual inference times out after 90 seconds.

`IMAGE_PYTHON` overrides `.venv-images/bin/python`; `IMAGE_CAPTION_MODEL` overrides `models/blip-image-captioning-base`. Successful results persist per snapshot/image URL in `data/image-reading` (`IMAGE_READING_DIR` overrides it), shared between views and voices. Back up this directory with saved speech. Changing model settings requires clearing this cache to regenerate descriptions. Source image bytes are not retained. Live images that change at the same URL keep their cached reading for that snapshot.

Text and existing alt text are available for playback immediately. OCR classification uses text density and confidence to choose between text alone and a caption with text; complex columns, small lettering, and non-English text can be misread. OCR text is capped at 19,500 characters with an audible omission notice. Captions are generated descriptions and may be inaccurate.

### Playback and saved audio

Text is grouped at sentence and block boundaries, targeting at most 450 characters per chunk. Long sentences split at word boundaries. Newly prepared pages target 100 characters in the opening part so playback can begin sooner. Clicking a word seeks to its Kokoro timestamp within its existing chunk.

The player shows **Generating…** while it waits for audio. You can still press the button to pause. Once playback begins the button reads **Pause**, even if the rest of the page is still saving.

The worker finishes the chunk already running, then prioritizes the selected passage over background saves and audio queued ahead. Playback also requests the next two chunks when space permits. A new click releases the previous request’s priority once no other reader is waiting for that clip. A full queue can give a background slot to playback, and full-page saves retry displaced work.

**Save full audio** prepares the entire narration in the selected voice for replay on Voicesite. It shows the number of parts saved, then **Audio saved**. You can play or pause while it works. This server job continues after you pause or close the browser; interrupted jobs resume when the server starts. A failed job can be retried without losing completed clips. Each voice has its own audio. Playback speed is applied in the browser and does not regenerate anything.

Saved rendition manifests and audio/timing clips live in `data/speech` (`SPEECH_DIR` overrides this directory). Include this directory in backups. There is no expiration or automatic eviction of these files. Manifests identify the saved snapshot, view, voice, and rendered word sequence; identical text/voice clips are shared across manifests. Original and reader views can contain different text, so they have distinct manifests. Original scripts that change the visible text may create a different rendition; existing clips remain reusable. Restarting the service or clearing browser data does not delete saved speech.

`POST /api/snapshots/:id/speech-renditions` registers `{voice, view, words}` with an optional zero-based `playbackWord` to prioritize playback and returns a stable rendition ID and saved-chunk status. `POST /api/speech-renditions/:id/prioritize` accepts `{index}` and prioritizes three playback chunks, `POST /api/speech-renditions/:id/generate` starts/resumes full generation, `GET /api/speech-renditions/:id` reports progress, and `POST /api/speech-renditions/:id/chunks/:index` returns saved audio and timestamps or generates a missing chunk. Send `{"playback":true}` to prioritize this chunk and the next two. Concurrent requests for the same clip share inference.

Configure `KOKORO_PYTHON` with a Python environment containing Kokoro, torch, numpy, soundfile, espeakng-loader and phonemizer; set `KOKORO_MODELS` to the local model directory containing `config.json`, `kokoro-v1_0.pth`, and the four voice `.pt` files under `voices/`. The server loads `.env` at startup. `POST /api/speech` accepts `{ "text": "…", "voice": "af_bella" }` (600-character maximum) and returns WAV audio as base64 plus Kokoro word timestamps. Timings are mapped to source words; unmatched tokens are left unhighlighted rather than assigned invented timing.

Original-view reading uses an injected message bridge inside the opaque-origin sandbox. The parent never accesses the frame DOM. The bridge indexes visible text on load or view selection and repairs ranges when the saved page replaces the spoken text. **Follow narration** also rebuilds the visible word ranges and synchronizes them with the audio clock. Highlighting uses the browser CSS Custom Highlight API. The curated voices are English voices.

### Working on narration

- `web/player.js` connects the controls, word highlighting and view switching. The visible words can differ from the words being spoken. Switching views remaps the highlight and keeps the same audio playing.
- `web/playback.js` manages browser audio from a Play or seek gesture through the last clip. Pausing keeps the session alive, including while the next clip loads. A seek creates a new session.
- `web/rendition.js` registers a page, text sequence and voice, fetches clips, and tracks full saves. Changing voice or page retires the old requests. The server continues any requested full save.
- `web/reading.js` contains word mapping and timing helpers. Keep `readingSurface` self-contained because `server/replay.js` also embeds it in archived pages.
- `web/footnotes.js` pairs references with note bodies and maps spoken words to the page. `server/reader.js` preserves those destinations through Reader extraction. Older Reader copies with local links are rebuilt from their saved HTML on demand.
- `server/renditions.js` owns saved clips and generation priority. `server/speech.js` runs the speech worker.

`server/assets.js` fingerprints supported assets under `web/` recursively. Use relative imports inside modules and stylesheets. Home and Studio HTML get the current revision at startup. The archive shell defers the sample gallery and reader images. The shell disables caching, while versioned assets support immutable caching and media byte ranges.

### Snapshot and capture APIs

- `POST /api/capture` accepts `{"url":"https://example.com","fresh":false,"mode":"auto"}`. Explicit `html` and `browser` modes always request a capture. Empty and loading-only pages are rejected. An interactive request without a session returns 401 with `requiresAdmin`. A waiting administrator session returns 409 with a verification ID.
- `GET /api/snapshots/:id` returns article HTML, plain text and page blocks mapped to `data-read-id` attributes. The viewer uses `?view=reader` to omit duplicate text and blocks. `GET /snapshots/:id/original` serves the original inside an opaque-origin sandbox.
- `GET /api/snapshots?url=...` returns the latest 100 summaries for an exact URL. Set `limit` between 1 and 100 and pass the final ID as `before` to continue. The viewer loads 50 versions at a time. `GET /api/admin/snapshots` and unfiltered `GET /api/snapshots` require admin authentication and return at most 100 recent pages.
- `GET /healthz` reports HTTP process availability. Use a separate synthesis check for speech readiness.

## Server capture security

Captures first use a dedicated server HTTP client, not a personal browser profile. It sends only its own User-Agent and Accept headers, explicitly omits credentials, and has no cookie jar. Incoming browser cookies and authorization headers are not forwarded to archived sites. A 403, or a Cloudflare-challenged 429/503, triggers an isolated Chrome fallback; ordinary 429 rate limits are not retried. Source JavaScript executes in the fallback browser; jsdom resource loading and script execution remain disabled.

Stock Chromium is launched directly (rather than through Playwright's automation launcher), with its sandbox enabled on a private Xvfb display. Playwright attaches over container-local CDP for navigation, screenshots, and DOM capture; no debugging port is published. Admin input is delivered through X11 with xdotool. All browser HTTP/HTTPS connections use a loopback proxy that validates every DNS answer and connects directly to a validated public IP, including CONNECT tunnels and subresources. Chrome's implicit localhost proxy bypass, QUIC, non-proxied WebRTC UDP, and direct DNS resolution are disabled; service workers are bypassed for the capture page; downloads, popups, and media are blocked. Fonts are allowed. The proxy limits connections and network bytes. This is application-level protection, not a container/network-namespace security boundary.

Anonymous captures receive temporary profiles that are removed when their desktop closes. Anonymous requests cannot reuse a pending administrator result or a signed-in verification browser. One live browser fallback runs at once. Browser work can return 429 if that slot is busy.

Administrators use service-owned profiles per requested origin under `data/browser-state/profiles`. An idle desktop shows a blank page and is retained for up to two minutes. Changing origins closes it. Profile state persists on disk. **Do not sign in to personal accounts.** Administrator sessions share these profiles, and captured pages remain public. Use `BROWSER_CAPTURE=0` to disable fallback, `BROWSER_EXECUTABLE` to choose Chromium, or `BROWSER_STATE_DIR` to change profile storage.

An administrator can use **Wait for page** to review the browser before saving. Automatic capture can also request review after eight seconds of verification or fifteen seconds of incomplete rendering. Anonymous visitors receive an explanation when review is necessary. Screenshots and input require a signed-in administrator under `/api/admin/verifications`. Press **Capture this page** when the content is ready. A recognized challenge must be cleared first. Cancel closes the page, and sessions expire after five minutes. Completed results expire after two minutes.

Every HTML/CSS fetch and redirect validates the destination and all DNS answers, rejects private/reserved addresses and URL credentials, and pins the connection to validated addresses. Redirect chains are limited to six requests and a 45-second overall fetch budget, with individual request timeouts. Declared and decoded response sizes are bounded, and connections are destroyed on completion or failure. Database writes use bound parameters rather than interpolating page content into SQL.

Ordinary automatic HTML captures retain source JavaScript and live resources, including interactions such as dismissing subscription popups. Without scripts captures and browser-rendered captures disable source scripts; a nonce-authorized Voicesite bridge still supports reading, links, and appearance controls. Browser rendering waits for meaningful main content to remain stable for two seconds (five seconds for Reddit), with Reddit requiring a loaded post. Flattened shadow components retain their original inline styles and complete resolved styles in a priority layer. Identical resolved styles are shared without allowing source stylesheet selectors to override them. Browser snapshots retain the capture browser’s light/dark preference for source media queries; turning Voicesite dark mode off removes its overlay without forcing a light palette. The saved composed DOM includes open shadow roots and slotted content and does not rerun source hydration scripts. This preserves what loaded rather than returning to a loading screen; it does not load an entire infinite comment feed. The existing opaque-origin sandbox separates the source page from Voicesite; reader HTML is sanitized. These server protections do not make an untrusted source site safe to visit. Source URLs and query strings are saved verbatim, so URL-embedded tokens become part of the shared snapshot.

### Cookies in saved pages

In Original, scripts can use a local version of `document.cookie`. The viewer selects the exact origin of the final captured URL (scheme, hostname and port). A redirect, a page’s `<base>` tag or a parent-domain cookie cannot grant access to another site’s data. The frame keeps its opaque sandbox and requests credentialless loading where supported. A one-time connection gives the frame only the cookies that match the saved page’s path before its first script runs.

Session cookies last for the tab. Cookies with an expiration can persist for up to 30 days in the browser profile. People using the same profile share those persistent preferences. Each site can keep up to 32 cookies. Each storage area holds up to 64 sites, with an in-memory fallback when storage is full or unavailable. Clearing removes this site’s persistent preferences and this tab’s session cookies.

The viewer never imports login cookies, forwards these values as HTTP cookies or embeds them in snapshots or shared links. Scripts running on that saved site can read and transmit their own values, including through live resources. Choose **Without scripts** to prevent source scripts from running.

## Capacity, data and operations

This is a single-host service with shared public snapshots, an operator password, SQLite, a local speech worker and local audio files. It has no tenant accounts, private libraries or distributed scheduling. Application-level limits bound concurrent work within one process.

- Capture admits two distinct jobs and eight waiting jobs. A queued job can wait 20 seconds. Concurrent saves of the same URL, mode and access level share work. Losing the last listener cancels unfinished capture work. DOM extraction runs in reusable worker threads. Anonymous HTML and rendered DOM input are limited to 16 MB. Administrator captures retain the previous unrestricted main document size.
- Up to 80 stylesheets can be fetched, with a 2 MB per-file limit, an approximate 25 MB download budget, a 36 MB embedding budget and four import levels. Missing styles retain a live URL. The browser proxy permits up to 240 connections and approximately 40 MB per capture. Source availability, scripts and embedding policies affect fidelity. Dynamic comments, sign-in screens and protected pages can remain incomplete.
- The local speech worker accepts 12 waiting inferences. Identical requests share work. The recent speech cache holds at most 20 entries and 32 MiB of serialized results. Inference has a 120-second deadline. Full narration allows up to 12 active jobs, rotates between pages and records pending IDs in `SPEECH_DIR/queue.json`. The first upgrade builds that index from existing manifests. Back up the entire speech directory. Files have no automatic expiry.
- The per-address capture budget starts at 12 requests and refills at 20 per minute. Cached automatic opens bypass it. Speech starts at 60 and refills at 120 per minute. Studio and image processing share a budget of 8, refilling at 12 per minute. A 429 response includes `Retry-After`. Behind a reverse proxy, set `TRUSTED_PROXIES` to the actual trusted addresses or CIDRs as understood by Express. With no setting, clients behind a tunnel can share its address and limits. Only trust a proxy that controls the forwarded address chain.
- SQLite uses WAL and a summary table populated lazily for older snapshots. Stop the service or use the SQLite backup API for a consistent backup. Retain snapshots, speech and any operator profiles according to your data policy. URL query strings are redacted from capture diagnostics but stored in the archive. Paths remain visible in logs.

### Readiness for a larger rollout

Before serving separate businesses, define authentication, ownership, retention, deletion and support policies. Separate browser workers from application data and use shared admission controls, a durable queue, storage suitable for multiple instances, and independent speech capacity. Keep operator controls isolated. Exercise backups, restores, failure recovery and sustained peak traffic on representative infrastructure. Monitor database and audio growth, queue depth, worker failures, request latency and disk space. The local checks below do not establish production capacity.

## Verification

Run from the project root. The browser, load and capture checks create disposable data and bind only to loopback.

```sh
pnpm test
pnpm test:browser
pnpm test:model
pnpm test:load
pnpm test:captures
pnpm build:extension
python3 -m unittest discover -s deploy -p 'test_*.py'
```

- `test:browser` uses Playwright and axe-core. It checks desktop and touch layouts, keyboard controls, sharing, real media decoding, downloads, storage failures and navigation. It uses a generated tone in place of inference. Set `TEST_BROWSER` for a custom Chromium executable or install additional engines with `pnpm exec playwright-core install firefox webkit` and run `TEST_ENGINE=firefox pnpm test:browser` or `TEST_ENGINE=webkit pnpm test:browser`. Linux hosts may also need browser system libraries.
- `test:model` requires the configured local Kokoro and effects environments. It verifies all four voices, WAV duration, mixed-script word positions, processed timing and replay from disk after restarting the audio manager.
- `test:load` launches a separate local production process. It mixes home, script, cached capture, version list, reader and original-page requests across 96 seeded articles. Override `LOAD_CLIENTS` and `LOAD_REQUESTS` to change concurrency and run length. No public pages are requested.
- `test:captures` sends 32 simultaneous saves of eight synthetic HTML pages through real DOM workers and storage, checks deduplication and measures health requests. Neither load test measures public network latency or simultaneous speech inference.

## Deployment

Public URL: https://voicesite.remoth.net

### Container deployment

The live site runs as a restricted rootless Podman container under `hosting`,
managed by its user-systemd Quadlet. Migration completed on 2026-10-17; the old
`tmn` service is disabled and its original data is retained for recovery.
`deploy/Containerfile` and `deploy/deploy.py` define the deployment.

Redeploy from this checkout as `tmn`:

```sh
python3 deploy/deploy.py
# Also verify browser and inference workers after related changes:
python3 deploy/deploy.py --full-check
```

Every deployment copies tracked and unignored source files, including uncommitted
changes. Generated dependencies, Git internals, data/models, and `.env` files are
excluded from the image. The **entire local `.env`** is copied to the private
hosting runtime file and mounted read-only at `/run/secrets/voicesite.env`.
Node loads it before application imports, preserving dotenv quoting and multiline
values. Image-defined internal paths, production mode, and port take precedence
so host paths in `.env` do not break container startup. Failed cutovers restore
the prior runtime configuration and image.

Per the owner's preference, there are **no explicit per-app CPU, RAM, swap,
process-count, log-size, temporary-storage, or persistent-storage budgets**.
The numerical libraries choose their normal CPU thread counts unless configured
explicitly with `KOKORO_THREADS` or `IMAGE_THREADS`. GPU access remains disabled.
Normal OS/hardware constraints still apply. Request validation, network checks,
and operation timeouts remain part of the application's input handling.

Active data lives in `/home/hosting/projects/voicesite/data`, an ordinary directory
sharing the host filesystem's free space. The former 16 GiB volume at
`/srv/hosting/projects/voicesite/data` is retained as a rollback copy and is no
longer mounted into the live container. The original developer data is also kept.

Security isolation remains: rootless Podman under `hosting`, a non-root container
user, a read-only image, zero effective capabilities, no-new-privileges, syscall
filtering, private temporary filesystems, and root-owned private-network egress
rules. Only application data is writable; models and the runtime `.env` are
read-only. Core dumps remain disabled to avoid dumping secrets. Chrome retains
its own sandbox through a narrowly extended default seccomp profile.

Manage the service with `hosting systemctl --user status voicesite` and
`hosting podman logs --tail 80 voicesite`. Its Quadlet is at
`/home/hosting/.config/containers/systemd/voicesite.container`; the previous one
is retained as `.previous`. The deploy health check uses an explicit User-Agent
because Cloudflare rejects Python urllib's default User-Agent for this site.

The shared hosting account is already bootstrapped. Future projects can use normal
private directories under `/home/hosting/projects/<project>` without new disk
quotas or root-only storage provisioning. The deployment skill describes setup
and the existing tunnel, which remains unchanged for routine updates.

### Original service (before migration / rollback)

The user systemd unit `voicesite.service` runs Node in production mode on `127.0.0.1:28767`, starts automatically, and restarts on failure. Its definition is in `deploy/voicesite.service`. The existing remotely managed Cloudflare tunnel `tgl` routes this hostname to `http://localhost:28767`; the proxied DNS record targets that tunnel. Other tunnel routes are preserved.

```sh
systemctl --user status voicesite
systemctl --user restart voicesite
journalctl --user -u voicesite -f
```

Capture diagnostics are JSON lines in the service journal. `capture.started`, `capture.completed`, and `capture.failed` share a `captureId` with related `fetch.http_error` / `fetch.failed` events. HTTP errors include the URL, redirect statuses, elapsed time, selected response headers, and recognizable block-page markers from at most 16 KiB of the response (with a 1.5-second diagnostic read timeout). Query strings are redacted; cookies, authorization headers, and raw response bodies are not logged. URL paths remain visible. Failed captures from before this logging was installed cannot be recovered from the journal. Follow capture diagnostics with:

```sh
journalctl --user -u voicesite -f -o cat | rg '"event":"(capture|fetch)\.'
```

To reinstall the service on this machine:

```sh
cp deploy/voicesite.service ~/.config/systemd/user/voicesite.service
systemctl --user daemon-reload
systemctl --user enable --now voicesite
```

The global recent list is available at `/admin/recently-archived`, linked from the home page footer. Set `ADMIN_PASSWORD` in the environment or the untracked `.env` file, then restart the service. The server loads `.env` on startup; environment variables take precedence. If no password is configured, admin access stays locked. Sign-in creates an HttpOnly, SameSite=Strict session cookie (Secure over HTTPS), expiring after eight hours. Sign-out and service restarts revoke sessions. Failed sign-ins are limited to ten per connection IP per 15 minutes (behind the tunnel this limit may be shared). Passwords are never stored in browser storage. Snapshot links and exact-URL version lookups remain public; the password protects the global listing. Existing saved data is preserved.

Frontend CSS and JavaScript are served from content-hashed `/assets/<hash>/...` URLs with immutable caching; HTML uses `Cache-Control: no-store`. This prevents Cloudflare or browser caches from pairing a new page with an older app bundle.

Resave comparison checks the complete captured document (including original HTML, saved CSS, reader output, and metadata), ignoring capture timestamps, download bookkeeping, CSP nonce attributes, and Cloudflare’s known per-request challenge script (Ray ID/timestamp). That script remains in replay HTML; only the comparison excludes it. All other original scripts, CSS, markup, and article content still participate in comparison. It compares against the latest snapshot for the same source URL, not older history. Live-linked asset bytes are not downloaded or compared; changing remote image/script bytes at the same URL is not detectable unless the captured document also changes.

## Effect Studio

Open `/effect-studio` from the main navigation or footer to compare original Kokoro speech with adjustable processing. Paste up to 600 spoken characters, select text and use the Italics / Caps / Link buttons, or write `*emphasis*`, `ALL CAPS`, and `[link text]`. Nested marks combine. Caps detection excludes single letters and numbers; acronyms are treated as caps in this experimental studio. This is a small notation editor, not a full Markdown parser.

Each format has an enable toggle, pitch lift (−4 to +4 semitones), volume (−6 to +6 dB), word length (100–140%), and echo (0–60%). Gentle, Expressive, and Obvious presets make comparison easy. Render again after editing; the underlying speech cache reuses unchanged text/voice. Text, voice, and settings persist in this browser. Both WAV versions and the settings JSON can be downloaded. Studio settings do not change archive playback.

Install the processing environment before starting the server:

```sh
python3 -m venv .venv-effects
.venv-effects/bin/pip install -r server/effects-requirements.txt
```

`EFFECTS_PYTHON` can override `.venv-effects/bin/python`. `POST /api/effect-studio/render` accepts `{voice, words, settings}` and returns `{original, processed}`, each containing WAV base64, duration, and word timestamps. It uses the same curated Kokoro voices as the reader. Processing is bounded to two concurrent requests and a 30-second processing timeout.

Praat/Parselmouth analyzes the whole clip and uses overlap-add resynthesis with a smooth pitch arch over each marked word's existing pitch contour. Duration changes ramp over 25 ms at each edge. The exact piecewise-linear duration curve is integrated to remap every word boundary, including unmodified words that follow lengthened words. Output length is matched to that mapping; each player and click-to-seek uses its own timestamps. Pitch-tracking errors can still create artifacts, and word-level timing does not identify stressed syllables. Gain and short source-gated echoes follow resynthesis, with soft limiting above −1 dBFS. This is a listening workbench for tuning effects, not a claim of natural prosody.

`pnpm test` includes parser, API validation, cross-origin rejection, and actual processing/timing tests when `.venv-effects` is installed.

Favicons are saved as image bytes with new snapshots and displayed with the Voicesite open-book badge at bottom right. The home page uses a PNG favicon, an SVG logo and a `/favicon.ico` fallback. Older snapshots recover and cache an icon on first view; that recovered icon may differ from the historical one. Resaving captures the current icon. Failed icon captures use the Voicesite icon.

## Chrome extension: read the current page

Build with `pnpm build:extension`. In Chrome, open `chrome://extensions`, enable
Developer mode, choose **Load unpacked**, and select this checkout's
`dist/extension` directory. Pin Voicesite and click its icon on any normal web
page. Clicking again closes the player. No URL pasting or archive redirect is
needed for reading.

The floating player reads the current article/main content (or the body when no
article is identified), with Kokoro voices, speed, pause/resume, word highlighting,
click-to-read, and follow-reading controls. Ordinary links keep working. The
extension remembers its own **Reading settings** → **Read footnotes** choice. Use
**Refresh text** after dynamic content changes; detected text/DOM changes stop
playback so old word ranges are not read against a new page. Closing the player
removes listeners and highlighting and stops audio. Navigating away stops reading.
Chrome internal pages, the Chrome Web Store, PDF viewers, nested frames, and text
inside other shadow roots are not supported.

**Save page** sends the public URL to the existing archive API and displays an
**Open saved page** link without navigating the active tab. Saving uses a server
capture, so it does not preserve logged-in-only or unsent browser content. It does
not upload the tab's HTML, cookies, or form values. Reading sends text chunks only
when playback is requested; it does not require saving a snapshot. Image alt text
is read when available; extension playback does not run OCR/captioning or create
persistent speech renditions. Those features remain available in the archive.

Right-click the extension icon → **Options** to choose the hosted server (default)
or the local development server on port 28767. The server must run this version
for the extension origin to be accepted. The manifest contains a stable public
key so unpacked installations have the same ID; the server allows that exact
origin for speech/capture only. A store release with a different ID can be added
through `VOICESITE_EXTENSION_IDS` (comma-separated 32-character Chrome IDs).
Ordinary cross-origin website requests remain blocked. No wildcard website
permissions or remote executable code are used. Network requests run in the
extension worker with host permissions, following Chrome's
[extension networking guidance](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests).

After editing extension source or shared `web/reading.js`, rebuild and reload the
extension in `chrome://extensions`, then reload any page with an existing player.
