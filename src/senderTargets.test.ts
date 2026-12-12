import { describe, expect, it } from "vitest";

import { senderTargetIds } from "./senderSend";
import type { Tab } from "./store";

const tab = (id: string, state: Tab["state"], kind: Tab["info"]["kind"] = "ssh"): Tab =>
  ({
    info: { id, name: id, kind, address: id, color: null },
    state,
  }) as unknown as Tab;

// A line typed into a session that is still in its handshake lands in the
// banner or a password prompt, and a closed one only answers with the
// backend's error. Only a connected terminal is a target.
describe("senderTargetIds", () => {
  // Regression 84ffde1
  it("only targets connected terminals for every kind, state and target mode", () => {
    for (const kind of ["ssh", "local", "telnet", "serial", "ftp", "sftp"] as const) {
      for (const state of ["connected", "connecting", "error", "closed"] as const) {
        const tabs = [tab("a", state, kind), tab("b", "connected")];
        const eligible = state === "connected" && kind !== "ftp" && kind !== "sftp";
        expect(senderTargetIds(tabs, "a", "current")).toEqual(eligible ? ["a"] : []);
        expect(senderTargetIds(tabs, "a", "all")).toEqual(eligible ? ["a", "b"] : ["b"]);
      }
    }
  });

  it("has nothing to send to without an active tab", () => {
    expect(senderTargetIds([tab("a", "connected")], null, "current")).toEqual([]);
  });

  it("broadcasts only to connected terminals, in strip order", () => {
    const tabs = [
      tab("a", "connected"),
      tab("b", "connecting"),
      tab("c", "connected"),
      tab("d", "connected", "sftp"),
      tab("e", "closed"),
    ];
    expect(senderTargetIds(tabs, "b", "all")).toEqual(["a", "c"]);
  });
});
