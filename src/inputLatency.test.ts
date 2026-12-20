import { afterEach, describe, expect, it, vi } from "vitest";

import {
  InputLatency,
  LATENCY_FRESH_MS,
  forgetLatency,
  latencyLabel,
  latencyMeter,
  resetLatency,
  subscribeLatency,
} from "./inputLatency";

afterEach(() => {
  resetLatency();
  vi.useRealTimers();
});

describe("InputLatency", () => {
  it("measures the gap from input to the next output", () => {
    const meter = new InputLatency();
    expect(meter.reading(0)).toBeNull();
    meter.markSent(1_000);
    expect(meter.markOutput(1_042)).toBe(true);
    expect(meter.reading(1_050)).toEqual({ ms: 42, samples: 1 });
  });

  it("only counts the first output after the most recent input", () => {
    const meter = new InputLatency();
    meter.markSent(990);
    meter.markSent(1_000);
    meter.markOutput(1_030);
    // Even if the actual echo is later, we cannot identify it.
    expect(meter.markOutput(1_050)).toBe(false);
    expect(meter.reading(1_100)).toEqual({ ms: 30, samples: 1 });
  });

  it("takes the median of the last five observations", () => {
    const meter = new InputLatency();
    let now = 0;
    for (const ms of [10, 90, 20, 40, 30, 50]) {
      meter.markSent(now);
      now += ms;
      meter.markOutput(now);
    }
    expect(meter.reading(now)).toEqual({ ms: 40, samples: 5 });
  });

  it("rejects clock reversals and expires unanswered input", () => {
    const meter = new InputLatency();
    meter.markSent(1_000);
    expect(meter.markOutput(995)).toBe(false);
    meter.markSent(1_000);
    expect(meter.markOutput(1_000 + LATENCY_FRESH_MS + 1)).toBe(false);
    expect(meter.reading(17_000)).toBeNull();
  });

  it("cannot revive expired observations when a timer was delayed", () => {
    const meter = new InputLatency();
    for (let i = 0; i < 5; i++) {
      meter.markSent(i * 100);
      meter.markOutput(i * 100 + 2);
    }
    expect(meter.reading(16_000)).toBeNull();
    meter.markSent(16_000);
    meter.markOutput(16_085);
    expect(meter.reading(16_085)).toEqual({ ms: 85, samples: 1 });
  });

  it("goes stale instead of showing an old number", () => {
    const meter = new InputLatency();
    meter.markSent(0);
    meter.markOutput(25);
    expect(meter.reading(25 + LATENCY_FRESH_MS)).toEqual({ ms: 25, samples: 1 });
    expect(meter.reading(25 + LATENCY_FRESH_MS + 1)).toBeNull();
  });

  it("updates the median as individual observations expire without new output", () => {
    vi.useFakeTimers();
    const readings: (number | undefined)[] = [];
    const meter = new InputLatency(() => readings.push(meter.reading(performance.now())?.ms));
    for (const gap of [2, 84]) {
      meter.markSent(performance.now());
      vi.advanceTimersByTime(gap);
      meter.markOutput(performance.now());
    }
    expect(readings).toEqual([2, 43]);
    vi.advanceTimersByTime(LATENCY_FRESH_MS);
    expect(readings).toEqual([2, 43, 84]);
    vi.advanceTimersByTime(2);
    expect(readings).toEqual([2, 43, 84, undefined]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the shared meter registry", () => {
  it("reports one session's label and forgets it on request", () => {
    latencyMeter("s-1").markSent(1_000);
    latencyMeter("s-1").markOutput(1_012);
    expect(latencyLabel("s-1", 1_020, (ms) => ms + " ms")).toBe("12 ms");
    expect(
      latencyLabel("s-2", 1_020, (ms) => ms + " ms"),
      "another session has none",
    ).toBe("");
    expect(latencyLabel(null, 1_020, (ms) => ms + " ms")).toBe("");
    forgetLatency("s-1");
    expect(latencyLabel("s-1", 1_020, (ms) => ms + " ms")).toBe("");
  });

  it("tells subscribers when a sample lands", () => {
    let calls = 0;
    const stop = subscribeLatency(() => calls++);
    latencyMeter("s-3").markSent(0);
    latencyMeter("s-3").markOutput(5);
    stop();
    latencyMeter("s-3").markSent(0);
    latencyMeter("s-3").markOutput(6);
    expect(calls).toBe(1);
  });
});
