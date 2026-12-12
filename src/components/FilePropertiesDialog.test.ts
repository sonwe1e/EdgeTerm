import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FileEntry } from "../types";
import { FilePropertiesDialog } from "./FilePropertiesDialog";
import * as api from "../api";

vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  sftpChmod: vi.fn(async () => null),
}));

const entry: FileEntry = {
  path: "/tmp/example",
  name: "example",
  isDir: false,
  isSymlink: false,
  permissions: 0o100644,
  modified: 1700000000,
  size: 128,
  owner: "alice",
  group: "ops",
};
let host: HTMLDivElement;
let root: Root;
const onChanged = vi.fn();
const onClose = vi.fn();
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const mount = (sessionId: string | null, file = entry) =>
  act(() => {
    root.render(h(FilePropertiesDialog, { entry: file, sessionId, onChanged, onClose }));
  });
it("applies only a changed, valid octal mode and reports a failed request without closing", async () => {
  mount("remote");
  const input = host.querySelector("input")!;
  const apply = host.querySelector<HTMLButtonElement>(".is-primary")!;
  expect(input.value).toBe("0644");
  expect(apply.disabled).toBe(true);
  const type = (value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  type("888");
  expect(apply.disabled).toBe(true);
  type("0750");
  vi.mocked(api.sftpChmod).mockRejectedValueOnce(new Error("permission refused"));
  await act(async () => apply.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("permission refused");
  expect(onClose).not.toHaveBeenCalled();
  type("0751");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  let resolve!: () => void;
  vi.mocked(api.sftpChmod).mockReturnValueOnce(
    new Promise<null>((done) => {
      resolve = () => done(null);
    }),
  );
  const key = (key: string, isComposing = false) =>
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, isComposing }),
      );
    });
  key("Enter", true);
  expect(api.sftpChmod).toHaveBeenCalledTimes(1);
  key("Enter");
  expect(api.sftpChmod).toHaveBeenLastCalledWith("remote", entry.path, 0o751);
  key("Escape");
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => resolve());
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});
it("shows local entries and symlinks read-only", () => {
  mount(null);
  expect(host.textContent).toContain(entry.path);
  expect(host.querySelector("input")).toBeNull();
  mount("remote", { ...entry, isSymlink: true });
  expect(host.querySelector("input")).toBeNull();
});
