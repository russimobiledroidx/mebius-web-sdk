/**
 * INTERNAL — balanced view transport (HTTP-FLV via flv.js).
 *
 * For typical one-to-many web viewers Mebius pulls an HTTP-FLV stream and feeds
 * it through flv.js (Media Source Extensions). Latency is ~1-3s — lower than
 * HLS, higher than the WebRTC pull — and it scales over a CDN edge.
 *
 * History worth keeping: 0.2.0 deleted this file on the reading that the mode
 * was "unserved", because the gateway had no route for it. The route simply had
 * not been built yet — production web playback has always been HTTP-FLV. The
 * gateway now serves it, so this comes back, with one change: the URL is no
 * longer derived from a hardcoded path. It comes from the gateway's own
 * delivery list, so the gateway can move or re-point that path without an SDK
 * release.
 *
 * Browser-only: flv.js needs MSE, which iOS Safari lacks — createViewCandidates
 * is what keeps this off platforms that cannot play it. flv.js is a BUNDLED
 * dependency, never a peer dependency: an integrator must never have to type a
 * transport library's name to make Mebius work.
 *
 * Hidden from the public API; the public surface speaks only of the
 * `"balanced"` playback mode.
 */
import type { MebiusQuality, MebiusRendition, PlaybackStats, QualityChange } from "../types.js";
import { mebiusError } from "../errors.js";
import type { SignalingClient } from "./signaling.js";
import {
  allowedRungs,
  defaultQualityPrefs,
  isMissingRung,
  pickRung,
  pinnedRung,
  toQuality,
  type QualityPrefs,
  type ViewTransport,
} from "./transport.js";
import { playWithAutoplayFallback } from "./autoplay.js";

type FlvModule = typeof import("flv.js");
type FlvPlayer = ReturnType<FlvModule["default"]["createPlayer"]>;

/**
 * flv.js tuned for live rather than for its VOD defaults.
 *
 * The defaults cost us both things this route exists to provide:
 *   - `enableStashBuffer: true` with a 384KB initial stash holds bytes in the IO
 *     layer before any of them reach MSE. At a webcam's ~400kbps that is ~8s of
 *     nothing on screen — past the player's first-frame watchdog, so a perfectly
 *     healthy stream got dropped as "delivered no video", and when it did start,
 *     the stash was pure added delay.
 *   - `lazyLoad: true` aborts the HTTP connection once 3 minutes are buffered.
 *     For live that reconnect is a fresh 302 through the gateway and a fresh
 *     stall for the viewer, buying nothing.
 * The cleanup pair keeps the SourceBuffer from growing without bound over a long
 * watch; `reuseRedirectedURL` keeps a reconnect on the signed CDN URL we were
 * already handed instead of re-running the gateway redirect.
 */
const LIVE_FLV_CONFIG = {
  enableStashBuffer: false,
  stashInitialSize: 128,
  lazyLoad: false,
  autoCleanupSourceBuffer: true,
  autoCleanupMaxBackwardDuration: 30,
  autoCleanupMinBackwardDuration: 10,
  reuseRedirectedURL: true,
} as const;

/**
 * Default target, in seconds of video ahead of the picture on this route, when
 * the app states no preference. See PlayerOptions.targetLatencyMs. It is where
 * a jump lands, not a level held exactly: the bands below leave the buffer
 * anywhere between ~0.5s and ~3.5s (after a rebuild it settles near 1s),
 * instead of under 1s.
 *
 * 1.8, inside the 1.5-2s a CDN edge's jitter actually needs. 0.9.1 tuned this
 * route for latency and production paid for it: viewers sat on 0.1-0.8s of
 * buffer, ordinary CDN jitter emptied it three times a minute, and every empty
 * buffer is a visible freeze. Smooth beats the last second of latency here.
 */
export const DEFAULT_BALANCED_TARGET_S = 1.8;

