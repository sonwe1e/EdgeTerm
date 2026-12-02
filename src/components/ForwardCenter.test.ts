import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({
  listPortForwards: vi.fn(),
  startPortForward: vi.fn(),
  stopPortForward: vi.fn(),
  removePortForward: vi.fn(),
  discoverListeningPorts: vi.fn(),
  cancelPortDiscovery: vi.fn(),
  checkPortForwardTarget: vi.fn(),
  savePortForward: vi.fn(),
  writeClipboardText: vi.fn(),
  openUrl: vi.fn(),
}));
vi.mock("../api", () => api);
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: api.openUrl }));
vi.mock("../platform", () => ({ HAS_TRAY: true, IS_MAC: false, IS_WINDOWS: true }));
import { ForwardCenter } from "./ForwardCenter";
import { useStore, type Tab } from "../store";
import type { PortDiscovery, PortForward, PortForwardSpec } from "../api";
import type { SessionProfile } from "../types";
const savedProfile: SessionProfile = { id: "profile-ssh", name: "Training A", kind: "ssh" };
const tab = (id: string, kind = "ssh"): Tab =>
  ({
    info: {
      id,
      address: `${id}.test:22`,
      name: id === "ssh" ? "Training A" : id,
      kind,
      profileId: `profile-${id}`,
    },
    state: "connected",
  }) as Tab;
const ports: PortDiscovery = {
  status: "ok",
  ports: [{ host: "::", port: 8080, process: null }],
  truncated: false,
};
const row: PortForward = {
  id: "job",
  owner: "ssh",
  address: "fixture",
  spec: {
    direction: "local",
    listenHost: "127.0.0.1",
    listenPort: 1234,
    targetHost: "127.0.0.1",
    targetPort: 8080,
  },
  requestedListenPort: 0,
  status: "listening",
  error: null,
  localPortInUse: false,
  targetConnection: null,
  connections: 1,
  sentBytes: 100,
  receivedBytes: 200,
};
const click = (host: ParentNode, label: string) =>
  act(async () =>
    [...host.querySelectorAll("button")]
      .find((button) => (button.getAttribute("aria-label") ?? button.textContent) === label)!
      .click(),
  );
