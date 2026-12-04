import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignalingClient } from "./signaling.js";
import { HlsViewTransport } from "./scale-view-transport.js";
import { parseSignedLink, refreshDelayMs } from "./signed-link.js";

/**
 * A CDN link signed in its PATH (Bunny: `/bcdn_token=…&token_path=…&expires=…/`)
 * is a credential for a whole directory with a short life (5 minutes on web).
 * hls.js holds that link for the rest of the session, so the session has to move
 * onto a fresh one before it runs out, without the picture noticing.
 */

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const S = 1000;
const at = (ms: number) => Math.floor((T0 + ms) / S);

const CDN = "https://ss.b-cdn.net";
/** A path-signed link, in the engine's parameter order unless `docsOrder`. */
function signed(expires: number, tag: string, file = "index.m3u8", dir = "/o/s1/", docsOrder = false): string {
  const dirParam = encodeURIComponent(dir);
  const params = docsOrder
    ? `bcdn_token=HS256-${tag}&expires=${expires}&token_path=${dirParam}`
    : `bcdn_token=HS256-${tag}&token_path=${dirParam}&expires=${expires}`;
  return `${CDN}/${params}${dir}${file}`;
}

describe("parseSignedLink", () => {
  it("reads the directory and expiry of a path-signed link, in either parameter order", () => {
    for (const docsOrder of [false, true]) {
      const link = parseSignedLink(signed(1764936000, "abc_-x", "123.ts", "/o/s1_360p/", docsOrder));
      expect(link).toMatchObject({ origin: CDN, dir: "/o/s1_360p/", expiresMs: 1764936000 * S });
    }
  });

  it.each([
    ["gateway", "https://gw.example/d/wide/s1?token=jwt"],
    ["origin", "https://gw.example/live/s1/index.m3u8?token=jwt"],
    ["CDNetworks", "https://pull.cdn.example/app/s1.m3u8?wsSecret=abc&wsTime=1764936000"],
    ["query-string token", `${CDN}/o/s1/index.m3u8?token=HS256-x&token_path=%2Fo%2Fs1%2F&expires=1764936000`],
    ["no token_path", `${CDN}/bcdn_token=HS256-x&expires=1764936000/o/s1/index.m3u8`],
    ["no expires", `${CDN}/bcdn_token=HS256-x&token_path=%2Fo%2Fs1%2F/o/s1/index.m3u8`],
    ["not a URL", "not a url"],
    // Not something the gateway minted; trusting it would freeze the directory on it.
    ["expiry a year out", signed(at(365 * 86400 * S), "far")],
    ["expiry in milliseconds", signed(T0 + 300 * S, "ms")],
    ["fractional expiry", signed(at(300 * S) + 0.5, "frac")],
  ])("is null for anything else (%s)", (_name, url) => {
    expect(parseSignedLink(url)).toBeNull();
  });
});

describe("refreshDelayMs", () => {
  // 5 minutes: 60 s ahead of expiry, plus up to 30 s of jitter so a room of
  // viewers who joined together do not all ask the gateway in the same second.
  it("refreshes 60-90 s before a 5-minute link expires", () => {
    expect(refreshDelayMs(T0 + 300 * S, T0, 0)).toBe(240 * S);
    expect(refreshDelayMs(T0 + 300 * S, T0, 0.5)).toBe(225 * S);
    expect(refreshDelayMs(T0 + 300 * S, T0, 1)).toBe(210 * S);
  });

  // A short link (a test zone, a tighter TTL later) must still be refreshed
  // while it is valid, not at once and not after it died.
  it("scales the lead down for a short link", () => {
    expect(refreshDelayMs(T0 + 60 * S, T0, 0)).toBe(30 * S);
    expect(refreshDelayMs(T0 + 60 * S, T0, 1)).toBe(15 * S);
    expect(refreshDelayMs(T0 + 100 * S, T0, 1)).toBe(25 * S);
  });

  it("never schedules sooner than 15 s", () => {
    expect(refreshDelayMs(T0 + 10 * S, T0, 0)).toBe(15 * S);
    expect(refreshDelayMs(T0 + 1, T0, 0)).toBe(15 * S);
  });

  // A link that already looks expired (a client clock running ahead) has no
  // readable expiry: a steady minute, not a 15 s loop.
  it("refreshes a link that looks expired once a minute", () => {
    expect(refreshDelayMs(T0, T0, 0)).toBe(60 * S);
    expect(refreshDelayMs(T0 - 600 * S, T0, 0.3)).toBe(60 * S);
  });
});

