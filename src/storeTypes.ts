import type { FilerBookmark } from "./filerBookmarks";
import { type FollowMode } from "./filerFollow";
import { type FileSort } from "./fileSort";
import { type Language } from "./i18n";
import { type LayoutNode, type Side } from "./layout";
import { type ProgramClipboardMode } from "./osc52";
import { type PanelDock, type PanelDocks } from "./panelDock";
import { type ShortcutBindings } from "./shortcuts";
import type { Snippet } from "./snippets";
import type { WorkspaceDirectories } from "./workspaceSnapshot";
import type { CursorStyle, GutterMode, RightClickAction } from "./terminal";
import type {
  AuthPrompt,
  HostKeyChange,
  SessionGroup,
  SessionInfo,
  SessionProfile,
  SessionState,
  SshConfigPreview,
  ThemeMode,
} from "./types";

/** What a closed tab is remembered by, for "Reopen Closed Tab". */
export interface ClosedTab {
  tmuxName?: string;
  info: SessionInfo;
  profile: SessionProfile;
  /** The name the reader gave the tab, so reopening keeps it. */
  title?: string;
  /** The pane it lived in, so a strip's menu reopens it there. */
  paneId?: string;
}

/** What a tab's activity treatment stands for; see `Tab.activityKind`. */
export type ActivityKind = "command" | "ai";

export interface Tab {
  /** Remote tmux shell, independent of the local tab id and saved profile. */
  tmuxName?: string;
  info: SessionInfo;
  /**
   * The profile the tab was opened with, secrets included, so the session
   * can be reconnected in place. Kept in memory only.
   */
  profile: SessionProfile;
  /**
   * The number shown on the tab and bound to ⌘N / Alt+N. Fixed when the tab
   * opens (the lowest one no open tab holds) and kept for its lifetime, so
   * reordering or closing other tabs never renumbers it.
   */
  number: number;
  /**
   * Pinned tabs sit at the front of their strip and survive "Close Others";
   * an explicit close still closes them.
   */
  pinned?: boolean;
  /**
   * What the user called this tab, when the session name no longer says what
   * the tab is doing. In memory only; clearing it goes back to the session.
   */
  title?: string;
  /**
   * Which open tab of the same session this is: 0 for the first, shown under
   * the bare name, then 1, 2, … shown as "name (1)", "name (2)". Like
   * `number` it is fixed when the tab opens (the lowest one no open tab of
   * the session holds) and never changes afterwards.
   */
  ordinal: number;
  state: SessionState;
  /**
   * Lifecycle of the command most recently submitted to this terminal.
   * `complete` is an unread notification: selecting the tab acknowledges it.
   */
  commandActivity: "idle" | "running" | "complete";
  /** Confirmed nonzero shell exit, retained only until acknowledgement. */
  failedExit?: number;
  /**
   * What that activity is about: the submitted command, or one turn of an
   * agentic CLI (Claude Code, Codex) that holds the terminal for a whole
   * session and is only worth reporting while the assistant works.
   */
  activityKind: ActivityKind;
  message?: string;
  /** The pane whose strip shows this tab; see `AppStore.panes`. */
  paneId: string;
  /**
   * The session rang the bell (or a program asked for attention) while this
   * tab was in the background. Selecting the tab is the acknowledgement.
   */
  attention?: boolean;
  /**
   * What the shell reported as its window title. Transient by nature, so it
   * lives beside the tab's name in the status bar rather than replacing it.
   */
  remoteTitle?: string;
  /** Last confirmed paths, independent of the connection profile and of each other. */
  directories?: WorkspaceDirectories;
}

/** The grid a session's terminal last reported; see `AppStore.tabSizes`. */
export interface TerminalSize {
  cols: number;
  rows: number;
}

/**
 * One region of the terminal area, with its own tab strip — VS Code's
 * editor group. The tree that lays the panes out is `AppStore.layout`.
 */
export interface Pane {
  id: string;
  /** The tab the pane shows; null only while the workspace has no tab. */
  activeTabId: string | null;
}

/** Where a tab being dragged would land if it were released now. */
export type DropTarget =
  | { paneId: string; zone: "strip"; index: number }
  | { paneId: string; zone: "center" | Side };

