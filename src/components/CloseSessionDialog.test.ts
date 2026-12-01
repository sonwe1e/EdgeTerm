import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import { useStore, type Tab } from "../store";
import { CloseSessionDialog } from "./CloseSessionDialog";

// A tab renamed with F2 is known by that name everywhere else (strip, session
// list, quit prompt); this prompt used the session's own name instead, so the
// confirmation asked about a title the reader had replaced.

const tab = (title?: string) =>
  ({
    info: {
      id: "t1",
      profileId: "p1",
      name: "db-prod",
      kind: "ssh",
      protocol: "ssh",
      address: "10.0.0.5:22",
      color: "#4ea1f3",
      supportsRemoteFiles: true,
      recording: null,
      legacyAlgorithms: [],
      sharedConnection: false,
    },
    profile: { id: "p1", name: "db-prod", kind: "ssh" },
    number: 1,
    ordinal: 0,
    title,
    state: "connected",
    commandActivity: "idle",
    activityKind: "command",
    paneId: "pane-1",
  }) as unknown as Tab;

const initialState = useStore.getState();
let root: Root;

const bodyText = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

const mount = (subject: Tab) => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root.render(
      h(CloseSessionDialog, {
        tabs: [subject],
        onConfirm: () => undefined,
        onCancel: () => undefined,
      }),
    );
  });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useStore.setState({ ...initialState, language: "en" }, true);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.textContent = "";
  useStore.setState(initialState, true);
});

it("names a renamed tab by the name the reader gave it", () => {
  mount(tab("deploy db"));
  expect(bodyText()).toContain("deploy db");
  expect(bodyText()).not.toContain("db-prod");
});

it("falls back to the session name for an unnamed tab", () => {
  mount(tab());
  expect(bodyText()).toContain("db-prod");
});
