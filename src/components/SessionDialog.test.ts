import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The dialog reaches the backend through `actions.ts`, and a real handshake
// cannot run in jsdom; whether the form submitted is the only thing this file
// looks at.
const actions = vi.hoisted(() => ({
  openSession: vi.fn(async () => null as string | null),
  disconnectSession: vi.fn(async () => undefined),
}));
vi.mock("../actions", () => actions);
// Calls the dialog makes on mount would go straight to the native bridge.
vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  defaultRecordingDir: vi.fn(async () => ""),
  listSerialPorts: vi.fn(async () => []),
}));
vi.mock("../credentialStatus", async (original) => ({
  ...(await original<typeof import("../credentialStatus")>()),
  fetchCredentialStoreStatus: vi.fn(async () => null),
}));

import { useStore } from "../store";
import type { SessionProfile } from "../types";
import { SessionDialog } from "./SessionDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const initial = useStore.getState();
const saveProfile = vi.fn(async (saved: SessionProfile) => ({ ...saved, id: "saved-profile" }));
let host: HTMLDivElement;
let root: Root;

const profile = (overrides: Partial<SessionProfile>): SessionProfile => ({
  id: "",
  name: "",
  kind: "ssh",
  port: 22,
  ...overrides,
});

beforeEach(() => {
  actions.openSession.mockClear();
  actions.disconnectSession.mockClear();
  saveProfile.mockClear();
  useStore.setState({
    ...initial,
    tabs: [],
    activeId: null,
    profiles: [],
    groups: [],
    upsertProfile: saveProfile as unknown as typeof initial.upsertProfile,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useStore.setState(initial, true);
});

async function mount(dialogProfile: SessionProfile) {
  await act(async () => {
    root.render(h(SessionDialog, { initial: dialogProfile, onClose: vi.fn() }));
  });
}

/** A key on one field. Async so the work a submitted form starts also settles. */
const press = (element: Element, name: string) =>
  act(async () => {
    element.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    );
  });

const type = (input: HTMLInputElement, value: string) =>
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

it("keeps the proxy and host alias, but never saves the previous login when asking for a username", async () => {
  await mount(
    profile({ host: "lab.invalid", username: "old", password: "secret", auth: "password" }),
  );
  const field = (key: string) => host.querySelector<HTMLInputElement>(`[data-field="${key}"]`)!;
  act(() => field("askUsername").click());
  await type(field("proxy"), "socks5://127.0.0.1:1080");
  await type(field("hostKeyAlias"), "shared-lab");
  await press(field("host"), "Enter");
  expect(saveProfile.mock.calls[0][0]).toMatchObject({
    proxy: "socks5://127.0.0.1:1080",
    hostKeyAlias: "shared-lab",
    askUsername: true,
    username: null,
    password: null,
  });
});

it.each(["ssh", "sftp"] as const)(
  "shows the default password field for a %s profile with no auth choice",
  async (kind) => {
    await mount(profile({ kind, host: "lab.invalid" }));
    const password = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(password).toBeTruthy();
    await type(password, "typed");
    await press(password, "Enter");
    expect(saveProfile.mock.calls[0][0].password).toBe("typed");
  },
);

describe("SessionDialog keyboard submission", () => {
  it("does not also connect when Enter picks a baud suggestion", async () => {
    // The baud field is a ComboBox: Enter takes its highlighted suggestion and
    // only calls preventDefault. Without the form's own defaultPrevented guard
    // the same Enter bubbled on and pressed Connect/Save as well.
    await mount(profile({ kind: "serial", baudRate: 115200, portName: "COM3" }));
    const baud = host.querySelector<HTMLInputElement>("#serial-baud-rate");
    expect(baud, "the baud field").not.toBeNull();

    await press(baud!, "ArrowDown");
    expect(
      document.querySelector('[role="listbox"]'),
      "the suggestion list is open, so Enter means something to the field",
    ).not.toBeNull();

    await press(baud!, "Enter");
    expect(document.querySelector('[role="listbox"]'), "Enter took the suggestion").toBeNull();
    expect(actions.openSession, "Enter did not also submit the form").not.toHaveBeenCalled();
  });

  it("still connects when Enter is pressed in an ordinary field", async () => {
    await mount(profile({ host: "fixture.invalid" }));
    const hostField = host.querySelector<HTMLInputElement>('[data-field="host"]');
    expect(hostField, "the host field").not.toBeNull();

    await press(hostField!, "Enter");
    expect(actions.openSession).toHaveBeenCalledTimes(1);
  });

  it("refuses a port draft that is not a whole number instead of dialling the default", async () => {
    await mount(profile({ host: "fixture.invalid" }));
    const port = host.querySelector<HTMLInputElement>('[data-field="port"]');
    expect(port, "the port field").not.toBeNull();
    expect(port!.value, "the profile's port is the draft").toBe("22");

    // Typing over the box with `22.5` stores "no port" (the backend's default
    // port) while the field still shows 22.5 — Connect used to dial 22.
    await type(port!, "22.5");
    await press(port!, "Enter");

    expect(actions.openSession, "nothing was dialled").not.toHaveBeenCalled();
    const error = host.querySelector(".session-dialog-error")?.textContent ?? "";
    expect(error).toContain("port");
    expect(port!.getAttribute("aria-invalid"), "the field is marked").toBe("true");
    expect(document.activeElement, "the caret is on the port field").toBe(port);
  });

  it("keeps an empty port draft meaning the default port", async () => {
    await mount(profile({ host: "fixture.invalid" }));
    const port = host.querySelector<HTMLInputElement>('[data-field="port"]')!;
    await type(port, "");
    await press(port, "Enter");

    expect(actions.openSession, "an empty draft falls back to the default").toHaveBeenCalledTimes(
      1,
    );
    expect(saveProfile).toHaveBeenCalledTimes(1);
    expect(saveProfile.mock.calls[0][0]).toMatchObject({ port: null });
  });
});

it.each([
  ["ssh", "23"],
  ["sftp", "21"],
] as const)("preserves custom ports when switching from %s", async (kind, port) => {
  await mount(profile({ kind, auth: "password" }));
  const choices = host.querySelectorAll<HTMLButtonElement>(".kind-picker button");
  const input = host.querySelector<HTMLInputElement>('[data-field="port"]')!;
  act(() => choices[1].click());
  expect(input.value).toBe(port);
  await type(input, "8022");
  act(() => choices[0].click());
  expect(input.value).toBe("8022");
});

it("excludes indirect jump loops and updates choices after profile replacement", async () => {
  const target = profile({ id: "target" });
  const via = profile({ id: "via", jumpProfileIds: ["target"] });
  const peer = profile({ id: "peer", kind: "sftp", jumpProfileIds: ["other", "via"] });
  useStore.setState({ profiles: [target, via, peer, profile({ id: "safe" })] });
  await mount(target);
  const choices = () =>
    Array.from(
      host.querySelectorAll<HTMLOptionElement>(".session-advanced select[aria-label] option"),
      (o) => o.value,
    );
  expect(choices()).toContain("safe");
  expect(choices()).not.toContain("peer");
  act(() => useStore.setState({ profiles: [target, peer] }));
  expect(choices()).toContain("peer");
});

it.each(["ssh", "sftp", "telnet", "ftp"] as const)(
  "saves an explicit password clear for %s",
  async (kind) => {
    await mount(
      profile({
        id: "existing",
        kind,
        auth: "password",
        host: "fixture.invalid",
        username: "reader",
      }),
    );
    const field = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    const clear = field.parentElement!.querySelector("button")!;
    act(() => clear.click());
    await press(field, "Enter");
    expect(saveProfile.mock.calls[0][0].password).toBe("");
  },
);
