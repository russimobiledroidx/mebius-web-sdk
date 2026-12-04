import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignalingClient } from "./internal/signaling.js";
import { MebiusPlayer } from "./player.js";
import type { ViewTransport } from "./internal/transport.js";
import type { PlaybackRoute, PlaybackStats } from "./types.js";

/**
 * A viewer whose network cannot reach the CDN edge must still get a picture in
 * a few seconds, and must not pay for the dead edge again on every room switch.
 *
 * Production: home-WiFi viewers mapped to an edge that never answered them
 * waited the full first-frame budget on the FLV route, then again on the HLS
 * route behind the same edge — and since a route's start() only settles once
 * the element plays, often forever. These tests pin the early abandon, the
 * jump past the sibling CDN route, the per-tab memory and its expiry, and the
 * origin route's longer budget.
 */

const GATEWAY = "https://gw.example";

/** A video element that dispatches `timeupdate`, which is how a frame is seen. */
class StubVideo {
  volume = 1;
  currentTime = 0;
  paused = true;
  src = "";
  srcObject: unknown = null;
  private onTime = new Set<() => void>();
  addEventListener(type: string, cb: () => void): void {
    if (type === "timeupdate") this.onTime.add(cb);
  }
  removeEventListener(type: string, cb: () => void): void {
    if (type === "timeupdate") this.onTime.delete(cb);
  }
  removeAttribute(): void {}
  load(): void {
    this.currentTime = 0;
    this.paused = true;
  }
  frame(): void {
    this.currentTime = 1;
    this.paused = false;
    for (const cb of [...this.onTime]) cb();
  }
}
// @ts-expect-error — test double for a browser global
globalThis.HTMLVideoElement = StubVideo;

interface FakeRoute extends ViewTransport {
  route: PlaybackRoute;
  starts: number;
  stops: number;
  /** Open start() calls that stop() has not unwound: a download still running. */
  running: number;
}

/**
 * A route as the player sees it. `answerAfterMs`: when its server first answers
 * (null: never). `frameAfterMs`: when its first frame lands (null: never).
 * Like a real route, start() settles only once the picture plays.
 */
function route(
  kind: PlaybackRoute,
  { answerAfterMs = 0, frameAfterMs = 0 }: { answerAfterMs?: number | null; frameAfterMs?: number | null } = {},
): FakeRoute {
  let requestedAt = 0;
  let timers: ReturnType<typeof setTimeout>[] = [];
  const r: FakeRoute = {
    kind: kind === "fast" ? "flv_js" : "hls",
    route: kind,
    starts: 0,
    stops: 0,
    running: 0,
    start(_id: string, video: HTMLVideoElement) {
      r.starts += 1;
      r.running += 1;
      requestedAt = Date.now();
      return new Promise<void>((resolve) => {
        if (frameAfterMs === null) return;
        timers.push(
          setTimeout(() => {
            (video as unknown as StubVideo).frame();
            resolve();
          }, frameAfterMs),
        );
      });
    },
    async stop() {
      r.stops += 1;
      r.running = 0;
      timers.forEach(clearTimeout);
      timers = [];
    },
    unansweredMs() {
      if (!requestedAt || r.running === 0) return 0;
      const waited = Date.now() - requestedAt;
      return answerAfterMs !== null && waited >= answerAfterMs ? 0 : waited;
    },
    async getStats(): Promise<PlaybackStats | null> {
      return null;
    },
    onEnded() {},
    onBuffering() {},
  };
  return r;
}

function playerWith(candidates: ViewTransport[]): MebiusPlayer {
  const p = new MebiusPlayer(new SignalingClient(GATEWAY, "tok"));
  (p as unknown as { candidates: ViewTransport[] }).candidates = candidates;
  return p;
}

const videoEl = () => new StubVideo() as unknown as HTMLVideoElement;

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("sessionStorage", memoryStorage());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Both CDN routes behind an edge that never answers, and an origin that works. */
const deadCdn = () => [
  route("fast", { answerAfterMs: null, frameAfterMs: null }),
  route("wide", { answerAfterMs: null, frameAfterMs: null }),
  route("local", { frameAfterMs: 1000 }),
];

