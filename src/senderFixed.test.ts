import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "./api";
import { getSchedule, startSchedule, stopSchedule } from "./senderSchedule";
import { captureSenderRecipients, newStopSignal, sendFixedUnits, sendUnits } from "./senderSend";
import { useStore, type Tab } from "./store";
import { getController } from "./terminalRegistry";
import { transferStarted } from "./terminalOwnership";

vi.mock("./api", () => ({
  sessionGeneration: vi.fn((id: string) => id + "-1"),
  writeFixedSessions: vi.fn(async () => undefined),
  writeSession: vi.fn(async () => undefined),
}));
vi.mock("./terminalRegistry", () => ({ getController: vi.fn() }));

const tab = (id: string, kind = "ssh", state = "connected") =>
  ({
    info: { id, kind, name: id, address: "box" },
    profile: { username: "reader" },
    state,
    number: 1,
  }) as Tab;
const initial = useStore.getState();
const tabs = [tab("a"), tab("b"), tab("files", "sftp"), tab("late", "ssh", "connecting")];
const group = [
  ["a", "a-1"],
  ["b", "b-1"],
];
const fixed = () => ({
  target: "fixed" as const,
  text: "date",
  sessionId: null,
  ending: "lf" as const,
  recipients: captureSenderRecipients(tabs),
  every: 1,
  times: 0,
});
beforeEach(() => {
  vi.useFakeTimers();
  useStore.setState({ tabs, activeId: "a", status: "" });
});
afterEach(() => {
  stopSchedule();
  vi.resetAllMocks();
  vi.useRealTimers();
  useStore.setState(initial);
});

it("pins the reviewed connections across repeat ticks, focus changes and joins", async () => {
  expect(startSchedule({ ...fixed(), times: 2 })).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  useStore.setState({ tabs: [tab("late"), tab("b"), tab("a")], activeId: "late" });
  await vi.advanceTimersByTimeAsync(2000);
  expect(vi.mocked(api.writeFixedSessions).mock.calls).toEqual([
    [group, "date\n"],
    [group, "date\n"],
  ]);
  expect(api.writeSession).not.toHaveBeenCalled();
  expect(getSchedule()).toBeNull();
});

it("preserves live membership for All Sessions", async () => {
  expect(startSchedule({ ...fixed(), target: "all", times: 2 })).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  useStore.setState({ tabs: [tab("late"), tab("b"), tab("a")] });
  await vi.advanceTimersByTimeAsync(2000);
  expect(vi.mocked(api.writeSession).mock.calls.map(([id]) => id)).toEqual([
    "a",
    "b",
    "late",
    "b",
    "a",
  ]);
  expect(api.writeFixedSessions).not.toHaveBeenCalled();
});

it("stops when a target disappears even if it returns between ticks", async () => {
  startSchedule(fixed());
  await vi.advanceTimersByTimeAsync(1);
  useStore.setState({ tabs: [tab("a")] });
  expect(getSchedule()).toBeNull();
  useStore.setState({ tabs });
  await vi.advanceTimersByTimeAsync(5000);
  expect(api.writeFixedSessions).toHaveBeenCalledTimes(1);
  expect(useStore.getState().status).toContain("reader@box");
});

it("refuses a missing generation or empty list without downgrading to All", () => {
  vi.mocked(api.sessionGeneration).mockReturnValueOnce(undefined);
  expect(() => captureSenderRecipients(tabs)).toThrow();
  expect(startSchedule({ ...fixed(), recipients: [] })).toEqual({
    key: "sender.noConnectedTerminals",
  });
  expect(api.writeFixedSessions).not.toHaveBeenCalled();
  expect(api.writeSession).not.toHaveBeenCalled();
});

it.each(["reconnect", "transfer"] as const)("stops before the next line on %s", async (change) => {
  startSchedule({ ...fixed(), text: "first\nsecond" });
  await vi.advanceTimersByTimeAsync(1);
  if (change === "reconnect") {
    vi.mocked(api.sessionGeneration).mockImplementation((id) => (id === "b" ? "b-2" : id + "-1"));
  } else {
    vi.mocked(getController).mockImplementation((id) =>
      id === "b" ? ({ isTransferActive: () => true } as never) : undefined,
    );
  }
  await vi.advanceTimersByTimeAsync(5000);
  expect(api.writeFixedSessions).toHaveBeenCalledExactlyOnceWith(group, "first\n");
  expect(getSchedule()).toBeNull();
  expect(api.writeSession).not.toHaveBeenCalled();
});

it("does not resume when a transfer starts and finishes between ticks", async () => {
  startSchedule(fixed());
  await vi.advanceTimersByTimeAsync(1);
  transferStarted("late");
  expect(getSchedule()).not.toBeNull();
  transferStarted("b");
  expect(getSchedule()).toBeNull();
  await vi.advanceTimersByTimeAsync(5000);
  expect(api.writeFixedSessions).toHaveBeenCalledOnce();
});

it("does not retry a rejected batch, even when its outcome is unknown", async () => {
  vi.mocked(api.writeFixedSessions).mockRejectedValueOnce(new Error("lost reply"));
  startSchedule({ ...fixed(), text: "first\nsecond" });
  await vi.advanceTimersByTimeAsync(5000);
  expect(api.writeFixedSessions).toHaveBeenCalledExactlyOnceWith(group, "first\n");
  expect(useStore.getState().status).toContain("line 1");
  expect(getSchedule()).toBeNull();
});

it("reserves the entire group until an in-flight write settles after Stop", async () => {
  let release!: () => void;
  vi.mocked(api.writeFixedSessions).mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const stop = newStopSignal();
  const request = sendFixedUnits(fixed().recipients, ["one\n", "two\n"], "lf", stop);
  stop.stop();
  expect(await sendUnits(["b"], ["other"], "lf", newStopSignal())).toEqual({
    sent: [],
    skipped: ["b"],
  });
  await expect(
    sendFixedUnits(fixed().recipients, ["retry"], "lf", newStopSignal()),
  ).rejects.toThrow();
  release();
  await request;
  expect(api.writeFixedSessions).toHaveBeenCalledExactlyOnceWith(group, "one\n");
  await sendFixedUnits(fixed().recipients, ["next\n"], "lf", newStopSignal());
  expect(api.writeFixedSessions).toHaveBeenLastCalledWith(group, "next\n");
});
