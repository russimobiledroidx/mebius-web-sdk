/**
 * INTERNAL — scale view transport (HLS via hls.js / native).
 *
 * For large-audience playback Mebius delivers an HLS playlist from the
 * gateway. hls.js is loaded lazily; Safari plays the playlist natively.
 * Hidden from the public API.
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
import { SignedLinks, lookUp, originOf, parseSignedLink, refreshDelayMs } from "./signed-link.js";

// Loaded on demand so it never weighs down low-latency-only apps.
type HlsModule = typeof import("hls.js");
type HlsInstance = import("hls.js").default;

/**
 * Retry predicate for the playlist load. Exported for its test only.
 *
 * A 404 on a live playlist is usually a TIMING answer, not a permanent one: a CDN
 * edge only packages HLS once ingest has produced segments, so a viewer joining in
 * the first ~10s asks for a playlist that does not exist yet. hls.js never retries
 * a 4xx on its own (retryForHttpStatus excludes 400-499), so without this the
 * retry budget is dead config against the exact status the edge returns.
 *
 * 404 only — 401/403 means the play token is wrong, and retrying that is noise.
 */
export function retryWarmupNotFound(
  cfg: { maxNumRetry?: number } | null | undefined,
  retryCount: number,
  res: { code?: number } | undefined,
  retry: boolean,
): boolean {
  return retry || (retryCount < (cfg?.maxNumRetry ?? 0) && res?.code === 404);
}

/** Native only: wait before looking again at where a failed lookup ends. */
const NATIVE_LOOK_RETRY_MS = 15_000;

