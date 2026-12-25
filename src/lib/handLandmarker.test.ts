import { describe, expect, it, vi } from "vitest";
import {
  createHandLandmarker,
  humanHandsToLandmarkerResult,
  wrapMediaPipeTracker,
  type HandTracker,
  type MediaPipeLike,
} from "./handLandmarker";

function make21Keypoints(baseX: number, baseY: number): Array<[number, number, number]> {
  return Array.from({ length: 21 }, (_, i) => [baseX + i, baseY + i, -i * 0.5]);
}

describe("humanHandsToLandmarkerResult", () => {
  it("normalizes 21 pixel keypoints to [0, 1] and defaults single hand to Right", () => {
    const res = humanHandsToLandmarkerResult(
      [{ score: 0.92, keypoints: make21Keypoints(100, 60) }],
      320,
      240
    );
    expect(res.landmarks).toHaveLength(1);
    expect(res.landmarks[0]).toHaveLength(21);
    expect(res.landmarks[0][0].x).toBeCloseTo(100 / 320, 5);
    expect(res.landmarks[0][0].y).toBeCloseTo(60 / 240, 5);
    expect(res.handednesses[0][0].categoryName).toBe("Right");
  });

  it("assigns Left to larger raw X and Right to smaller raw X for two hands", () => {
    const res = humanHandsToLandmarkerResult(
      [
        { score: 0.9, keypoints: make21Keypoints(60, 100) },
        { score: 0.85, keypoints: make21Keypoints(240, 100) },
      ],
      320,
      240
    );
    expect(res.landmarks).toHaveLength(2);
    expect(res.handednesses[0][0].categoryName).toBe("Right");
    expect(res.handednesses[1][0].categoryName).toBe("Left");
  });

  it("returns empty result for invalid dimensions or incomplete keypoints", () => {
    expect(humanHandsToLandmarkerResult([], 320, 240).landmarks).toEqual([]);
    expect(
      humanHandsToLandmarkerResult([{ keypoints: [[1, 2, 0]] }], 320, 240).landmarks
    ).toEqual([]);
    expect(
      humanHandsToLandmarkerResult(
        [{ keypoints: make21Keypoints(10, 10) }],
        0,
        240
      ).landmarks
    ).toEqual([]);
  });
});

