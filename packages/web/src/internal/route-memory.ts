/**
 * INTERNAL — which CDN routes this tab recently found unreachable.
 *
 * Some home networks are mapped by the CDN to an edge that never answers them,
 * while the origin route works fine. Finding that out costs a route walk, and
 * without a memory every play() — a room switch, a recovery — pays it again.
 * So a route that failed with no answer at all is remembered per gateway host
 * and kind for ROUTE_MEMORY_TTL_MS, and the player tries it last instead of
 * first. After the TTL it is tried first again, so a viewer whose network
 * recovers goes back to the CDN.
 *
 * sessionStorage: per tab, gone when the tab closes. Every access is guarded —
 * storage can be disabled, full, or throw on access in a sandboxed frame, and
 * none of that may stop a stream from playing.
 */

export const ROUTE_MEMORY_TTL_MS = 10 * 60_000;

const key = (host: string, kind: string) => `mebius.route-unreachable:${host}:${kind}`;

/** True when `kind` failed with no answer on `host` within the last TTL. */
export function isRememberedUnreachable(host: string, kind: string, nowMs = Date.now()): boolean {
  try {
    const at = Number(sessionStorage.getItem(key(host, kind)));
    return at > 0 && nowMs - at < ROUTE_MEMORY_TTL_MS;
  } catch {
    return false;
  }
}

export function rememberUnreachable(host: string, kind: string, nowMs = Date.now()): void {
  try {
    sessionStorage.setItem(key(host, kind), String(nowMs));
  } catch {
    // Not remembering only costs the next play() one route walk.
  }
}

export function forgetUnreachable(host: string, kind: string): void {
  try {
    sessionStorage.removeItem(key(host, kind));
  } catch {
    // As above.
  }
}