/** A refused SSH host key, kept until the user accepts it or gives up. */
export interface HostKeyPrompt {
  sessionId: string;
  /** The profile to reconnect with, secrets included. */
  profile: SessionProfile;
  change: HostKeyChange;
}

/**
 * A paste waiting to be confirmed, because it would submit more than one
 * command; see `TerminalController.paste`.
 */
export interface PastePrompt {
  sessionId: string;
  text: string;
  inputTarget: string;
}

/**
 * A program's OSC 52 write waiting for the user's yes; see
 * `TerminalController.programClipboardWrite`.
 */
export interface ClipboardPrompt {
  sessionId: string;
  text: string;
}

export type PanelName = "filer" | "sessions" | "sender";

/**
 * What closing the window (the menubar ✕, Alt+F4, macOS ✕) does. "ask" is the
 * default: every close opens the choice dialog. "tray" hides the window into
 * the system tray, keeping every session running (Windows / macOS; the tray
 * needs a system libappindicator on Linux, so there it degrades to "ask").
 * "exit" skips the choice but still confirms live sessions (see App.tsx).
 */
export type CloseAction = "ask" | "tray" | "exit";

/**
 * The preferences a data export carries (Session → Export Data…). Everything
 * here lives in localStorage; saved sessions and Sender tags come from the
 * backend instead.
 */
export interface AppSettings {
  panels: Record<PanelName, boolean>;
  /** Which dock each panel sits in, and in what order; see panelDock.ts. */
  panelDocks: PanelDocks;
  gutterMode: GutterMode;
  theme: ThemeMode;
  /** Interface language; see i18n.ts. */
  language: Language;
  panelFontSize: number;
  bufferFontSize: number;
  /** Terminal line spacing; see lineHeight.ts. */
  lineHeight: number;
  /** Interface font family; empty means the platform default stack. */
  panelFontFamily: string;
  /** Terminal font family; empty means the platform default stack. */
  bufferFontFamily: string;
  terminalScrollback: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  /** Whether the terminal renders on the GPU (WebGL) or the DOM. */
  gpuRenderer: boolean;
  sshAutoReuse: boolean;
  suggestionsEnabled: boolean;
  agentControlsVisible: boolean;
  /** Confirm a paste that would submit more than one command. */
  pasteWarning: boolean;
  /** Put a mouse selection on the clipboard as soon as it is made. */
  copyOnSelect: boolean;
  /** What a program's OSC 52 clipboard write does. */
  programClipboard: ProgramClipboardMode;
  /** Windows / Linux only; macOS always opens the menu. */
  rightClickAction: RightClickAction;
  /** What closing the window does; see `CloseAction`. */
  closeAction: CloseAction;
  /** Only the key bindings that differ from the platform defaults. */
  shortcuts: Partial<ShortcutBindings>;
  /** Column order of the Filer and dual-pane file lists; see fileSort.ts. */
  filerSort: FileSort;
  /**
   * Raw persisted panel preferences, keyed by their registered localStorage
   * keys (see persistKeys.ts). Their owning modules validate and clamp on
   * every load, so the file carries the stored values verbatim.
   */
  preferences: Record<string, unknown>;
}

