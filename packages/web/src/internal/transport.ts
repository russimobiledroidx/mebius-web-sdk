/**
 * INTERNAL — transport interfaces + auto-selection.
 *
 * The public API never names a transport; it only asks for a playback *mode*.
 * This factory maps a mode to the right hidden delivery mechanism.
 */
import type {
  BroadcastStats,
  MebiusDelivery,
  MebiusQuality,
  MebiusRendition,
  PlaybackMode,
  PlaybackRoute,
  PlaybackStats,
  QualityChange,
} from "../types.js";
import type { SignalingClient } from "./signaling.js";
import { WhipPublishTransport } from "./publish-transport.js";
import { WhepViewTransport, DEFAULT_REALTIME_TARGET_MS } from "./ll-view-transport.js";
import { HlsViewTransport } from "./scale-view-transport.js";
import { FlvViewTransport } from "./balanced-view-transport.js";

/** Hidden transport that sends a captured stream to the gateway. */
export interface PublishTransport {
  start(streamId: string, stream: MediaStream): Promise<void>;
  stop(): Promise<void>;
  getStats(): Promise<BroadcastStats | null>;
  /** Swap the outgoing video track in place (e.g. on camera switch). */
  replaceVideoTrack(track: MediaStreamTrack | null): Promise<void>;
}

/**
 * Wire name of a playback transport, reported with telemetry.
 *
 * The dashboard has a "player" column and nothing ever filled it — the SDK sent
 * no such field, so the backend defaulted every viewer session to `flv_js`
 * whatever had actually played it. The route chosen is exactly the sort of
 * thing that explains a bad session, so it is worth one string per batch.
 */
export type ViewTransportKind = "whep" | "flv_js" | "hls";

/** Hidden transport that renders a remote stream into a video element. */
export interface ViewTransport {
  /** Which mechanism this is, for telemetry. Never shown to the viewer. */
  readonly kind: ViewTransportKind;
  /** Which delivery route this transport serves. Set by the candidate factory. */
  route?: PlaybackRoute;
  /**
   * stop() may land while start() is still pending (the viewer left during the
   * first seconds). start() must then leave nothing attached or downloading:
   * the player does not call stop() a second time, because by then the element
   * may belong to the app's next player.
   */
  start(streamId: string, video: HTMLVideoElement): Promise<void>;
  stop(): Promise<void>;
  getStats(): Promise<PlaybackStats | null>;
  /**
   * How long, in ms, this route's first request has been out without ANY
   * answer from its server — no HTTP status, no metadata, no media byte. 0
   * before the request went out and once anything came back.
   *
   * This is what tells "unreachable" from "slow": a CDN edge that never answers
   * is abandoned early (see the player), while one that answered and is still
   * downloading a long first segment keeps its full first-frame budget.
   * Optional: a route without it simply gets the full budget.
   */
  unansweredMs?(): number;
  /** Fired by the transport when playback reaches its natural end. */
  onEnded(cb: () => void): void;
  /** Fired when the transport (re)enters a buffering state. */
  onBuffering(cb: () => void): void;
  /**
   * Wall-clock time (Unix ms) the viewer is currently watching, if this route
   * can produce one. Captions compare this against the engine's `epochMs` to
   * decide when a segment is due — `video.currentTime` cannot be used for that,
   * it counts from the start of playback, not from a shared clock.
   *
   * Absent (rather than a guess) on a route with no such signal: showing a
   * caption at the wrong moment is worse than showing it late.
   */
  playheadEpochMs?(): number | null;
  /**
   * Rendition ladder control. Present only on routes that can carry one, and
   * every one of them answers "nothing to choose" (an empty list, a no-op set)
   * when the delivery came without renditions — so a route with no ladder
   * behaves exactly as it did before ladders existed.
   */
  qualities?(): readonly MebiusQuality[];
  currentQuality?(): QualityChange;
  /**
   * The player changed the shared {@link QualityPrefs}; act on them now. A no-op
   * without a ladder or when nothing on screen has to change. Before start()
   * there is nothing to do: start() reads the prefs itself.
   */
  applyQuality?(): Promise<void>;
  onQualityChanged?(cb: (change: QualityChange) => void): void;
  /** The list qualities() returns changed on its own, e.g. a reloaded playlist. */
  onQualitiesChanged?(cb: () => void): void;
}

