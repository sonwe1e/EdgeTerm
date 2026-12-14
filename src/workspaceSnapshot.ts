import { validProxyEndpoint, validHostKeyAlias } from "./connectionIdentity";
import { leaf, paneIds, type LayoutNode } from "./layout";
import type { PaneState } from "./storeLayout";
import type { SessionProfile } from "./types";

// Session history is device-local, not a transferable preference. In particular,
// a settings import must never cause connections to another person's servers.
export const WORKSPACE_STORAGE_KEY = "edgeterm.workspace.v1";
/** Where an unreadable snapshot is kept before the first save replaces it. */
export const WORKSPACE_UNREADABLE_KEY = "edgeterm.workspace.v1.unreadable";
/** Where a readable snapshot is kept when the restore could not run in time. */
export const WORKSPACE_SUPERSEDED_KEY = "edgeterm.workspace.v1.superseded";

/** Keep the exact bytes we parsed. A storage failure must propagate so
 * startup cannot mistake a read error for an empty workspace and overwrite it. */
export function readSavedWorkspace(storage: Pick<Storage, "getItem">) {
  const raw = storage.getItem(WORKSPACE_STORAGE_KEY);
  const snapshot = parseWorkspace(raw);
  return { raw, snapshot, unreadable: raw !== null && snapshot === null };
}
const WORKSPACE_LIMIT = 128;

export interface WorkspaceDirectories {
  terminal?: string;
  filer?: string;
  local?: string;
}

export const validTmuxName = (name: unknown): name is string =>
  typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name);

interface SavedTab {
  tmuxName?: string;
  id: string;
  profile: SessionProfile;
  number: number;
  ordinal: number;
  /** The name the user gave the tab, when they gave it one. */
  title?: string;
  /**
   * Pinning is a promise the tab survives closing and reordering, so it has to
   * outlive the window. Omitted when the tab is not pinned, so payloads without
   * a pin keep the shape they had.
   */
  pinned?: boolean;
  /**
   * True when the reader had disconnected this tab before quitting. Restoring
   * such a tab must not dial again: they closed that connection on purpose.
   */
  paused?: boolean;
  paneId: string;
  directories: WorkspaceDirectories;
}

export interface WorkspaceSnapshot {
  version: 1;
  tabs: SavedTab[];
  panes: PaneState["panes"];
  layout: LayoutNode;
  activePaneId: string;
  zoomedPaneId?: string;
  localFilerPath?: string;
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function workspacePath(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 8192 && !/[\x00-\x1f\x7f]/.test(value)
    ? value
    : undefined;
}

const id = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length < 256;

/** An allowlist: adding a secret to SessionProfile cannot silently persist it. */
function workspaceProfile(value: unknown): SessionProfile | null {
  if (
    !object(value) ||
    typeof value.kind !== "string" ||
    !["local", "ssh", "sftp", "ftp", "telnet", "serial"].includes(value.kind)
  )
    return null;
  const result: Record<string, unknown> = { id: "", kind: value.kind, name: "session" };
  for (const key of [
    "id",
    "name",
    "color",
    "groupId",
    "encoding",
    "locale",
    "backspace",
    "recordDir",
    "shell",
    "cwd",
    "host",
    "username",
    "auth",
    "privateKeyPath",
    "portName",
    "parity",
    "flowControl",
  ]) {
    if (typeof value[key] === "string" && value[key].length <= 8192) result[key] = value[key];
  }
  for (const key of ["port", "baudRate", "dataBits", "stopBits"]) {
    if (typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] > 0)
      result[key] = value[key];
  }
  // Never silently reconnect directly when an ad-hoc route cannot be restored.
  if (value.proxy != null) {
    if (typeof value.proxy !== "string" || !validProxyEndpoint(value.proxy)) return null;
    result.proxy = value.proxy;
  }
  if (value.hostKeyAlias != null) {
    if (typeof value.hostKeyAlias !== "string" || !validHostKeyAlias(value.hostKeyAlias))
      return null;
    result.hostKeyAlias = value.hostKeyAlias;
  }
  if (value.jumpProfileIds != null) {
    if (!Array.isArray(value.jumpProfileIds) || !value.jumpProfileIds.every(id)) return null;
    result.jumpProfileIds = [...value.jumpProfileIds];
  }
  if (value.askUsername != null && typeof value.askUsername !== "boolean") return null;
  if (value.askUsername) {
    result.askUsername = true;
    delete result.username;
  }
  if (typeof value.record === "boolean") result.record = value.record;
  // Saved profiles supply their current forwards and credentials at startup.
  // Ad-hoc profiles have no forwards in the session dialog.
  return result as unknown as SessionProfile;
}

function directories(value: unknown): WorkspaceDirectories {
  if (!object(value)) return {};
  return {
    terminal: workspacePath(value.terminal) || undefined,
    filer: workspacePath(value.filer),
    local: workspacePath(value.local),
  };
}

/** Validate and prune together. Null means an empty branch, undefined
 * means corrupt input requiring the single-pane fallback. */