/**
 * Speeds used to close a gap and to rebuild one. Both stay within 5% of normal,
 * where the pitch shift is not heard. 1.1 (0.9.1) was audible and drained the
 * cushion faster than the edge refilled it, which is how it hunted 0.98<->1.1.
 */
const CATCH_UP_RATE = 1.05;
const BUILD_UP_RATE = 0.95;

/**
 * The bands, in seconds of buffer ahead of the picture. Each correction starts
 * at one threshold and stops at another, closer to the target — that gap is the
 * hysteresis that keeps the rate from flipping on every jittery reading.
 *
 *   - above target + SEEK_ABOVE_TARGET_S (8s at the default): jump to target;
 *     at 1.05x that much drift would take minutes to win back.
 *   - above target + CATCH_UP_START_S (3.5s): play at 1.05x until back within
 *     target + CATCH_UP_STOP_S (2.2s).
 *   - below SLOW_BELOW_S (0.5s): play at 0.95x until the cushion is back to
 *     SLOW_STOP_S (1s). Never slower than 1.0x anywhere else: a thin-ish
 *     buffer is normal jitter, and slowing on it is what made the rate hunt.
 *   - otherwise: 1.0x, and leave it alone.
 *
 * ponytail: fixed bands, no jitter estimate. If an edge's jitter ever needs
 * more than ~1.5s, raise the target (or targetLatencyMs) before adding one.
 */
const SEEK_ABOVE_TARGET_S = 6.2;
const CATCH_UP_START_S = 1.7;
const CATCH_UP_STOP_S = 0.4;
const SLOW_BELOW_S = 0.5;
const SLOW_STOP_S = 1;

/**
 * Minimum time between two speed changes on one element. Without it a reading
 * that sits on a threshold flips the rate four times a second (once per
 * `timeupdate`), which is audible and buys nothing. A jump is not held back
 * by this: it is the correction for drift that speed could not fix.
 */
const RATE_HOLD_MS = 3000;

/** When each element's speed last changed; see RATE_HOLD_MS. */
const lastRateChange = new WeakMap<HTMLVideoElement, number>();

/**
 * How long the first attempt gets to produce a frame before the audio-less
 * retry. Short on purpose: this path only exists for a stream that is already
 * broken, and every millisecond here is join delay for the viewer.
 */
const AUDIO_RETRY_MS = 2500;

/**
 * Delay behind the source this viewer is NOT able to measure, in ms:
 * encoder → ingest → CDN edge → first byte on the wire.
 *
 * The part that IS measurable — how much decoded media is sitting ahead of
 * the playhead — is read from `video.buffered` per call, so only this opaque
 * upstream leg stays a constant.
 *
 * ponytail: flat 800ms for the upstream leg. A real per-session measurement
 * would need the server to stamp wall-clock into the FLV stream (it doesn't),
 * so the honest upgrade path is an `EXT-X-PROGRAM-DATE-TIME`-style timestamp
 * from the engine, not more arithmetic here.
 */
const UPSTREAM_LATENCY_MS = 800;

/**
 * Distinct stalls inside the window that make `"auto"` step down one rung.
 *
 * flv.js has no ABR, so on a laddered stream "auto" is this: open the highest
 * rung under the cap, and drop one rung when the viewer is demonstrably
 * starving. One stall is a hiccup; two within 20s is a connection that cannot
 * carry the rung.
 *
 * ponytail: count-in-window heuristic, and no automatic step-up — stepping back
 * up safely needs a throughput probe this route does not have. A demoted viewer
 * stays down until they pick a quality, change the cap, or the route reopens.
 */
const STEP_DOWN_STALLS = 2;
const STEP_DOWN_WINDOW_MS = 20_000;
/**
 * A `waiting` this soon after syncLiveEdge jumped the playhead is the jump
 * refilling, not the network starving, and must not count towards a step-down.
 */
