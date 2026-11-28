# Handy Remote – iPad touch remote + loop recorder for The Handy 2

**Live URL (HTTPS):** https://corvellia.github.io/handy-remote/

Open that link in Safari (iPad or phone), then Share → Add to Home Screen. Enter the connection key and Application ID in the app — they stay in that browser only and are not stored in this repo.

### Which key to paste
On [user.handyfeeling.com](https://user.handyfeeling.com), after you log in, open **API tokens** and copy the **Application ID**.
Do **not** use a Channel API key, an Application Key, or the login access token — those make the API return `401 Unauthenticated`. The connection key (e.g. `vTYZfyCn`) goes in its own field.

If the Home Screen app doesn’t pick up an update: delete it from the Home Screen, reopen the URL in Safari, and Add to Home Screen again. Or, in Safari, open the site, pull to refresh, then close and reopen the Home Screen app.

Single-page PWA (plain HTML/CSS/JS, **no build step**). Open it in iPad Safari, *Share → Add to Home Screen*, and it runs full-screen like an app.

* Big vertical pad: slide up/down → the sleeve follows (HDSP `xpt` over the Handy cloud API v3).
* Connect = type your **Handy connection key** (saved on the iPad). Auto-reconnects on launch.
* Record a slide pattern → save / name / rename / delete → loop it, speed 0.25×–3×.
* Stroke range (low/high), max-speed limit, invert, red **STOP** button (also: leaving the app/locking the iPad stops everything).
* Type the key `demo` to try everything with no device.

## ⚠️ One-time requirement: Application ID
The Handy 2 only speaks **API v3**, and v3 requires a developer **Application ID** in addition to your connection key (v2, which needed only the key, is firmware-3-only). 
1. Request an invitation at <https://user.handyfeeling.com> (free), sign up, log in.
2. Issue an API token → copy the **Application ID**.
3. In the app: **Settings → Application ID**, paste, done (stored only in that browser).
Details + doc links: [`docs/API-NOTES.md`](docs/API-NOTES.md). *(Untested with a real ID/device – see "Known unknowns".)*

## Files
```
index.html  style.css  config.js  manifest.webmanifest  sw.js
js/api.js    – Handy API v3 client (+ DemoApi simulator)
js/loops.js  – loop storage, simplification, playback maths
js/app.js    – UI, rate-limited sender, recorder, playback engine
icons/       – home-screen icons
docs/API-NOTES.md – API research, endpoints, CORS, rate limits
tools/       – mock Handy server + headless browser test (not needed to run the app)
```

## Run locally
`python3 -m http.server 8080` in this folder → <http://localhost:8080>. (Service worker/offline needs https or localhost; everything else works over plain http. On the iPad use a hosted https URL – see below.)

## Getting it onto the iPad (nothing has been published)
All options are free; it's just static files. Because the app stores no secrets in the files (leave `config.js` `appId` empty), a public URL is OK – an unguessable URL is plenty, but anyone who knew it could only load an empty app.
1. **Netlify Drop** – easiest: drag this folder (or the unzipped zip) onto <https://app.netlify.com/drop>; you get an `https://random-name.netlify.app` URL. (Anonymous drops are temporary – sign in with a free account to keep the site.) Rename the site to something unguessable.
2. **Cloudflare Pages** (direct upload) – free, permanent, no git needed.
3. **GitHub Pages** – push the folder to a repo, Settings → Pages. Needs a **public** repo on a free account (so the code is public, which is fine – no secrets inside).
4. **Home network only** – `python3 -m http.server` on a Mac/PC and open `http://<its-ip>:8080` on the iPad. Works, but no service worker/offline, and the server must be on.

Then on the iPad: open URL in **Safari** → Share → **Add to Home Screen**. Notes:
* The Home-Screen app and Safari have **separate storage**: enter key / Application ID / re-import loops once in the Home-Screen app. (Settings → Loops backup → Export/Import.)
* After updating the hosted files, close and reopen the Home-Screen app (network-first service worker picks them up).

## How it behaves
* **Live**: finger position → target; at most one HDSP request in flight, ≤ the update rate (default 8/s, Settings), `t ≈ 1.3 × interval` so motion is continuous. The max-speed setting lengthens `t` for big jumps (first touch far from the sleeve eases in instead of snapping).
* **Loops**: recorded as (time, position) points in *pad space*, simplified, then played back by sending one `xpt` per step; direction reversals are always sent as explicit targets so peaks aren't clipped. Loop timing is not tied to the wall clock, so slow API responses stretch time slightly rather than skipping moves. Changing stroke range or invert re-scales saved loops.
* **Rate limit**: auto back-off on HTTP 429.
* **Safety**: STOP = cancel loop + `xpt` to estimated current position with `stop_on_target:true` (retried). App hidden / screen locked / page closed → same. Touching the pad during a loop takes manual control.


## Latency
Live sliding always goes through Ohdoki’s cloud API in real time (HDSP). There is no public regional API host and no command websocket; iOS Safari also cannot use Web Bluetooth. The app reduces lag by pipelining commands, predicting finger motion, keeping the HTTPS connection warm, and never waiting for the device to finish a stroke (`immediate_rsp`).

Saved loops are uploaded to the Handy (HSP) and play on the device itself, so loop playback is not limited by network lag. If HSP setup fails, the app falls back to live commands. Turn **Low latency** off if motion feels jumpy.

### Move buffer (live slider)
Quick back-and-forth strokes are **not** skipped. Every turning point (peak/valley) of your finger is queued in a buffer and played in order at the speed you drew it.
- **Move buffer** (Settings, 2–12, default 6): how many turning points may wait.
- If more than that are waiting, the *oldest* ones are played a little faster (up to **Max catch-up speed**, default 1.4×, always capped by Max speed).
- Only if that is still not enough (more than N + half of N waiting) the oldest ones are dropped, and their time is merged so the rhythm of the newest moves stays as drawn.
- The status line shows `buf 3/6`, `×1.25` while catching up and `drop n` after drops.

## Known unknowns (could not be tested on the box)
* Real device + real Application ID were not available. The request shapes follow the OpenAPI spec and the official example client; endpoints/CORS/401 behaviour were verified against the live server, the rest against a mock server.
* `xp` scale 0–1 vs 0–100 (docs disagree) → switch in Settings → Advanced.
* Real rate limit unknown (adaptive back-off).
* iPad Safari specifics (gesture handling, wake lock, Add-to-Home-Screen) are coded to standards but were only tested in headless Chromium, not WebKit/iOS.
* Which physical direction is "down" for your mounting – use *Invert* if it feels backwards.

## Next steps / ideas
* **Device-side loop playback** with HSP (`/hsp/setup`, `/hsp/add`, `/hsp/play`, `/hsp/loop`, `/hsp/playbackrate`) or HRPP (`/hrpp/patterns`) so loops keep perfect timing even on poor Wi-Fi and aren't limited by the request rate.
* **Native iPad app (Swift/SwiftUI)**: same REST calls via `URLSession` (HTTP/2, easy), a `DragGesture` pad, loops in SwiftData/JSON, keep-awake via `UIApplication.isIdleTimerDisabled`, Keychain for the key. Needs an Apple Developer account (US$99/yr) for TestFlight/App Store; for personal use only, a free Apple ID lets you sideload to your own iPad from Xcode (re-sign every 7 days). Note App Store review for adult-oriented apps is strict (17+ rating, content rules, often rejected) – TestFlight (internal testers, up to 100) or ad-hoc/sideload is the practical route. Rough effort: 2–4 days for parity with this PWA.
