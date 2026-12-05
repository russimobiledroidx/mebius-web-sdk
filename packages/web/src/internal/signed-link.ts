/**
 * INTERNAL — keeps a path-signed CDN link fresh for one playback session.
 *
 * Some CDNs (Bunny) sign a whole stream directory in the URL PATH:
 *
 *   https://{host}/bcdn_token=HS256-…&token_path=%2Fo%2F{stream}%2F&expires={unix}/o/{stream}/index.m3u8
 *
 * The gateway hands that out as a 302 from `/d/wide/…`. Relative playlist and
 * segment URLs resolve under the signed prefix, so they all carry it — and they
 * all start failing (403) the moment `expires` passes. On web that link lives
 * only minutes, while hls.js keeps re-requesting the playlist it was redirected
 * to for the whole watch. So, per signed directory:
 *
 *  - before `expires`, ask the gateway again (with the current play token) and
 *    take the link the redirect ends on;
 *  - move every later request in that directory onto the newest link;
 *  - on a 403, refresh at once and retry that one request.
 *
 * A URL that is not a path-signed link is never touched: no timer, no request,
 * no rewrite. Links are credentials: nothing here logs them.
 */
/** Refresh this long before a link expires (less for a link shorter than 2 min). */
const REFRESH_LEAD_MS = 60_000;
/** Spread on top of the lead, so a room that joined together does not refresh together. */
const REFRESH_JITTER_MS = 30_000;
/** At most one refresh per directory this often, however many requests are refused. */
const MIN_REFRESH_GAP_MS = 15_000;
/**
 * For a link that already looks expired on arrival: the client clock runs
 * ahead and its expiry cannot be read, so refresh on a steady beat instead.
 */
const SKEWED_REFRESH_MS = 60_000;
/** A link claiming a longer life than this is not one the gateway minted. */
const MAX_LINK_LIFE_MS = 24 * 3600_000;
/** A refresh (or look at a redirect) that has not answered by now has failed. */
export const LOOKUP_TIMEOUT_MS = 10_000;
/** Directories tracked at once; a ladder has a handful. */
const MAX_DIRECTORIES = 8;

export interface SignedLink {
  /** `https://host` */
  origin: string;
  /** The signed first path segment, `bcdn_token=…&expires=…`, without slashes. */
  segment: string;
  /** The directory the signature covers (`token_path`), e.g. `/o/s1/`. */
  dir: string;
  expiresMs: number;
}

/** The signature in the first path segment of `url`, or null for any other URL. */
export function parseSignedLink(url: string): SignedLink | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const segment = /^\/(bcdn_token=[^/]*)\//.exec(parsed.pathname)?.[1];
  if (!segment) return null;
  const params = new URLSearchParams(segment);
  const dir = params.get("token_path");
  const expires = Number(params.get("expires"));
  if (!dir || !Number.isInteger(expires) || expires <= 0) return null;
  if (expires * 1000 - Date.now() > MAX_LINK_LIFE_MS) return null;
  return { origin: parsed.origin, segment, dir, expiresMs: expires * 1000 };
}

/**
 * When to refresh a link expiring at `expiresMs`: REFRESH_LEAD_MS ahead plus
 * up to REFRESH_JITTER_MS (`random` in [0, 1]), both capped to a share of the
 * time left so a short link is refreshed while still valid, and never sooner
 * than MIN_REFRESH_GAP_MS. A link that already looks expired (a client clock
 * running ahead) is refreshed every SKEWED_REFRESH_MS rather than in a loop.
 */
export function refreshDelayMs(expiresMs: number, nowMs: number, random: number): number {
  const left = expiresMs - nowMs;
  if (left <= 0) return SKEWED_REFRESH_MS;
  const lead = Math.min(REFRESH_LEAD_MS, left / 2);
  const jitter = random * Math.min(REFRESH_JITTER_MS, left / 4);
  return Math.max(left - lead - jitter, MIN_REFRESH_GAP_MS);
}

interface Directory {
  /** Newest link known for this directory. */
  link: SignedLink;
  /** The gateway address whose redirect led here: what a refresh asks again. */
  source: string;
  /** Requested since the last refresh; a directory nobody asks for is left to lapse. */
  used: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  inflight: Promise<boolean> | null;
  lastRefreshAt: number;
}

const keyOf = (link: SignedLink) => link.origin + link.dir;

/** `scheme://host[:port]` of `url`, or "" when it does not parse. */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/**
 * fetch() that gives up after LOOKUP_TIMEOUT_MS or when `signal` aborts. Its
 * redirects are followed: a cross-origin redirect hides its Location, but the
 * response says which URL it ended on.
 */