const SEEK_GRACE_MS = 1500;
/**
 * Wait before retrying a rung that answered 403/404 on its first open. An
 * on-demand transcoder can 404 briefly while a rung warms up, and stepping
 * down on that would demote every early viewer for nothing.
 */
const WARMUP_RETRY_MS = 1000;

/**
 * Resolves true when media has landed but playback still cannot start.
 *
 * Both halves matter. `currentTime === 0` alone is also what a slow first
 * segment looks like, and treating that as the audio-lie case drops audio for
 * the rest of the session on nothing worse than a cold CDN edge — observed
 * once, as a stream that played perfectly and silently. Buffered data with a
 * clock that will not move is the actual signature: the demuxer fed the
 * SourceBuffer and the element is still waiting for a track that never arrives.
 */
function stalledWithData(video: HTMLVideoElement, ms: number): Promise<boolean> {
  if (video.currentTime > 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (stalled: boolean) => {
      clearTimeout(timer);
      video.removeEventListener("timeupdate", onTime);
      resolve(stalled);
    };
    const onTime = () => {
      if (video.currentTime > 0) done(false);
    };
    const timer = setTimeout(() => done(video.buffered.length > 0 && video.currentTime === 0), ms);
    video.addEventListener("timeupdate", onTime);
  });
}

/**
 * Hold the picture `targetS` behind the newest data, correcting by speed rather
 * than by jumping. Exported for its test; safe to call on every `timeupdate`.
 *
 * The cushion is the whole point of this route. Video that has arrived but is
 * not yet on screen is what absorbs an unsteady network — a late or re-sent
 * piece still lands before its turn, and the viewer sees nothing. Run with no
 * cushion and the same event empties the buffer and freezes the picture.
 *
 * Which is what the previous policy guaranteed. It jumped to 0.4s behind the
 * newest byte whenever the buffer grew past 2s, so the cushion was destroyed
 * every time it recovered, and the jump was a visible stutter of its own. The
 * buffer could only ever oscillate between "too thin to protect anything" and
 * "about to be thrown away".
 *
 * Four bands with hysteresis, and at most one speed change per RATE_HOLD_MS;
 * see the constants above for the numbers and why.
 *
 * Returns true when it jumped, so the caller can tell its own seek from a stall.
 */
export function syncLiveEdge(
  video: HTMLVideoElement,
  targetS = DEFAULT_BALANCED_TARGET_S,
  nowMs = Date.now(),
): boolean {
  const ranges = video.buffered;
  if (ranges.length === 0) return false;
  const edge = ranges.end(ranges.length - 1);
  const drift = edge - video.currentTime;

  if (drift > targetS + SEEK_ABOVE_TARGET_S) {
    video.currentTime = edge - targetS;
    video.playbackRate = 1;
    lastRateChange.set(video, nowMs);
    return true;
  }

  // A target below the slow band (an app asking for very low delay) shrinks
  // the band with it, or the route would play slow forever.
  const slowBelow = Math.min(SLOW_BELOW_S, targetS / 2);
  const slowStop = Math.min(SLOW_STOP_S, targetS);
  const rate = video.playbackRate;
  let next = 1;
  if (drift < slowBelow || (rate < 1 && drift < slowStop)) next = BUILD_UP_RATE;
  else if (drift > targetS + CATCH_UP_START_S || (rate > 1 && drift > targetS + CATCH_UP_STOP_S)) {
    next = CATCH_UP_RATE;
  }

  if (next === rate) return false;
  if (nowMs - (lastRateChange.get(video) ?? -Infinity) < RATE_HOLD_MS) return false;
  video.playbackRate = next;
  lastRateChange.set(video, nowMs);
  return false;
}

export class FlvViewTransport implements ViewTransport {
  readonly kind = "flv_js" as const;

