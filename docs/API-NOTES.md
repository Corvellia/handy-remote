# Handy API notes (researched 2026-11-27)

## Which API version?
* **Handy 2 / Handy 2 Pro run Firmware 4 only** (Ohdoki help center: https://intercom.help/ohdoki/en/articles/12161275-updating-your-handy-2).
* **API v2** (`/api/handy/v2`, header `X-Connection-Key` only, *no* app key) supports **firmware 3 only** – spec: https://www.handyfeeling.com/api/handy/v2/spec ("compatible with devices running firmware version 3 only"). Its endpoints still respond (I confirmed `/connected` and `/servertime` answer with CORS), but a Handy 2 on FW4 is not reachable through it, and the old `@ohdoki/handy-sdk` is built on v2.
* **API v3** (`https://www.handyfeeling.com/api/handy-rest/v3`) requires **firmware ≥ 4** and **authentication on every device call**: "Unlike version 2 (v2), version 3 requires authentication for all device operations… you need to have a registered account to use the API."
  * Spec (OpenAPI): https://www.handyfeeling.com/api/handy-rest/v3/docs/spec.yaml  (Swagger UI: https://www.handyfeeling.com/api/handy-rest/v3/docs/)
  * Auth guide: https://links.handyfeeling.com/docs-api-handy-rest-v3-auth
  * Protocol guide (HDSP): https://links.handyfeeling.com/docs-api-handy-rest-v3-hdsp
  * Official examples: https://gitlab.com/sweettechas/platform/platform-api-examples

## Credentials (the one thing a developer must register for)
| Thing | What / where |
|---|---|
| **Connection Key** | Printed in Handyverse / the Handy onboarding app. Sent as `X-Connection-Key` (5–64 alphanumerics). This is the only thing Albert types on the iPad each time. |
| **Application ID** | Per-developer/app credential, sent as `X-Api-Key: <ApplicationID>`. Get it by requesting an invitation at https://user.handyfeeling.com → register → log in with the access token → "issue API tokens" → *Application ID*. **Needed once**; the app stores it in `localStorage`. |
| Application Key + client tokens | Optional, more secure: server-side you keep the *Application Key* and mint short-lived client tokens via `GET /auth/token/issue` (`X-Api-Key: <ApplicationKey>`), then call the device with `Authorization: Bearer <token>`. Needs a small backend, so not used in this single-file PWA. |

`X-Api-Key: <ApplicationID>` on device endpoints is how the spec describes the "ApplicationID" scheme ("an alternative to the ApplicationID" for tokens; the SSE section says "You can use an ApplicationID or an issued client token"). **I could not test with a real Application ID** (needs an invitation), so this is read from the docs, not verified on a live device. Without credentials the API answers `401 {"error":{"message":"Unauthenticated"}}` (verified), and the CORS headers are present even on 401 so the browser can read the error.

## Endpoints the app uses (all v3, base `https://www.handyfeeling.com/api/handy-rest/v3`)
| Purpose | Request | Notes |
|---|---|---|
| Connected check / polling | `GET /connected` → `{result:{connected:bool}}` | "fastest way to check device connectivity". Polled every 15 s (4 s while waiting for the device). |
| Device info | `GET /info` → `{result:{fw_version, hw_model_name,…}}` | Shown under the key field; warns if fw < 4. |
| Set mode | `PUT /mode2 {"mode":2}` | 2 = HDSP. (`/mode` PUT is deprecated.) Sent on connect, and again if it ever failed. |
| Current position | `GET /slider/state` → `{result:{position:0..1,…}}` | So the first move after connecting is speed-limited from the real position. |
| **Real-time position** | `PUT /hdsp/xpt {"xp":0..1,"t":ms,"stop_on_target":false,"immediate_rsp":true}` | HDSP "relative position + time": go to `xp` in `t` ms. |
| Emergency stop | `PUT /hdsp/xpt {"xp":<estimated current pos>,"t":80,"stop_on_target":true,…}` | Freezes the slider where it is (retries up to 4×). |

Headers on every call: `X-Api-Key`, `X-Connection-Key`, `Content-Type: application/json` (PUT only).

## Why HDSP `xpt` for the live slider?
HDSP (Handy Direct Streaming Protocol) is the documented *real-time* protocol: commands "are forwarded immediately to the device and executed as soon as they are received… not buffered on the server or the device." (https://links.handyfeeling.com/docs-api-handy-rest-v3-hdsp). `xpt` ("percent position + time") is the best fit for following a finger: each update says "be at X in T ms", so when updates arrive every ~125 ms with `T≈160 ms` and `stop_on_target:false`, the motion blends continuously. `xpvp` (position + velocity) works too but time is easier to keep smooth and to speed-limit. 
* **HAMP** (`/hamp/*`) is a built-in up/down stroker with speed + stroke range, with no per-position control → can't do "slide to position".
* **HSSP / HSP / STREAM** are *scripted/buffered* playback protocols (device follows a synced clock). Great for funscripts and – in future – for device-side loops (see "Next steps"), but not for live touch.
* `immediate_rsp:true` makes the server answer right away instead of waiting for the device to finish the move (the official example client does the same).

### xp scale caveat (documented inconsistency)
The OpenAPI file says `xp` is `0–100`, while the HDSP guide and the official demo (`hdsp-controller.js` sends `slider/100`) use **0–1** ("relative position value is the percentage of the total stroke length (0-1…)"). The app sends **0–1**. If a real device barely moves, switch *Settings → Advanced → Position scale* to 0–100 – that is the only thing to flip.

## CORS (browser calls)
Checked with real preflights against the production servers (both v2 and v3): the API **reflects the request `Origin`**, allows the headers `x-connection-key, content-type, x-api-key, authorization`, allows `GET`/`PUT` (per requested method), `access-control-allow-credentials: true`, `max-age 3600`. So browser calls from any host (GitHub Pages, Netlify, `localhost`) work with **no proxy**. Only `X-Request-Id` is exposed to JS – the `X-RateLimit-*` headers are **not readable from a browser**.

## Rate limits
The spec documents `X-RateLimit-Limit/Remaining/Reset` and a `429` response; its example value is "240 per minute window" (~4/s) but states no guaranteed number, and the headers can't be read from a browser. The app therefore:
* sends at most one HDSP command in flight, default **8 commands/s** (Settings: 3–15),
* on a `429` multiplies its interval by 1.6 (max ×8), and slowly recovers (×0.9 every 25 OK calls),
* shows a toast when this happens.
If the real limit turns out to be ~4/s, the app settles there on its own (motion gets a bit steppier but durations scale with the interval).

## Time sync
Not needed for HDSP (commands are "execute now"). `GET /servertime` (`{"server_time": ms}`) exists (verified, unauthenticated) and is only required for the synchronized protocols (HSSP/HSP) – relevant if device-side loop playback is added later.

## Other facts
* `handyfeeling.com` now redirects to **handyverse.com** for the web UI; the API host `www.handyfeeling.com/api/...` still serves the API.
* HDSP `timeout` query param is 5000–60000 ms (default 5000); irrelevant with `immediate_rsp`.
* Device-side errors come back as `{error:{code,name,message,connected}}` (1001 DeviceNotConnected, 1002 DeviceTimeout) – handled.
