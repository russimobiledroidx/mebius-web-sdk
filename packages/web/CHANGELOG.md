# @mebius-io/web

## 0.11.3

### Patch Changes

- Short-lived CDN links no longer end playback. When the gateway redirects a scale route to a CDN link signed in its path (Bunny: `/bcdn_token=…&token_path=…&expires=…/`), the player asks the gateway again with the current play token 60-90 s before `expires` (less for a link shorter than 2 minutes, never more often than every 15 s, once a minute if the device clock makes the link look expired already), reads the new link from where the redirect ends, and moves every later playlist and segment request in that directory onto it, with no reload and no stall. A 403 on such a link gets one immediate refresh-and-retry of that request before the error reaches the normal recovery path; requests refused together share one refresh, and a refresh that has not answered in 10 s counts as failed. Only a redirect from the gateway itself is tracked, so the play token never goes anywhere else; a directory nothing has requested since its last refresh (a rendition switched away from) is not refreshed. On browsers without Media Source (iPhone before iOS 17.1), which cannot have their requests rewritten and keep re-requesting the redirected link until it answers 403, the player looks once at where the gateway sends the address (one extra request per open on a CDN route, up to two more if that look fails) and, for a path-signed link only, points the element at the gateway again shortly before each link expires: a short rebuffer at the live edge instead of a freeze. A paused viewer is left alone. Every other link (origin, CDNetworks, query-string tokens) plays exactly as in 0.11.2.
- New `createLinkRefresher({ gateway, token })` for an app that runs its own media engine (a peer-assisted player): `wrapLoader(Base)` gives that engine's loader the same handling as the SDK player (current play token on every request, short-lived path-signed CDN links renewed through the gateway before they expire, one refresh-and-retry on a 403), `rewrite(url)` moves a request the loader does not make (peer-engine HTTP, hash files) onto the newest link, and `stop()` ends it.

## 0.11.2

### Patch Changes

- No origin fallback for a CDN-only delivery list. When the gateway's `deliveries` has no `local` entry (a CDN-only tenant, e.g. `[wide]` served by Bunny), the player no longer appends the origin playlist: the origin refuses that tenant's token, so the fallback only cost a failed request and taught the route memory to prefer it for 10 minutes. With no origin to fall to, an unanswered CDN route keeps its full 8 s first-frame budget (no 2 s cut, nothing remembered as unreachable), and if `play()`'s first walk fails the player retries the CDN itself with the recovery backoff (1, 2, 4, 8, 16 s) under `buffering`, rejecting `play()` once only after that budget is spent; `stop()` cuts the wait short and `play()` resolves. A list that has `local`, and a player created without `deliveries`, behave exactly as in 0.11.1.

## 0.11.1

### Patch Changes

- Faster first picture when the CDN edge cannot be reached. A CDN route (fast/wide) whose request has had no answer at all after 2 s is abandoned straight away and the player goes to the origin route, skipping the other CDN route behind the same edge; a route that answered keeps its full 8 s budget. The first-frame budget now also covers a route's start(), which on a route that never delivers never settled. Unreachable CDN routes are remembered per tab (sessionStorage, 10 minutes, per gateway host) so a room switch or recovery starts on the route that worked; after that the CDN is tried first again. The origin route gets a 15 s first-frame budget.

## 0.11.0

### Minor Changes

- 0125ef7: Screen share. `Mebius.createScreenViewer()` watches a screen session (`watch({ sessionId, token, iceServers? }, video)`, retrying while the device has not started sending) and, in a `control` session, sends mouse, wheel and keyboard as fractions of the picture in per-frame batches, renewing the view token through `enableControl({ refreshToken })`. `Mebius.createScreenShare()` shares the browser's screen as an enrolled device: `enrollIfNeeded(code)`, `start()` from a click, `stop()`, with `viewing` / `ended` / `stopped` events. `BroadcasterOptions.source` publishes an app-supplied `MediaStream` instead of capturing the camera. React: `useScreenViewer()`.

## 0.10.2

