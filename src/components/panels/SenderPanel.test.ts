import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../api", async (original) => ({
  ...(await original<typeof import("../../api")>()),
  listSenderCommands: vi.fn(),
  saveSenderCommand: vi.fn(),
  deleteSenderCommand: vi.fn(),
  sessionGeneration: vi.fn((id: string) => "token-" + id),
  writeFixedSessions: vi.fn(async () => undefined),
}));
vi.mock("../../senderSend", async (original) => ({
  ...(await original<typeof import("../../senderSend")>()),
  sendUnits: vi.fn(async () => ({ sent: ["sender-session"], skipped: [] })),
}));
const confirmDelete = vi.fn(async () => true);
vi.mock("../../nativeDialog", () => ({
  ask: (...args: unknown[]) => confirmDelete(...(args as [])),
  open: vi.fn(),
  save: vi.fn(),
}));

import * as api from "../../api";
import { sendUnits } from "../../senderSend";
import { IS_WINDOWS } from "../../platform";
import { useStore, type Tab } from "../../store";
import type { SavedCommand, SessionProfile } from "../../types";
import { SenderPanel } from "./SenderPanel";

const initial = useStore.getState();
const saved: SavedCommand = {
  id: "status",
  name: "Check status",
  text: "status",
  ending: "crlf",
  scope: { type: "global" },
};

/** A saved profile, so a scope chain has something to name. */
const profile = (id: string, name: string): SessionProfile => ({
  id,
  name,
  kind: "ssh",
  host: "10.0.1.11",
  port: 22,
});

const senderTab = (id: string, state: Tab["state"], kind: Tab["info"]["kind"] = "ssh"): Tab => ({
  info: {
    id,
    profileId: null,
    name: id,
    kind,
    protocol: kind,
    address: "fixture",
    color: null,
    supportsRemoteFiles: kind === "sftp",
    recording: null,
    legacyAlgorithms: [],
    sharedConnection: false,
  },
  profile: { id, name: id, kind },
  number: 1,
  ordinal: 0,
  state,
  commandActivity: "idle",
  activityKind: "command",
  paneId: initial.activePaneId,
});
let host: HTMLDivElement;
let root: Root;
const click = (element: Element) =>
  act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
const command = () => host.querySelector<HTMLTextAreaElement>("textarea")!;
const type = (value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      command(),
      value,
    );
    command().dispatchEvent(new Event("input", { bubbles: true }));
  });
const render = (compact = false) =>
  act(async () =>
    root.render(
      h(SenderPanel, {
        compact,
        canCompact: true,
        onExpandedChange: vi.fn(),
      }),
    ),
  );

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  vi.mocked(api.listSenderCommands).mockResolvedValue([saved]);
  useStore.setState({ ...initial, language: "en", tabs: [], activeId: null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useStore.setState(initial);
});

it("restores the compose draft after editing a saved command across the split library", async () => {
  await render();
  type("unfinished draft");
  await act(async () =>
    host
      .querySelector(".sender-command-tag")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
  );
  const edit = [...document.querySelectorAll('[role="menuitem"]')].find(
    (e) => e.textContent?.trim() === "Edit",
  )!;
  await click(edit);
  expect(command().value).toBe("status");
  await act(async () =>
    command().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })),
  );
  expect(command().value).toBe("unfinished draft");
  expect(api.saveSenderCommand).not.toHaveBeenCalled();
});

it("opens the repeat strip with the row's command instead of repeating it at once", async () => {
  useStore.setState({
    tabs: [senderTab("sender-session", "connected")],
    activeId: "sender-session",
  });
  await render();
  await act(async () =>
    host
      .querySelector(".sender-command-tag")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
  );
  const repeat = [...document.querySelectorAll('[role="menuitem"]')].find(
    (element) => element.textContent?.trim() === "Send Repeatedly",
  )!;
  await click(repeat);
  const strip = host.querySelector(".sender-repeat")!;
  expect(strip).not.toBeNull();
  // The command picked from the row is named on the strip — the compose box
  // above it is empty, so without this line Start would run something the
  // reader cannot see.
  expect(strip.querySelector("code")?.textContent).toBe("status");
  // It used to fire the first round on the spot with the stored interval,
  // count and target; now it waits for Start with those settings on screen.
  expect(strip.className).not.toContain("is-running");
  const start = strip.querySelector<HTMLButtonElement>(".sender-save-btn")!;
  expect(start.textContent).toBe("Start");
  expect(sendUnits).not.toHaveBeenCalled();
});