export interface AppStore {
  profiles: SessionProfile[];
  /** User-defined folders of the Session panel; see `SessionGroup`. */
  groups: SessionGroup[];
  tabs: Tab[];
  /** The focused tab: the active tab of the active pane. */
  activeId: string | null;
  /** Where the current tab activation directs keyboard focus. */
  tabFocusTarget: "terminal" | "strip";
  /**
   * The panes the terminal area is split into and the tree that lays them
   * out (see layout.ts). There is always at least one pane; a pane whose
   * last tab leaves folds away unless it is the only one.
   */
  panes: Pane[];
  layout: LayoutNode;
  activePaneId: string;
  /** A tab being dragged between strips, and where it would land. */
  draggingTabId: string | null;
  /** Re-read panel edit state after settings import/reset, even while mounted. */
  panelPreferencesRevision: number;
  dropTarget: DropTarget | null;
  gutterMode: GutterMode;
  /**
   * The column order of the Filer and the dual-pane browsers, shared so the
   * three lists follow one choice (see `setFilerSort`).
   */
  filerSort: FileSort;
  filerBookmarks: readonly FilerBookmark[];
  /**
   * Hosts connected from the palette's field or from an `ssh://` link, newest
   * first. Labels only: no password, no profile (see quickConnectRecents.ts).
   */
  quickConnectRecents: string[];
  /**
   * Saved profiles connected to on this machine, newest first; the palette
   * marks them so a long list says which ones are in use (recentProfiles.ts).
   */
  recentProfiles: string[];
  /**
   * Remembers a target that was just connected to, in front of the others and
   * persisted; the palette offers the list back while its field is empty.
   */
  rememberQuickTarget: (label: string) => void;
  /** Records a saved profile that just connected; an unsaved one has no id. */
  rememberRecentProfile: (id: string) => void;
  theme: ThemeMode;
  /** Interface language; drives every `t(...)` in the frontend. */
  language: Language;
  panelFontSize: number;
  bufferFontSize: number;
  panelFontFamily: string;
  bufferFontFamily: string;
  /**
   * Installed families the terminal stack falls back to for Nerd Font icons
   * (see `symbolFallbacks`). Read off the machine after start-up, never
   * saved or exported: another machine has its own fonts.
   */
  symbolFontFamilies: string[];
  /**
   * The face fontconfig resolves `monospace` to, which the Linux terminal
   * stack names outright (see `fontStack`); empty elsewhere. Asked at
   * start-up, never saved.
   */
  systemMonoFamily: string;
  terminalScrollback: number;
  /** The terminal cursor's shape and whether it blinks. */
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  /** Whether the terminal renders on the GPU (WebGL) or the DOM. */
  gpuRenderer: boolean;
  sshAutoReuse: boolean;
  defaultShell: string;
  /** Command history recording + fish-style inline suggestions. */
  suggestionsEnabled: boolean;
  agentControlsVisible: boolean;
  /** Whether a multi-line paste is confirmed first; see `pastePrompt`. */
  pasteWarning: boolean;
  /** Whether a mouse selection is copied without a Copy; see the terminal. */
  copyOnSelect: boolean;
  /** The paste waiting for the user's yes, or null. */
  pastePrompt: PastePrompt | null;
  /** Whether programs may set the clipboard with OSC 52; see osc52.ts. */
  programClipboard: ProgramClipboardMode;
  /** A program's clipboard write waiting for the user's yes, or null. */
  clipboardPrompt: ClipboardPrompt | null;
  /** What a right click in the terminal does; see `RightClickAction`. */
  rightClickAction: RightClickAction;
  /** What closing the window does; see `CloseAction`. */
  closeAction: CloseAction;
  /** The chord each app command answers; see `shortcuts.ts`. */
  shortcuts: ShortcutBindings;
  panels: Record<PanelName, boolean>;
  panelDocks: PanelDocks;
  status: string;
  error: string | null;
  errorSessionId: string | null;
  /** The diagnostics request id the failing call carried, when it had one. */
  errorRequestId: string | null;
  /**
   * A refused SSH host key awaiting the user's decision. It lives in the
   * store so the dialog is shown from App no matter which UI started the
   * connection.
   */
  hostKeyPrompt: HostKeyPrompt | null;
  /** The OpenSSH config being imported, while its chooser is open. */
  sshConfigImport: SshConfigPreview | null;
  /**
   * Verification challenges from servers still authenticating a session (an
   * MFA code, a push confirmation). Each is a round the connection is
   * blocked on, so they queue: the oldest is shown and the rest wait.
   */
  authPrompts: AuthPrompt[];
  /**
   * Ids of live tabs whose close is waiting for the user's confirmation.
   * Kept in the store so every close entry point (tab ✕, menu, ⌘W, the
   * strip's close-others commands) funnels into the one dialog rendered by
   * App.
   */
  closePrompt: string[] | null;
  /**
   * The pane shown full-size while zoomed, or null. A view state, not a layout
   * change: the split tree is untouched, so unzooming restores the same sizes.
   */
  zoomedPaneId: string | null;
  /** Zooms the active pane, or unzooms when it is already the zoomed one. */
  toggleZoomedPane: () => void;
  /**
   * Sessions the reader closed, newest last, so one can be reopened with its
   * profile (a fresh session id, a fresh connection). Runtime only: reopening
   * after a restart would open a connection nobody asked for.
   */
  closedTabs: ClosedTab[];
  /** Removes and returns the newest closed session, or null when there is none. */
  takeClosedTab: () => ClosedTab | null;
  /**
   * A directory the Filer was asked to show (⌘J / "Reveal Working Directory
   * in Filer"). `token` tells a repeat request for the same path apart from
   * the last one; `sessionId` lets the panel drop a request that resolved
   * after the user had switched to another tab.
   */
  filerTarget: { sessionId: string; path: string; token: number } | null;
  localFilerPath?: string;
  /**
   * Whether the Filer follows each session's shell directory; a session that
   * is absent is off. Runtime only and per session: following a shell is a
   * decision about this window, not a preference the saved profile carries
   * into every other window that opens the same host. See filerFollow.ts.
   */
  filerFollow: Record<string, FollowMode>;
  /**
   * Bumped whenever saved Sender tags change outside the Sender panel (a data
   * import, a deleted profile or group moving their scoped commands), so the
   * panel reloads its library.
   */
  senderLibraryVersion: number;

