import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
} from "react";

import { openSession, toggleSessionConnection } from "../../actions";
import * as api from "../../api";
import { errorText } from "../../errorInfo";
import { importSshConfig } from "../../dataTransfer";
import { t as translateMsg, type Language, type Translate } from "../../i18n";
import { ask } from "../../nativeDialog";
import {
  appendMember,
  byName,
  describeLocation,
  effectiveGroupId,
  flattenGroups,
  groupPath,
  sectionLabel,
  SESSION_SECTIONS,
} from "../../sessionGroups";
import { groupPathMatches, sessionMatchesFilter } from "../../sessionFilter";
import {
  nextTypeAheadBuffer,
  nextTypeAheadRow,
  type TypeAheadBuffer,
} from "../../sessionTypeAhead";
import { tabTitle, useStore } from "../../store";
import {
  colorForSession,
  isSshTransport,
  type SavedCommand,
  type SessionGroup,
  type SessionKind,
  type SessionProfile,
  type SessionState,
} from "../../types";
import { useT } from "../../useT";
import { ContextMenu, type MenuItem } from "../ContextMenu";
import { DeleteProfileDialog } from "../DeleteProfileDialog";
import { opensFilter } from "../../filterKey";
import { GroupNameDialog } from "../GroupNameDialog";
import { Icon } from "../icons";
import { PublicKeyLoginDialog } from "../PublicKeyLoginDialog";
import { SshReuseSetting } from "../SshReuseSetting";

const LOCAL_SHELL_PROFILE: SessionProfile = {
  id: "",
  name: "Local Shell",
  kind: "local",
  color: "#3fb950",
};

/** Tooltip of the power toggle, by the active tab's state. */
const powerTitles = (t: Translate): Record<SessionState, string> => ({
  connected: t("panel.powerDisconnect"),
  connecting: t("panel.powerConnecting"),
  closed: t("panel.powerReconnect"),
  error: t("panel.powerReconnect"),
});

/** Horizontal step per tree level; the kind headings sit at level 0. */
const INDENT = 18;

/**
 * Joins the parts of a deletion summary with the interface language's own
 * conjunction. The prompt used `contents.join(" and ")`, which left an English
 * " and " inside the Chinese sentence assembled here from 中文 fragments.
 * Intl.ListFormat is ES2021 and the app targets ES2020, so the constructor is
 * named through a local shape; WebView2 and Node both ship it natively.
 */
type ListFormatInstance = { format: (parts: string[]) => string };
type ListFormatConstructor = new (
  locales: string,
  options: { style: "long"; type: "conjunction" },
) => ListFormatInstance;
const ListFormat = (Intl as unknown as { ListFormat?: ListFormatConstructor }).ListFormat;

export const listConjunction = (language: Language, parts: string[]): string => {
  if (!parts.length) return "";
  if (!ListFormat) return parts.join(", ");
  return new ListFormat(language, { style: "long", type: "conjunction" }).format(parts);
};

/** One-line connection target, used for the row tooltip and delete prompt. */
function describeProfile(profile: SessionProfile, jumpHost?: SessionProfile): string {
  const via = jumpHost ? `${translateMsg("session.via")}${jumpHost.name}` : "";
  switch (profile.kind) {
    case "ssh":
    case "sftp":
      return `${profile.username ?? ""}@${profile.host ?? ""}:${profile.port ?? 22}${via}`;
    case "telnet":
      return `telnet ${profile.host ?? ""}:${profile.port ?? 23}`;
    case "ftp":
      return `${profile.username || "anonymous"}@${profile.host ?? ""}:${profile.port ?? 21}`;
    case "serial":
      return `${profile.portName ?? ""} @ ${profile.baudRate ?? 115200}`;
    default:
      return profile.shell ?? translateMsg("session.defaultShell");
  }
}

/**
 * Whether a tree node is open. Kind headings start open so every section is
 * visible; groups start closed so a long list of servers folds down to its
 * top-level folders until the user opens one.
 */
function isOpen(open: Record<string, boolean>, key: string): boolean {
  return open[key] ?? key.startsWith("kind:");
}

/** Rendering and keyboard navigation use the same visible rows. */
type Row = { id: string; level: number } & (
  | { type: "group"; group: SessionGroup; count: number; collapsed: boolean }
  | { type: "profile"; profile: SessionProfile }
);

interface KindSection {
  id: string;
  type: "section";
  level: number;
  kind: SessionKind;
  count: number;
  collapsed: boolean;
  rows: Row[];
}

type Branch = KindSection | Extract<Row, { type: "group" }>;
const openKey = (row: Branch) =>
  row.type === "section" ? `kind:${row.kind}` : `group:${row.group.id}`;

