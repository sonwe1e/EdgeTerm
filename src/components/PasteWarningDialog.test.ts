import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useStore } from "../store";
import { PasteWarningDialog } from "./PasteWarningDialog";

// The warning exists to stop a multi-line clipboard from running before the
// reader has agreed to it. Its dialog-wide Enter handler used to answer for
// every focus inside the dialog, so Tab to Cancel + Enter ran the paste.
const initialState = useStore.getState();
let root: Root | null = null;

const mount = (onConfirm: (remember: boolean) => void) => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      h(PasteWarningDialog, {
        text: "rm -rf /tmp/a\nrm -rf /tmp/b\nrm -rf /tmp/c",
        onConfirm,
        onCancel: () => undefined,
      }),
    );
  });
};

const byText = (selector: string, label: string): HTMLElement => {
  const element = Array.from(document.querySelectorAll(selector)).find(
    (item) => item.textContent?.trim() === label,
  );
  if (!element) throw new Error(`no ${selector} labelled ${label}`);
  return element as HTMLElement;
};

const cancelButton = () => byText("button", "Cancel");
const pasteButton = () => byText("button", "Paste");
const checkbox = () => {
  const input = document.querySelector<HTMLInputElement>("input[type='checkbox']");
  if (!input) throw new Error("no remember checkbox");
  return input;
};

const pressEnter = (target: Element) => {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useStore.setState({ ...initialState, language: "en" }, true);
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  document.body.textContent = "";
  useStore.setState(initialState, true);
});

it("cancels instead of pasting when Enter is pressed on the Cancel button", () => {
  const onConfirm = vi.fn();
  mount(onConfirm);
  const cancel = cancelButton();
  cancel.focus();

  pressEnter(cancel);

  expect(onConfirm).not.toHaveBeenCalled();
});

it("toggles the remember checkbox on Enter instead of pasting", () => {
  const onConfirm = vi.fn();
  mount(onConfirm);
  const input = checkbox();
  input.focus();
  expect(input.checked).toBe(false);

  pressEnter(input);

  expect(input.checked).toBe(true);
  expect(onConfirm).not.toHaveBeenCalled();
});

it("still pastes on Enter aimed at the dialog rather than a control", () => {
  const onConfirm = vi.fn();
  mount(onConfirm);
  const dialog = document.querySelector("dialog");
  if (!dialog) throw new Error("no dialog");

  pressEnter(dialog);

  expect(onConfirm).toHaveBeenCalledTimes(1);
  expect(onConfirm).toHaveBeenCalledWith(false);
});

it("pastes from the Paste button through its own click", () => {
  const onConfirm = vi.fn();
  mount(onConfirm);
  const paste = pasteButton();

  act(() => paste.click());

  expect(onConfirm).toHaveBeenCalledTimes(1);
});
