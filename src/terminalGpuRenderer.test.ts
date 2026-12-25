import type { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
  addons: [] as { dispose: ReturnType<typeof vi.fn>; lose(): void }[],
  enabled: true,
}));
vi.mock("./terminalRegistry", () => ({ isWebglEnabled: () => fixtures.enabled }));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    dispose = vi.fn();
    private loss = () => {};
    constructor() {
      fixtures.addons.push(this);
    }
    onContextLoss(callback: () => void) {
      this.loss = callback;
    }
    lose() {
      this.loss();
    }
  },
}));

import { TerminalGpuRenderer } from "./terminalGpuRenderer";

const renderers: TerminalGpuRenderer[] = [];
function renderer() {
  const loadAddon = vi.fn();
  const context = {
    term: { loadAddon } as unknown as Terminal,
    host: document.createElement("div"),
    disposed: false,
    visible: true,
    sessionId: "gpu-fixture",
  };
  const gpu = new TerminalGpuRenderer(context);
  renderers.push(gpu);
  gpu.refreshWebgl();
  return { gpu, context, loadAddon };
}
afterEach(() => {
  renderers.splice(0).forEach((r) => r.dispose());
  fixtures.addons.length = 0;
  fixtures.enabled = true;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps six GPU holders and evicts the least recently promoted renderer", () => {
  const holders = Array.from({ length: 6 }, renderer);
  holders[0].gpu.refreshWebgl();
  renderer();
  expect(fixtures.addons[0].dispose).not.toHaveBeenCalled();
  expect(fixtures.addons[1].dispose).toHaveBeenCalledOnce();
  expect(holders[0].loadAddon).toHaveBeenCalledOnce();
});

it("keeps a fast return warm but releases a long-hidden renderer until it is shown", () => {
  vi.useFakeTimers();
  const { gpu, context, loadAddon } = renderer();
  context.visible = false;
  gpu.suspend();
  vi.advanceTimersByTime(4900);
  context.visible = true;
  gpu.loadWebgl();
  vi.advanceTimersByTime(5000);
  expect(fixtures.addons[0].dispose).not.toHaveBeenCalled();
  context.visible = false;
  gpu.suspend();
  vi.advanceTimersByTime(5000);
  expect(fixtures.addons[0].dispose).toHaveBeenCalledOnce();
  fixtures.addons[0].lose();
  expect(vi.getTimerCount()).toBe(0);
  context.visible = true;
  gpu.loadWebgl();
  expect(loadAddon).toHaveBeenCalledTimes(2);
});

it("evicts a hidden renderer before a visible split and cancels its timer", () => {
  vi.useFakeTimers();
  const holders = Array.from({ length: 6 }, renderer);
  holders[4].context.visible = false;
  holders[4].gpu.suspend();
  renderer();
  expect(fixtures.addons[4].dispose).toHaveBeenCalledOnce();
  expect(fixtures.addons[0].dispose).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels hidden timers on dispose, loss or disabling the renderer", () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const holders = Array.from({ length: 3 }, renderer);
  for (const { gpu, context } of holders) {
    context.visible = false;
    gpu.suspend();
  }
  expect(vi.getTimerCount()).toBe(3);
  holders[0].gpu.dispose();
  fixtures.addons[1].lose();
  fixtures.enabled = false;
  holders[2].gpu.refreshWebgl();
  expect(vi.getTimerCount()).toBe(0);
});

it("defers reclaiming a GPU renderer when an evicted tab is briefly revisited", () => {
  vi.useFakeTimers();
  const holders = Array.from({ length: 6 }, renderer);
  const first = holders[0];
  first.context.visible = false;
  renderer();
  expect(fixtures.addons[0].dispose).toHaveBeenCalledOnce();

  first.context.visible = true;
  first.gpu.loadWebgl();
  expect(first.loadAddon).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(249);
  expect(first.loadAddon).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1);
  expect(first.loadAddon).toHaveBeenCalledTimes(2);
});

it("cancels a deferred renderer when hidden, disabled, or disposed", () => {
  vi.useFakeTimers();
  const holders = Array.from({ length: 6 }, renderer);
  const first = holders[0];
  first.context.visible = false;
  renderer();
  first.context.visible = true;
  first.gpu.loadWebgl();
  first.context.visible = false;
  first.gpu.suspend();
  vi.advanceTimersByTime(250);
  expect(first.loadAddon).toHaveBeenCalledOnce();

  first.context.visible = true;
  first.gpu.loadWebgl();
  fixtures.enabled = false;
  first.gpu.refreshWebgl();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(250);
  expect(first.loadAddon).toHaveBeenCalledOnce();

  fixtures.enabled = true;
  first.gpu.loadWebgl();
  first.context.disposed = true;
  first.gpu.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(250);
  expect(first.loadAddon).toHaveBeenCalledOnce();
});

it("reclaims an available slot immediately and cancels the pending retry", () => {
  vi.useFakeTimers();
  const holders = Array.from({ length: 6 }, renderer);
  const first = holders[0];
  first.context.visible = false;
  renderer();
  first.context.visible = true;
  first.gpu.loadWebgl();
  holders[1].gpu.dispose();
  first.gpu.loadWebgl();
  expect(first.loadAddon).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(250);
  expect(first.loadAddon).toHaveBeenCalledTimes(2);
});

it("limits context-loss recovery to three delayed attempts per minute", () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { loadAddon } = renderer();
  for (let i = 0; i < 4; i++) {
    fixtures.addons[fixtures.addons.length - 1].lose();
    vi.advanceTimersByTime(1999);
    expect(loadAddon).toHaveBeenCalledTimes(Math.min(i + 1, 4));
    vi.advanceTimersByTime(1);
  }
  expect(loadAddon).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels the renderer's recovery timer when its owner disposes it", () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { gpu, context, loadAddon } = renderer();
  fixtures.addons[0].lose();
  context.disposed = true;
  gpu.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(5000);
  expect(loadAddon).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