### Patch Changes

- `stop()` now also stops a route that is still opening, and tears routes down before the final telemetry flush. A viewer who left during the first seconds no longer leaves a route downloading into an element the app has already cleared, and an app that reuses the element for its next player (room switch) is no longer reset by the old player's late teardown. FLV and HLS routes stopped while their library is still loading attach nothing. A `stop()` while `play()` waits for the element's previous player now opens nothing, `play()` settles as soon as `stop()` lands (it resolves without playing; listen for `playing`), a `play()` right after a `stop()` during recovery is no longer silently refused, and a real-time (WebRTC) route stopped mid-handshake deletes the server session it created.

## 0.10.1

### Patch Changes

- Smoother playback on the `"balanced"` / `fast` route. The player now keeps the
  buffer between ~0.5s and ~3.5s (target 1.8s) instead of under 1s, catches up
  gently (1.05x) only when more than ~3.5s behind, jumps only past ~8s, slows down
  (0.95x) only when the buffer is nearly empty, and changes speed at most once
  every 3s. Ordinary CDN jitter no longer causes repeated stalls or audible speed
  hunting, at the cost of up to a second of extra delay.

## 0.10.0

### Minor Changes

- a6832e8: Quality selection on laddered streams. When a delivery carries `renditions`
  (1080p/720p/540p/480p), `player.qualities` lists them, `player.setQuality("auto" | id)`
  switches, `player.setMaxQuality(height)` caps `"auto"`,
  `player.setAllowedQualities(ids | null)` restricts the ladder a viewer may get,
  and a new `quality-changed` event (`{ id, auto }`) reports what is on screen. A
  pick overrides the cap, a picked rendition the stream lacks falls back to auto,
  and all of it survives a route reopen. Deliveries
  without `renditions` play exactly as before. A broadcaster created with
  `maxBitrateKbps` above the 2500 default (e.g. `6000` for laddered tenants) also
  asks the camera for 1920x1080@30 as an `ideal` constraint; without it capture is
  unchanged.

## 0.9.1

### Patch Changes

- 2f7ae53: Keep FLV viewers closer to live, and say which route is playing.

  - **FLV (`fast` route) catches up sooner.** The picture now jumps back to the target once it is more than 2s past it (was 4× target, i.e. 8s at the default 2s), and the band between 1.5× target and that threshold plays at 1.1× (was 1.05×, which took ~100s to win back 5s). HLS routes are unchanged and keep using hls.js `liveSyncDuration`.
  - **`player.route` and the `route` event.** `player.route` is the delivery route currently playing (`"realtime" | "fast" | "wide" | "local"`, or `null`), and `route` fires with `{ kind }` each time a route is accepted, before the matching `playing`. Apps no longer need to infer the route from `.m3u8` requests. New exported type: `PlaybackRoute`.

## 0.9.0

### Minor Changes

- e397884: Cap what the publish encoder may send.

  Nothing bounded a broadcaster's bitrate. `createBroadcaster` took capture
  constraints, and those bound the SOURCE — how many pixels arrive per second —
  while the encoder still decides how many bits to spend describing them. On a
  capable machine with high-motion content it decides near the top of its range.

  That is not a device-local decision. Nothing transcodes anywhere in the path, so
  every viewer is delivered at exactly the bitrate published here: one host's
  encoder is multiplied by the size of the audience, and that is the delivery bill.
  A number that looks generous for one host is a bandwidth bill for a thousand
  viewers.

  `BroadcasterOptions.maxBitrateKbps` sets the ceiling on the video sender's
  encoding parameters, which is the only place it is real. It defaults to 2500,
  matched to the studio's encoder, so the same broadcast costs the same whichever
  path it came from — and every Mebius SDK now carries that same number. A ceiling,
  not a target: still scenes still cost less. Pass 0 to lift it.

  Applied best effort. A browser that refuses the parameters publishes uncapped
  rather than failing to go live: an unbudgeted broadcast beats no broadcast, and
  the stats report the truth either way.