describe("a CDN route that never answers", () => {
  it("is abandoned at ~2s, straight to the origin, and fully stopped", async () => {
    const [fast, wide, local] = deadCdn();
    const p = playerWith([fast!, wide!, local!]);
    const routes: string[] = [];
    p.on("route", ({ kind }) => routes.push(kind));
    void p.play("s1", videoEl());

    await vi.advanceTimersByTimeAsync(1_900);
    expect(local!.starts).toBe(0); // still giving the edge its chance

    await vi.advanceTimersByTimeAsync(400);
    expect(fast!.stops).toBe(1);
    expect(fast!.running).toBe(0); // the loser leaves nothing downloading
    expect(local!.starts).toBe(1);
    expect(wide!.starts).toBe(0); // same edge: not worth another 2s

    await vi.advanceTimersByTimeAsync(1_000);
    expect(routes).toEqual(["local"]); // picture at ~3s, not 8s+
  });

  it("is kept when it shows a frame before 2s, and nothing else is opened", async () => {
    const fast = route("fast", { answerAfterMs: null, frameAfterMs: 1000 });
    const local = route("local");
    const p = playerWith([fast, local]);
    void p.play("s1", videoEl());

    await vi.advanceTimersByTimeAsync(1_000);
    expect(p.route).toBe("fast");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(local.starts).toBe(0);
    expect(fast.stops).toBe(0);
  });

  it("still leaves the sibling CDN route as a last resort when the origin fails too", async () => {
    const fast = route("fast", { answerAfterMs: null, frameAfterMs: null });
    const wide = route("wide", { frameAfterMs: 500 });
    const local = route("local", { frameAfterMs: null });
    const p = playerWith([fast, wide, local]);
    void p.play("s1", videoEl());

    await vi.advanceTimersByTimeAsync(2_250 + 15_000 + 1_000);
    expect(local.starts).toBe(1);
    expect(p.route).toBe("wide"); // demoted, never dropped
  });
});

describe("a CDN route that answered but has no frame yet", () => {
  it("keeps the full 8s budget: a slow first segment is not a dead edge", async () => {
    const fast = route("fast", { answerAfterMs: 200, frameAfterMs: null });
    const local = route("local");
    const p = playerWith([fast, local]);
    void p.play("s1", videoEl());

    await vi.advanceTimersByTimeAsync(7_900);
    expect(local.starts).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(fast.stops).toBe(1);
    expect(local.starts).toBe(1);
  });

  it("is not remembered as unreachable", async () => {
    const p = playerWith([route("fast", { answerAfterMs: 200, frameAfterMs: null }), route("local")]);
    void p.play("s1", videoEl());
    await vi.advanceTimersByTimeAsync(9_000);
    expect(p.route).toBe("local");
    expect(sessionStorage.length).toBe(0);
  });
});

describe("the unreachable-route memory", () => {
  it("sends the next play() (a room switch) straight to the route that worked", async () => {
    const [fast, wide, local] = deadCdn();
    const p = playerWith([fast!, wide!, local!]);
    void p.play("s1", videoEl());
    await vi.advanceTimersByTimeAsync(3_500);
    expect(p.route).toBe("local");

    await p.stop();
    void p.play("s2", videoEl());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(p.route).toBe("local");
    expect(fast!.starts).toBe(1); // not walked again
    expect(wide!.starts).toBe(0);
  });

  it("is shared by a new player in the same tab", async () => {
    void playerWith(deadCdn()).play("s1", videoEl());
    await vi.advanceTimersByTimeAsync(3_500);

    const [fast, wide, local] = deadCdn();
    const p = playerWith([fast!, wide!, local!]);
    void p.play("s2", videoEl());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(p.route).toBe("local");
    expect(fast!.starts + wide!.starts).toBe(0);
  });

  it("re-probes the CDN after 10 minutes, so a recovered network goes back to it", async () => {
    void playerWith(deadCdn()).play("s1", videoEl());
    await vi.advanceTimersByTimeAsync(3_500);
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    const fast = route("fast", { frameAfterMs: 300 });
    const local = route("local");
    const p = playerWith([fast, local]);
    void p.play("s2", videoEl());
    await vi.advanceTimersByTimeAsync(500);
    expect(p.route).toBe("fast");
    expect(local.starts).toBe(0);
  });

  it("is cleared by a CDN route that delivers", async () => {
    void playerWith(deadCdn()).play("s1", videoEl());
    await vi.advanceTimersByTimeAsync(3_500);
    expect(sessionStorage.length).toBe(2); // fast and wide: one edge

    // Remembered dead, but the origin fails, so fast is tried after it and works.
    const p = playerWith([route("fast", { frameAfterMs: 300 }), route("local", { frameAfterMs: null })]);
    void p.play("s2", videoEl());
    await vi.advanceTimersByTimeAsync(15_000 + 500);
    expect(p.route).toBe("fast");
    expect(sessionStorage.getItem("mebius.route-unreachable:gw.example:fast")).toBeNull();
  });

  it("never breaks playback when storage throws", async () => {
    const boom = () => {
      throw new Error("SecurityError");
    };
    vi.stubGlobal("sessionStorage", { getItem: boom, setItem: boom, removeItem: boom });
    const [fast, wide, local] = deadCdn();
    const p = playerWith([fast!, wide!, local!]);
    void p.play("s1", videoEl());
    await vi.advanceTimersByTimeAsync(3_500);
    expect(p.route).toBe("local");
  });
});