  private player: FlvPlayer | null = null;
  private video: HTMLVideoElement | null = null;
  private endedCb: (() => void) | null = null;
  private bufferingCb: (() => void) | null = null;
  /** Aborts this attempt's element listeners; see start(). */
  private listeners: AbortController | null = null;
  private qualityCb: ((change: QualityChange) => void) | null = null;
  /** Kept from start() so a rung switch can reopen without re-importing. */
  private flvjs: FlvModule["default"] | null = null;
  /** False once start() fell back to the audio-less retry; a rung switch keeps it. */
  private withAudio = true;
  /** Last change handed to qualityCb, so an unchanged state is not re-announced. */
  private announced = "";
  /** When syncLiveEdge last jumped the playhead; see SEEK_GRACE_MS. */
  private lastSeekAt = 0;
  /**
   * True once the open rung has played. After that a 403/404 is an ordinary
   * lost connection for the player's recovery, not a rung that does not exist.
   */
  private rungPlayed = false;
  /** The open rung already had its one warm-up retry. */
  private rungRetried = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The rung open right now; `null` on the delivery's own path (no ladder). */
  private rung: MebiusRendition | null = null;
  /** Start times of recent distinct stalls, for the auto step-down. */
  private stallTimes: number[] = [];
  /**
   * True from open until the picture first moves, and through each stall. The
   * join and flv.js's repeated `waiting` through one stall must count once or
   * not at all, or a slow start alone would demote the viewer.
   */
  private inStall = true;
  /** The ladder, highest first. */
  private readonly ladder: readonly MebiusRendition[];
  /** When this attempt's first request went out; 0 before. See unansweredMs(). */
  private requestedAt = 0;
  /** True once the server answered anything: an HTTP status, metadata or bytes. */
  private answered = false;

  constructor(
    private readonly signaling: SignalingClient,
    private readonly deliveryPath: string,
    private readonly targetS: number = DEFAULT_BALANCED_TARGET_S,
    renditions: readonly MebiusRendition[] = [],
    /** Shared with the player and every other route; see QualityPrefs. */
    private readonly prefs: QualityPrefs = defaultQualityPrefs(),
  ) {
    this.ladder = [...renditions].sort((a, b) => b.height - a.height);
  }

  onEnded(cb: () => void): void {
    this.endedCb = cb;
  }

  onBuffering(cb: () => void): void {
    this.bufferingCb = cb;
  }

  onQualityChanged(cb: (change: QualityChange) => void): void {
    this.qualityCb = cb;
  }

  qualities(): readonly MebiusQuality[] {
    return this.ladder.length ? allowedRungs(this.ladder, this.prefs.allowed).map(toQuality) : [];
  }

  currentQuality(): QualityChange {
    return { id: this.rung?.id ?? null, auto: pinnedRung(this.ladder, this.prefs) === null };
  }

  /** A pick reopens flv.js on that rung's path; flv.js cannot switch in place. */
  async applyQuality(): Promise<void> {
    if (this.ladder.length === 0) return;
    await this.reopen(pickRung(this.ladder, this.prefs));
  }