## 0.8.0

### Minor Changes

- 01a9e86: Tell the player, honestly, which renditions a stream actually has.

  A player UI inherited from an HLS ladder has a quality menu, and until now the SDK
  said nothing about renditions at all — so the only choices were to show a menu that
  changes nothing or to delete the feature on a hunch. Mebius transcodes no ladder: a
  live stream has exactly one rendition.

  `player.qualities` is that answer as data. It is `[]` today for every stream, which
  means "there is nothing to choose" and is the cue to hide the menu. `setQuality(id)`
  takes `"auto"` (the default) or an id from that list, and rejects anything else
  instead of silently doing nothing — playback is untouched by the rejection.
  `qualities-changed` fires once per accepted delivery route, because the list is a
  property of the route, not of the player.

  Nothing changes for a caller that does not touch these two members.

  Two fixes found while reviewing the above, both on paths that already existed:

  A listener that throws no longer takes the session with it. Events are emitted on
  the SDK's own hot paths, and an exception escaping one unwound into route
  acceptance — tearing down a stream that had already delivered its first frame and
  reporting it as a connection failure. Each listener is now isolated and a throw is
  logged, so one bad subscriber cannot starve the others either.

  A refreshed token that is not newer than the one it replaces is now treated as a
  failed mint rather than as the end of the session: retried under backoff while the
  current credential is still valid, and reported as `TOKEN_EXPIRED` only once it
  genuinely is not. A backend briefly serving a cached credential used to end
  playback a full minute before the token it held actually expired — worse than not
  refreshing at all.

- d05e0df: Reopen a delivery route that stops delivering, instead of leaving a frozen frame.

  Route selection ran exactly once, at `play()`. Whatever produced the first frame
  served the rest of the session, and when it later died — a CDN edge restarting, a
  publisher reconnecting, a second of lost network — the element simply held its last
  decoded frame. The SDK emitted `buffering` and then nothing at all: no retry, no
  failover, no `ended`. The viewer's word for that is a black screen, and the only
  cure was reloading the page.

  On a 90-minute watch it looked like bad luck. On a channel that runs for a day it is
  a certainty, because every one of those causes happens more than once a day.

  The player now supervises the route it accepted. A route that reports it ended, or
  that stalls for longer than 10 seconds, is treated as lost: the player tears it down
  and walks the full candidate list again, because the usual causes take out one route
  and not the others. Reopening backs off (1s, 2s, 4s, 8s, 16s) and gives up after five
  attempts, at which point `ended` is emitted — bounded on purpose, since every viewer
  of one broadcast fails at the same instant and an unbounded retry from a full room is
  how a recovery mechanism becomes the outage.

  `buffering` is emitted as soon as recovery starts, so a UI shows its spinner rather
  than a still picture it has no reason to distrust. `playing` follows when a route is
  serving again. An app that already restarts playback on its own keeps working: the
  recovery is dropped the moment `stop()` is called, including from inside a backoff.

  Refreshed credentials need no special handling here. The client renews the token on
  its own schedule whether or not anything is playing, and every transport stamps the
  current token when it builds its URL, so a route reopened after a long stall connects
  with today's credential.

## 0.7.0

### Minor Changes

