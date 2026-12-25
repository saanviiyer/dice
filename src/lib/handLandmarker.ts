// handLandmarker.ts - initialize hand tracking in VIDEO mode with automatic
// WebGL GPU -> WebGL CPU -> zero-WebGL WASM/JS CPU fallback.
//
// Why three tiers:
//  1. MediaPipe HandLandmarker (GPU delegate) is fastest (~60fps) when WebGL2
//     is available. Passing an explicit HTMLCanvasElement avoids browsers where
//     OffscreenCanvas WebGL2 fails even though regular <canvas> WebGL2 works.
//  2. MediaPipe HandLandmarker (CPU delegate) avoids kGpuService when WebGL2 is
//     missing or broken, while still using WebGL1/2 for texture upload.
//  3. MediaPipe's Web runtime always requires at least a WebGL1 context to bind
//     video frames (`_bindTextureToStream` -> `GLctx.activeTexture`). On
//     browsers with hardware acceleration off or WebGL disabled completely,
//     even `delegate: "CPU"` crashes on frame 1 with `activeTexture` undefined.
//     To keep dice working everywhere, we verify MediaPipe with a 1-frame
//     warmup and fall back to a lazy-loaded zero-WebGL WASM/CPU hand tracker
//     (@vladmandic/human) whenever WebGL is unavailable or lost at runtime.

import {
  FilesetResolver,
  HandLandmarker,
  type HandLandmarkerOptions,
  type HandLandmarkerResult,
  type NormalizedLandmark,
} from "@mediapipe/tasks-vision";

export type { HandLandmarkerResult };

export type HandTrackerBackend =
  | "mediapipe-gpu"
  | "mediapipe-cpu"
  | "wasm-cpu"
  | "js-cpu";

export interface HandTracker {
  detectForVideo(
    video: HTMLVideoElement,
    timestampMs: number
  ): HandLandmarkerResult;
  close(): void;
  readonly backend: HandTrackerBackend;
}

export interface LandmarkerInit {
  numHands?: number;
  onStatus?: (msg: string) => void;
}

const CDN_WASM =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const CDN_MODEL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";
const TFJS_WASM_PATH =
  "https://cdn.jsdelivr.net/npm/@tensorflow/tfjs-backend-wasm@4.22.0/dist/";
const HUMAN_MODEL_BASE_PATH =
  "https://vladmandic.github.io/human-models/models/";

const base = import.meta.env.BASE_URL || "/";
const LOCAL_WASM = `${base}wasm`;
const LOCAL_MODEL = `${base}models/hand_landmarker.task`;

const EMPTY_RESULT: HandLandmarkerResult = {
  landmarks: [],
  worldLandmarks: [],
  handednesses: [],
  handedness: [],
};

// Runtime options in @mediapipe/tasks-vision accept an optional `canvas`
// property (read in Qa() inside vision_bundle.mjs) even though 0.10.14's
// TypeScript definitions omit it on HandLandmarkerOptions.
type HandLandmarkerOptionsWithCanvas = HandLandmarkerOptions & {
  canvas?: HTMLCanvasElement | OffscreenCanvas;
};

interface WebGLCapabilities {
  htmlWebgl2: boolean;
  htmlWebgl1: boolean;
  offscreenWebgl2: boolean;
  offscreenWebgl1: boolean;
}

async function headOk(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "HEAD" });
    return res.ok;
  } catch {
    return false;
  }
}

function testContext(
  makeCanvas: () => HTMLCanvasElement | OffscreenCanvas,
  kind: "webgl2" | "webgl"
): boolean {
  try {
    const c = makeCanvas();
    const gl = c.getContext(kind);
    return Boolean(gl);
  } catch {
    return false;
  }
}

export function probeWebGL(): WebGLCapabilities {
  const hasDoc = typeof document !== "undefined";
  const hasOffscreen = typeof OffscreenCanvas !== "undefined";
  const htmlWebgl2 = hasDoc
    ? testContext(() => document.createElement("canvas"), "webgl2")
    : false;
  const htmlWebgl1 = hasDoc
    ? htmlWebgl2 || testContext(() => document.createElement("canvas"), "webgl")
    : false;
  const offscreenWebgl2 = hasOffscreen
    ? testContext(() => new OffscreenCanvas(1, 1), "webgl2")
    : false;
  const offscreenWebgl1 = hasOffscreen
    ? offscreenWebgl2 || testContext(() => new OffscreenCanvas(1, 1), "webgl")
    : false;
  return { htmlWebgl2, htmlWebgl1, offscreenWebgl2, offscreenWebgl1 };
}