export async function lookUp(url: string, signal: AbortSignal): Promise<Response> {
  const ctl = new AbortController();
  const cancel = () => ctl.abort();
  if (signal.aborted) cancel();
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, LOOKUP_TIMEOUT_MS);
  try {
    const res = await fetch(url, { cache: "no-store", signal: ctl.signal });
    // Only where it ended matters; the body (a short playlist) is not read.
    void res.body?.cancel().catch(() => {});
    return res;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export class SignedLinks {
  private readonly dirs = new Map<string, Directory>();
  private readonly abort = new AbortController();

  /**
   * Only a redirect from `gatewayOrigin` starts tracking a directory, so a
   * refresh (which carries the play token) only ever goes back to the gateway.
   * `restamp` puts the session's current play token on a gateway address.
   */
  constructor(
    private readonly gatewayOrigin: string,
    private readonly restamp: (gatewayUrl: string) => string,
  ) {}

  /** `url` on the newest link known for its directory; any other URL unchanged. */
  rewrite(url: string): string {
    const link = parseSignedLink(url);
    const dir = link && this.dirs.get(keyOf(link));
    if (!link || !dir) return url;
    dir.used = true;
    if (!dir.timer) this.schedule(dir);
    if (dir.link.expiresMs <= link.expiresMs) return url;
    // Same origin (the directory key): only the signed first path segment changes.
    const next = new URL(url);
    next.pathname = `/${dir.link.segment}${next.pathname.slice(link.segment.length + 1)}`;
    return next.toString();
  }

  /**
   * A response arrived. When the gateway redirected `requestUrl` to a signed
   * link, that directory is now tracked, refreshable through `requestUrl`.
   */
  seen(requestUrl: string, responseUrl: string | undefined): void {
    const link = responseUrl ? parseSignedLink(responseUrl) : null;
    if (!link || this.abort.signal.aborted) return;
    const key = keyOf(link);
    const dir = this.dirs.get(key);
    if (dir) {
      this.adopt(dir, link);
    } else if (this.dirs.size < MAX_DIRECTORIES && originOf(requestUrl) === this.gatewayOrigin) {
      // First redirect from the gateway into this directory: refreshes ask the same address again.
      const fresh: Directory = { link, source: requestUrl, used: true, timer: null, inflight: null, lastRefreshAt: 0 };
      this.dirs.set(key, fresh);
      this.schedule(fresh);
    }
  }

  /** True when a 403 on `url` can be answered with a refresh. Synchronous on purpose. */
  owns(url: string): boolean {
    const link = parseSignedLink(url);
    return !!link && this.dirs.has(keyOf(link));
  }

  /**
   * `url` was refused. Returns it on a newer link (refreshing first if none is
   * known yet), or null when there is none to be had. Concurrent calls share
   * one refresh; a directory is refreshed at most once per MIN_REFRESH_GAP_MS.
   */
  async renew(url: string): Promise<string | null> {
    const link = parseSignedLink(url);
    const dir = link && this.dirs.get(keyOf(link));
    if (!link || !dir) return null;
    if (dir.link.expiresMs <= link.expiresMs) await this.refresh(dir);
    if (this.abort.signal.aborted || dir.link.expiresMs <= link.expiresMs) return null;
    return this.rewrite(url);
  }

  /** Cancels every timer and any refresh in flight. Final. */
  stop(): void {
    this.abort.abort();
    for (const dir of this.dirs.values()) if (dir.timer) clearTimeout(dir.timer);
    this.dirs.clear();
  }

  private adopt(dir: Directory, link: SignedLink): boolean {
    if (link.expiresMs <= dir.link.expiresMs) return false;
    dir.link = link;
    this.schedule(dir);
    return true;
  }

  private schedule(dir: Directory, delayMs = refreshDelayMs(dir.link.expiresMs, Date.now(), Math.random())): void {
    if (this.abort.signal.aborted) return;
    if (dir.timer) clearTimeout(dir.timer);
    dir.timer = setTimeout(() => {
      dir.timer = null;
      // Not requested since the last refresh (a rung switched away from): let
      // it lapse. A later request re-arms it through rewrite().
      if (!dir.used) return;
      dir.used = false;
      const expiresMs = dir.link.expiresMs;
      void this.refresh(dir).then((ok) => {
        // Failed while the link still works: try again; past it, a refused
        // request's renew() takes over.
        if (!ok && dir.link.expiresMs === expiresMs && Date.now() < expiresMs) {
          dir.used = true;
          this.schedule(dir, MIN_REFRESH_GAP_MS);
        }
      });
    }, delayMs);
  }

  /** Ask the gateway again; true when it produced a newer link for this directory. */
  private refresh(dir: Directory): Promise<boolean> {
    if (dir.inflight) return dir.inflight;
    if (Date.now() - dir.lastRefreshAt < MIN_REFRESH_GAP_MS) return Promise.resolve(false);
    dir.lastRefreshAt = Date.now();
    // Cleared in a reaction, so always after the assignment below.
    const attempt = this.fetchLink(dir).finally(() => {
      dir.inflight = null;
    });
    dir.inflight = attempt;
    return attempt;
  }

  private async fetchLink(dir: Directory): Promise<boolean> {
    const key = keyOf(dir.link);
    try {
      const res = await lookUp(this.restamp(dir.source), this.abort.signal);
      const link = res.ok ? parseSignedLink(res.url) : null;
      return !!link && keyOf(link) === key && this.adopt(dir, link);
    } catch {
      // Network failure, timeout or stop(): no new link. The caller decides what next.
      return false;
    }
  }
}