- Keep a session alive past its token, and stop trading smoothness for latency nobody asked for.

  **`getToken` — sessions that outlive one token.** A connection used to live exactly as long as the token it was opened with: the gateway checks that token on every media request, so playback stopped at expiry no matter how healthy the stream was. Fine for a short watch, wrong for anything unattended. Pass `getToken` to `Mebius.connect` (or `useMebius`) and Mebius mints ahead of expiry, retrying with backoff while the old token is still valid, and emits `token-refreshed`. Without it, behaviour is unchanged.

  Refreshing reaches the segmented route too, which is the half a token swap cannot do on its own: that route hands one URL to the media library and never speaks to it again, so requests are re-stamped with the current token as they are made. Only an existing token parameter is replaced, never added — an edge-served URL carries the edge's own signature and must not receive ours.

  **`targetLatencyMs` — buy a steady picture with a little delay.** Video that has arrived but is not yet shown is what absorbs an unsteady network: a late or re-sent piece still lands before its turn and the viewer sees nothing. With no cushion the same event freezes the picture, and the freeze is not brief — video resumes only at the next complete frame, a second or two later. Small buffers therefore produce long stalls, not small ones. Defaults to ~300ms on the real-time route (conversation still feels immediate); set 1500-3000 for watching. Honoured by whichever route serves the viewer, so a failover cannot silently change the trade.

  The buffered route no longer corrects drift by jumping the playhead. It jumped to 0.4s behind the newest data whenever the buffer grew past 2s — destroying the cushion every time it recovered, and the jump was a visible stutter of its own. Drift is now corrected by playing 2-5% fast or slow, inaudibly, and a jump is reserved for a gap speed could not close.

  **Playback statistics that measure what viewers feel.** A frozen real-time picture reports a healthy connection and raises no event on the video element, so every freeze on that route was recorded as zero — sessions looked flawless over a still frame. That route now measures its own freezes, and reports round-trip time, packet loss and the delay actually being lived with, each as the difference between readings rather than a running total. Inbound bitrate is now the bitrate actually received; it previously reported estimated available bandwidth.

## 0.6.2

### Patch Changes

- Release the three packages together again, and stop pinning `@mebius-io/web` to
  one exact version from `@mebius-io/react`.

  The packages are declared a `fixed` group, which means changesets releases them
  at one shared version. Nothing had run `changeset version` since the repo was
  scaffolded — versions were hand-edited in feature commits instead — so the group
  drifted to 0.6.1 / 0.5.0 / 0.4.6.

  The drift was not cosmetic. `@mebius-io/react` depended on `@mebius-io/web`
  through `workspace:*`, which pnpm publishes as an exact version rather than a
  range, so `@mebius-io/react@0.5.0` required exactly `@mebius-io/web@0.5.0` and no
  consumer could upgrade past it. That is the release which introduced
  `useCaptions`, and 0.5.0 is the one web version where captions cannot work:
  `captionsUrl()` targeted the media-edge catch-all instead of the versioned
  control API, so every caption subscription answered 401. The fix shipped in web
  0.5.1 and five more caption fixes followed, none of which a React consumer could
  reach.

  The dependency is now `workspace:^`, published as a caret range, so a patch to
  `@mebius-io/web` reaches React consumers without a new `@mebius-io/react`.

  `@mebius-io/react-native` has no code change here. It carries no dependency on
  `@mebius-io/web` and no captions support; it moves only because the fixed group
  moves.

## 0.4.7

### Patch Changes

- Live catch-up no longer speeds the audio up audibly.

  The playlist route asked hls.js to catch up to the live edge at up to 1.5x.
  Catch-up is a pitch shift, and 50% of one is chipmunk speech — viewers heard
  it long before they would have noticed the second of latency it buys back.

  It also fought itself on a low-latency playlist. There the sync target is
  `PART-HOLD-BACK`, often half a second, so ordinary network jitter reads as
  "behind" and the player alternates between sprinting and starving: fast audio,
  then a stall, then fast audio again.

  Now 1.1, which is inaudible and still recovers a two-second drift in about
  twenty. Every other tuning stays at the hls.js default, which already follows
  the server's own HOLD-BACK / PART-HOLD-BACK rather than a number guessed here.

## 0.4.6

### Patch Changes

- The playlist route no longer breaks on Chromium.

  It chose native playback whenever
  `video.canPlayType("application/vnd.apple.mpegurl")` returned anything truthy.
  Chromium answers `"maybe"` — a legal answer meaning "ask me again with
  codecs" — while being unable to play a playlist at all, so the route assigned
  `video.src` and died with `NotSupportedError: Failed to load because no
supported source was found`, on the browser most viewers use. Since this is
  the origin-served fallback, the failure only showed when the CDN routes were
  unavailable, which is exactly when the fallback is meant to save the session.

  Media Source is now tried first and native only when hls.js cannot drive the
  browser — Safari and iOS, where native is the correct answer anyway. Asking
  the library whether it supports this browser is a direct question with a
  direct answer; `canPlayType` is neither.