/** Matches a `token=` query parameter and captures its `?`/`&` prefix. */
const TOKEN_PARAM = /([?&]token=)[^&#]*/;

/**
 * Re-stamp a URL with the current access token. Exported for its test only.
 *
 * REPLACES an existing `token` parameter, never adds one. That rule is what
 * makes this safe on a delivery route: the gateway redirects those to an edge
 * whose URLs carry the edge's own signature and no `token` of ours, and
 * appending one there would hand our access token to a host we did not choose.
 */
export function withCurrentToken(url: string, token: string): string {
  return url.replace(TOKEN_PARAM, (_match, prefix: string) => prefix + encodeURIComponent(token));
}

/**
 * A loader that re-stamps every request with the token the session holds RIGHT
 * NOW, rather than the one it held when playback started.
 *
 * This is the half of token refresh that the signaling client cannot do. Scale
 * playback hands one playlist URL to the media library and then never speaks to
 * it again: the library re-fetches that playlist every few seconds and pulls
 * segments off it for as long as the viewer watches. Swapping the session token
 * therefore changes nothing on this route — every one of those requests still
 * carries the original token, and they all start failing the moment it expires.
 * Rewriting at load time is the only point where a long watch can pick up a new
 * credential without tearing the player down and re-buffering.
 *
 * The same holds for a CDN link signed in its path (see SignedLinks): every
 * request is moved onto the newest link for its directory, and a 403 on one is
 * refreshed and retried once, in place, before hls.js ever hears of it. URLs
 * that are neither pass through exactly as before.
 */
function tokenRestampingLoader(
  Hls: HlsModule["default"],
  currentToken: () => string,
  links: SignedLinks,
): HlsConfigLoader {
  const Base = Hls.DefaultConfig.loader as unknown as LoaderCtor;
  return class TokenRestampingLoader extends Base {
    /** hls.js aborted or destroyed this load: a retry waiting on a refresh must not run. */
    private cancelled = false;

    override load(context: LoaderContext, config: unknown, callbacks: LoaderCallbacks<LoaderContext>): void {
      context.url = links.rewrite(withCurrentToken(context.url, currentToken()));
      let retried = false;
      super.load(context, config, {
        ...callbacks,
        onSuccess: (response, stats, ctx, details) => {
          links.seen(ctx.url, response.url);
          callbacks.onSuccess(response, stats, ctx, details);
        },
        onError: (error, ctx, details, stats) => {
          const retry = this.loadInternal;
          if (retried || error.code !== 403 || !retry || !links.owns(ctx.url)) {
            callbacks.onError(error, ctx, details, stats);
            return;
          }
          retried = true;
          void links.renew(ctx.url).then((url) => {
            if (this.cancelled) return;
            if (url === null) {
              callbacks.onError(error, ctx, details, stats);
              return;
            }
            // hls.js's own retry path: same loader, same stats (so the wait for
            // the refresh counts in this request's load time), the new URL.
            ctx.url = url;
            retry.call(this);
          });
        },
      });
    }

    override abort(): void {
      this.cancelled = true;
      super.abort();
    }

    override destroy(): void {
      this.cancelled = true;
      super.destroy();
    }
  } as unknown as HlsConfigLoader;
}

/** Structural shape of the media library's loader, kept local to this file. */
type LoaderCtor = new (config: unknown) => {
  load(context: LoaderContext, config: unknown, callbacks: LoaderCallbacks<LoaderContext>): void;
  abort(): void;
  destroy(): void;
  /** XhrLoader's own retry: re-sends `context.url` with the same stats. Absent on other loaders. */
  loadInternal?(): void;
};
type HlsConfigLoader = import("hls.js").HlsConfig["loader"];
type LoaderContext = import("hls.js").LoaderContext;
type LoaderCallbacks<T extends LoaderContext> = import("hls.js").LoaderCallbacks<T>;

export class HlsViewTransport implements ViewTransport {
  readonly kind = "hls" as const;

  private hls: HlsInstance | null = null;
  private video: HTMLVideoElement | null = null;
  private endedCb: (() => void) | null = null;
  private bufferingCb: (() => void) | null = null;
  /** Aborts this attempt's element listeners; see start(). */
  private listeners: AbortController | null = null;
  private qualityCb: ((change: QualityChange) => void) | null = null;
  private qualitiesCb: (() => void) | null = null;
  /** Last change handed to qualityCb, so an unchanged state is not re-announced. */
  private announced = "";
  /** The playlist address before any `q` filter; see masterUrl(). */
  private url: string | null = null;
  /** The address actually loaded, so an allowed-set change reloads only on a real change. */
  private loadedUrl: string | null = null;
  /** hls.js level pinned by a pick, or -1 under auto. */
  private level = -1;
  /** When this attempt's first request went out; 0 before. See unansweredMs(). */
  private requestedAt = 0;
  /** True once the server answered anything: an HTTP status or the playlist. */
  private answered = false;
  /** This attempt's path-signed CDN links (hls.js only); see SignedLinks. */
  private links: SignedLinks | null = null;
  /** Native only: the pending re-open ahead of a signed link's expiry; see keepNativeLinkFresh(). */
  private nativeReopen: ReturnType<typeof setTimeout> | null = null;

  /**
   * deliveryPath, when given, is a gateway-relative path from the gateway's own
   * delivery list — that is how a CDN-backed playlist gets used instead of the
   * origin one. Without it this falls back to the origin playlist, which is
   * still correct, just served from our own bandwidth.
   */
  constructor(
    private readonly signaling: SignalingClient,
    private readonly deliveryPath?: string,
    private readonly targetS?: number,
    /**
     * The delivery's ladder. On hls.js the master playlist already lists the
     * same rungs as levels; this is what names them (matched by height) and
     * what native playback switches between. Empty: no ladder, nothing changes.
     */
    private readonly renditions: readonly MebiusRendition[] = [],
    /** Shared with the player and every other route; see QualityPrefs. */
    private readonly prefs: QualityPrefs = defaultQualityPrefs(),
  ) {}

  onQualityChanged(cb: (change: QualityChange) => void): void {
    this.qualityCb = cb;
  }

  onQualitiesChanged(cb: () => void): void {
    this.qualitiesCb = cb;
  }

  /** Allowed rungs the playlist actually carries, once hls.js has read it. */
  qualities(): readonly MebiusQuality[] {
    if (this.renditions.length === 0) return [];
    const levels = this.hls?.levels ?? [];
    return allowedRungs(this.renditions, this.prefs.allowed)
      .filter((r) => levels.length === 0 || levels.some((l) => l.height === r.height))
      .map(toQuality);
  }

  currentQuality(): QualityChange {
    if (!this.hls) {
      return { id: this.nativeRung()?.id ?? null, auto: pinnedRung(this.renditions, this.prefs) === null };
    }
    const height = this.hls.levels?.[this.hls.currentLevel]?.height;
    return { id: this.renditions.find((r) => r.height === height)?.id ?? null, auto: this.level === -1 };
  }

  /**
   * hls.js switches level in place and without flushing what is buffered:
   * `nextLevel` for a pick, `loadLevel = -1` to hand back to ABR. A changed
   * allowed set reloads the master with its new `q` filter instead. Native
   * playback has no level API, so there the element is pointed at the rung's
   * own playlist, or back at the master for auto.
   */
  async applyQuality(): Promise<void> {
    if (this.renditions.length === 0 || !this.video) return;
    if (!this.hls) return this.reopenNative();
    const url = this.masterUrl();
    if (url !== this.loadedUrl) {
      // MANIFEST_PARSED re-applies the cap and any pick to the new level list.
      this.loadedUrl = url;
      this.hls.loadSource(url);
      return;
    }
    this.applyCap();
    const level = this.pinnedLevel();
    if (level === this.level) return;
    this.level = level;
    if (level === -1) this.hls.loadLevel = -1;
    else this.hls.nextLevel = level;
    // Announces the new mode now; LEVEL_SWITCHED announces again once the
    // picture actually changes rung.
    this.announce();
  }

  onEnded(cb: () => void): void {
    this.endedCb = cb;
  }

  onBuffering(cb: () => void): void {
    this.bufferingCb = cb;
  }

  async start(streamId: string, video: HTMLVideoElement): Promise<void> {
    this.video = video;
    this.url = this.deliveryPath
      ? this.signaling.deliveryUrl(this.deliveryPath)
      : this.signaling.scalePlaylistUrl(streamId);
    this.level = -1;
    this.announced = "";
    this.requestedAt = 0;
    this.answered = false;

    // Same reason as the FLV route: every candidate shares one element, so a
    // failed attempt's listeners must not outlive it.
    this.listeners = new AbortController();
    const { signal } = this.listeners;
    video.addEventListener("ended", () => this.endedCb?.(), { signal });
    video.addEventListener("waiting", () => this.bufferingCb?.(), { signal });

    // Media Source first, native second — NOT the other way round.
    //
    // The check used to be `if (video.canPlayType("application/vnd.apple.mpegurl"))`,
    // and Chromium answers "maybe" to that. "maybe" is a legal answer meaning
    // "I might, ask me again with codecs", and Chromium says it while being
    // unable to play a playlist at all — so this route assigned video.src and
    // died with "NotSupportedError: Failed to load because no supported source
    // was found", on the browser most viewers use. Asking the library whether
    // it can drive this browser is a direct question with a direct answer;
    // canPlayType is neither.
    let Hls: HlsModule["default"] | null = null;
    try {
      Hls = (await import("hls.js")).default;
    } catch {
      // Bundling or network problem. Native is then the only chance, and Safari
      // is exactly the browser where it works.
      Hls = null;
    }
    // stop() landed during the import: attaching now would outlive it.
    if (signal.aborted) return;

    if (!Hls?.isSupported()) {
      if (!video.canPlayType("application/vnd.apple.mpegurl")) {
        throw mebiusError("CONNECTION_FAILED", "Scale playback is not supported in this browser.");
      }
      // Native playback takes the URL once and re-fetches the playlist itself,
      // with no hook to re-stamp it — so a token refresh cannot reach this path.
      // A session here lives as long as its token, which is why the gateway-side
      // credential lifetime still matters for browsers that land on it. A short
      // path-signed CDN link is handled by keepNativeLinkFresh() below.
      if (this.renditions.length > 0) {
        // A pinned rung the vendor never produced fails to load; drop the pin,
        // not the route, and go back to the master.
        video.addEventListener(
          "error",
          () => {
            if (!pinnedRung(this.renditions, this.prefs)) return;
            this.prefs.selected = "auto";
            void this.reopenNative();
          },
          { signal },
        );
      }
      video.src = this.nativeUrl();
      this.mutedByPolicy = (await playWithAutoplayFallback(video)).mutedByPolicy;
      if (this.deliveryPath) void this.keepNativeLinkFresh(video, signal);
      return;
    }

    // No forced lowLatencyMode: it is for LL-HLS playlists (EXT-X-PART), and
    // asserting it against an ordinary playlist makes hls.js wait for parts that
    // never arrive. hls.js turns it on by itself when the playlist advertises it.
    //
    // maxLiveSyncPlaybackRate lets hls.js catch up by playing fast when it has
    // drifted behind the live edge. Default is 1 — no catching up ever, so every
    // stall becomes permanent added latency for the rest of the session.
    //
    // 1.1, not 1.5. Catch-up is a pitch shift on the audio, and 1.5 is a 50%
    // one: viewers hear it as chipmunk speech, which is worse than the latency it
    // buys back. It also fights itself on an LL-HLS playlist, where the target is
    // PART-HOLD-BACK (0.5s here) — any network jitter reads as "behind", so the
    // player spends the session alternating between sprinting and starving.
    // 1.1 is inaudible and still recovers a 2s drift in ~20s.
    // Everything else is left at hls.js defaults on purpose: it already reads the
    // server's own HOLD-BACK / PART-HOLD-BACK target from the playlist, and a
    // number guessed here would only override a value the server measured.
    // Manifest retry, because a 404 on the playlist is usually a TIMING answer,
    // not a permanent one: a CDN edge only packages HLS once ingest has produced
    // segments, so a viewer who joins in the first ~10s of a stream asks for a
    // playlist that does not exist yet. hls.js defaults to 1 retry, which turns
    // that warm-up window into a hard candidate failure. 5 retries with backoff
    // capped at 2s covers ~10s of warm-up and costs nothing once the edge is hot.
    // See retryWarmupNotFound for why the predicate is mandatory, not decoration.
    this.links?.stop();
    const links = new SignedLinks(originOf(this.url ?? ""), (url) => withCurrentToken(url, this.signaling.accessToken()));
    this.links = links;
    const hls = new Hls({
      maxLiveSyncPlaybackRate: 1.1,
      loader: tokenRestampingLoader(Hls, () => this.signaling.accessToken(), links),
      // Only when the app actually asked. Left alone, the library follows the
      // playlist's own HOLD-BACK, which the server measured from the segments it
      // is producing — a number guessed here would only override a real one.
      ...(this.targetS === undefined ? {} : { liveSyncDuration: this.targetS }),
      manifestLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 10_000,
          maxLoadTimeMs: 20_000,
          timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
          errorRetry: {
            maxNumRetry: 5,
            retryDelayMs: 500,
            maxRetryDelayMs: 2_000,
            shouldRetry: (cfg, retryCount, _isTimeout, res, retry) =>
              retryWarmupNotFound(cfg, retryCount, res, retry),
          },
        },
      },
    });
    this.hls = hls;
    // The playlist arriving is the answer; a slow first segment after it is not
    // a dead route. Registered before the handlers below, which some test
    // doubles key by event.
    hls.on(Hls.Events.MANIFEST_LOADED, () => {
      this.answered = true;
    });
    hls.on(Hls.Events.ERROR, (_evt, data) => {
      // An HTTP status is an answer too: a 404 here is the edge warming up,
      // which the manifest retry above is for, not an unreachable edge.
      if ((data.response?.code ?? 0) >= 100) this.answered = true;
      // A pinned rung the vendor never produced (the source was smaller than
      // it) answers 403/404 on its playlist: drop the pin, not the route. Only
      // a playlist that never loaded: a segment 404, an expired-token 403, or
      // a live refresh failing on a level that did load is not that.
      if (
        this.level !== -1 &&
        data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR &&
        isMissingRung(data.response?.code) &&
        !hls.levels[data.level ?? -1]?.details
      ) {
        this.prefs.selected = "auto";
        void this.applyQuality();
        return;
      }
      if (data.fatal) this.bufferingCb?.();
    });
    if (this.renditions.length > 0) {
      // Levels only exist once the master is parsed; a cap or pick made before
      // that (or carried over from a previous open) is applied here. loadLevel
      // pins from the first fragment without a switch.
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        this.applyCap();
        this.level = this.pinnedLevel();
        hls.loadLevel = this.level;
        this.announce();
        // A reloaded master (a changed allowed set) can list different rungs.
        this.qualitiesCb?.();
      });
      hls.on(Hls.Events.LEVEL_SWITCHED, () => this.announce());
    }
    const url = this.masterUrl();
    this.loadedUrl = url;
    this.requestedAt = Date.now();
    hls.loadSource(url);
    hls.attachMedia(video);
    this.mutedByPolicy = (await playWithAutoplayFallback(video)).mutedByPolicy;
  }

  /**
   * The playlist to open. With an allowed set on a laddered delivery it carries
   * `q=<ids>`, and the gateway leaves every other variant out of the master —
   * so auto cannot pick a rung the app ruled out, on hls.js and Safari alike.
   * Without a ladder this is exactly the address it always was.
   */
  private masterUrl(): string {
    const url = this.url ?? "";
    if (this.renditions.length === 0 || !this.prefs.allowed) return url;
    const ids = allowedRungs(this.renditions, this.prefs.allowed).map((r) => r.id);
    if (ids.length === this.renditions.length) return url;
    return `${url}${url.includes("?") ? "&" : "?"}q=${encodeURIComponent(ids.join(","))}`;
  }

  /** hls.js level of the pick, matched by height; -1 under auto or when the pick is not listed. */
  private pinnedLevel(): number {
    const height = pinnedRung(this.renditions, this.prefs)?.height;
    if (height === undefined) return -1;
    return this.hls?.levels?.findIndex((l) => l.height === height) ?? -1;
  }

  /** `autoLevelCapping` = the highest level within the cap (the lowest if none fits). */
  private applyCap(): void {
    const levels = this.hls?.levels;
    if (!this.hls || !levels?.length || this.renditions.length === 0) return;
    const max = this.prefs.maxHeight;
    const byHeight = levels.map((l, i) => ({ height: l.height, i })).sort((a, b) => b.height - a.height);
    this.hls.autoLevelCapping = Number.isFinite(max)
      ? (byHeight.find((l) => l.height <= max) ?? byHeight[byHeight.length - 1]!).i
      : -1;
  }

  private announce(): void {
    const change = this.currentQuality();
    const key = `${change.id}|${change.auto}`;
    if (key === this.announced) return;
    this.announced = key;
    this.qualityCb?.(change);
  }

  /**
   * The rung native playback should be pinned to, or `null` for the master.
   * Native ABR cannot be capped, so under auto a cap below the top allowed rung
   * pins the highest rung under it instead — no ABR, but never above the cap.
   */
  private nativeRung(): MebiusRendition | null {
    if (this.renditions.length === 0) return null;
    const top = allowedRungs(this.renditions, this.prefs.allowed)[0]!;
    if (!pinnedRung(this.renditions, this.prefs) && top.height <= this.prefs.maxHeight) return null;
    return pickRung(this.renditions, this.prefs);
  }

  private nativeUrl(): string {
    const rung = this.nativeRung();
    return rung ? this.signaling.deliveryUrl(rung.path) : this.masterUrl();
  }

  /** nativeUrl() with the play token the session holds now (the address was built at start()). */
  private currentNativeUrl(): string {
    return withCurrentToken(this.nativeUrl(), this.signaling.accessToken());
  }

  /** Native only: point the element at the playlist the selection now calls for. */
  private async reopenNative(): Promise<void> {
    const video = this.video;
    if (!video || !this.url || this.renditions.length === 0) return;
    const next = this.currentNativeUrl();
    // Compared without the token: a renewed play token alone is no reason to reload.
    if (withCurrentToken(video.src, "") !== withCurrentToken(next, "")) {
      video.src = next;
      try {
        this.mutedByPolicy = (await playWithAutoplayFallback(video)).mutedByPolicy;
      } catch {
        // Left to the player's stall watchdog, as on every other route.
      }
    }
    this.announce();
  }

  /**
   * Native only. The element cannot have its requests rewritten, and WebKit
   * keeps re-requesting the link a redirect ended on: past a path-signed link's
   * `expires` the playlist answers 403 and the picture freezes, with no error
   * event, until the stall watchdog reconnects. So one look at where the
   * gateway sends this address (one extra request per open; two more only if
   * it fails). A path-signed link gets the element pointed at the gateway
   * again, with the current play token, shortly before each link expires: a
   * short rebuffer back at the live edge instead of a freeze. Anything else
   * gets nothing more.
   */
  private async keepNativeLinkFresh(video: HTMLVideoElement, signal: AbortSignal, attempt = 0): Promise<void> {
    let link: ReturnType<typeof parseSignedLink>;
    try {
      const res = await lookUp(this.currentNativeUrl(), signal);
      if (!res.ok) throw new Error(`status ${res.status}`);
      link = parseSignedLink(res.url);
    } catch {
      // No answer, or a refusal: look again a little later, twice at most.
      // Stopped: nothing. Playback itself is untouched either way.
      if (attempt < 2) this.armNative(signal, NATIVE_LOOK_RETRY_MS, () => this.keepNativeLinkFresh(video, signal, attempt + 1));
      return;
    }
    // The gateway minted the link just now, so this is its lifetime; every
    // re-open gets a fresh one just as long. One that looks expired already
    // (a client clock running ahead) cannot be timed: left to the watchdog.
    if (!link) return;
    const lifeMs = link.expiresMs - Date.now();
    if (lifeMs <= 0) return;
    const reopen = (): void => {
      // A viewer who paused is left alone; resuming past expiry stalls, and
      // the watchdog reconnects, as before.
      if (!video.paused) {
        video.src = this.currentNativeUrl();
        playWithAutoplayFallback(video).then(
          (outcome) => {
            this.mutedByPolicy = outcome.mutedByPolicy;
          },
          // Left to the player's stall watchdog, as on every other route.
          () => {},
        );
      }
      this.armNative(signal, refreshDelayMs(Date.now() + lifeMs, Date.now(), Math.random()), reopen);
    };
    this.armNative(signal, refreshDelayMs(link.expiresMs, Date.now(), Math.random()), reopen);
  }

  /** Native only: run `fn` after `delayMs` unless stopped; one pending at a time. */
  private armNative(signal: AbortSignal, delayMs: number, fn: () => void): void {
    if (signal.aborted) return;
    if (this.nativeReopen) clearTimeout(this.nativeReopen);
    this.nativeReopen = setTimeout(() => {
      this.nativeReopen = null;
      if (!signal.aborted) fn();
    }, delayMs);
  }

  /** Native playback reports nothing before the picture; it never counts as unanswered. */
  unansweredMs(): number {
    return this.answered || !this.requestedAt ? 0 : Date.now() - this.requestedAt;
  }

  /** True when playback only started because the element had to be muted. */
  mutedByPolicy = false;

  async stop(): Promise<void> {
    this.listeners?.abort();
    this.listeners = null;
    this.links?.stop();
    this.links = null;
    if (this.nativeReopen) clearTimeout(this.nativeReopen);
    this.nativeReopen = null;
    this.hls?.destroy();
    this.hls = null;
    this.url = null;
    this.loadedUrl = null;
    if (this.video) {
      this.video.removeAttribute("src");
      this.video.load();
    }
    this.video = null;
  }

  async getStats(): Promise<PlaybackStats | null> {
    if (!this.video) return null;
    const level = this.hls?.levels?.[this.hls.currentLevel];
    return {
      bitrateKbps: level ? Math.round(level.bitrate / 1000) : 0,
      framesPerSecond: 0,
    };
  }

  /**
   * hls.js exposes `playingDate` straight from the segment the element is
   * currently rendering, derived from the playlist's `EXT-X-PROGRAM-DATE-TIME`
   * (MediaMTX writes it). Safari's native player has no such property, but
   * `getStartDate()` (the wall-clock time of the playlist's first segment) plus
   * elapsed `currentTime` is the same clock by construction.
   */
  playheadEpochMs(): number | null {
    if (this.hls) return this.hls.playingDate?.getTime() ?? null;
    // getStartDate() is a real, shipped HTMLMediaElement method (used by Safari
    // for exactly this) that TS's bundled DOM lib does not declare.
    const video = this.video as (HTMLVideoElement & { getStartDate?: () => Date }) | null;
    if (video?.getStartDate) {
      const start = video.getStartDate().getTime();
      if (Number.isFinite(start)) return start + video.currentTime * 1000;
    }
    return null;
  }
}