describe("createHandLandmarker fallback chain", () => {
  const dummyWarmup = {} as HTMLCanvasElement;
  const dummyVideo = {} as HTMLVideoElement;

  it("falls back from GPU kGpuService failure to CPU MediaPipe when CPU warmup succeeds", async () => {
    const calls: string[] = [];
    const cpuClose = vi.fn();
    const cpuDetect = vi.fn(() => ({
      landmarks: [],
      worldLandmarks: [],
      handednesses: [],
      handedness: [],
    }));

    const tracker = await createHandLandmarker(
      { numHands: 2 },
      {
        probe: () => ({
          htmlWebgl2: true,
          htmlWebgl1: true,
          offscreenWebgl2: true,
          offscreenWebgl1: true,
        }),
        warmupCanvas: () => dummyWarmup,
        createMediaPipe: async (candidate) => {
          calls.push(`${candidate.delegate}-${candidate.useHtmlCanvas ? "html" : "off"}`);
          if (candidate.delegate === "GPU") {
            throw new Error(
              'INTERNAL: Service "kGpuService" was not provided: emscripten_webgl_create_context() returned error 0'
            );
          }
          return { detectForVideo: cpuDetect, close: cpuClose };
        },
        createFallback: async () => {
          throw new Error("should not reach zero-WebGL fallback");
        },
      }
    );

    expect(calls).toEqual(["GPU-html", "CPU-html"]);
    expect(tracker.backend).toBe("mediapipe-cpu");
    expect(cpuDetect).toHaveBeenCalledTimes(1); // warmup ran
    tracker.close();
    expect(cpuClose).toHaveBeenCalledTimes(1);
  });

  it("catches activeTexture crash during MediaPipe warmup and falls back to zero-WebGL tracker", async () => {
    const closedCount = vi.fn();
    const fallbackTracker: HandTracker = {
      backend: "wasm-cpu",
      detectForVideo: vi.fn(() => ({
        landmarks: [],
        worldLandmarks: [],
        handednesses: [],
        handedness: [],
      })),
      close: vi.fn(),
    };

    const tracker = await createHandLandmarker(
      { numHands: 2 },
      {
        probe: () => ({
          htmlWebgl2: false,
          htmlWebgl1: true,
          offscreenWebgl2: false,
          offscreenWebgl1: false,
        }),
        warmupCanvas: () => dummyWarmup,
        createMediaPipe: async () => ({
          detectForVideo: () => {
            throw new TypeError(
              "Cannot read properties of undefined (reading 'activeTexture')"
            );
          },
          close: closedCount,
        }),
        createFallback: async () => fallbackTracker,
      }
    );

    expect(closedCount).toHaveBeenCalledTimes(1);
    expect(tracker.backend).toBe("wasm-cpu");
    tracker.detectForVideo(dummyVideo, 50);
    expect(fallbackTracker.detectForVideo).toHaveBeenCalledTimes(1);
  });

  it("skips MediaPipe entirely when WebGL is completely disabled", async () => {
    const createMediaPipe = vi.fn();
    const fallbackTracker: HandTracker = {
      backend: "wasm-cpu",
      detectForVideo: () => ({
        landmarks: [],
        worldLandmarks: [],
        handednesses: [],
        handedness: [],
      }),
      close: () => {},
    };

    const tracker = await createHandLandmarker(
      { numHands: 2 },
      {
        probe: () => ({
          htmlWebgl2: false,
          htmlWebgl1: false,
          offscreenWebgl2: false,
          offscreenWebgl1: false,
        }),
        createMediaPipe,
        createFallback: async () => fallbackTracker,
      }
    );

    expect(createMediaPipe).not.toHaveBeenCalled();
    expect(tracker.backend).toBe("wasm-cpu");
  });
});

describe("wrapMediaPipeTracker runtime resilience", () => {
  it("enforces monotonically increasing timestamps and hot-swaps to CPU fallback on runtime crash", async () => {
    const dummyVideo = {} as HTMLVideoElement;
    const seenTs: number[] = [];
    let shouldCrash = false;

    const mp: MediaPipeLike = {
      detectForVideo: (_img, ts) => {
        seenTs.push(ts);
        if (shouldCrash) {
          throw new TypeError(
            "Cannot read properties of undefined (reading 'activeTexture')"
          );
        }
        return { landmarks: [], worldLandmarks: [], handednesses: [], handedness: [] };
      },
      close: vi.fn(),
    };

    const fbDetect = vi.fn(() => ({
      landmarks: [],
      worldLandmarks: [],
      handednesses: [],
      handedness: [],
    }));
    const fb: HandTracker = {
      backend: "wasm-cpu",
      detectForVideo: fbDetect,
      close: vi.fn(),
    };

    const wrapped = wrapMediaPipeTracker(mp, "mediapipe-gpu", async () => fb, 1);
    wrapped.detectForVideo(dummyVideo, 1);
    wrapped.detectForVideo(dummyVideo, 1);
    expect(seenTs).toEqual([2, 3]);

    // Trigger runtime WebGL context loss crash
    shouldCrash = true;
    expect(() => wrapped.detectForVideo(dummyVideo, 10)).not.toThrow();
    expect(mp.close).toHaveBeenCalledTimes(1);

    // Let async fallback promise settle
    await Promise.resolve();
    await Promise.resolve();

    expect(wrapped.backend).toBe("wasm-cpu");
    wrapped.detectForVideo(dummyVideo, 20);
    expect(fbDetect).toHaveBeenCalledTimes(1);
  });
});