// --- hls.js double: the test drives the loader hls.js would be given. --------

type Callbacks = {
  onSuccess: (response: { url?: string; data?: unknown }, stats: unknown, ctx: unknown, nd: unknown) => void;
  onError: (error: { code: number; text: string }, ctx: { url: string }, nd: unknown, stats: unknown) => void;
  onTimeout: () => void;
  onAbort?: () => void;
};

/** Stands in for hls.js's default loader: records what it was asked to fetch. */
class FakeLoader {
  static made: FakeLoader[] = [];
  context: { url: string } | null = null;
  callbacks: Callbacks | null = null;
  requested: string[] = [];
  constructor() {
    FakeLoader.made.push(this);
  }
  load(context: { url: string }, _config: unknown, callbacks: Callbacks) {
    this.context = context;
    this.callbacks = callbacks;
    this.requested.push(context.url);
  }
  /** hls.js's own retry entry point: re-sends this.context. */
  loadInternal() {
    this.requested.push(this.context!.url);
  }
  abort() {}
  destroy() {}
  succeed(url: string) {
    this.callbacks!.onSuccess({ url, data: "" }, {}, this.context, null);
  }
  fail(code: number) {
    this.callbacks!.onError({ code, text: "" }, this.context!, null, {});
  }
}

let hlsConfig: { loader: new (cfg: unknown) => FakeLoader };
let hlsSupported = true;
class FakeHls {
  static isSupported = () => hlsSupported;
  static Events = { ERROR: "e", MANIFEST_LOADED: "ml", MANIFEST_PARSED: "mp", LEVEL_SWITCHED: "ls" };
  static ErrorDetails = { LEVEL_LOAD_ERROR: "levelLoadError" };
  static DefaultConfig = { loader: FakeLoader };
  levels = [];
  constructor(config: typeof hlsConfig) {
    hlsConfig = config;
  }
  on() {}
  loadSource() {}
  attachMedia() {}
  destroy() {}
}
vi.mock("hls.js", () => ({ default: FakeHls }));

class FakeVideo {
  currentTime = 1;
  paused = false;
  muted = false;
  playsInline = false;
  /** Every address the element was pointed at, in order. */
  sources: string[] = [];
  plays = 0;
  get src() {
    return this.sources[this.sources.length - 1] ?? "";
  }
  set src(url: string) {
    this.sources.push(url);
  }
  addEventListener() {}
  removeAttribute() {}
  load() {}
  canPlayType() {
    return hlsSupported ? "" : "maybe";
  }
  play() {
    this.plays += 1;
    return Promise.resolve();
  }
}

// --- the gateway: answers the refresh with whatever link the test queued. ----

type FetchCall = { url: string; signal?: AbortSignal };
let fetchCalls: FetchCall[];
let nextAnswer: () => Promise<{ ok: boolean; url: string }>;
const answerWith = (url: string) => () => Promise.resolve({ ok: true, url });

const GW = "https://gw.example";
let sig: SignalingClient;
let transport: HlsViewTransport;

/** A request made through the loader hls.js was given. */
function request(url: string): FakeLoader {
  const loader = new hlsConfig.loader({});
  loader.load({ url }, {}, appCallbacks());
  return loader;
}

let appErrors: number[];
let appSuccesses: string[];
function appCallbacks(): Callbacks {
  return {
    onSuccess: (r) => appSuccesses.push(r.url ?? ""),
    onError: (e) => appErrors.push(e.code),
    onTimeout: () => {},
  };
}

/** The manifest goes out to the gateway, which redirects it to `link`. */
function openThroughGateway(link: string): FakeLoader {
  const manifest = request(`${GW}/d/wide/s1?token=${sig.accessToken()}`);
  manifest.succeed(link);
  return manifest;
}