/**
 * The viewer's quality choices, owned by the player and SHARED by reference with
 * every candidate route. Shared rather than copied so a pick, a cap or an allowed
 * set survives a failover or a recovery reopen with no bookkeeping: whichever
 * route opens next reads the same object.
 */
export interface QualityPrefs {
  /** `"auto"` or a rung id. A pick overrides the cap; the cap only limits auto. */
  selected: string;
  /** Cap for auto, in pixels of height; `Infinity` for none. */
  maxHeight: number;
  /** Rung ids the viewer may get; `null` for all. */
  allowed: readonly string[] | null;
}

export function defaultQualityPrefs(): QualityPrefs {
  return { selected: "auto", maxHeight: Infinity, allowed: null };
}

/** Public shape of a rung: the path stays internal. */
export function toQuality(r: MebiusRendition): MebiusQuality {
  return { id: r.id, label: r.id, height: r.height, bitrateKbps: r.bitrateKbps };
}

/**
 * The rungs the viewer may get, highest first. Ids not on the ladder are
 * ignored, and an allowed set that matches nothing means "all" — an app that
 * names rungs this stream lacks must still get a picture.
 */
export function allowedRungs(
  ladder: readonly MebiusRendition[],
  allowed: readonly string[] | null,
): MebiusRendition[] {
  const desc = [...ladder].sort((a, b) => b.height - a.height);
  const kept = allowed ? desc.filter((r) => allowed.includes(r.id)) : [];
  return kept.length > 0 ? kept : desc;
}

/** The manually picked rung, or `null` under auto — or when the pick is not on offer here. */
export function pinnedRung(ladder: readonly MebiusRendition[], prefs: QualityPrefs): MebiusRendition | null {
  if (prefs.selected === "auto") return null;
  return allowedRungs(ladder, prefs.allowed).find((r) => r.id === prefs.selected) ?? null;
}

/**
 * The rung to open: the pick, or under auto the highest allowed rung that fits
 * the cap — the lowest allowed when none does, since a cap below the whole
 * ladder still has to play something. `null` means no ladder: open the
 * delivery's own path.
 */
export function pickRung(ladder: readonly MebiusRendition[], prefs: QualityPrefs): MebiusRendition | null {
  const pinned = pinnedRung(ladder, prefs);
  if (pinned) return pinned;
  const rungs = allowedRungs(ladder, prefs.allowed);
  return rungs.find((r) => r.height <= prefs.maxHeight) ?? rungs[rungs.length - 1] ?? null;
}

/** True for the statuses a rung the vendor never produced answers with. */
export function isMissingRung(status: number | undefined): boolean {
  return status === 403 || status === 404;
}

export function createPublishTransport(
  signaling: SignalingClient,
  maxBitrateKbps?: number,
  iceServers?: readonly RTCIceServer[],
): PublishTransport {
  return new WhipPublishTransport(signaling, maxBitrateKbps, iceServers);
}

/**
 * Delivery kinds the gateway may offer. Neutral by design — the gateway names
 * an intent ("fast", "wide"), never a protocol, and this module is the only
 * place that decides which transport serves which intent. That is what lets the
 * gateway change protocol without an SDK release.
 */
const KIND_FAST = "fast";
const KIND_WIDE = "wide";
const KIND_LOCAL = "local";

/** Routes served through the CDN. They share one edge: when one cannot reach it, neither can the other. */
export const CDN_ROUTES: readonly PlaybackRoute[] = [KIND_FAST, KIND_WIDE];

function onRoute<T extends ViewTransport>(t: T, route: PlaybackRoute): T {
  t.route = route;
  return t;
}

/** True when this browser can play a Media-Source-based stream (not iOS Safari). */
function canPlayBuffered(): boolean {
  return typeof MediaSource !== "undefined";
}