/** Row ids for aria-activedescendant; a profile name may contain spaces. */
const profileRowId = (profile: SessionProfile): string =>
  `session-row-${encodeURIComponent(profile.id || profile.name)}`;

const groupRowId = (group: SessionGroup): string => `session-group-${encodeURIComponent(group.id)}`;

const sectionRowId = (kind: SessionKind): string => `session-kind-${kind}`;

interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
}

type GroupDialogState =
  | { mode: "create"; kind: SessionKind; parentId: string | null }
  | { mode: "rename"; group: SessionGroup };

interface Props {
  onEditProfile: (profile: SessionProfile) => void;
  onNewSession: (group?: SessionGroup) => void;
}

// Keep live tab activity local to the power button. The tree only needs a
// snapshot of live connections when opening a profile's context menu.
function SessionPower() {
  const t = useT();
  // The header's power toggle acts on the active tab, like Session →
  // Disconnect / Reconnect Session.
  const activeTab = useStore((s) => s.tabs.find((tab) => tab.info.id === s.activeId));

  return (
    <button
      className={`panel-action panel-power${
        activeTab?.state === "connected" ? " is-connected" : ""
      }${activeTab?.state === "connecting" ? " is-connecting" : ""}`}
      // A connect in flight is cancellable (see `disconnectSession`), so
      // the most visible switch stays live: only a missing active tab
      // leaves nothing to act on. The connecting state is told apart by
      // the pulsing `is-connecting` style and the "cancel connection"
      // title, not by a dead button.
      disabled={!activeTab}
      onClick={() => {
        if (activeTab) toggleSessionConnection(activeTab.info.id);
      }}
      title={
        activeTab
          ? `${powerTitles(t)[activeTab.state]} · ${tabTitle(activeTab)}`
          : t("panel.noActiveSession")
      }
      aria-label={activeTab ? powerTitles(t)[activeTab.state] : t("panel.noActiveSession")}
    >
      {/* Power symbol: an open ring with a bar through the gap. */}
      <Icon name="plug" />
    </button>
  );
}