beforeEach(async () => {
  hlsSupported = true;
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  FakeLoader.made = [];
  fetchCalls = [];
  appErrors = [];
  appSuccesses = [];
  nextAnswer = () => new Promise(() => {});
  vi.stubGlobal("fetch", (url: string, init?: { signal?: AbortSignal }) => {
    fetchCalls.push({ url, signal: init?.signal });
    // Like fetch: an abort rejects the pending request.
    const aborted = new Promise<never>((_, reject) =>
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
    );
    return Promise.race([nextAnswer(), aborted]).then((r) => ({ ...r, body: { cancel: () => Promise.resolve() } }));
  });
  sig = new SignalingClient(GW, "jwt1");
  transport = new HlsViewTransport(sig, "/d/wide/s1");
  await transport.start("s1", new FakeVideo() as unknown as HTMLVideoElement);
});

afterEach(async () => {
  await transport.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("signed CDN link refresh (hls.js)", () => {
  it("asks the gateway for a fresh link before the current one expires, and moves later requests onto it", async () => {
    const a = signed(at(300 * S), "A");
    openThroughGateway(a);
    const b = signed(at(525 * S), "B");
    nextAnswer = answerWith(b);

    // Random 0.5: due 225 s into a 300 s link.
    await vi.advanceTimersByTimeAsync(100 * S);
    expect(request(signed(at(300 * S), "A", "100.ts")).requested).toEqual([signed(at(300 * S), "A", "100.ts")]);
    await vi.advanceTimersByTimeAsync(124 * S);
    expect(fetchCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1 * S + 1);
    expect(fetchCalls.map((c) => c.url)).toEqual([`${GW}/d/wide/s1?token=jwt1`]);

    // Playlist reloads and segments still built on the old link go out on the new one.
    expect(request(a).requested).toEqual([b]);
    expect(request(signed(at(300 * S), "A", "112.ts")).requested).toEqual([signed(at(525 * S), "B", "112.ts")]);
  });

  it("keeps refreshing, one link after another, for as long as the session plays", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    for (let i = 1; i <= 3; i += 1) {
      const expires = at((300 + 225 * i) * S);
      nextAnswer = answerWith(signed(expires, `L${i}`));
      // Segments keep flowing, so the directory is still in use.
      for (let t = 0; t < 225; t += 20) {
        await vi.advanceTimersByTimeAsync(20 * S);
        request(signed(at(300 * S), "A", `${t}.ts`));
      }
      await vi.advanceTimersByTimeAsync(5 * S);
      expect(fetchCalls).toHaveLength(i);
    }
    expect(request(signed(at(300 * S), "A", "x.ts")).requested).toEqual([signed(at(975 * S), "L3", "x.ts")]);
  });

  it("refreshes with the play token the session holds now, not the one it opened with", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    sig.setToken("jwt2");
    nextAnswer = answerWith(signed(at(525 * S), "B"));
    await vi.advanceTimersByTimeAsync(226 * S);
    expect(fetchCalls.map((c) => c.url)).toEqual([`${GW}/d/wide/s1?token=jwt2`]);
  });

  // A request that went out before the refresh answers on the old link.
  it("is not taken back to an older link by a late response", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    nextAnswer = answerWith(signed(at(525 * S), "B"));
    await vi.advanceTimersByTimeAsync(226 * S);
    request(signed(at(300 * S), "A", "late.ts")).succeed(signed(at(300 * S), "A", "late.ts"));
    openThroughGateway(signed(at(300 * S), "A2"));
    expect(request(signed(at(300 * S), "A", "9.ts")).requested).toEqual([signed(at(525 * S), "B", "9.ts")]);
  });

  it("keeps a link's own characters literal when moving a request onto it", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    nextAnswer = answerWith(signed(at(525 * S), "x$&y$'z"));
    await vi.advanceTimersByTimeAsync(226 * S);
    expect(request(signed(at(300 * S), "A", "4.ts?x=1")).requested).toEqual([signed(at(525 * S), "x$&y$'z", "4.ts?x=1")]);
  });

  // The refresh carries the play token: it must only ever go back to the gateway.
  it("only tracks a directory the gateway itself redirected into", async () => {
    request("https://elsewhere.example/d/wide/s1?token=jwt1").succeed(signed(at(300 * S), "A"));
    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(fetchCalls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tracks at most 8 directories", async () => {
    for (let i = 0; i < 9; i += 1) openThroughGateway(signed(at(300 * S), "A", "index.m3u8", `/o/s${i}/`));
    nextAnswer = () => new Promise(() => {});
    await vi.advanceTimersByTimeAsync(226 * S);
    expect(fetchCalls).toHaveLength(8);
  });

  // A ladder rung's playlist reloads through the gateway: each reload brings a newer link.
  it("takes a newer link from any later redirect into the same directory", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    await vi.advanceTimersByTimeAsync(10 * S);
    openThroughGateway(signed(at(310 * S), "A2"));
    expect(request(signed(at(300 * S), "A", "8.ts")).requested).toEqual([signed(at(310 * S), "A2", "8.ts")]);
    // And the refresh is timed from that newer link.
    nextAnswer = answerWith(signed(at(600 * S), "B"));
    await vi.advanceTimersByTimeAsync(224 * S);
    expect(fetchCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * S);
    expect(fetchCalls).toHaveLength(1);
  });

  it("never moves a request onto an older link", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    const newer = signed(at(600 * S), "N", "5.ts");
    expect(request(newer).requested).toEqual([newer]);
  });

  // A ladder: each rung is its own directory with its own token.
  it("keeps each directory on its own link", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    const other = signed(at(200 * S), "R", "9.ts", "/o/s1_360p/");
    expect(request(other).requested).toEqual([other]);
  });

  // A rung the viewer switched away from must not keep costing a gateway call
  // every few minutes for the rest of the session.
  it("does not refresh a directory nothing requested since the last refresh", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    nextAnswer = answerWith(signed(at(525 * S), "B"));
    await vi.advanceTimersByTimeAsync(226 * S);
    expect(fetchCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(fetchCalls).toHaveLength(1);
  });

  it("retries a failed refresh while the link is still valid", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    nextAnswer = () => Promise.reject(new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(226 * S);
    expect(fetchCalls).toHaveLength(1);
    request(signed(at(300 * S), "A", "1.ts"));
    nextAnswer = answerWith(signed(at(540 * S), "B"));
    await vi.advanceTimersByTimeAsync(15 * S);
    expect(fetchCalls).toHaveLength(2);
    expect(request(signed(at(300 * S), "A", "2.ts")).requested).toEqual([signed(at(540 * S), "B", "2.ts")]);
  });

  // The gateway refusing (an expired play token, a blocked viewer) answers on
  // the gateway itself: no new link, and nothing changes.
  it.each([
    ["the gateway's own refusal", () => Promise.resolve({ ok: false, url: `${GW}/d/wide/s1?token=jwt1` })],
    ["a link for another directory", answerWith(signed(at(525 * S), "R", "index.m3u8", "/o/s2/"))],
    ["a refused link", () => Promise.resolve({ ok: false, url: signed(at(525 * S), "B") })],
  ])("ignores a refresh that ends on %s", async (_name, answer) => {
    openThroughGateway(signed(at(300 * S), "A"));
    nextAnswer = answer;
    await vi.advanceTimersByTimeAsync(226 * S);
    expect(fetchCalls).toHaveLength(1);
    const seg = signed(at(300 * S), "A", "3.ts");
    expect(request(seg).requested).toEqual([seg]);
  });

  describe("403 from the CDN", () => {
    it("refreshes once and retries the same request on the new link", async () => {
      openThroughGateway(signed(at(300 * S), "A"));
      nextAnswer = answerWith(signed(at(600 * S), "B"));
      const seg = request(signed(at(300 * S), "A", "7.ts"));
      seg.fail(403);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchCalls).toHaveLength(1);
      expect(seg.requested).toEqual([signed(at(300 * S), "A", "7.ts"), signed(at(600 * S), "B", "7.ts")]);
      expect(appErrors).toEqual([]);
      seg.succeed(signed(at(600 * S), "B", "7.ts"));
      expect(appSuccesses[appSuccesses.length - 1]).toBe(signed(at(600 * S), "B", "7.ts"));
    });

    it.each([404, 500, 0])("leaves a %s to hls.js: only a refusal means the link ran out", async (code) => {
      openThroughGateway(signed(at(300 * S), "A"));
      const seg = request(signed(at(300 * S), "A", "7.ts"));
      seg.fail(code);
      await vi.advanceTimersByTimeAsync(0);
      expect(appErrors).toEqual([code]);
      expect(fetchCalls).toEqual([]);
    });

    it("hands the error on when the retry is refused too", async () => {
      openThroughGateway(signed(at(300 * S), "A"));
      nextAnswer = answerWith(signed(at(600 * S), "B"));
      const seg = request(signed(at(300 * S), "A", "7.ts"));
      seg.fail(403);
      await vi.advanceTimersByTimeAsync(0);
      seg.fail(403);
      expect(appErrors).toEqual([403]);
      expect(fetchCalls).toHaveLength(1);
    });

    // A gateway that never answers must not leave the request hanging forever:
    // hls.js has no timer of its own running while the retry waits.
    it("hands the error on when the refresh does not answer within 10 s", async () => {
      openThroughGateway(signed(at(300 * S), "A"));
      const seg = request(signed(at(300 * S), "A", "7.ts"));
      seg.fail(403);
      await vi.advanceTimersByTimeAsync(9 * S);
      expect(appErrors).toEqual([]);
      await vi.advanceTimersByTimeAsync(1 * S);
      expect(fetchCalls[0]!.signal?.aborted).toBe(true);
      expect(appErrors).toEqual([403]);
    });

    it("hands the error on when no fresh link can be had", async () => {
      openThroughGateway(signed(at(300 * S), "A"));
      nextAnswer = () => Promise.reject(new TypeError("Failed to fetch"));
      const seg = request(signed(at(300 * S), "A", "7.ts"));
      seg.fail(403);
      await vi.advanceTimersByTimeAsync(0);
      expect(appErrors).toEqual([403]);
      expect(seg.requested).toHaveLength(1);
    });

    // A burst of refusals (a tab waking up after its link ran out) is one
    // gateway call, not one per request.
    it("shares one refresh between every request refused at once", async () => {
      openThroughGateway(signed(at(300 * S), "A"));
      nextAnswer = answerWith(signed(at(600 * S), "B"));
      const segs = [1, 2, 3, 4, 5].map((n) => request(signed(at(300 * S), "A", `${n}.ts`)));
      for (const s of segs) s.fail(403);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchCalls).toHaveLength(1);
      expect(segs.map((s) => s.requested[1])).toEqual([1, 2, 3, 4, 5].map((n) => signed(at(600 * S), "B", `${n}.ts`)));
    });

    // The new link refused as well (a blocked viewer): do not hammer the gateway.
    it("does not refresh again within 15 s of the last refresh", async () => {
      openThroughGateway(signed(at(300 * S), "A"));
      nextAnswer = answerWith(signed(at(600 * S), "B"));
      request(signed(at(300 * S), "A", "1.ts")).fail(403);
      await vi.advanceTimersByTimeAsync(0);
      const again = request(signed(at(600 * S), "B", "2.ts"));
      again.fail(403);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchCalls).toHaveLength(1);
      expect(appErrors).toEqual([403]);
    });

    it("stops a retry that was waiting on the refresh when hls.js aborts the request", async () => {
      openThroughGateway(signed(at(300 * S), "A"));
      let answer!: (r: { ok: boolean; url: string }) => void;
      nextAnswer = () => new Promise((r) => (answer = r));
      const seg = request(signed(at(300 * S), "A", "7.ts"));
      seg.fail(403);
      seg.abort();
      answer({ ok: true, url: signed(at(600 * S), "B") });
      await vi.advanceTimersByTimeAsync(0);
      expect(seg.requested).toHaveLength(1);
      expect(appErrors).toEqual([]);
    });
  });

  it("stop() cancels the refresh timer and a refresh in flight", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    await vi.advanceTimersByTimeAsync(226 * S);
    expect(fetchCalls).toHaveLength(1);
    await transport.stop();
    expect(fetchCalls[0]!.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(fetchCalls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stop() before the first refresh leaves no timer behind", async () => {
    openThroughGateway(signed(at(300 * S), "A"));
    await transport.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(fetchCalls).toEqual([]);
  });
});