function layout(
  value: unknown,
  keep: Set<string>,
  seen = new Set<string>(),
  depth = 0,
): LayoutNode | null | undefined {
  if (!object(value) || depth > 16) return undefined;
  if (value.kind === "leaf") {
    if (!id(value.paneId) || seen.has(value.paneId)) return undefined;
    seen.add(value.paneId);
    return keep.has(value.paneId) ? leaf(value.paneId) : null;
  }
  const { direction, children, sizes } = value;
  if (
    value.kind !== "split" ||
    (direction !== "row" && direction !== "column") ||
    !Array.isArray(children) ||
    children.length < 2 ||
    children.length > WORKSPACE_LIMIT ||
    !Array.isArray(sizes) ||
    sizes.length !== children.length
  )
    return undefined;
  const kept: LayoutNode[] = [];
  const weights: number[] = [];
  let total = 0;
  for (const [index, child] of children.entries()) {
    const size = sizes[index];
    if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) return undefined;
    const node = layout(child, keep, seen, depth + 1);
    if (node === undefined) return undefined;
    if (!node) continue;
    kept.push(node);
    weights.push(size);
    total += size;
  }
  if (kept.length < 2) return kept[0] ?? null;
  const fractions = weights.map((size) => size / total);
  if (fractions.some((size) => size === 0)) return undefined;
  return { kind: "split", direction, children: kept, sizes: fractions };
}

/** A tab name the user set: printable, bounded, and never blank. */
function workspaceTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  return trimmed;
}

/** Fewer than WORKSPACE_LIMIT tabs have been accepted when this runs,
 * so probing a complete cycle always finds a free slot. */
function claimSlot(used: Set<number>, value: unknown, first: 0 | 1) {
  let slot =
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= first &&
    value < first + WORKSPACE_LIMIT
      ? value
      : first;
  while (used.has(slot)) slot = first + ((slot - first + 1) % WORKSPACE_LIMIT);
  used.add(slot);
  return slot;
}

export function parseWorkspace(raw: string | null): WorkspaceSnapshot | null {
  try {
    if (!raw || raw.length > 2_000_000) return null;
    const value: unknown = JSON.parse(raw);
    if (!object(value) || value.version !== 1 || !Array.isArray(value.tabs)) return null;
    const tabs: SavedTab[] = [];
    const ids = new Set<string>();
    const numbers = new Set<number>();
    const ordinals = new Map<string, Set<number>>();
    for (const item of value.tabs.slice(0, WORKSPACE_LIMIT)) {
      if (!object(item) || !id(item.id) || ids.has(item.id)) continue;
      const profile = workspaceProfile(item.profile);
      if (!profile) continue;
      ids.add(item.id);
      const key = profile.id || profile.name;
      const siblings = ordinals.get(key) ?? new Set<number>();
      ordinals.set(key, siblings);
      tabs.push({
        id: item.id,
        profile,
        number: claimSlot(numbers, item.number, 1),
        ordinal: claimSlot(siblings, item.ordinal, 0),
        title: workspaceTitle(item.title),
        tmuxName:
          profile.kind === "ssh" && validTmuxName(item.tmuxName) ? item.tmuxName : undefined,
        pinned: item.pinned === true ? true : undefined,
        paused: item.paused === true ? true : undefined,
        paneId: id(item.paneId) ? item.paneId : "root",
        directories: directories(item.directories),
      });
    }
    const paneSet = new Set(tabs.map((tab) => tab.paneId));
    if (!paneSet.size) paneSet.add("root");
    // Each surviving leaf is distinct and belongs to paneSet, so equal
    // cardinality now proves every tab has a pane.
    let tree = layout(value.layout, paneSet);
    if (!tree || paneIds(tree).length !== paneSet.size) {
      const root = tabs[0]?.paneId ?? "root";
      tree = leaf(root);
      for (const tab of tabs) tab.paneId = root;
    }
    const panes = paneIds(tree).map((paneId) => {
      const saved = Array.isArray(value.panes)
        ? value.panes.find((pane) => object(pane) && pane.id === paneId)
        : null;
      const children = tabs.filter((tab) => tab.paneId === paneId);
      return {
        id: paneId,
        activeTabId:
          children.find((tab) => tab.id === saved?.activeTabId)?.id ?? children[0]?.id ?? null,
      };
    });
    return {
      version: 1,
      tabs,
      panes,
      layout: tree,
      zoomedPaneId:
        panes.length > 1 && value.zoomedPaneId === value.activePaneId
          ? panes.find((pane) => pane.id === value.activePaneId)?.id
          : undefined,
      activePaneId: panes.find((pane) => pane.id === value.activePaneId)?.id ?? panes[0].id,
      localFilerPath: workspacePath(value.localFilerPath),
    };
  } catch {
    return null;
  }
}

export function loadWorkspaceSnapshot(): WorkspaceSnapshot | null {
  try {
    return parseWorkspace(localStorage.getItem(WORKSPACE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function snapshotWorkspace(
  state: PaneState & { zoomedPaneId?: string | null },
  localFilerPath?: string,
): WorkspaceSnapshot {
  return {
    version: 1,
    tabs: state.tabs.slice(0, WORKSPACE_LIMIT).map((tab) => {
      const profile = workspaceProfile(tab.profile);
      if (!profile) throw new Error("Invalid workspace profile");
      return {
        id: tab.info.id,
        profile,
        number: tab.number,
        ordinal: tab.ordinal,
        // Omitted entirely when unset, so workspaces without renamed tabs keep
        // the payload they had.
        title: workspaceTitle(tab.title),
        tmuxName: tab.tmuxName,
        pinned: tab.pinned === true ? true : undefined,
        paused: tab.state === "closed" ? true : undefined,
        paneId: tab.paneId,
        directories: directories(tab.directories),
      };
    }),
    panes: state.panes,
    layout: state.layout,
    activePaneId: state.activePaneId,
    zoomedPaneId:
      state.panes.length > 1 && state.zoomedPaneId === state.activePaneId
        ? state.activePaneId
        : undefined,
    localFilerPath,
  };
}
