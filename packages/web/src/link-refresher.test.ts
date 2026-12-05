import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLinkRefresher } from "./index.js";

/**
 * An app that runs its own media engine (a peer-assisted player) gets the same
 * short-lived CDN link handling as the SDK's player, from the public surface.
 */

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const S = 1000;
const at = (ms: number) => Math.floor((T0 + ms) / S);
const GW = "https://gw.example";
const signed = (expires: number, tag: string, file = "index.m3u8") =>
  `https://ss.b-cdn.net/bcdn_token=HS256-${tag}&token_path=%2Fo%2Fs1%2F&expires=${expires}/o/s1/${file}`;

type Callbacks = {
  onSuccess: (r: { url?: string }, stats: unknown, ctx: { url: string }, d: unknown) => void;
  onError: (e: { code: number; text: string }, ctx: { url: string }, d: unknown, stats: unknown) => void;
};

class BaseLoader {
  context: { url: string } | null = null;
  callbacks: Callbacks | null = null;
  requested: string[] = [];
  load(context: { url: string }, _config: unknown, callbacks: Callbacks) {
    this.context = context;
    this.callbacks = callbacks;
    this.requested.push(context.url);
  }
  loadInternal() {
    this.requested.push(this.context!.url);
  }
  abort() {}
  destroy() {}
}

let token: string;
let fetched: string[];
let answer: string;
let refresher: ReturnType<typeof createLinkRefresher>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  token = "jwt1";
  fetched = [];
  answer = "";
  vi.stubGlobal("fetch", (url: string) => {
    fetched.push(url);
    return Promise.resolve({ ok: true, url: answer, body: { cancel: () => Promise.resolve() } });
  });
  refresher = createLinkRefresher({ gateway: GW, token: () => token });
});

afterEach(() => {
  refresher.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function load(Loader: new () => BaseLoader, url: string): BaseLoader {
  const loader = new Loader();
  loader.load({ url }, {}, { onSuccess: () => {}, onError: () => {} });
  return loader;
}

describe("createLinkRefresher", () => {
  it("wraps the app's loader: current play token, then fresh signed links before expiry", async () => {
    const Loader = refresher.wrapLoader(BaseLoader);
    token = "jwt2";
    const manifest = load(Loader, `${GW}/d/wide/s1?token=jwt1`);
    expect(manifest.requested).toEqual([`${GW}/d/wide/s1?token=jwt2`]);

    // The gateway redirected onto a 5-minute signed link: the directory is now tracked.
    manifest.callbacks!.onSuccess({ url: signed(at(300 * S), "A") }, {}, manifest.context!, null);
    answer = signed(at(525 * S), "B");
    await vi.advanceTimersByTimeAsync(226 * S);
    expect(fetched).toEqual([`${GW}/d/wide/s1?token=jwt2`]);

    // Requests the app makes outside the loader (peer engine HTTP, hash files) move too.
    expect(refresher.rewrite(signed(at(300 * S), "A", "7.ts.sha256"))).toBe(signed(at(525 * S), "B", "7.ts.sha256"));
    expect(load(Loader, signed(at(300 * S), "A", "7.ts")).requested).toEqual([signed(at(525 * S), "B", "7.ts")]);
  });

  it("leaves any other URL alone and stops for good", async () => {
    expect(refresher.rewrite("https://edge.example/live/s1/7.ts?wsSecret=x")).toBe("https://edge.example/live/s1/7.ts?wsSecret=x");
    const Loader = refresher.wrapLoader(BaseLoader);
    const manifest = load(Loader, `${GW}/d/wide/s1?token=jwt1`);
    manifest.callbacks!.onSuccess({ url: signed(at(300 * S), "A") }, {}, manifest.context!, null);
    refresher.stop();
    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(fetched).toEqual([]);
    expect(refresher.rewrite(signed(at(300 * S), "A", "7.ts"))).toBe(signed(at(300 * S), "A", "7.ts"));
  });
});