describe("everything that is not a path-signed link plays exactly as before", () => {
  it.each([
    [
      "origin playlist",
      `${GW}/live/s1/index.m3u8?token=jwt1`,
      `${GW}/live/s1/index.m3u8?token=jwt1`,
      `${GW}/live/s1/7.ts?token=jwt1`,
    ],
    [
      "CDNetworks redirect",
      `${GW}/d/wide/s1?token=jwt1`,
      "https://pull.cdn.example/app/s1.m3u8?wsSecret=abc&wsTime=1764936000",
      "https://pull.cdn.example/app/7.ts?wsSecret=abc&wsTime=1764936000",
    ],
  ])("%s: no refresh, no timer, no rewrite, errors untouched", async (_name, requestUrl, responseUrl, segment) => {
    request(requestUrl).succeed(responseUrl);
    const seg = request(segment);
    expect(seg.requested).toEqual([segment]);
    expect(vi.getTimerCount()).toBe(0);

    // A refusal goes straight back to hls.js, synchronously, with no retry.
    seg.fail(403);
    expect(appErrors).toEqual([403]);
    expect(seg.requested).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(fetchCalls).toEqual([]);
  });

  it("still re-stamps our own token= with the current play token", () => {
    sig.setToken("jwt9");
    expect(request(`${GW}/d/wide/s1/360p?token=jwt1`).requested).toEqual([`${GW}/d/wide/s1/360p?token=jwt9`]);
  });
});