  async start(_streamId: string, video: HTMLVideoElement): Promise<void> {
    this.video = video;
    this.stallTimes = [];
    this.inStall = true;
    this.withAudio = true;
    this.announced = "";
    this.lastSeekAt = 0;
    this.rungPlayed = false;
    this.rungRetried = false;
    this.requestedAt = 0;
    this.answered = false;

    // Bound to this attempt's lifetime. The player hands every candidate route
    // the SAME element, so listeners left behind by a route that failed keep
    // firing over the route that succeeded — and an orphaned syncLiveEdge does
    // not just report, it SEEKS and changes playback speed, yanking a healthy
    // HLS playback around on behalf of a dead FLV attempt. stop() aborts them.
    this.listeners = new AbortController();
    const { signal } = this.listeners;
    video.addEventListener("ended", () => this.endedCb?.(), { signal });
    video.addEventListener(
      "waiting",
      () => {
        this.noteStall();
        this.bufferingCb?.();
      },
      { signal },
    );
    video.addEventListener(
      "playing",
      () => {
        this.inStall = false;
        this.rungPlayed = true;
      },
      { signal },
    );
    video.addEventListener(
      "timeupdate",
      () => {
        if (syncLiveEdge(video, this.targetS)) this.lastSeekAt = Date.now();
      },
      { signal },
    );

    let mod: FlvModule;
    try {
      // Literal specifier on purpose: a bundler must be able to see it and inline
      // the library into the single-file drop-in build. A computed specifier
      // leaves a bare module request in the output, which no browser can resolve.
      // Types come from internal/flv.js.d.ts.
      mod = await import("flv.js");
    } catch (cause) {
      throw mebiusError("CONNECTION_FAILED", "Balanced playback support failed to load.", cause);
    }
    // stop() landed during the import: attaching now would outlive it.
    if (signal.aborted) return;

    const flvjs = mod.default;
    if (!flvjs.isSupported()) {
      throw mebiusError("CONNECTION_FAILED", "Balanced playback is not supported in this browser.");
    }
    this.flvjs = flvjs;
    // Chosen only now, after the library loaded: a pick or cap made while it was
    // loading must be the one that opens.
    this.rung = pickRung(this.ladder, this.prefs);

    this.attachPlayer(flvjs, video, this.rungUrl(), true);
    // NOT awaited yet: video.play() only settles once playback actually begins,
    // so awaiting it here would hang on exactly the stall the retry below exists
    // to break. The outcome is collected after we know the stream moved.
    const firstPlay = playWithAutoplayFallback(video);
    firstPlay.catch(() => undefined); // the retry path is the error handler

    // Second attempt, without the audio track, when the first one never moves.
    //
    // An FLV header can claim audio the stream does not carry — a WebRTC
    // broadcast reaches the CDN as video-only (Opus cannot ride in FLV) and the
    // header still advertises audio. flv.js then holds playback forever waiting
    // for an audio init segment that never comes: metadata parses, the video
    // init segment lands, and currentTime stays at 0.
    //
    // Telling flv.js up front to ignore audio would silence every publisher that
    // DOES send AAC, so it cannot be the default — this only fires once, only
    // when the stream has demonstrably not started, and it is far cheaper than
    // the player's 8s route watchdog for a case that is otherwise unrecoverable.
    if (await stalledWithData(video, AUDIO_RETRY_MS)) {
      if (signal.aborted) return; // stopped meanwhile: do not reattach
      this.teardownPlayer();
      this.withAudio = false;
      this.attachPlayer(flvjs, video, this.rungUrl(), false);
      this.mutedByPolicy = (await playWithAutoplayFallback(video)).mutedByPolicy;
      return;
    }
    this.mutedByPolicy = (await firstPlay).mutedByPolicy;
  }