it("sends a compact saved command with its stored ending to the active session", async () => {
  const tab: Tab = {
    info: {
      id: "sender-session",
      profileId: null,
      name: "Local",
      kind: "local",
      protocol: "local",
      address: "",
      color: "",
      supportsRemoteFiles: false,
      recording: null,
      legacyAlgorithms: [],
      sharedConnection: false,
    },
    profile: { id: "", name: "Local", kind: "local" },
    number: 1,
    ordinal: 0,
    state: "connected",
    commandActivity: "idle",
    activityKind: "command",
    paneId: initial.activePaneId,
  };
  useStore.setState({ tabs: [tab], activeId: tab.info.id });
  await render(true);
  await click(host.querySelector(".sender-command-load")!);
  // The fifth argument is the per-line progress callback the quickbar's
  // sending mark and the compose row's line counter read.
  expect(sendUnits).toHaveBeenCalledWith(
    ["sender-session"],
    ["status\r\n"],
    "crlf",
    expect.any(Object),
    expect.any(Function),
  );
});

it("uses a submitting line ending for Windows cmd when a local tab opens", async () => {
  await render();
  const tab = senderTab("cmd", "connected", "local");
  tab.info.address = "C:\\Windows\\System32\\cmd.exe";
  await act(() => useStore.setState({ tabs: [tab], activeId: "cmd" }));
  type("echo ready");
  await click(host.querySelector<HTMLButtonElement>(".sender-send:not(.is-stop)")!);
  expect(sendUnits).toHaveBeenCalledWith(
    ["cmd"],
    [IS_WINDOWS ? "echo ready\r\n" : "echo ready\n"],
    IS_WINDOWS ? "crlf" : "lf",
    expect.any(Object),
    expect.any(Function),
  );
});