/**
 * Native playback (no Media Source) cannot rewrite its requests, and WebKit keeps
 * re-requesting the link the redirect ended on: past `expires` the playlist
 * answers 403 and the picture freezes with no error event. The least bad thing
 * is to point the element at the gateway again shortly before that.
 */
describe("native playback on a path-signed link", () => {
  let native: HlsViewTransport;
  let el: FakeVideo;
  const startNative = async (origin = false) => {
    hlsSupported = false;
    native = new HlsViewTransport(sig, origin ? undefined : "/d/wide/s1");
    el = new FakeVideo();
    await native.start("s1", el as unknown as HTMLVideoElement);
    await vi.advanceTimersByTimeAsync(0);
  };
  afterEach(async () => {
    await native.stop();
  });

  it("re-opens the gateway address with the current play token shortly before the link expires", async () => {
    nextAnswer = answerWith(signed(at(300 * S), "A"));
    await startNative();
    expect(el.sources).toEqual([`${GW}/d/wide/s1?token=jwt1`]);
    // One look at where the gateway sends it, and nothing more until it is due.
    expect(fetchCalls.map((c) => c.url)).toEqual([`${GW}/d/wide/s1?token=jwt1`]);

    sig.setToken("jwt2");
    nextAnswer = answerWith(signed(at(525 * S), "B"));
    await vi.advanceTimersByTimeAsync(224 * S);
    expect(el.sources).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1 * S + 1);
    expect(el.sources).toEqual([`${GW}/d/wide/s1?token=jwt1`, `${GW}/d/wide/s1?token=jwt2`]);
    expect(el.plays).toBe(2);
    // And again for the next link, each as long as the first: no second look.
    await vi.advanceTimersByTimeAsync(225 * S);
    expect(el.sources).toHaveLength(3);
    expect(fetchCalls).toHaveLength(1);
  });

  it.each([
    ["a CDNetworks link", "https://pull.cdn.example/app/s1.m3u8?wsSecret=abc&wsTime=1764936000"],
    ["the gateway itself (no redirect)", `${GW}/d/wide/s1?token=jwt1`],
  ])("leaves the element alone when the address ends on %s", async (_name, finalUrl) => {
    nextAnswer = answerWith(finalUrl);
    await startNative();
    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(el.sources).toHaveLength(1);
    expect(fetchCalls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves a paused viewer alone, and re-opens once they play again", async () => {
    nextAnswer = answerWith(signed(at(300 * S), "A"));
    await startNative();
    el.paused = true;
    await vi.advanceTimersByTimeAsync(226 * S);
    expect(el.sources).toHaveLength(1);
    el.paused = false;
    await vi.advanceTimersByTimeAsync(225 * S);
    expect(el.sources).toHaveLength(2);
  });

  it("looks again twice when the look fails, then gives up", async () => {
    nextAnswer = () => Promise.reject(new TypeError("Failed to fetch"));
    await startNative();
    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(fetchCalls).toHaveLength(3);
    expect(el.sources).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  // A client clock running ahead makes the link look expired: its life cannot
  // be read, and re-opening every minute would be worse than the watchdog.
  it("does nothing for a link that already looks expired", async () => {
    nextAnswer = answerWith(signed(at(-10 * S), "A"));
    await startNative();
    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(el.sources).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("asks nothing extra for the origin playlist", async () => {
    await startNative(true);
    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(fetchCalls).toEqual([]);
    expect(el.sources).toHaveLength(1);
  });

  it("stop() cancels the pending re-open", async () => {
    nextAnswer = answerWith(signed(at(300 * S), "A"));
    await startNative();
    await native.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3600 * S);
    expect(el.sources).toHaveLength(1);
  });
});
