import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  writeSession: vi.fn(async () => undefined),
  sessionGeneration: vi.fn((id: string) => id + "-1"),
  writeFixedSessions: vi.fn(async () => undefined),
}));

import * as api from "./api";
import { sendSessionInput } from "./sessionInput";
import { transferStarted } from "./terminalOwnership";
import { clearPendingInput, takePendingInput } from "./pendingInput";
import { useStore, type Tab } from "./store";
import type { SessionKind, SessionState } from "./types";

const writeSession = vi.mocked(api.writeSession);

const tab = (id: string, kind: SessionKind, state: SessionState = "connected") =>
  ({ info: { id, kind }, state }) as unknown as Tab;

const fixture = () => {
  useStore.setState({
    tabs: [
      tab("src", "ssh"),
      tab("peer", "ssh"),
      tab("file", "sftp"),
      tab("offline", " ssh" as SessionKind, "closed"),
    ],
    activeId: "src",
    broadcastInput: false,
  });
};

beforeEach(() => {
  writeSession.mockClear();
  fixture();
});

afterEach(() => {
  vi.clearAllMocks();
  clearPendingInput("src");
  clearPendingInput("peer");
  useStore.setState({ tabs: [], activeId: null, broadcastInput: false });
});

describe("fixed input", () => {
  const arm = () => {
    const fixedBroadcast = [
      ["src", "src-1"],
      ["peer", "peer-1"],
    ] as const;
    useStore.setState({ broadcastInput: true, fixedBroadcast });
    return fixedBroadcast;
  };

  it("never sends a suffix to a late arrival, even when the peer list grows between keys", async () => {
    const targets = arm();
    sendSessionInput("src", "echo ");
    useStore.setState((s) => ({ tabs: [...s.tabs, tab("late", "local")] }));
    sendSessionInput("src", "hello\r");
    sendSessionInput("src", "\x1b[?1;2c");
    await vi.waitFor(() => expect(api.writeFixedSessions).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.writeFixedSessions).mock.calls).toEqual([
      [targets, "echo "],
      [targets, "hello\r"],
    ]);
    expect(writeSession.mock.calls).toEqual([["src", "\x1b[?1;2c"]]);
  });

  it("disarms on a transient source switch or disconnect", () => {
    arm();
    useStore.setState({ activeId: "peer" });
    useStore.setState({ activeId: "src" });
    expect(useStore.getState().fixedBroadcast).toBeNull();
    arm();
    useStore.setState({ tabs: [tab("src", "ssh"), tab("peer", "ssh", "closed")] });
    expect(useStore.getState().broadcastInput).toBe(false);
  });

  it("retires the whole group when a selected peer starts a binary transfer", () => {
    const targets = arm();
    transferStarted("other");
    expect(useStore.getState().fixedBroadcast).toBe(targets);
    transferStarted("peer");
    expect(useStore.getState().fixedBroadcast).toBeNull();
    expect(useStore.getState().broadcastInput).toBe(false);
  });

  it("rechecks reused ids before dispatch", async () => {
    arm();
    sendSessionInput("src", "x");
    vi.mocked(api.sessionGeneration).mockReturnValueOnce("replacement");
    await Promise.resolve();
    expect(api.writeFixedSessions).not.toHaveBeenCalled();
    expect(useStore.getState().broadcastInput).toBe(false);
  });

  it("rejects queued suffixes after a failed write", async () => {
    arm();
    vi.mocked(api.writeFixedSessions).mockRejectedValueOnce(new Error("closed"));
    sendSessionInput("src", "first");
    sendSessionInput("src", "second");
    await vi.waitFor(() => expect(useStore.getState().fixedBroadcast).toBeNull());
    expect(api.writeFixedSessions).toHaveBeenCalledTimes(1);
  });

  it("a late failure after Stop cannot write the old queue or stop the new group", async () => {
    arm();
    let fail!: (error: Error) => void;
    vi.mocked(api.writeFixedSessions).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    sendSessionInput("src", "first");
    sendSessionInput("src", "second");
    await Promise.resolve();
    expect(api.writeFixedSessions).toHaveBeenCalledTimes(1);
    useStore.getState().setBroadcastInput(false);
    const next = arm();
    fail(new Error("closed"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.writeFixedSessions).toHaveBeenCalledTimes(1);
    expect(useStore.getState().fixedBroadcast).toBe(next);
  });
});

describe("sendSessionInput", () => {
  it("writes the focused session only when synchronized input is off", () => {
    sendSessionInput("src", "ls");
    expect(writeSession).toHaveBeenCalledTimes(1);
    expect(writeSession).toHaveBeenCalledWith("src", "ls");
  });

  it("writes every connected shell when synchronized input is on", () => {
    useStore.setState({ broadcastInput: true });
    sendSessionInput("src", "ls");
    expect(writeSession.mock.calls.map(([id]) => id)).toEqual(["src", "peer"]);
    for (const [, data] of writeSession.mock.calls) expect(data).toBe("ls");
  });

  it("holds input typed during the handshake and broadcasts nothing yet", () => {
    useStore.setState({
      tabs: [tab("src", "ssh", "connecting"), tab("peer", "ssh")],
      broadcastInput: true,
    });
    sendSessionInput("src", "early");
    expect(writeSession).not.toHaveBeenCalled();
    expect(takePendingInput("src")).toBe("early");
  });

  it("does not broadcast to a file session or a closed shell", () => {
    useStore.setState({
      tabs: [
        tab("src", "ssh"),
        tab("peer", "ssh"),
        tab("file", "sftp"),
        tab("offline", "ssh", "closed"),
      ],
      broadcastInput: true,
    });
    sendSessionInput("src", "x");
    expect(writeSession.mock.calls.map(([id]) => id)).toEqual(["src", "peer"]);
  });
});