  /** A command a profile types once its shell is ready, keyed by profile id. */
  startupCommands: Record<string, string>;
  /** Stores that command, or removes it when the text is empty. */
  setStartupCommand: (profileId: string, command: string) => void;

  /** Fetches saved profiles and their groups together. */
  loadProfiles: () => Promise<boolean>;
  upsertProfile: (profile: SessionProfile) => Promise<SessionProfile>;
  /**
   * Saves an open tab's current connection settings and links the tab to the
   * saved profile, without dialling another connection.
   */
  saveTabProfile: (id: string, profile: SessionProfile) => Promise<SessionProfile>;
  /** Saves a copy of a profile right after it; resolves to the copy. */
  duplicateProfile: (id: string) => Promise<SessionProfile>;
  /** Deletes a saved profile with everything that belongs to it. */
  removeProfile: (id: string) => Promise<void>;
  /** Moves a saved profile into a group (null = its kind's root). */
  moveProfileToGroup: (id: string, groupId: string | null) => Promise<void>;

  upsertGroup: (group: SessionGroup) => Promise<SessionGroup>;
  /**
   * Deletes a group with everything in it (subgroups, their sessions and
   * scoped Sender commands); profiles are reloaded to drop the removed ones.
   */
  removeGroup: (id: string) => Promise<void>;

