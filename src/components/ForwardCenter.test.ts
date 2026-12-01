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
}));
vi.mock("../api", () => api);
vi.mock("../platform", () => ({ HAS_TRAY: true, IS_MAC: false, IS_WINDOWS: true }));
import { ForwardCenter } from "./ForwardCenter";
import { useStore, type Tab } from "../store";
import type { PortDiscovery, PortForward } from "../api";
const tab = (id: string, kind = "ssh"): Tab =>
  ({ info: { id, address: id, kind }, state: "connected" }) as Tab;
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
  status: "listening",
  error: null,
  connections: 1,
  sentBytes: 100,
  receivedBytes: 200,
};
const choosePort = async (host: HTMLElement) =>
  act(async () =>
    [...host.querySelectorAll("button")]
      .find((b) => b.textContent === "Choose a remote port")!
      .click(),
  );
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  api.listPortForwards.mockResolvedValue([]);
  api.discoverListeningPorts.mockResolvedValue(ports);
  api.cancelPortDiscovery.mockResolvedValue(undefined);
  api.startPortForward.mockResolvedValue(row);
  api.stopPortForward.mockResolvedValue(undefined);
  api.removePortForward.mockResolvedValue(undefined);
  useStore.setState({ tabs: [tab("ssh")], activeId: "ssh" });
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
it("opens with a scannable form and a collapsed remote-port picker", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(ForwardCenter)));
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector(".status-popover .status-popover-head")).not.toBeNull();
    const form = host.querySelector("form")!;
    expect(form.textContent).toContain("Host");
    expect(form.textContent).toContain("Port");
    expect(form.textContent).toContain("Listen");
    expect(form.textContent).toContain("Target");
    expect(form.querySelectorAll("p")).toHaveLength(0);
    expect(
      host
        .querySelector<HTMLButtonElement>(".forward-discovery-toggle")!
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(api.discoverListeningPorts).not.toHaveBeenCalled();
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
    expect(api.discoverListeningPorts).not.toHaveBeenCalled();
    await choosePort(host);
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
        .querySelector("form")!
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
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(listen, "9000");
      listen.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await choosePort(host);
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Use port 8080"]')!.click(),
    );
    expect(host.querySelector<HTMLInputElement>('[aria-label="Tunnel listener port"]')!.value).toBe(
      "9000",
    );
    await act(async () =>
      host
        .querySelector("form")!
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
    await choosePort(host);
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
        .querySelector("form")!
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
    await choosePort(host);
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
    await choosePort(host);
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
    expect(host.querySelector(".forward-discovery-toggle")).toBeNull();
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
