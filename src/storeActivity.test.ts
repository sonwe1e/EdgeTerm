import { beforeEach, describe, expect, it, vi } from "vitest";

// The store reaches platform.ts through the shortcut table, and IS_MAC is a
// build-time constant vitest does not define.
vi.mock("./platform", () => ({ HAS_TRAY: true, IS_MAC: true, IS_WINDOWS: false }));

import { useStore, type Tab } from "./store";

const initialState = useStore.getState();

const makeTab = (id: string): Tab => ({
  info: {
    id,
    profileId: id,
    name: id,
    kind: "local",
    protocol: "shell",
    address: "default shell",
    color: "#4ea1f3",
    supportsRemoteFiles: false,
    recording: null,
    legacyAlgorithms: [],
    sharedConnection: false,
  },
  profile: { id, name: id, kind: "local" },
  number: id === "one" ? 1 : 2,
  ordinal: 0,
  state: "connected",
  commandActivity: "idle",
  activityKind: "command",
  paneId: initialState.activePaneId,
});

beforeEach(() => {
  useStore.setState(
    {
      ...initialState,
      tabs: [makeTab("one"), makeTab("two")],
      activeId: "one",
      panes: [{ id: initialState.activePaneId, activeTabId: "one" }],
    },
    true,
  );
});

describe("clipboard prompts belong to a live connection", () => {
  it.each(["closed", "error"] as const)("clears old prompts when a session becomes %s", (state) => {
    const pastePrompt = { sessionId: "one", text: "first\nsecond", inputTarget: "initial" };
    const clipboardPrompt = { sessionId: "one", text: "copied by the old connection" };
    useStore.setState({ pastePrompt, clipboardPrompt });

    useStore.getState().applyState("two", state);
    expect(useStore.getState().pastePrompt).toEqual(pastePrompt);
    expect(useStore.getState().clipboardPrompt).toEqual(clipboardPrompt);

    useStore.getState().applyState("one", state);
    expect(useStore.getState().pastePrompt).toBeNull();
    expect(useStore.getState().clipboardPrompt).toBeNull();
  });
});

describe("tab command activity", () => {
  it("keeps a background completion unread until the tab is selected", () => {
    const store = useStore.getState();
    store.markCommandStarted("two");
    store.markCommandCompleted("two");

    expect(useStore.getState().tabs[1].commandActivity).toBe("complete");
    useStore.getState().setActive("two");
    expect(useStore.getState().tabs[1].commandActivity).toBe("idle");
  });

  it("keeps a reported failure only until that session is visited or starts new work", () => {
    const store = useStore.getState();
    const failure = () => useStore.getState().tabs[1].failedExit;
    store.markCommandCompleted("two", "command", 17);
    expect(failure()).toBe(17);
    store.markCommandStarted("two");
    expect(failure()).toBeUndefined();
    store.markCommandCompleted("two", "command", 0);
    expect(failure()).toBeUndefined();
    store.markCommandCompleted("two", "command", 7);
    store.setActive("two");
    expect(failure()).toBeUndefined();
    store.markCommandCompleted("two", "command", 9);
    expect(failure()).toBeUndefined();
    store.setActive("one");
    store.markCommandCompleted("two", "command", 2);
    store.applyState("two", "closed", "exited");
    expect(failure()).toBeUndefined();
  });

  it("acknowledges a bell without stopping an agent that is still running", () => {
    const store = useStore.getState();
    store.markCommandStarted("two", "ai");
    store.noteTabBell("two");
    expect(useStore.getState().tabs[1].attention).toBe(true);
    store.setActive("two");
    expect(useStore.getState().tabs[1].attention).toBeUndefined();
    expect(useStore.getState().tabs[1].commandActivity).toBe("running");
  });

  it("does not leave a notification for the visible terminal", () => {
    const store = useStore.getState();
    store.markCommandStarted("one");
    store.markCommandCompleted("one");

    expect(useStore.getState().tabs[0].commandActivity).toBe("idle");
  });

  it("keeps the same tab list when selecting a tab with nothing to acknowledge", () => {
    const before = useStore.getState().tabs;
    useStore.getState().setActive("two");

    // Every subscriber of `tabs` re-renders on a new array; selecting an idle
    // tab changes no tab, so it must not hand out one.
    expect(useStore.getState().activeId).toBe("two");
    expect(useStore.getState().tabs).toBe(before);
  });

  it("preserves running state when visited and clears it when the session ends", () => {
    const store = useStore.getState();
    store.markCommandStarted("two");
    store.setActive("two");
    expect(useStore.getState().tabs[1].commandActivity).toBe("running");

    useStore.getState().applyState("two", "closed", "exited");
    expect(useStore.getState().tabs[1].commandActivity).toBe("idle");
  });
});