  /** Opens a tab in the active pane and focuses it. */
  addTab: (
    info: SessionInfo,
    profile: SessionProfile,
    state?: SessionState,
    tmuxName?: string,
  ) => void;
  updateTabInfo: (id: string, info: SessionInfo) => void;
  /**
   * Replaces a tab's own copy of the profile, for work that changes the
   * login it dials with (e.g. the public-key setup); without this a
   * reconnect would keep using the profile the tab was opened with.
   */
  updateTabProfile: (id: string, profile: SessionProfile) => void;
  closeTab: (id: string) => Promise<void>;
  /**
   * Closes a tab, asking first while its session is still connecting or
   * connected. Tabs that already ended (closed / error) have nothing left to
   * lose and close immediately.
   */
  requestCloseTab: (id: string) => void;
  /** `requestCloseTab` for several tabs, behind a single confirmation. */
  requestCloseTabs: (ids: string[]) => void;
  setClosePrompt: (ids: string[] | null) => void;
  /** Shows a tab in its pane and focuses it, making that pane the active one. */
  setActive: (id: string, focusTarget?: AppStore["tabFocusTarget"]) => void;
  /** Saved commands, newest last; persisted in the browser. */
  snippets: Snippet[];
  /** Adds a command, or replaces the one stored under the same name. */
  saveSnippet: (name: string, command: string) => void;
  deleteSnippet: (id: string) => void;
  /**
   * Edits one saved command in place, name included. Returns false when the
   * name belongs to another entry: two rows named alike would be a puzzle.
   */
  replaceSnippet: (id: string, name: string, command: string) => boolean;
  /**
   * Merges an imported list by name and persists once. Returns how many
   * entries landed; entries beyond the list cap are left out.
   */
  importSnippets: (entries: { name: string; command: string }[]) => number;
  /** A background session asked for attention; the tab shows a bell. */
  noteTabBell: (id: string) => void;
  /** The program set the window title (OSC 0/2); shown beside the session. */
  noteTabTitle: (id: string, title: string) => void;
  /** Focuses a pane: the tab it shows becomes the active tab. */
  setActivePane: (paneId: string) => void;
  /** Steps through the active pane's tabs. */
  activateAdjacentTab: (direction: -1 | 1) => void;
  /** Steps through the panes in reading order. */
  activateAdjacentPane: (direction: -1 | 1) => void;
  /**
   * Moves a tab to `index` counted over the other tabs of its pane, i.e. its
   * final position in the strip. Out-of-range indexes clamp to the ends.
   */
  moveTab: (id: string, index: number) => void;
  /**
   * Moves a tab into another pane, at `index` in that strip, and focuses it
   * there. The pane it leaves folds away when that was its last tab.
   */
  moveTabToPane: (id: string, paneId: string, index: number) => void;
  /**
   * Opens a new pane beside `paneId`, on the given side, and makes it the
   * active one; with `tabId` that tab moves into it, otherwise the pane is
   * empty until the caller opens a session in it. Returns the pane the
   * caller should now use: the new one, or `paneId` itself when the split
   * would only have moved a lone tab out of its own pane and folded that
   * pane away again.
   */
  splitPane: (paneId: string, side: Side, tabId?: string) => string;
  /** Drags a boundary between panes; the arguments are `resizeSplit`'s. */
  resizeLayout: (path: number[], index: number, delta: number, minSize: number) => void;
  /** Double-click on a boundary: its two sides share their space evenly again. */
  resetSplitSizes: (path: number[], index: number) => void;
  /** Pin or unpin a tab; pinning also parks it at the front of its strip. */
  toggleTabPinned: (id: string) => void;
  /** Rename a tab; an empty name goes back to the session's name. */
  renameTab: (id: string, title: string) => void;
  /** Publishes a tab drag so every strip and pane can draw its part of it. */
  setTabDrag: (draggingTabId: string | null, dropTarget?: DropTarget | null) => void;

  applyState: (id: string, state: SessionState, message?: string) => void;
  /** Records a command, or an agentic CLI's turn, starting in a terminal. */
  markCommandStarted: (id: string, kind?: ActivityKind) => void;
  /** Leaves an unread completion on a background tab until it is selected. */
  markCommandCompleted: (id: string, kind?: ActivityKind, exit?: number | null) => void;
  /** Clears activity when a submitted write failed before reaching the shell. */
  clearCommandActivity: (id: string) => void;
  /**
   * The terminal grid each session last reported, keyed by session id. It is
   * deliberately not a field of `Tab`: a pane drag reports a new grid every
   * frame, so keeping it there handed every subscriber of `tabs` — the strip,
   * the menu bar, both panels — a new tab object to re-render each frame.
   */
  tabSizes: Record<string, TerminalSize>;
  setSize: (id: string, cols: number, rows: number) => void;

