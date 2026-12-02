import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignalingClient } from "./signaling.js";
import { FlvViewTransport } from "./balanced-view-transport.js";
import { HlsViewTransport } from "./scale-view-transport.js";

/**
 * unansweredMs() is what tells the player "this edge never answered" from "this
 * edge is slow". Getting it wrong either way is costly: reading a slow route as
 * dead sends a working viewer to the origin for ten minutes; reading a dead one
 * as alive is the eight-second black screen this exists to remove.
 */

type Handler = (...args: unknown[]) => void;

let flvHandlers: Map<string, Handler>;
vi.mock("flv.js", () => ({
  default: {
    isSupported: () => true,
    Events: {
      ERROR: "error",
      MEDIA_INFO: "media_info",
      METADATA_ARRIVED: "metadata_arrived",
      SCRIPTDATA_ARRIVED: "scriptdata_arrived",
      STATISTICS_INFO: "statistics_info",
    },
    createPlayer: () => ({
      on: (evt: string, cb: Handler) => flvHandlers.set(evt, cb),
      attachMediaElement() {},
      load() {},
      unload() {},
      detachMediaElement() {},
      destroy() {},
    }),
  },
}));

let hlsHandlers: Map<string, Handler>;
class FakeHls {
  static isSupported = () => true;
  static Events = { ERROR: "e", MANIFEST_LOADED: "ml", MANIFEST_PARSED: "mp", LEVEL_SWITCHED: "ls" };
  static ErrorDetails = { LEVEL_LOAD_ERROR: "levelLoadError" };
  static DefaultConfig = { loader: class {} };
  levels = [];
  on(evt: string, cb: Handler) {
    hlsHandlers.set(evt, cb);
  }
  loadSource() {}
  attachMedia() {}
  destroy() {}
}
vi.mock("hls.js", () => ({ default: FakeHls }));

class FakeVideo {
  currentTime = 1; // already moving: FLV's audio-retry probe settles at once
  paused = false;
  muted = false;
  playbackRate = 1;
  playsInline = false;
  buffered = { length: 0, end: () => 0 };
  addEventListener() {}
  removeEventListener() {}
  removeAttribute() {}
  load() {}
  canPlayType() {
    return "";
  }
  play() {
    return Promise.resolve();
  }
}
// @ts-expect-error — test double for a browser global
globalThis.MediaSource ??= class {};

const sig = () => new SignalingClient("https://gw.example", "tok");
const video = () => new FakeVideo() as unknown as HTMLVideoElement;

beforeEach(() => {
  vi.useFakeTimers();
  flvHandlers = new Map();
  hlsHandlers = new Map();
});
afterEach(() => vi.useRealTimers());

describe("FLV route", () => {
  const started = async () => {
    const t = new FlvViewTransport(sig(), "/d/fast/s1");
    await t.start("s1", video());
    return t;
  };

  it("counts the time its request has gone unanswered", async () => {
    const t = await started();
    await vi.advanceTimersByTimeAsync(1_600);
    expect(t.unansweredMs()).toBeGreaterThanOrEqual(1_500);
  });

  it("is 0 before start(): nothing has been asked yet", () => {
    expect(new FlvViewTransport(sig(), "/d/fast/s1").unansweredMs()).toBe(0);
  });

  it.each(["media_info", "metadata_arrived", "scriptdata_arrived"])("is answered by %s", async (evt) => {
    const t = await started();
    await vi.advanceTimersByTimeAsync(1_000);
    flvHandlers.get(evt)!({});
    expect(t.unansweredMs()).toBe(0);
  });

  it("is answered by bytes arriving (statistics with a speed), not by an empty report", async () => {
    const t = await started();
    await vi.advanceTimersByTimeAsync(1_000);
    flvHandlers.get("statistics_info")!({ speed: 0 });
    expect(t.unansweredMs()).toBeGreaterThan(0);
    flvHandlers.get("statistics_info")!({ speed: 12.5 });
    expect(t.unansweredMs()).toBe(0);
  });

  it("is answered by an HTTP status, but not by a network failure", async () => {
    const t = await started();
    await vi.advanceTimersByTimeAsync(1_000);
    flvHandlers.get("error")!("NetworkError", "Exception", { code: -1, msg: "Failed to fetch" });
    expect(t.unansweredMs()).toBeGreaterThan(0);
    flvHandlers.get("error")!("NetworkError", "HttpStatusCodeInvalid", { code: 404, msg: "Not Found" });
    expect(t.unansweredMs()).toBe(0);
  });
});

describe("HLS route (hls.js)", () => {
  const started = async () => {
    const t = new HlsViewTransport(sig(), "/d/wide/s1");
    await t.start("s1", video());
    return t;
  };

  it("counts the time its playlist request has gone unanswered", async () => {
    const t = await started();
    await vi.advanceTimersByTimeAsync(1_600);
    expect(t.unansweredMs()).toBeGreaterThanOrEqual(1_500);
  });

  it("is answered once the playlist loaded — a slow first segment after it is not a dead edge", async () => {
    const t = await started();
    await vi.advanceTimersByTimeAsync(500);
    hlsHandlers.get("ml")!();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.unansweredMs()).toBe(0);
  });

  it("is answered by a 404 (an edge warming up), but not by a request with no response", async () => {
    const t = await started();
    await vi.advanceTimersByTimeAsync(1_000);
    hlsHandlers.get("e")!("hlsError", { details: "manifestLoadError", fatal: false, response: { code: 0 } });
    expect(t.unansweredMs()).toBeGreaterThan(0);
    hlsHandlers.get("e")!("hlsError", { details: "manifestLoadError", fatal: false, response: { code: 404 } });
    expect(t.unansweredMs()).toBe(0);
  });

  it("starts over on the next start()", async () => {
    const t = await started();
    hlsHandlers.get("ml")!();
    await t.stop();
    await t.start("s1", video());
    await vi.advanceTimersByTimeAsync(1_600);
    expect(t.unansweredMs()).toBeGreaterThanOrEqual(1_500);
  });
});
