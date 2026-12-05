import { SignedLinks, originOf } from "./internal/signed-link.js";
import { tokenRestampingLoader, withCurrentToken, type LoaderCtor } from "./internal/scale-view-transport.js";

export interface LinkRefresherOptions {
  /** The gateway the play session talks to (any URL on it). Only its redirects are tracked and refreshed. */
  gateway: string;
  /** The play token the session holds now (renewed by `getToken`). */
  token: () => string;
}

/**
 * The SDK player's request handling for an app that runs its own media engine
 * (for example a peer-assisted player): every request carries the current play
 * token, and a short-lived CDN link signed in its path is renewed through the
 * gateway before it expires.
 */
export interface MebiusLinkRefresher {
  /**
   * Wraps the engine's loader class. Gateway requests get the current token; a
   * redirect onto a path-signed link starts tracking that directory; later
   * requests move onto the newest link; a 403 on one is refreshed and retried once.
   */
  wrapLoader<T>(Base: T): T;
  /** `url` on the newest link known for its directory; any other URL unchanged. For requests the loader does not make. */
  rewrite(url: string): string;
  /** Cancels timers and any refresh in flight. Final. */
  stop(): void;
}

export function createLinkRefresher({ gateway, token }: LinkRefresherOptions): MebiusLinkRefresher {
  const links = new SignedLinks(originOf(gateway), (url) => withCurrentToken(url, token()));
  return {
    wrapLoader: <T>(Base: T) => tokenRestampingLoader(Base as unknown as LoaderCtor, token, links) as unknown as T,
    rewrite: (url) => links.rewrite(url),
    stop: () => links.stop(),
  };
}