describe("the origin route's first-frame budget", () => {
  it("is 15s, not 8s: the last resort waits out an 8-10s segment", async () => {
    const local = route("local", { frameAfterMs: null });
    const p = playerWith([local]);
    const result = p.play("s1", videoEl()).then(
      () => "played",
      () => "failed",
    );

    await vi.advanceTimersByTimeAsync(14_900);
    expect(local.stops).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(await result).toBe("failed");
    expect(local.stops).toBe(1);
  });

  it("stays 8s on a non-origin route", async () => {
    const fast = route("fast", { frameAfterMs: null });
    const local = route("local");
    const p = playerWith([fast, local]);
    void p.play("s1", videoEl());
    await vi.advanceTimersByTimeAsync(8_100);
    expect(local.starts).toBe(1);
  });
});

/**
 * A CDN-only tenant (Bunny: the gateway lists `[wide]` and no `local`) has no
 * origin to fall to. Abandoning its CDN route after 2s, or failing play() to an
 * app whose only move is a new play token, both turn a slow or briefly dead
 * edge into no picture plus a loop against the API. The CDN is retried instead.
 */
describe("a CDN-only list (no `local`: nothing to fall back to)", () => {
  /** A `wide` route that never answers until `up()`, then delivers at once. */
  const flakyWide = () => {
    const r = route("wide", { answerAfterMs: null, frameAfterMs: null });
    const dead = r.start.bind(r);
    let live = false;
    r.start = (id: string, video: HTMLVideoElement) => {
      if (!live) return dead(id, video);
      r.starts += 1;
      (video as unknown as StubVideo).frame();
      return Promise.resolve();
    };
    return Object.assign(r, { up: () => void (live = true) });
  };

  it("keeps the full 8s budget on an unanswered route and never remembers it as unreachable", async () => {
    const wide = route("wide", { answerAfterMs: null, frameAfterMs: null });
    void playerWith([wide]).play("s1", videoEl());

    await vi.advanceTimersByTimeAsync(7_900);
    expect(wide.stops).toBe(0); // no 2s cut: there is nowhere better to go
    await vi.advanceTimersByTimeAsync(200);
    expect(wide.stops).toBe(1);
    expect(sessionStorage.length).toBe(0);
  });

  it("retries the CDN with backoff, showing buffering, and play() resolves once it delivers", async () => {
    const wide = flakyWide();
    const p = playerWith([wide]);
    let buffering = 0;
    let playing = 0;
    p.on("buffering", () => (buffering += 1));
    p.on("playing", () => (playing += 1));
    let result = "pending";
    void p.play("s1", videoEl()).then(
      () => (result = "played"),
      () => (result = "failed"),
    );

    await vi.advanceTimersByTimeAsync(8_100); // first walk timed out
    expect(result).toBe("pending"); // not handed to the app
    expect(buffering).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000); // 1s backoff, then the second try
    expect(wide.starts).toBe(2);

    wide.up();
    await vi.advanceTimersByTimeAsync(8_000 + 2_000); // second try times out, 2s backoff, third try plays
    expect(result).toBe("played");
    expect(p.route).toBe("wide");
    expect(wide.starts).toBe(3);
    expect(buffering).toBe(1);
    expect(playing).toBe(1); // closes the buffering the app was shown
  });

  it("gives up after the recovery budget with one rejected play(), not a loop", async () => {
    const wide = route("wide", { answerAfterMs: null, frameAfterMs: null });
    const result = playerWith([wide])
      .play("s1", videoEl())
      .then(
        () => "played",
        () => "failed",
      );

    // 6 walks of 8s + backoff 1+2+4+8+16s.
    await vi.advanceTimersByTimeAsync(6 * 8_000 + 31_000 - 500);
    expect(wide.starts).toBe(6);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await result).toBe("failed");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(wide.starts).toBe(6);
  });

  it("stop() during the backoff resolves play() and opens nothing more", async () => {
    const wide = route("wide", { answerAfterMs: null, frameAfterMs: null });
    const p = playerWith([wide]);
    const result = p.play("s1", videoEl()).then(
      () => "resolved",
      () => "failed",
    );
    await vi.advanceTimersByTimeAsync(8_500);
    await p.stop();
    expect(await result).toBe("resolved");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wide.starts).toBe(1);
  });

  it("refuses a second play() while retrying, so one element never gets two routes", async () => {
    const wide = route("wide", { answerAfterMs: null, frameAfterMs: null });
    const p = playerWith([wide]);
    const video = videoEl();
    void p.play("s1", video).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(8_500); // inside the first backoff
    void p.play("s1", video).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(600);
    expect(wide.starts).toBe(2); // the retry only, not a parallel walk
    expect(wide.running).toBe(1);
  });
});