function createWarmupCanvas(size = 32): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, size, size);
  }
  return c;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export interface HumanHandLike {
  score?: number;
  keypoints?: Array<[number, number, number?]>;
}

/**
 * Convert @vladmandic/human 21-point hand detections (pixel coordinates) into
 * MediaPipe's normalized HandLandmarkerResult structure.
 */
export function humanHandsToLandmarkerResult(
  hands: HumanHandLike[],
  width: number,
  height: number
): HandLandmarkerResult {
  if (!hands.length || width <= 0 || height <= 0) return EMPTY_RESULT;

  const valid = hands
    .filter((h) => Array.isArray(h.keypoints) && h.keypoints.length >= 21)
    .map((h) => {
      const lm: NormalizedLandmark[] = h.keypoints!.slice(0, 21).map((pt) => ({
        x: clamp01((pt[0] ?? 0) / width),
        y: clamp01((pt[1] ?? 0) / height),
        z: (pt[2] ?? 0) / width,
        visibility: 1,
      }));
      const wristX = lm[0].x;
      return { lm, score: h.score ?? 1, wristX };
    });

  if (!valid.length) return EMPTY_RESULT;

  // In a single-hand frame, treat the hand as the primary ("Right") play hand.
  // In a two-hand frame, mirror-display puts larger raw X on the user's left,
  // so assign "Left" (modifier) to the larger raw X and "Right" (play) to the
  // smaller raw X.
  const labels: ("Left" | "Right")[] =
    valid.length === 1
      ? ["Right"]
      : valid.map((h, i) => {
          const other = valid[i === 0 ? 1 : 0];
          return h.wristX > other.wristX ? "Left" : "Right";
        });

  const landmarks = valid.map((v) => v.lm);
  const handednesses = valid.map((v, i) => [
    {
      score: v.score,
      index: i,
      categoryName: labels[i],
      displayName: labels[i],
    },
  ]);

  return {
    landmarks,
    worldLandmarks: [],
    handednesses,
    handedness: handednesses,
  };
}

/**
 * Zero-WebGL hand tracker powered by @vladmandic/human on TFJS WASM (with
 * pure-JS CPU fallback). Dynamically imported only when MediaPipe WebGL is
 * unavailable or fails, so WebGL users pay zero bundle cost.
 */
async function createZeroWebGLTracker(
  numHands: number,
  onStatus?: (msg: string) => void
): Promise<HandTracker> {
  onStatus?.("WebGL unavailable, loading CPU hand tracker...");
  const { default: Human } = await import("@vladmandic/human");

  const buildHuman = async (backend: "wasm" | "cpu") => {
    const human = new Human({
      backend,
      wasmPath: TFJS_WASM_PATH,
      modelBasePath: HUMAN_MODEL_BASE_PATH,
      debug: false,
      cacheSensitivity: 0,
      async: true,
      warmup: "none",
      face: { enabled: false },
      body: { enabled: false },
      object: { enabled: false },
      gesture: { enabled: false },
      segmentation: { enabled: false },
      hand: {
        enabled: true,
        maxDetected: numHands,
        landmarks: true,
        rotation: false,
        minConfidence: 0.45,
        iouThreshold: 0.2,
        skipFrames: 1,
        skipTime: 100,
      },
    });
    await human.load();
    const warmup = createWarmupCanvas(64);
    if (warmup) {
      await human.detect(warmup);
    }
    return human;
  };

  let human: Awaited<ReturnType<typeof buildHuman>>;
  let backend: HandTrackerBackend = "wasm-cpu";
  try {
    human = await buildHuman("wasm");
    backend = "wasm-cpu";
  } catch (wasmErr) {
    console.warn(
      "[dice] TFJS WASM hand tracker failed; falling back to pure-JS CPU:",
      wasmErr
    );
    onStatus?.("Loading pure-JS CPU hand tracker...");
    human = await buildHuman("cpu");
    backend = "js-cpu";
  }

  // Downscale camera frames to <= 320px wide on a reusable 2D canvas so CPU
  // inference runs comfortably at ~20-25fps without blocking the UI thread.
  const workCanvas =
    typeof document !== "undefined" ? document.createElement("canvas") : null;
  const workCtx = workCanvas ? workCanvas.getContext("2d") : null;

  let latest: HandLandmarkerResult = EMPTY_RESULT;
  let inFlight = false;
  let closed = false;

  onStatus?.(
    backend === "wasm-cpu"
      ? "Hand tracker ready (CPU WASM mode)."
      : "Hand tracker ready (CPU mode)."
  );

  return {
    backend,
    detectForVideo(video: HTMLVideoElement): HandLandmarkerResult {
      if (closed || inFlight || !workCanvas || !workCtx) return latest;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!vw || !vh) return latest;

      const scale = Math.min(1, 320 / vw);
      const w = Math.max(64, Math.round(vw * scale));
      const h = Math.max(48, Math.round(vh * scale));
      if (workCanvas.width !== w || workCanvas.height !== h) {
        workCanvas.width = w;
        workCanvas.height = h;
      }
      workCtx.drawImage(video, 0, 0, w, h);

      inFlight = true;
      void human
        .detect(workCanvas)
        .then((res) => {
          if (!closed) {
            latest = humanHandsToLandmarkerResult(
              (res.hand ?? []) as HumanHandLike[],
              w,
              h
            );
          }
        })
        .catch((err) => {
          console.warn("[dice] CPU hand tracker frame failed:", err);
        })
        .finally(() => {
          inFlight = false;
        });

      return latest;
    },
    close() {
      closed = true;
      latest = EMPTY_RESULT;
    },
  };
}