const fill = (input: HTMLInputElement, value: string) =>
  act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  api.listPortForwards.mockResolvedValue([]);
  api.discoverListeningPorts.mockResolvedValue(ports);
  api.cancelPortDiscovery.mockResolvedValue(undefined);
  api.startPortForward.mockResolvedValue(row);
  api.stopPortForward.mockResolvedValue(undefined);
  api.removePortForward.mockResolvedValue(undefined);
  api.checkPortForwardTarget.mockResolvedValue(undefined);
  api.writeClipboardText.mockResolvedValue(undefined);
  api.openUrl.mockResolvedValue(undefined);
  useStore.setState({ tabs: [tab("ssh")], activeId: "ssh", profiles: [savedProfile] });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("lists the active connection's services above a collapsed custom tunnel form", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector(".status-popover .status-popover-head")).not.toBeNull();
    expect(host.querySelector(".forward-services")?.textContent).toContain("Training A");
    expect(host.querySelector(".forward-services")?.textContent).toContain("[::1]:8080");
    expect(api.discoverListeningPorts).toHaveBeenCalledWith("ssh", expect.any(String));
    const toggle = host.querySelector(".forward-custom-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const form = host.querySelector(".forward-form")!;
    expect(form.textContent).toContain("Host");
    expect(form.textContent).toContain("Port");
    expect(form.textContent).toContain("Listen");
    expect(form.textContent).toContain("Target");
    expect(form.querySelectorAll("p")).toHaveLength(0);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
it("discovers listeners on demand and only creates a tab-owned tunnel after explicit submit", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    expect(api.discoverListeningPorts).not.toHaveBeenCalled();
    await act(async () => host.querySelector("button")!.click());
    expect(api.discoverListeningPorts).toHaveBeenCalledWith("ssh", expect.any(String));
    expect(api.startPortForward).not.toHaveBeenCalled();
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Use port 8080"]')!.click(),
    );
    expect(host.querySelector<HTMLInputElement>('[aria-label="Tunnel target host"]')!.value).toBe(
      "::1",
    );
    await act(async () =>
      host
        .querySelector(".forward-form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(api.startPortForward).toHaveBeenCalledWith("ssh", {
      direction: "local",
      listenHost: "127.0.0.1",
      listenPort: 0,
      targetHost: "::1",
      targetPort: 8080,
    });
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
it("uses a discovered port without rewriting the tunnel the reader was building", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await act(async () => host.querySelector("button")!.click());
    // A remote tunnel onto a chosen port: the form's defaults are not what this
    // reader asked for, so pressing Use must not put them back.
    await act(async () =>
      host
        .querySelector<HTMLInputElement>('input[name="forward-direction"][value="remote"]')!
        .click(),
    );
    const listen = host.querySelector<HTMLInputElement>('[aria-label="Tunnel listener port"]')!;
    await fill(listen, "9000");
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Use port 8080"]')!.click(),
    );
    expect(host.querySelector<HTMLInputElement>('[aria-label="Tunnel listener port"]')!.value).toBe(
      "9000",
    );
    await act(async () =>
      host
        .querySelector(".forward-form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(api.startPortForward).toHaveBeenCalledWith(
      "ssh",
      expect.objectContaining({ direction: "remote", listenPort: 9000, targetPort: 8080 }),
    );
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
it("creates a dynamic SOCKS5 tunnel without naming a target", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await act(async () => host.querySelector("button")!.click());
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Use port 8080"]')!.click(),
    );
    await act(async () =>
      [...host.querySelectorAll<HTMLInputElement>('input[name="forward-direction"]')]
        .find((input) => input.value === "dynamic")!
        .click(),
    );
    expect(host.querySelector('[aria-label="Tunnel target host"]')).toBeNull();
    expect(host.querySelector(".forward-note")).not.toBeNull();
    await act(async () =>
      host
        .querySelector(".forward-form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(api.startPortForward).toHaveBeenCalledWith("ssh", {
      direction: "dynamic",
      listenHost: "127.0.0.1",
      listenPort: 0,
    });
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
it("turns a Dynamic SOCKS5 form back into a Local one when a remote port is chosen", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await act(async () => host.querySelector("button")!.click());
    await act(async () =>
      host
        .querySelector<HTMLInputElement>('input[name="forward-direction"][value="dynamic"]')!
        .click(),
    );
    // Dynamic hides the target row: the tunnel has no fixed far end.
    expect(host.querySelector('[aria-label="Tunnel target host"]')).toBeNull();
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Use port 8080"]')!.click(),
    );
    // The chosen port used to be written into a hidden field, so pressing Use
    // changed nothing on screen. It now restores the row it fills.
    expect(host.querySelector<HTMLInputElement>('[aria-label="Tunnel target host"]')!.value).toBe(
      "::1",
    );
    expect(host.querySelector<HTMLInputElement>('[aria-label="Tunnel target port"]')!.value).toBe(
      "8080",
    );
    expect(
      host.querySelector<HTMLInputElement>('input[name="forward-direction"][value="local"]')!
        .checked,
    ).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("scans periodically with one in-flight request, cancels owner switches and hidden panels, and rejects stale results", async () => {
  vi.useFakeTimers();
  let release!: (value: PortDiscovery) => void;
  api.discoverListeningPorts.mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await act(async () => host.querySelector("button")!.click());
    const requestId = api.discoverListeningPorts.mock.calls[0][1];
    await act(async () => vi.advanceTimersByTimeAsync(15000));
    expect(api.discoverListeningPorts).toHaveBeenCalledTimes(1);
    await act(async () => useStore.setState({ tabs: [tab("new")], activeId: "new" }));
    expect(api.cancelPortDiscovery).toHaveBeenCalledWith(requestId);
    await act(async () =>
      release({ ...ports, ports: [{ host: "old", port: 9999, process: null }] }),
    );
    expect(host.textContent).not.toContain("9999");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(api.discoverListeningPorts).toHaveBeenCalledTimes(3);
    api.discoverListeningPorts.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    const current = api.discoverListeningPorts.mock.calls[3][1];
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(api.cancelPortDiscovery).toHaveBeenCalledWith(current);
    hidden.mockRestore();
  } finally {
    act(() => root.unmount());
  }
});

it("opens a discovered IPv6 service directly using the active tab's tunnel", async () => {
  api.startPortForward.mockImplementation(async (owner: string, spec: PortForwardSpec) => ({
    ...row,
    owner,
    spec: { ...spec, listenPort: 41010 },
  }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await click(host, "Tunnels");
    await click(host, "Open [::1]:8080 in browser (HTTP)");
    expect(api.startPortForward).toHaveBeenCalledExactlyOnceWith("ssh", {
      direction: "local",
      listenHost: "127.0.0.1",
      listenPort: 0,
      targetHost: "::1",
      targetPort: 8080,
    });
    expect(api.checkPortForwardTarget).toHaveBeenCalledWith("job");
    expect(api.openUrl).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:41010/");
  } finally {
    act(() => root.unmount());
  }
});

it("copies a manually entered service's assigned address when discovery is unsupported", async () => {
  api.discoverListeningPorts.mockResolvedValue({ ...ports, status: "unsupported", ports: [] });
  api.startPortForward.mockImplementation(async (_owner: string, spec: PortForwardSpec) => ({
    ...row,
    spec: { ...spec, listenPort: 41011 },
  }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await click(host, "Tunnels");
    const manual = host.querySelector(".forward-manual")!;
    await fill(manual.querySelector("input")!, "6006");
    await click(manual, "Copy local address");
    expect(api.startPortForward).toHaveBeenCalledWith(
      "ssh",
      expect.objectContaining({
        listenPort: 0,
        targetHost: "127.0.0.1",
        targetPort: 6006,
      }),
    );
    expect(api.writeClipboardText).toHaveBeenCalledExactlyOnceWith("127.0.0.1:41011");
    expect(api.openUrl).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Copied 127.0.0.1:41011");
  } finally {
    act(() => root.unmount());
  }
});

it("shows the remote failure beside a listening port and refreshes it on retry", async () => {
  const failure: PortForward = {
    ...row,
    targetConnection: { status: "failed", error: "connection refused" },
  };
  api.listPortForwards.mockResolvedValue([failure]);
  api.checkPortForwardTarget.mockImplementation(async () => {
    api.listPortForwards.mockResolvedValue([{ ...row, targetConnection: { status: "connected" } }]);
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await click(host, "Tunnels (1)");
    expect(host.textContent).toContain("Local port listening");
    expect(host.textContent).toContain(
      "Cannot connect to remote target 127.0.0.1:8080: connection refused",
    );
    await click(host, "Retry target");
    expect(api.checkPortForwardTarget).toHaveBeenCalledExactlyOnceWith("job");
    expect(host.textContent).toContain("Remote target connected");
    expect(host.textContent).not.toContain("connection refused");
  } finally {
    act(() => root.unmount());
  }
});

it("saves a named rule to the connection and offers an explicit temporary alternative for a busy fixed port", async () => {
  api.listPortForwards.mockResolvedValue([row]);
  api.savePortForward.mockImplementation(async (_id, _profile, name, listenPort) => ({
    ...savedProfile,
    forwards: [{ ...row.spec, name, listenPort }],
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await click(host, "Tunnels (1)");
    await click(host, "Save to this connection");
    const [name, port] = host.querySelectorAll<HTMLInputElement>(".forward-save input");
    expect(port.value).toBe("");
    await fill(name, "Experiment A · TensorBoard");
    await fill(port, "6006");
    await click(host.querySelector(".forward-save")!, "Save");
    expect(api.savePortForward).toHaveBeenCalledExactlyOnceWith(
      "job",
      "profile-ssh",
      "Experiment A · TensorBoard",
      6006,
    );
    expect(host.querySelector(".forward-services")?.textContent).toContain(
      "Experiment A · TensorBoard",
    );

    const conflict: PortForward = {
      ...row,
      status: "error",
      localPortInUse: true,
      spec: { ...row.spec, listenPort: 6006 },
      requestedListenPort: 6006,
    };
    api.listPortForwards.mockResolvedValue([conflict]);
    await click(host, "Close tunnels");
    await click(host, "Tunnels (1 failed)");
    await click(host, "Open 127.0.0.1:8080 in browser (HTTP)");
    expect(api.openUrl).not.toHaveBeenCalled();
    expect(api.startPortForward).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Local port 6006 is already in use.");
    await click(host, "Use another port this time");
    expect(api.startPortForward).toHaveBeenCalledExactlyOnceWith(
      "ssh",
      expect.objectContaining({
        listenPort: 0,
        targetPort: 8080,
      }),
    );
    expect(host.textContent).toContain("Listening on 127.0.0.1:1234 for this connection");
    expect(useStore.getState().profiles[0].forwards?.[0].listenPort).toBe(6006);
    expect(api.savePortForward).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("controls existing tunnels even on local tabs and removes only finished records", async () => {
  api.listPortForwards.mockResolvedValue([row]);
  useStore.setState({ tabs: [tab("local", "local")], activeId: "local" });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await act(async () => host.querySelector("button")!.click());
    expect(api.discoverListeningPorts).not.toHaveBeenCalled();
    expect(host.querySelector("form")).toBeNull();
    expect(host.querySelector(".forward-services")).toBeNull();
    await act(async () =>
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Stop tunnel")!.click(),
    );
    expect(api.stopPortForward).toHaveBeenCalledWith("job");
    api.listPortForwards.mockResolvedValue([{ ...row, status: "stopped" }]);
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Close tunnels"]')!.click(),
    );
    await act(async () => host.querySelector("button")!.click());
    await act(async () =>
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Remove tunnel")!.click(),
    );
    expect(api.removePortForward).toHaveBeenCalledWith("job");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(host.querySelector("section")).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it("shows a failed tunnel in the button instead of only inside the popover", async () => {
  const failedRow = { ...row, id: "job-failed", status: "error", error: "bind: access denied" };
  api.listPortForwards.mockResolvedValue([row, failedRow]);
  act(() => useStore.setState({ tabs: [tab("ssh")], activeId: "ssh" }));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(h(ForwardCenter)));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const button = [...host.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith("Tunnels"),
  );
  expect(button?.textContent).toContain("1 failed");

  await act(async () => root.unmount());
  host.remove();
});

it("returns focus to the Tunnels trigger button when closed with the header button", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    const trigger = host.querySelector<HTMLButtonElement>("button.status-item")!;
    await act(async () => trigger.click());
    const close = host.querySelector<HTMLButtonElement>('[aria-label="Close tunnels"]')!;
    await act(async () => {
      close.focus();
      close.click();
    });
    expect(host.querySelector(".status-popover")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