## 0.4.5

### Patch Changes

- The audio-less FLV retry no longer costs audio on a slow start, and a failed
  play() releases the element.

  0.4.3 added a recovery for an FLV header that claims audio the stream does not
  carry: no frame within 2.5s, retry without audio. "No frame" is also what a
  cold CDN edge looks like, and the retry is one-way — a stream that simply
  started slowly played perfectly and silently for the rest of the session.
  Observed once in testing. The retry now also requires that media has actually
  landed (`buffered` non-empty with the clock still at zero), which is the real
  signature of a track that will never arrive.

  Separately: when every route fails, the player now releases ownership of the
  element it never played into. Otherwise the next player awaited a stop() on a
  dead one, and the dead one stayed reachable for as long as the element existed.

## 0.4.4

### Patch Changes

- `setVolume` now unmutes.

  Playback usually starts muted: apps put `muted` in their own markup because
  browsers refuse to autoplay with sound, and the SDK mutes and retries by
  itself when autoplay is blocked. `video.volume` does nothing while `muted` is
  set, so an app whose only audio control was a volume slider could never
  produce sound — the slider moved, the level read 1, the stream stayed silent,
  and nothing reported a problem. Reproduced on the drop-in demo against a live
  OBS stream: audio decoding at 220KB and rising, `muted: true` throughout.

  Any volume above zero clears `muted`; volume zero mutes, so a UI dragged to
  zero stays silent even if something else unmutes the element.

## 0.4.3

### Patch Changes

- Two defects a viewer sees directly, both reported against smooth video.

  **"buffering" never turned off.** `buffering` had no counterpart event, so an
  app that showed a spinner on it had nothing to hide the spinner on. One
  transient stall — normal at join — left the UI reading "buffering" over
  perfectly smooth playback for the rest of the session. Measured against a live
  OBS stream: `readyState` 4, `currentTime` advancing 2s every 2s, status stuck.
  `playing` is now re-emitted when the element resumes, so the pair closes.
  Consumers already handle `playing`; no new event to learn.

  **A second play() on the same element flooded the console.** Pressing play
  twice, or a component remounting, left the first player running: the new one
  resets the element, which detaches the old MediaSource and removes its
  SourceBuffers, and the orphan then polls buffers that belong to nothing —
  237 unhandled rejections in an 8-second window:

      InvalidStateError: Failed to read the 'buffered' property from
      'SourceBuffer': This SourceBuffer has been removed from the parent media
      source.

  An element has one owner now, and taking ownership stops the previous player.

## 0.4.2

### Patch Changes