export interface MediaPipeLike {
  detectForVideo(
    image: HTMLVideoElement | HTMLCanvasElement,
    timestampMs: number
  ): HandLandmarkerResult;
  close(): void;
}

/**
 * Wrap a MediaPipe HandLandmarker so that:
 *  - Timestamps are strictly monotonically increasing (required by VIDEO mode).
 *  - Any mid-session WebGL context loss or `activeTexture` crash is caught and
 *    transparently hot-swapped to the zero-WebGL CPU tracker instead of killing
 *    the animation loop.
 */
export function wrapMediaPipeTracker(
  initial: MediaPipeLike,
  initialBackend: "mediapipe-gpu" | "mediapipe-cpu",
  createFallback: () => Promise<HandTracker>,
  initialTimestamp = 1
): HandTracker {
  let active: MediaPipeLike | null = initial;
  let fallback: HandTracker | null = null;
  let fallbackStarting = false;
  let closed = false;
  let lastTs = initialTimestamp;
  let currentBackend: HandTrackerBackend = initialBackend;

  return {
    get backend() {
      return currentBackend;
    },
    detectForVideo(
      video: HTMLVideoElement,
      timestampMs: number
    ): HandLandmarkerResult {
      if (closed) return EMPTY_RESULT;
      if (fallback) {
        return fallback.detectForVideo(video, timestampMs);
      }
      if (!active) return EMPTY_RESULT;

      const ts = Math.max(lastTs + 1, Math.round(timestampMs));
      lastTs = ts;

      try {
        return active.detectForVideo(video, ts);
      } catch (err) {
        console.warn(
          "[dice] MediaPipe frame failed at runtime; switching to CPU hand tracker:",
          err
        );
        try {
          active.close();
        } catch {
          /* ignore */
        }
        active = null;
        if (!fallbackStarting) {
          fallbackStarting = true;
          void createFallback()
            .then((fb) => {
              if (closed) {
                fb.close();
                return;
              }
              fallback = fb;
              currentBackend = fb.backend;
            })
            .catch((fbErr) => {
              console.warn("[dice] CPU hand tracker fallback failed:", fbErr);
            });
        }
        return EMPTY_RESULT;
      }
    },
    close() {
      closed = true;
      if (active) {
        try {
          active.close();
        } catch {
          /* ignore */
        }
        active = null;
      }
      if (fallback) {
        fallback.close();
        fallback = null;
      }
    },
  };
}

interface MediaPipeCandidate {
  delegate: "GPU" | "CPU";
  useHtmlCanvas: boolean;
}

export interface CreateLandmarkerDeps {
  probe?: () => WebGLCapabilities;
  createMediaPipe?: (
    candidate: MediaPipeCandidate,
    numHands: number,
    onStatus?: (msg: string) => void
  ) => Promise<MediaPipeLike>;
  createFallback?: (
    numHands: number,
    onStatus?: (msg: string) => void
  ) => Promise<HandTracker>;
  warmupCanvas?: () => HTMLCanvasElement | null;
}