export function SessionPanel({ onEditProfile, onNewSession }: Props) {
  const t = useT();
  const profiles = useStore((s) => s.profiles);
  const groups = useStore((s) => s.groups);
  // Which saved sessions were connected to recently, so a long tree says
  // which ones are in use without a favourites list to maintain.
  const recentProfiles = useStore((s) => s.recentProfiles);
  const removeProfile = useStore((s) => s.removeProfile);
  const duplicateProfile = useStore((s) => s.duplicateProfile);
  const moveProfileToGroup = useStore((s) => s.moveProfileToGroup);
  const upsertGroup = useStore((s) => s.upsertGroup);
  const removeGroup = useStore((s) => s.removeGroup);
  const setStatus = useStore((s) => s.setStatus);
  const language = useStore((s) => s.language);
  const [filter, setQuery] = useState("");
  // Search expands matched paths. Folding a result only affects this query,
  // so clearing the field always restores the original tree.
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const setFilter = (value: string) => {
    setQuery(value);
    if (folded.size) setFolded(new Set());
  };
  // What has been typed for type-ahead, and when: a pause starts a new search.
  const typeAhead = useRef<TypeAheadBuffer>({ text: "", at: 0 });
  const filterRef = useRef<HTMLInputElement>(null);
  // The tree the filter drops its query onto; focusing it engages the tree's
  // own arrow model instead of leaving the reader in the field.
  const treeRef = useRef<HTMLDivElement>(null);
  /**
   * Explicit open / closed state of the tree, keyed `kind:<kind>` for
   * headings and `group:<id>` for groups. Anything not in here is at its
   * default — see `isOpen`.
   */
  const [open, setOpen] = useState<Record<string, boolean>>({});
  /**
   * Profile awaiting the user's answer in the delete-confirmation dialog,
   * with how many Sender commands are scoped to it alone (they go with it,
   * and the dialog says so).
   */
  const [pendingDelete, setPendingDelete] = useState<{
    profile: SessionProfile;
    /** `null` when the Sender list could not be read: the count is unknown, not zero. */
    scopedCommands: number | null;
  } | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [groupDialog, setGroupDialog] = useState<GroupDialogState | null>(null);
  /**
   * Session whose public-key login is being set up in the dialog, with the
   * live tab the install and the check run against.
   */
  const [keySetup, setKeySetup] = useState<{
    profile: SessionProfile;
    sessionId: string;
  } | null>(null);

  const closeMenu = useCallback(() => setMenu(null), []);

  const filtering = filter.trim().length > 0;

  const profilesById = useMemo(() => new Map(profiles.map((p) => [p.id, p])), [profiles]);
  const listings = useMemo(() => {
    const localShell = { ...LOCAL_SHELL_PROFILE, name: t("panel.localShell") };
    const all = [localShell, ...profiles];
    return SESSION_SECTIONS.map(({ kind, kinds }) => {
      const byGroup = new Map<string | null, SessionProfile[]>();
      for (const profile of all) {
        if (!kinds.includes(profile.kind)) continue;
        appendMember(byGroup, effectiveGroupId(groups, profile), profile);
      }
      for (const members of byGroup.values()) members.sort(byName);
      return { kind, byGroup, nodes: flattenGroups(groups, kind) };
    });
  }, [groups, profiles, t]);

  const matchedSections = useMemo<KindSection[]>(() => {
    const needle = filter.trim().toLowerCase();
    return listings.map(({ kind, byGroup, nodes }) => {
      const rows: Row[] = [];
      const collapsed = !needle && !isOpen(open, `kind:${kind}`);
      // Finish each folder after its subfolders. The difference in the
      // running profile count includes even the descendants hidden by a fold.
      type Folder = Extract<Row, { type: "group" }>;
      const stack: { row: Folder; matched: boolean; visible: boolean }[] = [];
      let count = 0;
      const appendProfiles = (
        id: string | null,
        level: number,
        matched: boolean,
        visible: boolean,
      ) => {
        for (const profile of byGroup.get(id) ?? []) {
          if (needle && !matched && !sessionMatchesFilter(profile, needle)) continue;
          if (visible) rows.push({ type: "profile", profile, id: profileRowId(profile), level });
          count++;
        }
      };
      const finish = () => {
        const { row, matched, visible } = stack.pop()!;
        appendProfiles(row.group.id, row.level + 1, matched, visible);
        row.count = count - row.count;
        if (needle && !matched && rows[rows.length - 1] === row) rows.pop();
      };
      for (const { group, depth } of nodes) {
        while (stack.length > depth) finish();
        const parent = stack[depth - 1];
        const matched = parent?.matched || (!!needle && groupPathMatches([group.name], needle));
        const visible = parent?.visible ?? !collapsed;
        const row: Folder = {
          type: "group",
          group,
          id: groupRowId(group),
          level: depth + 2,
          count,
          collapsed: !needle && !isOpen(open, `group:${group.id}`),
        };
        if (visible) rows.push(row);
        stack.push({ row, matched, visible: visible && !row.collapsed });
      }
      while (stack.length) finish();
      appendProfiles(null, 2, false, !collapsed);
      return { type: "section", id: sectionRowId(kind), kind, level: 1, count, collapsed, rows };
    });
  }, [listings, filter, open]);

  const sections = useMemo(() => {
    if (!filtering) return matchedSections;
    // Fold after matching so hidden descendants still count, and matching
    // empty groups remain distinguishable from an empty search.
    return matchedSections.flatMap((section) => {
      if (!section.rows.length) return [];
      if (folded.has(section.id)) return [{ ...section, collapsed: true, rows: [] }];
      if (!folded.size) return [section];
      const rows: Row[] = [];
      let foldedLevel = Infinity;
      for (const row of section.rows) {
        if (row.level > foldedLevel) continue;
        if (row.type === "group" && folded.has(row.id)) {
          rows.push({ ...row, collapsed: true });
          foldedLevel = row.level;
        } else {
          rows.push(row);
          foldedLevel = Infinity;
        }
      }
      return [{ ...section, rows }];
    });
  }, [matchedSections, filtering, folded]);

  const treeItems = useMemo(
    () => sections.flatMap((section) => [section, ...section.rows]),
    [sections],
  );

  const profileRows = useMemo(
    () => treeItems.map((row) => (row.type === "profile" ? row.profile : null)),
    [treeItems],
  );

  /**
   * The row the keyboard acts on. This is not a selection — the tree has no
   * selection model — so it is announced through aria-activedescendant and
   * the list itself is the single Tab stop.
   */
  const [activeId, setActiveId] = useState<string | null>(null);
  // A click marks a row active and then focuses the list, whose focus
  // handler must not read the state update still in flight.
  const activeIdRef = useRef<string | null>(null);
  const setActive = (id: string | null) => {
    activeIdRef.current = id;
    setActiveId(id);
  };
  const activeIndex = activeId === null ? -1 : treeItems.findIndex((item) => item.id === activeId);
  const currentIndex =
    activeIndex >= 0 ? activeIndex : activeId !== null && treeItems.length > 0 ? 0 : -1;
  const currentItem = currentIndex >= 0 ? treeItems[currentIndex] : undefined;
  const currentId = currentItem?.id ?? null;

  // Filtering or folding can hide the active row; the first row takes over.
  useEffect(() => {
    if (activeId !== null && activeIndex < 0) {
      const first = treeItems[0]?.id ?? null;
      activeIdRef.current = first;
      setActiveId(first);
    }
  }, [activeId, activeIndex, treeItems]);

  // Walking past the fold with the keyboard brings the row into view.
  useEffect(() => {
    if (currentId) {
      document.getElementById(currentId)?.scrollIntoView({ block: "nearest" });
    }
  }, [currentId]);

  /** Points the keyboard model at a row and keeps the tree focused. */
  const markActive = (id: string, target: HTMLElement) => {
    setActive(id);
    target.closest<HTMLElement>(".panel-body")?.focus({ preventScroll: true });
  };

  const onTreeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Keys pressed on a row's own button belong to that button.
    if (event.target !== event.currentTarget) return;
    if (treeItems.length === 0) return;
    const item = currentItem;
    const index = currentIndex;
    const moveTo = (next: number) => {
      const target = treeItems[next];
      if (target) setActive(target.id);
    };
    // The menu key — and Shift+F10, which every platform reports as F10 with
    // Shift held — opens what a right-click would, so a keyboard user reaches
    // the same row entries (edit, duplicate, move, delete). The rows answer a
    // real contextmenu event through their own handler, so one is dispatched
    // on the active row, anchored at its centre; the same approach as the
    // Filer panel's list. With the tree non-empty the active row always
    // exists (see `currentIndex`), so the anchor is always a row.
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      event.stopPropagation();
      const target = document.getElementById(currentId ?? "");
      const rect = target?.getBoundingClientRect();
      target?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: rect ? rect.left + rect.width / 2 : 0,
          clientY: rect ? rect.top + rect.height / 2 : 0,
        }),
      );
      return;
    }
    // "/" opens the filter (see `opensFilter`).
    if (opensFilter(event)) {
      event.preventDefault();
      event.stopPropagation();
      filterRef.current?.focus();
      return;
    }
    // Type-ahead: typing walks to the next session whose name starts with what
    // has been typed, and Backspace corrects a typo without starting over. The
    // buffer is a pure rule (sessionTypeAhead.ts) so its edge cases are unit
    // tested; this side only dispatches. A key the rule does not claim keeps its
    // own meaning: Space toggles the row, Escape closes a menu or leaves the
    // filter, and Ctrl/⌘/Alt belong to the shortcut table.
    const nextKey = nextTypeAheadBuffer(typeAhead.current, event, Date.now());
    if (nextKey.action !== "none") {
      typeAhead.current = nextKey.buffer;
      event.preventDefault();
      event.stopPropagation();
      if (nextKey.action === "search" && nextKey.buffer.text !== "") {
        const target = nextTypeAheadRow(profileRows, index, nextKey.buffer.text);
        if (target !== null) moveTo(target);
      }
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        moveTo(index < 0 ? 0 : Math.min(treeItems.length - 1, index + 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        moveTo(index < 0 ? 0 : Math.max(0, index - 1));
        return;
      case "Home":
        event.preventDefault();
        moveTo(0);
        return;
      case "End":
        event.preventDefault();
        moveTo(treeItems.length - 1);
        return;
      case "ArrowRight": {
        event.preventDefault();
        if (!item || index < 0) return;
        const next = treeItems[index + 1];
        if (item.type !== "profile" && item.collapsed) {
          toggle(item);
        } else if (next && next.level > item.level) {
          moveTo(index + 1);
        }
        return;
      }
      case "ArrowLeft": {
        event.preventDefault();
        if (!item || index < 0) return;
        if (item.type !== "profile" && !item.collapsed) {
          toggle(item);
          return;
        }
        for (let cursor = index - 1; cursor >= 0; cursor--) {
          const candidate = treeItems[cursor];
          if (candidate && candidate.level < item.level) {
            moveTo(cursor);
            return;
          }
        }
        return;
      }
      case "F2": {
        // The rename key every file manager and editor uses: a profile opens
        // its editor, a group opens the rename field. Handled here rather than
        // on the rows so it works while walking the tree with the arrow keys.
        event.preventDefault();
        if (!item) return;
        if (item.type === "profile") onEditProfile(item.profile);
        else if (item.type === "group") setGroupDialog({ mode: "rename", group: item.group });
        return;
      }
      case "Enter":
      case " ": {
        event.preventDefault();
        if (!item) return;
        if (item.type === "profile") void openSession(item.profile);
        else toggle(item);
        return;
      }
    }
  };

  const toggle = (row: Branch) => {
    if (filtering) {
      setFolded((prev) => {
        const next = new Set(prev);
        if (!next.delete(row.id)) next.add(row.id);
        return next;
      });
      return;
    }
    const key = openKey(row);
    setOpen((prev) => ({ ...prev, [key]: !isOpen(prev, key) }));
  };

  const openMenu = (event: MouseEvent, items: MenuItem[]) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: event.clientX, y: event.clientY, items });
  };

  const report = (what: string, error: unknown) => setStatus(`${what}: ${errorText(error)}`);

  /**
   * The saved commands, or `null` when the list could not be read. An empty
   * array would be a lie: the dialog would say nothing goes with the session
   * while the backend deletes its commands anyway.
   */
  const listSenderCommands = (): Promise<SavedCommand[] | null> =>
    api.listSenderCommands().catch(() => null);

  /** Opens the delete dialog, counting the Sender commands that go with it. */
  const askDeleteProfile = async (profile: SessionProfile) => {
    const commands = await listSenderCommands();
    const scopedCommands =
      commands === null
        ? null
        : commands.filter(
            (command) => command.scope.type === "profile" && command.scope.id === profile.id,
          ).length;
    setPendingDelete({ profile, scopedCommands });
  };

  const confirmDeleteGroup = async (group: SessionGroup) => {
    const byId = new Map(groups.map((g) => [g.id, g]));
    const inSubtree = (groupId: string | null) => {
      let cursor = groupId;
      const seen = new Set<string>();
      while (cursor && !seen.has(cursor)) {
        if (cursor === group.id) return true;
        seen.add(cursor);
        cursor = byId.get(cursor)?.parentId ?? null;
      }
      return false;
    };
    const insideProfiles = profiles.filter((p) => inSubtree(effectiveGroupId(groups, p)));
    const insideIds = new Set(insideProfiles.map((p) => p.id));
    // Everything scoped to the subtree goes with it: commands of the groups
    // and commands of the sessions in them.
    const listed = await listSenderCommands();
    const scopedCommands =
      listed === null
        ? null
        : listed.filter(
            (command) =>
              (command.scope.type === "group" && inSubtree(command.scope.id)) ||
              (command.scope.type === "profile" && insideIds.has(command.scope.id)),
          ).length;
    const sessions =
      insideProfiles.length === 1
        ? t("panel.oneSession")
        : t("panel.manySessions", { count: insideProfiles.length });
    const commands =
      scopedCommands === null
        ? t("panel.savedCommandsUnknown")
        : scopedCommands === 1
          ? t("panel.oneSavedCommand")
          : t("panel.manySavedCommands", { count: scopedCommands });
    // A folder can hold nothing but folders, and deleting it takes them too:
    // naming them is what makes the prompt describe the whole deletion.
    const nestedGroups = groups.filter(
      (candidate) => candidate.id !== group.id && inSubtree(candidate.id),
    ).length;
    const subgroups =
      nestedGroups === 1
        ? t("panel.oneSubgroup")
        : t("panel.manySubgroups", { count: nestedGroups });
    const contents = [
      insideProfiles.length > 0 && sessions,
      (scopedCommands === null || scopedCommands > 0) && commands,
      nestedGroups > 0 && subgroups,
    ].filter((part): part is string => typeof part === "string");
    const consequence =
      contents.length === 0
        ? t("panel.groupEmpty")
        : t("panel.groupDeleteConsequence", {
            contents: listConjunction(language, contents),
          });
    const confirmed = await ask(t("panel.deleteGroupPrompt", { name: group.name, consequence }), {
      title: t("panel.deleteGroupTitle"),
      kind: "warning",
      okLabel: t("common.delete"),
      cancelLabel: t("common.cancel"),
    });
    if (!confirmed) return;
    try {
      await removeGroup(group.id);
      setStatus(t("panel.groupDeleted", { name: group.name }));
    } catch (error) {
      report(t("panel.failedDeleteGroup"), error);
    }
  };

  const kindMenu = (kind: SessionKind): MenuItem[] => [
    {
      label: t("panel.newGroup"),
      icon: "new-folder",
      action: () => setGroupDialog({ mode: "create", kind, parentId: null }),
    },
    // The hosts people already `ssh` to, in bulk.
    ...(kind === "ssh"
      ? [
          "separator" as const,
          {
            label: t("menu.importOpenSshConfig"),
            icon: "server-environment" as const,
            action: () => void importSshConfig(),
          },
        ]
      : []),
  ];

  const groupMenu = (group: SessionGroup): MenuItem[] => [
    {
      label: t("panel.newSessionInGroup"),
      icon: "add",
      action: () => onNewSession(group),
    },
    {
      label: t("panel.newSubgroup"),
      icon: "new-folder",
      action: () =>
        setGroupDialog({
          mode: "create",
          kind: group.kind,
          parentId: group.id,
        }),
    },
    "separator",
    {
      label: t("panel.renameGroup"),
      icon: "rename",
      action: () => setGroupDialog({ mode: "rename", group }),
    },
    {
      label: t("panel.deleteGroup"),
      icon: "trash",
      danger: true,
      action: () => void confirmDeleteGroup(group),
    },
  ];

  const profileMenu = (profile: SessionProfile): MenuItem[] => {
    const connect: MenuItem = {
      label: t("panel.connect"),
      icon: "plug",
      action: () => void openSession(profile),
    };
    // The built-in Local Shell is not a saved profile: nothing to edit or move.
    if (!profile.id) return [connect];

    // Key setup runs against the profile's own live session — the install
    // rides that connection and the check opens a fresh one beside it — so
    // the entry waits until such a session is up.
    const live = useStore
      .getState()
      .tabs.find(
        (tab) =>
          tab.profile.id === profile.id &&
          tab.state === "connected" &&
          isSshTransport(tab.info.kind),
      );
    const keyLogin: MenuItem = {
      label: t("panel.setUpKeyLogin"),
      icon: "key",
      disabled: !live,
      // A disabled entry cannot be focused, so the reason has to travel with
      // it: the setup runs over this profile's own connected SSH session.
      title: live ? undefined : t("filer.sshOnly").trim(),
      action: () => {
        if (live) setKeySetup({ profile, sessionId: live.info.id });
      },
    };

    const current = effectiveGroupId(groups, profile);
    const move = (groupId: string | null) => () =>
      moveProfileToGroup(profile.id, groupId).catch((error) =>
        report(t("panel.failedMoveSession"), error),
      );
    const choices: MenuItem[] = [
      {
        label: t("session.noGroup", { section: sectionLabel(profile.kind, t) }),
        checked: current === null,
        mark: "radio",
        action: move(null),
      },
    ];
    const nodes = flattenGroups(groups, profile.kind);
    if (nodes.length > 0) {
      choices.push("separator");
      // Two folders may share a name — nothing rejects it — and a bare name
      // would then file the session into whichever one the reader guessed.
      const nameCounts = new Map<string, number>();
      for (const { group } of nodes) {
        nameCounts.set(group.name, (nameCounts.get(group.name) ?? 0) + 1);
      }
      for (const { group, depth } of nodes) {
        const repeated = (nameCounts.get(group.name) ?? 0) > 1;
        choices.push({
          label: repeated ? groupPath(groups, group.id).join(" / ") : group.name,
          indent: depth,
          checked: current === group.id,
          mark: "radio",
          action: move(group.id),
        });
      }
    } else {
      choices.push({ label: t("panel.noGroupsYet"), disabled: true });
    }

    return [
      connect,
      // A key login only exists for the SSH transports; the entry stays
      // visible but waits, so it is discoverable before connecting.
      ...(isSshTransport(profile.kind) ? [keyLogin] : []),
      {
        label: t("panel.editEllipsis"),
        icon: "edit",
        action: () => onEditProfile(profile),
      },
      {
        label: t("panel.duplicate"),
        icon: "copy",
        // Most copies differ from the original in the host or the name, so
        // the copy opens in the editor straight away.
        action: () =>
          void duplicateProfile(profile.id).then(onEditProfile, (error) =>
            report(t("panel.failedDuplicateSession"), error),
          ),
      },
      { label: t("panel.moveToGroup"), icon: "move", children: choices },
      "separator",
      {
        label: t("panel.deleteEllipsis"),
        icon: "trash",
        danger: true,
        action: () => void askDeleteProfile(profile),
      },
    ];
  };

  const renderProfile = ({ id, profile, level }: Extract<Row, { type: "profile" }>) => {
    const hops = profile.jumpProfileIds;
    const jump = hops?.[hops.length - 1];
    return (
      <div
        key={profile.id || profile.name}
        id={id}
        role="treeitem"
        aria-level={level}
        // Not a selection model: the row is never "selected", but a treeitem
        // without aria-selected reads as selectable to some screen readers.
        aria-selected={false}
        className={`row${currentId === id ? " is-active" : ""}`}
        style={{ paddingLeft: 6 + INDENT * (level - 1) }}
        onMouseDown={(event) => {
          if (event.button === 0) markActive(id, event.currentTarget);
        }}
        onDoubleClick={() => void openSession(profile)}
        onContextMenu={(event) => openMenu(event, profileMenu(profile))}
        title={describeProfile(profile, jump ? profilesById.get(jump) : undefined)}
      >
        <span
          className="row-dot"
          style={{
            background: profile.color ?? colorForSession(profile.id || profile.name),
          }}
        />
        <span className="row-label">{profile.name}</span>
        {recentProfiles.includes(profile.id) && (
          <span className="row-meta" title={t("panel.usedRecentlyHint")}>
            {t("panel.usedRecently")}
          </span>
        )}
        {/* SSH and Telnet share a section; the rarer protocol is marked. */}
        {profile.kind === "telnet" && <span className="row-meta">telnet</span>}
        {profile.id && (
          <>
            {/* Mouse affordances beside a keyboard-driven tree: the press
                must not pull focus off the list, the way the Sender's send
                button keeps it (a keyboard activation still focuses the
                button), and the buttons stay out of the Tab order — the
                tree is the single stop, and ContextMenu / Shift+F10 reach
                these actions through the row menu. */}
            <button
              className="panel-action"
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                onEditProfile(profile);
              }}
              title={t("panel.edit")}
              aria-label={t("panel.edit")}
            >
              <Icon name="edit" />
            </button>
            <button
              className="panel-action"
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                void askDeleteProfile(profile);
              }}
              title={t("common.delete")}
              aria-label={t("common.delete")}
            >
              <Icon name="close" />
            </button>
          </>
        )}
      </div>
    );
  };

  const renderBranch = (row: Branch) => {
    const { id, level, collapsed } = row;
    return (
      <div
        key={id}
        id={id}
        role="treeitem"
        aria-level={level}
        aria-expanded={!collapsed}
        className={`row is-${row.type}${currentId === id ? " is-active" : ""}`}
        style={row.type === "group" ? { paddingLeft: 6 + INDENT * (level - 1) } : undefined}
        onMouseDown={(event) => {
          if (event.button !== 0) return;
          markActive(id, event.currentTarget);
          toggle(row);
        }}
        onContextMenu={(event) =>
          openMenu(event, row.type === "group" ? groupMenu(row.group) : kindMenu(row.kind))
        }
        title={
          row.type === "group"
            ? `${describeLocation(groups, row.group.kind, row.group.id, t)} · ${t("panel.rightClickOptions")}`
            : t("panel.rightClickAddGroup")
        }
      >
        <span className={`row-caret${collapsed ? "" : " is-open"}`}>
          <Icon name="chevron-right" />
        </span>
        {row.type === "group" && (
          <Icon name={collapsed ? "folder" : "folder-opened"} className="row-folder" />
        )}
        <span className="row-label">
          {row.type === "group" ? row.group.name : sectionLabel(row.kind, t)}
        </span>
        <span className="row-meta">{row.count}</span>
      </div>
    );
  };

  return (
    <div className="panel" style={{ flex: 1 }}>
      <div className="panel-header">
        <div className="panel-title is-session">
          <Icon name="server" />
          {t("panel.sessions")}
        </div>
        <SessionPower />
        <button
          className="panel-action"
          onClick={() => onNewSession()}
          title={t("panel.newSession")}
          aria-label={t("panel.newSession")}
        >
          <Icon name="add" />
        </button>
      </div>

      <div className="panel-filter">
        <span className="panel-filter-icon" aria-hidden="true">
          <Icon name="search" />
        </span>
        <input
          ref={filterRef}
          value={filter}
          placeholder={t("panel.filterSessions")}
          aria-label={t("panel.filterSessions")}
          aria-keyshortcuts="/"
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            // Step back to the whole tree before anything else claims Esc.
            if (event.key === "Escape" && filter !== "") {
              event.preventDefault();
              event.stopPropagation();
              setFilter("");
              return;
            }
            // Down / Enter hand the query to the tree it filters. The field
            // used to swallow both, leaving no way into the rows except Tab.
            // An IME's Enter picks a candidate, so it is not a hand-off.
            if (event.key === "ArrowDown" || event.key === "Enter") {
              event.preventDefault();
              const first = filtering
                ? (treeItems.find((row) => row.type === "profile") ??
                  treeItems.find((row) => row.type === "group") ??
                  treeItems[0])
                : treeItems[0];
              if (!first) return;
              setActive(first.id);
              treeRef.current?.focus({ preventScroll: true });
            }
          }}
        />
        {filter !== "" && (
          <button
            type="button"
            className="panel-action filter-clear"
            title={t("panel.clearFilter")}
            aria-label={t("panel.clearFilter")}
            onClick={() => {
              setFilter("");
              filterRef.current?.focus();
            }}
          >
            <Icon name="close" />
          </button>
        )}
      </div>

      <details className="ssh-connection-options">
        <summary>{t("panel.sshConnections")}</summary>
        <SshReuseSetting />
      </details>
      {/* The arrows and Home/End come with the tree pattern; F2 (rename) and
          Space (fold) are this app's own, so the tree names them for assistive
          technology the way it names its role. */}
      <div
        ref={treeRef}
        className="panel-body"
        role="tree"
        aria-label={t("panel.sessionTree")}
        aria-keyshortcuts="F2 Space"
        aria-activedescendant={currentId ?? undefined}
        tabIndex={0}
        onFocus={(event) => {
          if (event.target === event.currentTarget && activeIdRef.current === null) {
            setActive(treeItems[0]?.id ?? null);
          }
        }}
        onKeyDown={onTreeKeyDown}
      >
        {sections.map((section) => (
          <div key={section.kind}>
            {renderBranch(section)}
            {section.rows.map((row) =>
              row.type === "group" ? renderBranch(row) : renderProfile(row),
            )}
          </div>
        ))}
        {/* Rows, not the session count: a folder the query names is a match
            too, and saying "nothing matched" above the thing that matched
            is the one message this panel must not print. */}
        {filtering && sections.length === 0 && (
          <div className="panel-empty" role="status">
            <span className="filter-empty-text">
              {t("panel.noMatches", { filter: filter.trim() })}
            </span>
            {/* The filter is the reason the list is empty, so the way out of
                it belongs here rather than only in the field. */}
            {/* Back to the field, not to the document: the button is about to
                unmount with the message, and the reader is still searching. */}
            <button
              type="button"
              className="panel-empty-action"
              onClick={() => {
                setFilter("");
                filterRef.current?.focus();
              }}
            >
              {t("panel.clearFilter")}
            </button>
          </div>
        )}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}

      {groupDialog &&
        (groupDialog.mode === "create" ? (
          <GroupNameDialog
            title={groupDialog.parentId ? t("panel.newSubgroup") : t("panel.newGroup")}
            location={describeLocation(groups, groupDialog.kind, groupDialog.parentId, t)}
            submitLabel={t("panel.create")}
            onSubmit={async (name) => {
              const saved = await upsertGroup({
                id: "",
                name,
                kind: groupDialog.kind,
                parentId: groupDialog.parentId,
              });
              // A new group is empty, so make sure its parents are open.
              setOpen((prev) => ({
                ...prev,
                [`kind:${saved.kind}`]: true,
                ...(saved.parentId ? { [`group:${saved.parentId}`]: true } : {}),
              }));
              setGroupDialog(null);
            }}
            onCancel={() => setGroupDialog(null)}
          />
        ) : (
          <GroupNameDialog
            title={t("panel.renameGroup")}
            location={describeLocation(
              groups,
              groupDialog.group.kind,
              groupDialog.group.parentId,
              t,
            )}
            initialName={groupDialog.group.name}
            submitLabel={t("panel.rename")}
            onSubmit={async (name) => {
              await upsertGroup({ ...groupDialog.group, name });
              setGroupDialog(null);
            }}
            onCancel={() => setGroupDialog(null)}
          />
        ))}

      {pendingDelete && (
        <DeleteProfileDialog
          profile={pendingDelete.profile}
          target={describeProfile(pendingDelete.profile)}
          scopedCommands={pendingDelete.scopedCommands}
          onConfirm={() => {
            // Dismiss first so a second Enter cannot re-enter removeProfile
            // while the backend delete is still in flight.
            setPendingDelete(null);
            // Like every other mutation in this panel: a backend refusal has to
            // reach the reader, or the row stays in the tree while they believe it
            // is gone.
            removeProfile(pendingDelete.profile.id).catch((error) =>
              report(t("panel.failedDeleteSession"), error),
            );
          }}
          onCancel={() => setPendingDelete(null)}
        />
      )}

      {keySetup && (
        <PublicKeyLoginDialog
          profile={keySetup.profile}
          sessionId={keySetup.sessionId}
          onConfigured={(login) => {
            // The backend saved the new login; the live tab keeps a profile
            // copy of its own, and a reconnect has to dial with the key, not
            // the login the tab was opened with.
            const store = useStore.getState();
            const tab = store.tabs.find((item) => item.info.id === keySetup.sessionId);
            if (tab) {
              store.updateTabProfile(keySetup.sessionId, {
                ...tab.profile,
                auth: "publicKey",
                privateKeyPath: login.privateKeyPath,
                passphrase: login.passphrase,
              });
            }
            void store.loadProfiles();
          }}
          onClose={() => setKeySetup(null)}
        />
      )}
    </div>
  );
}