- Make a browser broadcast watchable, and cut the join delay on the buffered routes.

  Four defects, found while probing a real publish/watch round trip against
  production rather than by reading code.

  **A browser broadcast reached non-WebRTC viewers as audio only.** Chrome
  negotiates VP8 for a WHIP publish; the server's HLS/FLV/CDN muxers cannot carry
  it and drop the video track (`skipping track 2 (VP8)`). The publisher saw a
  healthy preview and a correct bitrate the whole time. The SDK now offers H264
  first, which every delivery path speaks and which costs no server transcode.
  Measured on the origin playlist: `CODECS="opus"` at 32kbps became
  `CODECS="avc1.42001e,opus"` at 356kbps, 640x480.

  **The FLV route never started.** flv.js was created with its VOD defaults: a
  384KB IO stash held bytes before any reached MSE — about 8s at a webcam's
  bitrate, past the player's own first-frame watchdog, so a healthy stream was
  rejected as "delivered no video". `lazyLoad` also aborted the connection every
  3 minutes of buffer, which for live is a reconnect and a stall that buys
  nothing. Both off; SourceBuffer cleanup on; reconnects reuse the signed CDN URL.

  **An FLV header that claims audio the stream does not carry.** A WebRTC
  broadcast reaches the CDN as video only (Opus cannot ride in FLV) while the
  header still advertises audio, and flv.js waits forever for an audio init
  segment. The route now gives the normal attempt 2.5s and retries without audio
  only if no frame arrived — a publisher sending real AAC is untouched.

  **Latency only ever grew.** flv.js does not chase the live edge, so every stall
  became permanent delay; hls.js had `maxLiveSyncPlaybackRate` at its default 1,
  so it could never catch up either. Both now recover.

  Also fixed: buffered transports left their element listeners behind, and since
  every candidate route shares one video element, an abandoned route's live-edge
  chase would seek a healthy playback out from under itself. The unload beacon
  now sends `text/plain`, which is safelisted — `application/json` forced a CORS
  preflight at unload, where it frequently never completed and the last batch of
  every session was silently lost.

  End to end, browser publisher, watched over the CDN:

  | mode        | first frame | stalls | drift        |
  | ----------- | ----------- | ------ | ------------ |
  | low-latency | 2158ms      | 0      | real-time    |
  | auto        | 2908ms      | 0      | 0.60s steady |
  | balanced    | 3075ms      | 0      | 0.80s steady |
  | scale       | 6745ms      | 0      | 5.2s (HLS)   |

## 0.4.1

### Patch Changes

- Play the stream instead of a black rectangle.

  Reported as "the player shows no video although the stream is active, and the
  SDK never falls back — yet the same playlist plays fine in hls.js directly".
  Three defects; the first explains the whole report.

  **Autoplay policy, swallowed.** Every view transport called
  `video.play().catch(() => undefined)`, and nothing set `muted`. Chrome and
  Safari refuse playback WITH AUDIO without sticky user activation, and a click
  does not survive `await fetchToken()` + `await import("hls.js")`. So play()
  rejected, the element stayed on frame zero, and the SDK said nothing. The
  first-frame watchdog then timed out on every route in turn: the fallback DID
  run, it just could not succeed, which from outside looks like no fallback at
  all. Now: try with sound, and on a policy refusal mute and retry (muted
  playback is always allowed). Failures that are NOT the policy propagate, since
  a dead route is what the fallback is for.

  **`srcObject` blocked every later route.** A real-time route attaches a
  MediaStream via srcObject; HLS/FLV use src/MSE, and while srcObject is set the
  element ignores src. One failed WHEP attempt therefore kept the picture black
  no matter how healthy the playlist was. The player resets the element before
  each candidate, and the real-time route releases it on stop.

  **`lowLatencyMode: true` was forced** on ordinary playlists. That flag is for
  LL-HLS (`EXT-X-PART`); asserting it makes hls.js wait for parts that never
  arrive. hls.js turns it on itself when the playlist advertises it.

## 0.4.0

### Minor Changes

- Report stream quality, so it reaches your Mebius dashboard.

  Mebius shows per-stream publish/playback quality and derives viewer minutes from
  play-side reports, and only the client can see either — so both were empty until
  an SDK sent them.

  **`Mebius.connect()` takes `beaconToken` / `beaconUrl`** (and optionally
  `userId`), straight from the token response alongside `deliveries`. When present,
  the SDK samples the transport it already polls for the `stats` event and ships
  batches every 15s. Optional: without them the stream behaves identically, you
  just see no quality data.

  No tenant is ever configured or sent — attribution lives in the token's signed
  claims, which bind it to one stream and one project, so a credential in a browser
  can only report its own telemetry.

  Two details worth knowing: `pagehide` flushes via `sendBeacon`, because closing
  the tab IS how a viewing session normally ends and the last interval (and the
  watch time it represents) would otherwise be lost; and the player's first sample
  carries first-frame delay measured **across route attempts**, not from the
  accepted route, since a viewer who sat through a dead edge waited for it.

  Every telemetry failure is swallowed and never retried. It must not break a
  broadcast, and the next batch is 15s away carrying the same picture of health.

## 0.3.0