/**
 * Create a HandTracker. Prefers MediaPipe GPU (fastest) -> MediaPipe CPU ->
 * zero-WebGL WASM/JS CPU fallback, verifying MediaPipe with a 1-frame warmup
 * so WebGL/kGpuService/activeTexture errors are caught before tracking begins.
 */
export async function createHandLandmarker(
  opts: LandmarkerInit = {},
  deps: CreateLandmarkerDeps = {}
): Promise<HandTracker> {
  const { numHands = 2, onStatus } = opts;
  const webgl = (deps.probe ?? probeWebGL)();
  const hasAnyWebGL =
    webgl.htmlWebgl2 ||
    webgl.htmlWebgl1 ||
    webgl.offscreenWebgl2 ||
    webgl.offscreenWebgl1;

  const makeFallback = () =>
    (deps.createFallback ?? createZeroWebGLTracker)(numHands, onStatus);

  if (hasAnyWebGL) {
    let filesetPromise: Promise<
      Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>
    > | null = null;
    let resolvedModelPath: string | null = null;

    const defaultCreateMediaPipe = async (
      candidate: MediaPipeCandidate
    ): Promise<MediaPipeLike> => {
      if (!filesetPromise || !resolvedModelPath) {
        const localModelOk = await headOk(LOCAL_MODEL);
        const wasmPath = (await headOk(`${LOCAL_WASM}/vision_wasm_internal.js`))
          ? LOCAL_WASM
          : CDN_WASM;
        resolvedModelPath = localModelOk ? LOCAL_MODEL : CDN_MODEL;
        onStatus?.(
          `Loading vision runtime (${wasmPath === LOCAL_WASM ? "local" : "CDN"})...`
        );
        filesetPromise = FilesetResolver.forVisionTasks(wasmPath);
      }
      const fileset = await filesetPromise;
      onStatus?.(
        `Loading hand model (${resolvedModelPath === LOCAL_MODEL ? "local" : "CDN"})...`
      );

      const mpOpts: HandLandmarkerOptionsWithCanvas = {
        baseOptions: {
          modelAssetPath: resolvedModelPath,
          delegate: candidate.delegate,
        },
        runningMode: "VIDEO",
        numHands,
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      };
      if (candidate.useHtmlCanvas && typeof document !== "undefined") {
        const glCanvas = document.createElement("canvas");
        glCanvas.width = 1;
        glCanvas.height = 1;
        mpOpts.canvas = glCanvas;
      }
      return HandLandmarker.createFromOptions(fileset, mpOpts);
    };

    const createMediaPipe = deps.createMediaPipe ?? defaultCreateMediaPipe;

    // Order candidates: fastest working WebGL path first, preferring explicit
    // HTMLCanvasElement when available to sidestep OffscreenCanvas WebGL bugs.
    const candidates: MediaPipeCandidate[] = [];
    if (webgl.htmlWebgl2) {
      candidates.push({ delegate: "GPU", useHtmlCanvas: true });
    } else if (webgl.offscreenWebgl2) {
      candidates.push({ delegate: "GPU", useHtmlCanvas: false });
    }
    if (webgl.htmlWebgl2 || webgl.htmlWebgl1) {
      candidates.push({ delegate: "CPU", useHtmlCanvas: true });
    }
    if (webgl.offscreenWebgl2 || webgl.offscreenWebgl1) {
      candidates.push({ delegate: "CPU", useHtmlCanvas: false });
    }

    const warmup = (deps.warmupCanvas ?? (() => createWarmupCanvas(32)))();

    for (const candidate of candidates) {
      let instance: MediaPipeLike | null = null;
      try {
        instance = await createMediaPipe(candidate, numHands, onStatus);
        // Run a 1-frame warmup to catch lazy kGpuService / StartRun /
        // GLctx.activeTexture errors before returning to the studio loop.
        if (warmup) {
          instance.detectForVideo(warmup, 1);
        }
        const backend =
          candidate.delegate === "GPU" ? "mediapipe-gpu" : "mediapipe-cpu";
        onStatus?.(
          backend === "mediapipe-gpu"
            ? "Hand tracker ready."
            : "Hand tracker ready (CPU mode)."
        );
        return wrapMediaPipeTracker(instance, backend, makeFallback, 1);
      } catch (err) {
        console.warn(
          `[dice] MediaPipe ${candidate.delegate} (${candidate.useHtmlCanvas ? "canvas" : "offscreen"}) failed:`,
          err
        );
        if (instance) {
          try {
            instance.close();
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  return makeFallback();
}
