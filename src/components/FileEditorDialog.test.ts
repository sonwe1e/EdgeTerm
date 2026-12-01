// The dialog's footer is the reader's only way out of a conflicted save, and
// its keyboard shortcut runs from controls CodeMirror does not own. Both are
// easy to leave inconsistent: a button that stays live after the draft was
// reverted does nothing when pressed, and a Ctrl+S test that never checks
// AltGr saves on a keyboard where Ctrl+Alt+S is a character.
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../editor/CodeEditor", () => ({ CodeEditor: () => null }));
vi.mock("../editor/textFile", () => ({ readText: vi.fn(), writeText: vi.fn() }));
vi.mock("../editor/editorState", () => ({ forgetEditorState: vi.fn() }));

import * as textFile from "../editor/textFile";
import { useFileEditor } from "../fileEditor";
import { translate } from "../i18n";
import { useStore } from "../store";
import { FileEditorDialog } from "./FileEditorDialog";

const initial = useFileEditor.getState();
const file = {
  path: "/config.txt",
  content: "before\n",
  hash: "original",
  size: 7,
  eol: "lf" as const,
  bom: false,
  encoding: "UTF-8",
  modifiedAt: null,
  permissions: null,
};
const target = {
  id: "doc-1",
  sessionId: null,
  path: "/config.txt",
  label: "Local",
  line: null,
};

let host: HTMLDivElement;
let root: Root;
const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (element) => element.textContent === label,
  )!;
const render = () =>
  act(async () => {
    root.render(h(FileEditorDialog));
  });
const press = (dialog: HTMLDialogElement, init: KeyboardEventInit) =>
  act(() => {
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true, ...init }));
  });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  useStore.getState().setLanguage("en");
  useFileEditor.setState(initial, true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useFileEditor.setState(initial, true);
});

describe("the editor's overwrite action follows the draft it would write", () => {
  it("is disabled once a conflicted edit was reverted, and live again after one", async () => {
    useFileEditor.setState({ target, file, content: file.content, conflict: true });
    await render();
    // Ctrl+Z went back to the content the conflict was raised against: there
    // is nothing left to overwrite with.
    expect(button(translate("en", "fileEditor.overwrite")).disabled).toBe(true);
    act(() => useFileEditor.setState({ content: "mine\n" }));
    expect(button(translate("en", "fileEditor.overwrite")).disabled).toBe(false);
  });
});

describe("the dialog's Ctrl+S shortcut", () => {
  it("ignores AltGr, which arrives as Ctrl+Alt+S", async () => {
    useFileEditor.setState({ target, file, content: "mine\n" });
    vi.mocked(textFile.writeText).mockResolvedValue({
      path: "/config.txt",
      hash: "next",
      size: 5,
      uncertain: false,
      backup: null,
      temp: null,
      note: "",
    });
    await render();
    const dialog = host.querySelector<HTMLDialogElement>("dialog")!;
    press(dialog, { ctrlKey: true, altKey: true });
    expect(textFile.writeText).not.toHaveBeenCalled();
    press(dialog, { ctrlKey: true });
    await act(async () => {});
    expect(textFile.writeText).toHaveBeenCalledTimes(1);
  });
});