  private attachPlayer(
    flvjs: FlvModule["default"],
    video: HTMLVideoElement,
    url: string,
    withAudio: boolean,
  ): void {
    const player = flvjs.createPlayer(
      { type: "flv", url, isLive: true, ...(withAudio ? {} : { hasAudio: false }) },
      LIVE_FLV_CONFIG,
    );
    this.player = player;
    // Any of these means bytes arrived. STATISTICS_INFO is the only one that
    // fires before a whole header parsed, so a slow edge counts as answered too.
    const answeredBy = [
      flvjs.Events.MEDIA_INFO ?? "media_info",
      flvjs.Events.METADATA_ARRIVED ?? "metadata_arrived",
      flvjs.Events.SCRIPTDATA_ARRIVED ?? "scriptdata_arrived",
      flvjs.Events.STATISTICS_INFO ?? "statistics_info",
    ];
    for (const evt of answeredBy) {
      player.on(evt, (info) => {
        if (evt !== answeredBy[3] || ((info as { speed?: number } | undefined)?.speed ?? 0) > 0) this.answered = true;
      });
    }
    player.on(flvjs.Events.ERROR ?? "error", (_type, _detail, info) => {
      // An HTTP status is an answer: the edge is reachable, just not serving.
      if (((info as { code?: number } | undefined)?.code ?? 0) >= 100) this.answered = true;
      // A rung the vendor never produced (the source was smaller than it)
      // answers 403/404 before it ever plays. That is a reason to leave the
      // rung, not the route — after one retry, since a rung warming up answers
      // the same way: a pin falls back to auto, and auto steps down past it.
      if (this.rung && !this.rungPlayed && isMissingRung((info as { code?: number } | undefined)?.code)) {
        if (!this.rungRetried) {
          this.rungRetried = true;
          this.retryTimer = setTimeout(() => void this.reopen(this.rung, true), WARMUP_RETRY_MS);
          return;
        }
        if (pinnedRung(this.ladder, this.prefs)) {
          this.prefs.selected = "auto";
          // Auto may land on the very rung that just failed; step past it then.
          if (pickRung(this.ladder, this.prefs) !== this.rung) {
            void this.applyQuality();
            return;
          }
        }
        if (this.stepDown()) return;
        this.announce(); // at the floor: still say the pin is gone
      }
      this.bufferingCb?.();
    });
    player.attachMediaElement(video);
    if (!this.requestedAt) this.requestedAt = Date.now();
    player.load();
  }

  unansweredMs(): number {
    return this.answered || !this.requestedAt ? 0 : Date.now() - this.requestedAt;
  }

  private teardownPlayer(): void {
    if (!this.player) return;
    this.player.unload();
    this.player.detachMediaElement();
    this.player.destroy();
    this.player = null;
  }

  /**
   * Switch to `rung` on the element already playing — only the flv.js player is
   * replaced, so listeners, live-edge sync and the element itself (muted, volume)
   * carry over and the switch costs one reconnect, not a route walk. Before
   * start() there is nothing to reopen; start() picks up the stored choice.
   */
  private async reopen(rung: MebiusRendition | null, retry = false): Promise<void> {
    const { video, flvjs } = this;
    if (!video || !flvjs) return;
    if (rung === this.rung && !retry) {
      this.announce(); // the mode may still have changed (a pick of the open rung)
      return;
    }
    this.clearRetry();
    if (!retry) this.rungRetried = false;
    this.rungPlayed = false;
    this.rung = rung;
    this.stallTimes = [];
    this.inStall = true;
    const { muted, volume } = video;
    this.teardownPlayer();
    this.attachPlayer(flvjs, video, this.rungUrl(), this.withAudio);
    video.muted = muted;
    video.volume = volume;
    this.announce();
    try {
      this.mutedByPolicy = (await playWithAutoplayFallback(video)).mutedByPolicy;
    } catch {
      // A refused play() leaves the element frozen, which the player's own
      // stall watchdog already turns into a recovery; nothing to add here.
    }
  }

  private rungUrl(): string {
    return this.signaling.deliveryUrl(this.rung?.path ?? this.deliveryPath);
  }

  private announce(): void {
    const change = this.currentQuality();
    const key = `${change.id}|${change.auto}`;
    if (key === this.announced) return;
    this.announced = key;
    this.qualityCb?.(change);
  }

  /** Counts a distinct stall and, under "auto", steps down once there are enough. */
  private noteStall(): void {
    if (this.inStall) return;
    this.inStall = true;
    if (!this.rung || pinnedRung(this.ladder, this.prefs)) return;
    // Our own live-edge jump refilling is not the network starving.
    if (this.video?.seeking || Date.now() - this.lastSeekAt < SEEK_GRACE_MS) return;
    const now = Date.now();
    this.stallTimes = this.stallTimes.filter((t) => now - t < STEP_DOWN_WINDOW_MS);
    this.stallTimes.push(now);
    if (this.stallTimes.length < STEP_DOWN_STALLS) return;
    this.stepDown();
  }