function transportFor(
  { kind, path, renditions = [] }: MebiusDelivery,
  signaling: SignalingClient,
  targetLatencyMs: number | undefined,
  prefs: QualityPrefs,
): ViewTransport | null {
  const targetS = targetLatencyMs === undefined ? undefined : targetLatencyMs / 1000;
  if (kind === KIND_FAST)
    return canPlayBuffered()
      ? onRoute(new FlvViewTransport(signaling, path, targetS, renditions, prefs), kind)
      : null;
  if (kind === KIND_WIDE || kind === KIND_LOCAL)
    return onRoute(new HlsViewTransport(signaling, path, targetS, renditions, prefs), kind);
  // An unknown kind is a newer gateway talking to an older SDK. Skip it rather
  // than guess: the list is ordered, so the next entry is the intended fallback.
  return null;
}

/**
 * Ordered list of transports to try for a playback mode, most-preferred first.
 *
 * Returning a LIST rather than one transport is the whole point: a transport can
 * connect and still deliver no frames (a CDN edge with no ingest yet, MSE
 * failing mid-init, WebRTC reporting `connected` with zero frames). The player
 * walks this list on a watchdog, so a dead first choice degrades instead of
 * showing a black frame.
 *
 * `deliveries` comes from the gateway and is already in the gateway's preferred
 * order; ordering policy therefore lives server-side, not here.
 *
 * `targetLatencyMs` is passed to every candidate rather than to one of them: a
 * route failover must not also silently change how much delay the viewer agreed
 * to trade for a steady picture.
 */
export function createViewCandidates(
  mode: PlaybackMode,
  signaling: SignalingClient,
  deliveries: readonly MebiusDelivery[] = [],
  targetLatencyMs?: number,
  prefs: QualityPrefs = defaultQualityPrefs(),
): ViewTransport[] {
  const fromGateway = (kinds: readonly string[]): ViewTransport[] =>
    deliveries
      .filter((d) => kinds.includes(d.kind))
      .map((d) => transportFor(d, signaling, targetLatencyMs, prefs))
      .filter((t): t is ViewTransport => t !== null);

  // Every mode ends with the origin playlist, reachable with no delivery list at
  // all. Without this, a caller that never passes `deliveries` (every 0.x
  // integration today) would get an empty candidate list and fail to play.
  // A list that leaves `local` out is a CDN-only tenant whose token the origin
  // refuses: it gets no origin, so a slow CDN is retried rather than abandoned.
  const originFallback =
    deliveries.length === 0 || deliveries.some((d) => d.kind === KIND_LOCAL)
      ? [
          onRoute(
            new HlsViewTransport(
              signaling,
              undefined,
              targetLatencyMs === undefined ? undefined : targetLatencyMs / 1000,
            ),
            KIND_LOCAL,
          ),
        ]
      : [];
  const allKinds = [KIND_FAST, KIND_WIDE, KIND_LOCAL];

  switch (mode) {
    case "low-latency":
      // The real-time pull is not in `deliveries` — it is signaled, not fetched.
      return [
        onRoute(new WhepViewTransport(signaling, targetLatencyMs ?? DEFAULT_REALTIME_TARGET_MS), "realtime"),
        ...fromGateway(allKinds),
        ...originFallback,
      ];
    case "balanced":
      return [...fromGateway(allKinds), ...originFallback];
    case "scale":
      return [...fromGateway([KIND_WIDE, KIND_LOCAL]), ...originFallback];
    case "auto":
      // Take the gateway ordering verbatim: it knows which paths are actually
      // serving and what each one costs to serve.
      return [...fromGateway(allKinds), ...originFallback];
  }
}

/**
 * Single-transport selection, kept for callers written against 0.1/0.2.
 * @deprecated Use {@link createViewCandidates} — a single transport cannot fall
 * back, so a dead delivery becomes a black frame.
 */
export function createViewTransport(
  mode: PlaybackMode,
  signaling: SignalingClient,
): ViewTransport {
  return createViewCandidates(mode, signaling)[0]!;
}