it("sends a manual all-target command only to connected terminal sessions", async () => {
  useStore.setState({
    tabs: [
      senderTab("ssh-connected", "connected"),
      senderTab("ssh-2-connected", "connected"),
      senderTab("ssh-closed", "closed"),
      senderTab("ssh-connecting", "connecting"),
      senderTab("local-error", "error", "local"),
      senderTab("file-connected", "connected", "sftp"),
    ],
    activeId: "ssh-connected",
  });
  await render();
  const target = host.querySelectorAll<HTMLSelectElement>(".sender-options select")[1]!;
  await act(async () => {
    target.value = "all";
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.querySelector('option[value="all"]')?.textContent).toBe("All Sessions (2)");
  type("whoami");
  await click(host.querySelector<HTMLButtonElement>(".sender-send:not(.is-stop)")!);
  expect(sendUnits).toHaveBeenCalledWith(
    ["ssh-connected", "ssh-2-connected"],
    ["whoami\n"],
    "lf",
    expect.any(Object),
    expect.any(Function),
  );
});

it("reviews fixed recipients before dispatch and excludes new connections during review", async () => {
  const tab = senderTab("shell", "connected");
  tab.profile.username = "user";
  tab.directories = { terminal: "/example" };
  const tabs = [tab, senderTab("files", "connected", "sftp")];
  useStore.setState({ tabs, activeId: tab.info.id });
  await render();
  const target = host.querySelectorAll<HTMLSelectElement>(".sender-options select")[1]!;
  await act(async () => {
    target.value = "fixed";
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
  type("whoami");
  confirmDelete.mockResolvedValueOnce(false);
  const send = host.querySelector<HTMLButtonElement>(".sender-send:not(.is-stop)")!;
  await click(send);
  expect(confirmDelete).toHaveBeenCalledWith(
    expect.stringContaining("user@fixture · /example"),
    expect.any(Object),
  );
  expect(api.writeFixedSessions).not.toHaveBeenCalled();
  confirmDelete.mockImplementationOnce(async () => {
    useStore.setState({ tabs: [...tabs, senderTab("late", "connected")], activeId: "late" });
    return true;
  });
  await click(send);
  expect(api.writeFixedSessions).toHaveBeenCalledExactlyOnceWith(
    [["shell", "token-shell"]],
    "whoami\n",
  );
  expect(sendUnits).not.toHaveBeenCalled();
  expect(useStore.getState().status).toContain("Queued");
});

it("does not send an all-target command when no terminal session is connected", async () => {
  useStore.setState({
    tabs: [
      senderTab("ssh-closed", "closed"),
      senderTab("ssh-connecting", "connecting"),
      senderTab("file-connected", "connected", "sftp"),
    ],
    activeId: "ssh-closed",
  });
  await render();
  const target = host.querySelectorAll<HTMLSelectElement>(".sender-options select")[1]!;
  await act(async () => {
    target.value = "all";
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.querySelector('option[value="all"]')?.textContent).toBe("All Sessions (0)");
  type("whoami");
  await click(host.querySelector<HTMLButtonElement>(".sender-send:not(.is-stop)")!);
  expect(sendUnits).not.toHaveBeenCalled();
  expect(useStore.getState().status).toBe("Sender: no connected terminal sessions");
});

it("keeps the existing no-session feedback when targeting only the current session", async () => {
  useStore.setState({ tabs: [senderTab("ssh-closed", "closed")], activeId: null });
  await render();
  type("whoami");
  await click(host.querySelector<HTMLButtonElement>(".sender-send:not(.is-stop)")!);
  expect(sendUnits).not.toHaveBeenCalled();
  expect(useStore.getState().status).toBe("Sender: no session selected");
});

it.each([
  ["closed", "ssh-closed", "Sender: no connected terminal sessions"],
  ["file-connected", "sftp", "Open a connected shell first"],
])("names why the selected %s tab cannot take a command", async (_label, kindOrState, expected) => {
  // The reader did select a session; it is simply not one a command can be
  // written to. "No session selected" sends them looking for a selection they
  // already made.
  const state = kindOrState === "ssh-closed" ? "closed" : "connected";
  const kind = kindOrState === "sftp" ? "sftp" : "ssh";
  useStore.setState({ tabs: [senderTab(kindOrState, state, kind)], activeId: kindOrState });
  await render();
  type("whoami");
  await click(host.querySelector<HTMLButtonElement>(".sender-send:not(.is-stop)")!);
  expect(sendUnits).not.toHaveBeenCalled();
  expect(useStore.getState().status).toContain(expected);
});

it("explains zero connected terminals in Chinese when all sessions are selected", async () => {
  useStore.setState({ language: "zh-CN", tabs: [], activeId: null });
  await render();
  const target = host.querySelectorAll<HTMLSelectElement>(".sender-options select")[1]!;
  await act(async () => {
    target.value = "all";
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
  type("whoami");
  await click(host.querySelector<HTMLButtonElement>(".sender-send:not(.is-stop)")!);
  expect(sendUnits).not.toHaveBeenCalled();
  expect(useStore.getState().status).toBe("发送器：没有已连接的终端会话");
});

it.each([false, true])(
  "shows the eligible connected terminal count in the all-target option (compact=%s)",
  async (compact) => {
    useStore.setState({
      tabs: [
        senderTab("ssh-connected", "connected"),
        senderTab("local-connected", "connected", "local"),
        senderTab("ssh-closed", "closed"),
        senderTab("file-connected", "connected", "sftp"),
      ],
      activeId: "ssh-connected",
    });
    await render(compact);
    expect(host.querySelector('option[value="all"]')?.textContent).toBe("All Sessions (2)");
  },
);

it("filters a long library from the panel instead of paging through it", async () => {
  const library: SavedCommand[] = Array.from({ length: 30 }, (_, index) => ({
    id: `saved-${index}`,
    name: `Command ${index}`,
    text: `run ${index}`,
    ending: "lf" as const,
    scope: { type: "global" as const },
  }));
  vi.mocked(api.listSenderCommands).mockResolvedValue(library);
  await render();
  // Two pages of tags, so the finder is offered: a thousand saved commands was
  // forty pages and no way to search them from the expanded panel.
  expect(host.querySelectorAll(".sender-command-tag")).toHaveLength(24);
  const search = host.querySelector<HTMLInputElement>(".sender-library-search input")!;
  expect(search).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      search,
      "run 27",
    );
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.querySelectorAll(".sender-command-tag")).toHaveLength(1);
  expect(host.querySelector(".sender-command-load")?.textContent).toBe("Command 27");
  // The count in the head describes what the finder matched, not the library.
  expect(host.querySelector(".sender-library-head")?.textContent).toContain("1 saved commands");
});

it("keeps a command's own scope in the update picker when the tab changes", async () => {
  const bound: SavedCommand = { ...saved, scope: { type: "profile", id: "a" } };
  vi.mocked(api.listSenderCommands).mockResolvedValue([bound]);
  vi.mocked(api.saveSenderCommand).mockImplementation(async (command) => command);
  useStore.setState({
    tabs: [senderTab("a", "connected"), senderTab("b", "connected")],
    activeId: "a",
    profiles: [profile("a", "Alpha"), profile("b", "Beta")],
    groups: [],
  });
  await render();
  await act(async () =>
    host
      .querySelector(".sender-command-tag")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
  );
  await click(
    [...document.querySelectorAll('[role="menuitem"]')].find(
      (element) => element.textContent?.trim() === "Edit",
    )!,
  );
  // The reader switches to another session to look something up, then updates.
  await act(async () => useStore.setState({ activeId: "b" }));
  const update = [...host.querySelectorAll<HTMLButtonElement>(".sender-save-btn")].find(
    (button) => button.textContent === "Update",
  )!;
  await click(update);
  const own = [...document.querySelectorAll('[role="menuitemradio"]')].find((element) =>
    element.textContent?.includes("Alpha"),
  )!;
  // The scope the command already has stays on offer and stays checked; it used
  // to vanish with the other tab's chain, and every remaining entry was a
  // different scope — so pressing one moved the command without saying so.
  expect(own).toBeTruthy();
  expect(own.getAttribute("aria-checked")).toBe("true");
  await click(own);
  expect(api.saveSenderCommand).toHaveBeenCalledWith(
    expect.objectContaining({ id: "status", scope: { type: "profile", id: "a" } }),
  );
});

it("reloads the mounted library after imports and discards a stale edit", async () => {
  await render();
  await act(async () =>
    host
      .querySelector(".sender-command-tag")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
  );
  await click(
    [...document.querySelectorAll('[role="menuitem"]')].find(
      (e) => e.textContent?.trim() === "Edit",
    )!,
  );
  expect(host.querySelector(".sender-command-tag.is-editing")).not.toBeNull();
  vi.mocked(api.listSenderCommands).mockResolvedValue([
    { ...saved, id: "new", name: "Imported", text: "new" },
  ]);
  await act(async () =>
    useStore.setState((s) => ({ senderLibraryVersion: s.senderLibraryVersion + 1 })),
  );
  expect(host.querySelector(".sender-command-load")?.textContent).toBe("Imported");
  expect(host.textContent).not.toContain("Check status");
  expect(host.querySelector(".sender-command-tag.is-editing")).toBeNull();
});

it("previews a focused saved command and provides a keyboard-reachable options button", async () => {
  await render(true);
  const send = host.querySelector<HTMLButtonElement>(".sender-command-load")!;
  await act(async () => {
    send.focus();
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
  expect(host.querySelector('[role="tooltip"]')?.textContent).toContain("status");
  const options = host.querySelector<HTMLButtonElement>('[aria-label="Options for Check status"]');
  expect(options).not.toBeNull();
  await click(options!);
  expect(document.querySelector('[role="menuitem"]')?.textContent).toContain("Edit");
});

it("hands the keyboard to the compose box when the focused command is deleted", async () => {
  await render();
  const options = host.querySelector<HTMLButtonElement>('[aria-label="Options for Check status"]');
  await act(async () => {
    options!.focus();
  });
  await click(options!);
  const remove = [...document.querySelectorAll('[role="menuitem"]')].find(
    (e) => e.textContent?.trim() === "Delete",
  );
  await click(remove!);
  // The row's options button held focus and the row is gone with it; the next
  // keystroke must not land on the document body.
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
  expect(host.querySelector(".sender-command-tag")).toBeNull();
  expect(document.activeElement).toBe(host.querySelector(".sender-command-input"));
});
it("localizes the expanded command's accessible name", async () => {
  useStore.setState({ language: "zh-CN" });
  await render();
  expect(host.querySelector(".sender-command-load")?.getAttribute("aria-label")).toContain("发送");
});

it("keeps IME confirmation in the tag field before opening the save menu", async () => {
  await render();
  type("status");
  const tag = host.querySelector<HTMLInputElement>(".sender-label-input")!;
  await act(async () =>
    tag.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "Enter", isComposing: true }),
    ),
  );
  expect(host.querySelector(".context-menu")).toBeNull();
  expect(api.saveSenderCommand).not.toHaveBeenCalled();
  await act(async () =>
    tag.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" })),
  );
  expect(host.querySelector(".context-menu")).not.toBeNull();
});

it.each([".sender-command-input", ".sender-label-input"])(
  "does not cancel editing when IME Escape comes from %s",
  async (selector) => {
    await render();
    type("unfinished draft");
    await act(async () =>
      host
        .querySelector(".sender-command-tag")!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
    );
    await click(
      [...document.querySelectorAll('[role="menuitem"]')].find(
        (element) => element.textContent?.trim() === "Edit",
      )!,
    );
    const tag = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    await act(async () =>
      tag.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape", isComposing: true }),
      ),
    );
    expect(command().value).toBe("status");
    await act(async () =>
      tag.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })),
    );
    expect(command().value).toBe("unfinished draft");
  },
);

