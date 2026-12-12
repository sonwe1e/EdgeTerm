import type { MessageKey, Translate } from "./i18n";
import type { SessionGroup, SessionKind, SessionProfile } from "./types";

/**
 * Per-kind display names. The Session panel groups by section (see
 * `SESSION_SECTIONS`, which merges FTP and SFTP under one heading); these
 * single-kind labels are used where an individual kind is named, such as the
 * Sender's kind-scope description.
 */
export const kindLabels = (t: Translate): Record<SessionKind, string> => ({
  ssh: t("kind.ssh"),
  telnet: t("kind.telnet"),
  sftp: t("kind.sftp"),
  ftp: t("kind.ftp"),
  serial: t("kind.serial"),
  local: t("kind.local"),
});

/**
 * The grouping namespace a session kind belongs to. FTP and SFTP are both
 * remote-file sessions that share one panel section, so they share one set of
 * folders: a group can hold servers of either protocol. SSH and Telnet share
 * the remote-shell section the same way, so a site's folder holds its devices
 * whichever way they are reached. Groups are always stored under the
 * category's canonical kind (`ftp`, `ssh`), and membership and nesting are
 * compared by category rather than by exact kind — both here and in the Rust
 * store's `group_category`.
 */
export function groupCategory(kind: SessionKind): SessionKind {
  if (kind === "sftp") return "ftp";
  if (kind === "telnet") return "ssh";
  return kind;
}

/** A top-level Session-panel heading, covering one or more session kinds. */
interface SessionSection {
  /** Canonical grouping kind — used to create groups and look them up. */
  kind: SessionKind;
  /** Profile kinds listed under this heading. */
  kinds: SessionKind[];
}

/** Top-level headings of the Session panel, in display order. */
export const SESSION_SECTIONS: readonly SessionSection[] = [
  { kind: "ssh", kinds: ["ssh", "telnet"] },
  { kind: "ftp", kinds: ["ftp", "sftp"] },
  { kind: "serial", kinds: ["serial"] },
  { kind: "local", kinds: ["local"] },
];

/** The heading label of each section, in the current language. */
const SECTION_LABEL_KEY: Partial<Record<SessionKind, MessageKey>> = {
  ssh: "section.sshTelnet",
  ftp: "section.sftp",
  serial: "section.serial",
  local: "section.shell",
};

/** The heading a kind is listed under — merged for FTP / SFTP. */
export function sectionLabel(kind: SessionKind, t: Translate): string {
  const section = SESSION_SECTIONS.find((entry) => entry.kinds.includes(kind));
  const key = section ? SECTION_LABEL_KEY[section.kind] : undefined;
  return key ? t(key) : kindLabels(t)[kind];
}

/** A group with its nesting depth (0 = directly under the kind heading). */
interface GroupNode {
  group: SessionGroup;
  depth: number;
}

const names = new Intl.Collator(undefined, { sensitivity: "base" });
export const byName = (a: { name: string }, b: { name: string }) => names.compare(a.name, b.name);

/** Build ordered buckets without copying every earlier member on each insertion. */
export function appendMember<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const members = map.get(key);
  if (members) members.push(value);
  else map.set(key, [value]);
}

type Groups = readonly SessionGroup[];
type Children = Map<string | null, SessionGroup[]>;

// Store edits replace the group array. Share one index per immutable snapshot
// across the tree, session editor, Sender and broadcast menus.
const indexes = new WeakMap<Groups, ReturnType<typeof buildIndex>>();

function buildIndex(groups: Groups) {
  const byId = new Map<string, SessionGroup>();
  for (const group of groups) byId.set(group.id, group);
  const children = new Map<SessionKind, Children>();
  const parents = new Map<string, string | null>();
  // Missing ancestors and cycles invalidate the entire chain. Resolve each
  // chain once, independently of the order groups arrived in.
  const valid = new Map<string, boolean>();
  const path: string[] = [];
  for (const group of byId.values()) {
    if (!valid.has(group.id)) {
      path.length = 0;
      let id: string | null = group.id;
      while (id !== null && byId.has(id) && !valid.has(id)) {
        valid.set(id, false); // Revisiting an unfinished path means a cycle.
        path.push(id);
        id = byId.get(id)!.parentId ?? null;
      }
      if (id === null || valid.get(id)) {
        for (const member of path) valid.set(member, true);
      }
    }
    const kind = groupCategory(group.kind);
    const parent =
      group.parentId != null && valid.get(group.id) ? byId.get(group.parentId) : undefined;
    const id = parent && groupCategory(parent.kind) === kind ? parent.id : null;
    parents.set(group.id, id);
    const levels = children.get(kind) ?? new Map<string | null, SessionGroup[]>();
    children.set(kind, levels);
    appendMember(levels, id, group);
  }
  for (const levels of children.values()) {
    for (const siblings of levels.values()) siblings.sort(byName);
  }
  return { byId, parents, children };
}

function indexOfGroups(groups: Groups) {
  let index = indexes.get(groups);
  if (!index) {
    index = buildIndex(groups);
    indexes.set(groups, index);
  }
  return index;
}

export function effectiveGroupId(groups: Groups, profile: SessionProfile): string | null {
  if (profile.groupId == null) return null;
  const group = indexOfGroups(groups).byId.get(profile.groupId);
  return group && groupCategory(group.kind) === groupCategory(profile.kind) ? group.id : null;
}

export function childGroups(groups: Groups, kind: SessionKind, parentId: string | null): Groups {
  return indexOfGroups(groups).children.get(groupCategory(kind))?.get(parentId) ?? [];
}

/** Every group of a kind, depth-first in the order the panel draws them. */
export function flattenGroups(groups: readonly SessionGroup[], kind: SessionKind): GroupNode[] {
  const out: GroupNode[] = [];
  // Reverse-push siblings so a deep imported tree uses heap space and
  // still visits the first child before its next sibling.
  const pending: GroupNode[] = [];
  const pushChildren = (id: string | null, depth: number) => {
    const children = childGroups(groups, kind, id);
    for (let i = children.length - 1; i >= 0; i--) pending.push({ group: children[i], depth });
  };
  pushChildren(null, 0);
  while (pending.length) {
    const node = pending.pop()!;
    out.push(node);
    pushChildren(node.group.id, node.depth + 1);
  }
  return out;
}

/** Validated ancestry from the kind root down to the group. */
export function groupLineage(groups: Groups, id: string | null): SessionGroup[] {
  const { byId, parents } = indexOfGroups(groups);
  const path: SessionGroup[] = [];
  while (id !== null) {
    const group = byId.get(id);
    if (!group) break;
    path.push(group);
    id = parents.get(id) ?? null;
  }
  return path.reverse();
}

export const groupPath = (groups: Groups, id: string | null) =>
  groupLineage(groups, id).map((group) => group.name);

/** "SSH Sessions / prod / eu" — where a group or profile lives. */
export function describeLocation(
  groups: readonly SessionGroup[],
  kind: SessionKind,
  groupId: string | null,
  t: Translate,
): string {
  return [sectionLabel(kind, t), ...groupPath(groups, groupId)].join(" / ");
}