### Minor Changes

- Playback routes now come from the gateway, and a route that delivers no frames
  no longer means a black screen.

  **`Mebius.connect()` accepts `deliveries`.** Your backend already receives this
  list alongside the token; pass it through untouched. Mebius orders it and picks
  from it. Optional — without it playback still works, but every viewer is served
  from Mebius origin rather than the nearest edge.

  **New default mode `"auto"`.** `createPlayer()` no longer requires `mode`. In
  `"auto"` the gateway's ordering decides, so route policy changes without an SDK
  release.

  **First-frame watchdog.** A route can report a healthy connection and still send
  nothing: an edge with no ingest yet answers 200 with an empty stream, and a
  real-time connection reports `connected` while zero frames arrive. Every mode now
  walks an ordered candidate list and moves on if the picture has not advanced
  within 8s, instead of sitting on a dead route.

  **New `client.createMonitor()`.** A player for a stream you are interacting WITH
  (the other side of a co-broadcast), where a second of delay makes the interaction
  feel broken. Apps used to hand-roll this — open a real-time view, run a timer,
  swap players when it stayed black — and getting the fallback wrong put a black
  frame in front of a live audience.

  **`"balanced"` is back.** 0.2.0 removed it, on the reading that the gateway
  served no route for it. That reading was wrong: the route had simply not been
  built, and mid-latency playback is what production web viewing has always used.
  The gateway serves it now. The library that plays it is a bundled `dependency`,
  never a `peerDependency` — an integrator must never have to type a transport
  library's name to make Mebius work.

  Nothing breaks: `mode` is now optional (previously required), `deliveries` is
  optional, and every existing mode value still resolves. Callers that pass no
  `deliveries` keep the origin playlist they use today.

  Note: the single-file drop-in build grows from ~520 KB to ~675 KB minified,
  because the mid-latency player is inlined into it. The npm packages are
  unaffected — there each playback engine is still loaded lazily, only when the
  mode that needs it is used.

## 0.2.0

### Minor Changes

- Remove the mid-latency playback mode and the vendor-named peer dependency.

  **Breaking:** `PlaybackMode` no longer accepts `"balanced"`. Published versions
  0.1.0–0.1.3 declared and documented that mode, but the gateway serves no route for
  it — the transport requested a path that is neither mounted nor present in the
  public allowlist, so every player using `mode: "balanced"` failed on its first
  request. It is removed rather than left as a broken promise in the public type.

  Migrate: use `"scale"` (plays everywhere, including iOS Safari) or
  `"low-latency"` (sub-second, browser only).

  **Also removed:** the optional `flv.js` peer dependency. It existed only to serve
  the mode above, and naming a transport library in `peerDependencies` told
  integrators which delivery protocol sits underneath — the SDK is supposed to keep
  that internal. Nothing to do on upgrade; if you installed `flv.js` solely for this
  SDK you can drop it.

  The abstraction guard now also scans the repository root (the npm landing README)
  and `package.json` peer dependencies, so neither class of leak can return
  unnoticed.

## 0.1.3

### Patch Changes

- Harden transport abstraction: neutralize internal signaling vocabulary so no protocol terms (whip/whep/hls/flv/mpegts/rtmp/srt/m3u8/sdp) leak into the client-facing surface (published .d.ts + README). Strengthen the abstraction guard to catch lowercase variants and additional protocol tokens. Runtime gateway paths stay internal.

## 0.1.2

### Patch Changes

- Docs: simplify @mebius-io/react install to a single `npm i @mebius-io/react` (dependency @mebius-io/web + peer react auto-resolve from the registry); the two-tarball step applies only to offline installs.

## 0.1.1

### Patch Changes

- Align the gateway contract with mebius-stream-engine: pass the access token via the `?token=` query parameter (the form the engine enforces) and serve scale playback from `/live/{streamId}/index.m3u8`. Refresh package READMEs now that the packages are published to the npm registry (`npm i @mebius-io/*`); tarball is documented as the offline-only path.