it("keeps the update target when the library reloads mid-edit", async () => {
  await render();
  await act(async () =>
    host
      .querySelector(".sender-command-tag")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
  );
  const edit = [...document.querySelectorAll('[role="menuitem"]')].find(
    (entry) => entry.textContent?.trim() === "Edit",
  )!;
  await click(edit);
  expect(host.textContent).toContain("Update");

  // A profile is deleted or data is imported while the command is being edited;
  // the row is still there, so the edit must still be an update. Dropping it
  // would turn the next save into a second copy of "status".
  await act(async () => {
    useStore.getState().bumpSenderLibrary();
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(host.textContent).toContain("Update");
  expect(host.textContent).not.toContain("Save");
});

it.each([
  { menu: "Color", option: "Red", patch: { color: "red" }, expectedDraft: "crlf" },
  {
    menu: "Scope",
    option: "SSH Sessions",
    patch: { scope: { type: "kind", kind: "ssh" } },
    expectedDraft: "crlf",
  },
  { menu: "Line ending", option: "None", patch: { ending: "none" }, expectedDraft: "none" },
])(
  "keeps compose ending ownership when changing $menu on the saved row",
  async ({ menu, option, patch, expectedDraft }) => {
    const previous: SavedCommand = { ...saved, ending: "lf" };
    const tab = senderTab("sender-session", "connected");
    useStore.setState({ tabs: [tab], activeId: tab.info.id });
    vi.mocked(api.listSenderCommands).mockResolvedValue([previous]);
    vi.mocked(api.saveSenderCommand).mockImplementation(async (command) => command);
    await render();
    const open = () =>
      act(async () =>
        host
          .querySelector(".sender-command-tag")!
          .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
      );
    const item = (label: string) =>
      [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')].find(
        (entry) => entry.textContent?.trim() === label,
      )!;

    await open();
    await click(item("Edit"));
    const ending = host.querySelector<HTMLSelectElement>(".sender-options select")!;
    expect(ending.value).toBe("lf");
    await act(async () => {
      ending.value = "crlf";
      ending.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(ending.value).toBe("crlf");
    type("unsaved text");

    await open();
    await click(item(menu));
    await click(item(option));
    expect(api.saveSenderCommand).toHaveBeenCalledExactlyOnceWith({ ...previous, ...patch });
    expect(command().value).toBe("unsaved text");
    expect(ending.value).toBe(expectedDraft);
  },
);

it.each(["cancel", "change ending", "reject"])(
  "does not overwrite a newer compose decision after a saved ending update (%s)",
  async (action) => {
    const previous: SavedCommand = { ...saved, ending: "lf" };
    vi.mocked(api.listSenderCommands).mockResolvedValueOnce([previous]);
    let resolve!: (next: SavedCommand) => void;
    let reject!: (error: Error) => void;
    vi.mocked(api.saveSenderCommand).mockReturnValueOnce(
      new Promise<SavedCommand>((done, fail) => {
        resolve = done;
        reject = fail;
      }),
    );
    await render();
    const open = () =>
      act(async () =>
        host
          .querySelector(".sender-command-tag")!
          .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
      );
    const item = (label: string) =>
      [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')].find(
        (entry) => entry.textContent?.trim() === label,
      )!;
    const ending = host.querySelector<HTMLSelectElement>(".sender-options select")!;
    const chooseEnding = (value: SavedCommand["ending"]) =>
      act(() => {
        ending.value = value;
        ending.dispatchEvent(new Event("change", { bubbles: true }));
      });

    type("original draft");
    chooseEnding("crlf");
    await open();
    await click(item("Edit"));
    expect(ending.value).toBe("lf");
    await open();
    await click(item("Line ending"));
    await click(item("None"));
    expect(api.saveSenderCommand).toHaveBeenCalledExactlyOnceWith({ ...previous, ending: "none" });
    expect(ending.value).toBe("lf");

    if (action === "cancel") {
      await act(async () =>
        command().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })),
      );
      expect(command().value).toBe("original draft");
    } else {
      chooseEnding("crlf");
      expect(command().value).toBe(previous.text);
    }
    expect(ending.value).toBe("crlf");

    await act(async () => {
      if (action === "reject") reject(new Error("write refused"));
      else resolve({ ...previous, ending: "none" });
    });
    expect(ending.value).toBe("crlf");
    expect(command().value).toBe(action === "cancel" ? "original draft" : previous.text);
    if (action === "reject") {
      expect(useStore.getState().status).toContain("write refused");
    }
    await open();
    await click(item("Line ending"));
    expect(item(action === "reject" ? "LF (\\n)" : "None").getAttribute("aria-checked")).toBe(
      "true",
    );
  },
);

it("runs the top match on Enter in the compact saved-command picker while respecting IME", async () => {
  const disk: SavedCommand = {
    id: "disk",
    name: "Disk usage",
    text: "df -h",
    ending: "lf",
    scope: { type: "global" },
  };
  vi.mocked(api.listSenderCommands).mockResolvedValue([saved, disk]);
  useStore.setState({
    tabs: [senderTab("sender-session", "connected")],
    activeId: "sender-session",
  });
  await render(true);
  const more = [...host.querySelectorAll<HTMLButtonElement>(".sender-quick-button")].find((btn) =>
    btn.textContent?.includes("More"),
  )!;
  await click(more);
  const search = host.querySelector<HTMLInputElement>(".sender-more-search input")!;
  expect(search).toBeTruthy();

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "disk");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // IME confirmation and cancellation stay inside the picker.
  await act(async () => {
    search.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "Enter", isComposing: true }),
    );
    search.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "Escape", isComposing: true }),
    );
  });
  expect(sendUnits).not.toHaveBeenCalled();
  expect(host.querySelector(".sender-more-menu")).not.toBeNull();

  await act(async () => {
    search.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
  });
  expect(host.querySelector(".sender-more-menu")).toBeNull();
  expect(sendUnits).toHaveBeenCalledWith(
    ["sender-session"],
    ["df -h\n"],
    "lf",
    expect.any(Object),
    expect.any(Function),
  );
});
