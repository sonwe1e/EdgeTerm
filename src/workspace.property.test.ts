import { afterEach, expect, it } from "vitest";
import { leaf, paneIds } from "./layout";
import { flattenGroups, groupLineage } from "./sessionGroups";
import { useStore, type Tab } from "./store";
import { parseWorkspace, readSavedWorkspace, snapshotWorkspace } from "./workspaceSnapshot";
import type { SessionGroup } from "./types";

const initial = useStore.getState();
afterEach(() => useStore.setState(initial, true));

const tab = (id: string, paneId: string, pinned: boolean): Tab =>
  ({
    info: { id, name: id },
    profile: { id, kind: "local", name: id },
    number: 128,
    ordinal: 127,
    state: "connected",
    paneId,
    pinned,
  }) as Tab;

// Regression 0772bdb 3dbfd2f
it("pinning and unpinning only reorder the affected strip, preserving its pinned prefix", () => {
  for (let n = 1; n <= 6; n++) {
    for (let pins = 0; pins <= n; pins++) {
      const left = Array.from({ length: n }, (_, i) => tab(String(i), "L", i < pins));
      const right = [tab("a", "R", true), tab("b", "R", true), tab("c", "R", false)];
      for (const item of left) {
        useStore.setState({ tabs: [right[0], ...left, ...right.slice(1)] });
        useStore.getState().toggleTabPinned(item.info.id);
        const { tabs } = useStore.getState();
        const rest = left.filter((t) => t !== item);
        rest.splice(item.pinned ? pins - 1 : 0, 0, { ...item, pinned: !item.pinned });
        expect(tabs.filter((t) => t.paneId === "L")).toEqual(rest);
        expect(tabs.filter((t) => t.paneId === "R")).toEqual(right);
      }
    }
  }
});

// Regression a260123 0646ab8
it("preserves surviving panes and tab state, or safely folds an incomplete tree", () => {
  const ids = ["a", "b", "c", "d"];
  const subset = (mask: number) => ids.filter((_, i) => mask & (1 << i));
  for (let saved = 1; saved < 16; saved++) {
    const panes = subset(saved);
    const layout =
      panes.length === 1
        ? leaf(panes[0])
        : {
            kind: "split" as const,
            direction: "row" as const,
            children: panes.map(leaf),
            sizes: panes.map((_, i) => i + 1),
          };
    for (let occupied = 1; occupied < 16; occupied++) {
      const live = subset(occupied);
      const tabs = live.map((id, i) => ({
        ...tab(id, id, Boolean(i & 1)),
        state: i & 2 ? ("closed" as const) : ("connected" as const),
        profile: { id: "p", name: "profile", kind: "ssh" as const, password: "secret" },
      }));
      const raw = JSON.stringify(snapshotWorkspace({ ...initial, tabs, layout }));
      expect(raw).not.toContain("secret");
      const restored = parseWorkspace(raw)!;
      const complete = (occupied & saved) === occupied;
      const expected = complete ? live : [live[0]];
      expect(paneIds(restored.layout), raw).toEqual(expected);
      expect(restored.panes.map((p) => p.id)).toEqual(expected);
      expect(expected).toContain(restored.activePaneId);
      for (const [i, item] of restored.tabs.entries()) {
        expect(item.paneId).toBe(complete ? live[i] : live[0]);
        expect(Boolean(item.pinned)).toBe(Boolean(i & 1));
        expect(Boolean(item.paused)).toBe(Boolean(i & 2));
      }
      expect(restored.tabs.map((t) => t.id)).toEqual(live);
      if (restored.layout.kind === "split") {
        const weights = live.map((id) => panes.indexOf(id) + 1);
        const sum = weights.reduce((a, b) => a + b);
        expect(restored.layout.sizes).toEqual(weights.map((w) => w / sum));
      }
    }
  }
});

it("keeps repaired numbers and ordinals bounded and stable at capacity", () => {
  const tabs = Array.from({ length: 129 }, (_, i) => ({
    id: String(i),
    profile: { kind: "local" },
    number: 128,
    ordinal: 127,
  }));
  const parsed = parseWorkspace(JSON.stringify({ version: 1, tabs }))!;
  const sequence = Array.from({ length: 128 }, (_, i) => i);
  expect(new Set(parsed.tabs.map((t) => t.number))).toEqual(new Set(sequence.map((i) => i + 1)));
  expect(new Set(parsed.tabs.map((t) => t.ordinal))).toEqual(new Set(sequence));
  expect(parseWorkspace(JSON.stringify(parsed))).toEqual(parsed);
});

// Regression 9821d62
it("distinguishes a missing workspace from every truncated saved document", () => {
  const raw = JSON.stringify({ version: 1, tabs: [] });
  const read = (value: string | null) => readSavedWorkspace({ getItem: () => value });
  expect(read(null).unreadable).toBe(false);
  for (let i = 0; i <= raw.length; i++)
    expect(read(raw.slice(0, i)).unreadable).toBe(i < raw.length);
});

// Regression f040904
it("visits every group exactly once and roots every broken chain", () => {
  const parents = [null, "missing", "0", "1", "2"];
  for (const a of parents)
    for (const b of parents)
      for (const c of parents) {
        const links = [a, b, c];
        const groups: SessionGroup[] = links.map((parentId, i) => ({
          id: String(i),
          kind: "ssh",
          name: String(i),
          parentId,
        }));
        for (const order of [groups, [...groups].reverse()]) {
          const nodes = flattenGroups(order, "telnet");
          expect(nodes.map((n) => n.group.id).sort()).toEqual(["0", "1", "2"]);
          for (const { group, depth } of nodes) {
            const path: string[] = [];
            let id: string | null = group.id;
            while (id !== null && id !== "missing" && !path.includes(id)) {
              path.push(id);
              id = links[Number(id)];
            }
            const expected = id === null ? path.reverse() : [group.id];
            expect(groupLineage(order, group.id).map((g) => g.id)).toEqual(expected);
            expect(depth).toBe(expected.length - 1);
          }
        }
      }
});

it("traverses a long acyclic chain without recursive calls", () => {
  const groups = Array.from({ length: 20000 }, (_, i) => ({
    id: String(i),
    kind: "ssh" as const,
    name: "dir",
    parentId: i ? String(i - 1) : null,
  }));
  const nodes = flattenGroups(groups, "ssh");
  expect(nodes.length).toBe(groups.length);
  expect(nodes[nodes.length - 1].depth).toBe(groups.length - 1);
});