  /**
   * Reopen one allowed rung below the open one; false at the floor (the lowest
   * allowed rung), where there is nowhere left to go.
   */
  private stepDown(): boolean {
    if (!this.rung) return false;
    const rungs = allowedRungs(this.ladder, this.prefs.allowed);
    const i = rungs.indexOf(this.rung);
    const lower = i >= 0 ? rungs[i + 1] : undefined;
    if (!lower) return false;
    void this.reopen(lower);
    return true;
  }

  /** True when playback only started because the element had to be muted. */
  mutedByPolicy = false;

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  async stop(): Promise<void> {
    this.clearRetry();
    this.listeners?.abort();
    this.listeners = null;
    this.teardownPlayer();
    this.flvjs = null;
    if (this.video) {
      // Hand the element back at normal speed. syncLiveEdge may have left it
      // running slightly fast or slow, and the next route to use this element
      // would inherit that with no idea where it came from.
      this.video.playbackRate = 1;
      // The next route on this element starts with a fresh 3s speed hold.
      lastRateChange.delete(this.video);
      this.video.removeAttribute("src");
      this.video.load();
    }
    this.video = null;
  }

  /** Decoded-frame count and timestamp of the previous getStats() call. */
  private lastFrames: { count: number; atMs: number } | null = null;

  /**
   * Real playback statistics for this route.
   *
   * Both numbers used to be hardcoded zeros, which is worse than reporting
   * nothing: the dashboard cannot tell a measured 0 kbps from an unmeasured
   * one, so every flv.js viewer in production showed a downlink of 0 and the
   * column read as a total outage. flv.js measures throughput itself
   * (`statisticsInfo.speed`, KB/s), and the element counts decoded frames, so
   * frame rate is the delta between two calls. Anything genuinely unavailable
   * is left undefined rather than zeroed.
   */
  async getStats(): Promise<PlaybackStats | null> {
    if (!this.video) return null;

    const speedKBs = this.player?.statisticsInfo?.speed;
    const bitrateKbps = typeof speedKBs === "number" ? Math.round(speedKBs * 8) : undefined;

    let framesPerSecond: number | undefined;
    const q = this.video.getVideoPlaybackQuality?.();
    const count = q?.totalVideoFrames;
    const atMs = Date.now();
    if (typeof count === "number") {
      const prev = this.lastFrames;
      if (prev && atMs > prev.atMs && count >= prev.count) {
        framesPerSecond = Math.round(((count - prev.count) * 1000) / (atMs - prev.atMs));
      }
      this.lastFrames = { count, atMs };
    }

    return { bitrateKbps, framesPerSecond, latencyMs: undefined };
  }

  /**
   * Estimate — FLV carries no wall clock, so this is measured where possible
   * and assumed where not (see {@link UPSTREAM_LATENCY_MS}).
   *
   * The measurable half is the decoded media queued ahead of the playhead:
   * whatever is buffered but not yet shown is, by definition, how far behind
   * the newest received frame this viewer is watching. A flat guess for the
   * whole delay was previously used, and being too generous costs real time —
   * every millisecond of over-estimate is a caption withheld for no reason,
   * on top of the STT latency the viewer already pays.
   */
  playheadEpochMs(): number | null {
    let bufferedAheadMs = 0;
    const ranges = this.video?.buffered;
    if (ranges && ranges.length > 0 && this.video) {
      const ahead = ranges.end(ranges.length - 1) - this.video.currentTime;
      // Negative means the element reports a playhead past its own buffer,
      // which is a transient during a seek, not a real negative latency.
      if (Number.isFinite(ahead) && ahead > 0) bufferedAheadMs = ahead * 1000;
    }
    return Date.now() - UPSTREAM_LATENCY_MS - bufferedAheadMs;
  }
}
