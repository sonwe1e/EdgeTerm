import { afterEach, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ writeSession: vi.fn(async () => {}) }));

import * as api from "./api";
import { newStopSignal, sendUnits } from "./senderSend";

afterEach(() => vi.clearAllMocks());

// Regression d64b0e0 37ef279
it.each([
  ["failed", "pending"],
  ["pending", "failed"],
])("awaits every peer, even when %s is first", async (firstId, secondId) => {
  let finishPending!: () => void;
  const pendingWrite = new Promise<void>((resolve) => {
    finishPending = resolve;
  });
  const write = (id: string) =>
    id === "failed" ? Promise.reject(new Error("peer disconnected")) : pendingWrite;
  vi.mocked(api.writeSession).mockImplementationOnce(write).mockImplementationOnce(write);

  const first = sendUnits([firstId, secondId, firstId], ["original\n"], "lf", newStopSignal());
  let settled = false;
  void first.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  // The other session is still writing; reporting now would take Stop away
  // from a send that is still in flight. A real tick, not a microtask, so the
  // old reject-on-first-failure path is measurably different.
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(settled, "still waiting for the sibling").toBe(false);
  expect(api.writeSession).toHaveBeenCalledTimes(2);
  expect(await sendUnits(["pending"], ["other"], "lf", newStopSignal())).toEqual({
    sent: [],
    skipped: ["pending"],
  });
  finishPending();
  await expect(first).rejects.toThrow("peer disconnected");

  // Every session settled, so nothing is left reserved for the next send.
  const retry = await sendUnits(["failed", "pending"], ["retry\n"], "lf", newStopSignal());
  expect(retry).toEqual({ sent: ["failed", "pending"], skipped: [] });
});