  /**
   * Synchronized input: while on, every keystroke typed in the focused shell
   * is also written to every other connected shell. Runtime only — see
   * `createBroadcastActions` for why it is never restored.
   */
  broadcastInput: boolean;
  fixedBroadcast: import("./broadcast").FixedBroadcast | null;
  /**
   * Enables or disables synchronized input. Enabling is refused (and reported
   * in the status bar) when no other connected shell would receive bytes.
   */
  setBroadcastInput: (on: boolean) => void;
  /**
   * Sessions the reader unchecked in the broadcast targets list. Ids stay in
   * the list across on/off so a shell excluded once is not silently included
   * the next time the mode is switched on.
   */
  broadcastExcluded: string[];
  /** Session groups whose members receive no synchronized input. */
  broadcastExcludedGroups: string[];
  setBroadcastPeer: (id: string, included: boolean) => void;
  setBroadcastGroup: (groupId: string, included: boolean) => void;
  /** Temporary workspace view. Dock preferences stay intact. */
  panelsCollapsed: boolean;
  toggleWorkspaceFocus: () => void;
  togglePanel: (panel: PanelName) => void;
  /**
   * Docks `panel` in `dock` in front of `before` (last when null) and shows
   * it: picking a place for a hidden panel means the user wants to see it.
   */
  movePanel: (panel: PanelName, dock: PanelDock, before?: PanelName | null) => void;
  resetPanelLayout: () => void;
  setGutterMode: (mode: GutterMode) => void;
  /** One column order shared by the Filer and both dual-pane browsers. */
  setFilerSort: (sort: FileSort) => void;
  addFilerBookmark: (connection: string, path: string) => void;
  renameFilerBookmark: (connection: string, path: string, name: string) => void;
  removeFilerBookmark: (connection: string, path: string) => void;
  setTheme: (theme: ThemeMode) => void;
  setLanguage: (language: Language) => void;
  setPanelFontSize: (size: number) => void;
  setBufferFontSize: (size: number) => void;
  setPanelFontFamily: (family: string) => void;
  setBufferFontFamily: (family: string) => void;
  /**
   * Terminal line spacing (xterm's lineHeight multiplier). Reading long logs
   * comfortably is the point; 1 is the font's own spacing.
   */
  lineHeight: number;
  setLineHeight: (height: number) => void;
  setSymbolFontFamilies: (families: string[]) => void;
  setSystemMonoFamily: (family: string) => void;
  setTerminalScrollback: (rows: number) => void;
  setCursorStyle: (style: CursorStyle) => void;
  setCursorBlink: (blink: boolean) => void;
  setGpuRenderer: (enabled: boolean) => void;
  setDefaultShell: (command: string) => void;
  setSshAutoReuse: (enabled: boolean) => void;
  setSuggestionsEnabled: (enabled: boolean) => void;
  setAgentControlsVisible: (visible: boolean) => void;
  setPasteWarning: (enabled: boolean) => void;
  setPastePrompt: (prompt: PastePrompt | null) => void;
  setCopyOnSelect: (enabled: boolean) => void;
  setProgramClipboard: (mode: ProgramClipboardMode) => void;
  setClipboardPrompt: (prompt: ClipboardPrompt | null) => void;
  setRightClickAction: (action: RightClickAction) => void;
  setCloseAction: (action: CloseAction) => void;
  setShortcuts: (bindings: ShortcutBindings) => void;
  resetSettings: () => void;
  /** The preferences a data export carries; see `applySettings`. */
  exportSettings: () => AppSettings;
  /**
   * Applies settings from a data import. Unknown or malformed fields are
   * ignored; fields the file does not mention keep their current value.
   */
  applySettings: (settings: unknown) => void;
  bumpSenderLibrary: () => void;
  setStatus: (status: string) => void;
  setError: (error: string | null, sessionId?: string, requestId?: string) => void;
  setHostKeyPrompt: (prompt: HostKeyPrompt | null) => void;
  setSshConfigImport: (preview: SshConfigPreview | null) => void;
  addAuthPrompt: (prompt: AuthPrompt) => void;
  /** Drops a challenge the dialog has just answered. */
  clearAuthPrompt: (id: string) => void;
  /** Points the Filer at `path` for `sessionId`, showing the panel if hidden. */
  revealInFiler: (sessionId: string, path: string) => void;
  /**
   * Turns directory following on for a session — from off or paused — and
   * navigates the Filer to the shell's current directory when there is one to
   * follow. Says why in the status line otherwise.
   */
  startFilerFollow: (sessionId: string) => void;
  /** Stops following a session and drops a report still waiting to be shown. */
  stopFilerFollow: (sessionId: string) => void;
  /** Pauses a followed session because the user browsed the Filer by hand. */
  pauseFilerFollow: (sessionId: string) => void;
  /**
   * Feeds one shell directory report in. Does nothing unless that session is
   * followed and the Filer is on screen showing it; a burst of reports is
   * debounced, so consecutive `cd`s land on the last directory only.
   */
  terminalCwdReported: (sessionId: string, path: string, host?: string) => void;
  /**
   * The directory a followed Filer should show for a session right now, read
   * from the terminal's own latest report: null when following is off, the
   * panel is not showing that session, or the shell has never reported one.
   * Used when the panel starts showing the session again, because reports
   * that arrived while it was away were deliberately not acted on.
   */
  resolveFilerFollow: (sessionId: string) => Promise<string | null>;
}
