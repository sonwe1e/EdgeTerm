import { openUrl } from "@tauri-apps/plugin-opener";
import { type IMarker, type ITheme } from "@xterm/xterm";
import * as api from "./api";
import type { CommandSuggestion } from "./history";
import { IS_MAC } from "./platform";
import { createRemotePreview, type RemotePreview } from "./remotePreview";
import type { FindColors } from "./terminalFind";
import { type SessionKind, type ThemeMode } from "./types";

export type GutterMode = "off" | "line" | "time" | "both";

/**
 * What a right click in the terminal does, when no program has taken over
 * the mouse. `menu` opens the app's context menu (the word under the
 * pointer is selected first, as in VS Code); `copyPaste` is the Windows
 * console convention — copy the selection if there is one, otherwise paste,
 * or with Copy on Select, which has copied it already, always paste (PuTTY).
 * macOS is always `menu`; the setting is Windows / Linux only.
 */
export type RightClickAction = "menu" | "copyPaste";

/** The cursor's shape; `cursorBlink` in the store says whether it blinks. */
export type CursorStyle = "block" | "underline" | "bar";

/** The xterm-owned inputs to a gutter paint; see `gutterPainted`. */
export type GutterView = {
  viewportY: number;
  cursorIndex: number;
  contentEnd: number;
  rows: number;
  alternate: boolean;
};

export type PaintRecord = { signature: number; cursor: boolean };

/**
 * How many terminals hold a WebGL renderer at once, most recently shown
 * first. WebKit allows 16 live WebGL contexts per page and, on the 17th,
 * takes the oldest one away; with one context per tab, opening enough tabs
 * stranded the earliest ones on the DOM renderer for good, where a
 * selection drag crawls (issue #14). A hidden tab has no use for the fast
 * renderer and every context pins a window-sized GPU surface, so the least
 * recently shown terminals give theirs up and load it again when shown.
 * Six covers the tabs someone actually cycles through, keeps GPU memory to
 * a few hundred megabytes and stays well clear of the limit.
 */
export const WEBGL_MAX_TERMINALS = 6;

/** Let rapid visits to an evicted tab use its DOM renderer before reclaiming a GPU slot. */
export const WEBGL_REACTIVATION_DELAY_MS = 250;

/**
 * A lost context (WKWebView reclaims them under memory pressure or after a
 * long stay in the background) is recreated after a pause, a few times per
 * window at most; a GPU that keeps dropping it leaves the terminal on the
 * DOM renderer. Losses further apart than the window are separate incidents
 * with a fresh budget.
 */
export const WEBGL_RECOVERY_DELAY_MS = 2000;

export const WEBGL_RECOVERY_LIMIT = 3;

export const WEBGL_RECOVERY_WINDOW_MS = 60_000;

/** Terminals holding a WebGL renderer, most recently shown first. */

/**
 * A quiet interval after input marks an agentic CLI session for review.
 * This heuristic does not establish that the tool finished its work.
 */
export const AI_QUIET_MS = 2000;

/**
 * How many trimmed line times may sit in front of the live ones before the
 * array is copied down (see `lineTimesStart`). The copy moves the live
 * entries once every `LINE_TIME_SLACK` dropped lines, which on a full
 * 20 000-line scrollback works out at about five moves per line of output —
 * against 20 000 for splicing the front off on every one of them.
 */
export const LINE_TIME_SLACK = 4096;

/**
 * How long output must pause before the backlog pass colors the rows a
 * flood scrolled past (see `scheduleBacklog`), and how long one slice of
 * that pass may run before yielding to input and rendering.
 */
export const BACKLOG_QUIET_MS = 200;

export const BACKLOG_SLICE_MS = 8;

/**
 * Column changes can reflow scrollback. For normal buffers of at least
 * 200 lines, wait until the last width change has settled for this long.
 * Rows always update immediately, including during a diagonal drag;
 * Buffer._reflow returns when the column count is unchanged.
 */
export const FIT_SETTLE_MS = 100;

export const FIT_BUFFER_THRESHOLD = 200;

/**
 * Data xterm sends back on the terminal's own behalf rather than the user's:
 * answers to what a program asked it (device attributes, cursor position,
 * colors, mode state), focus notifications, and mouse tracking. They travel
 * the same path as keystrokes and must reach the program, but they say
 * nothing about what the user is doing — a TUI queries the terminal the
 * moment it starts and is told about every focus change, so counting them as
 * input opened an agentic CLI's turn for a tool nobody had typed into.
 */
export const TERMINAL_REPORT =
  /^(?:\x1b\[[?>]?[0-9;]*(?:[cnRtIO]|\$y)|\x1b\[<[0-9;]*[Mm]|\x1b\[M[\s\S]{3}|\x1b\][0-9]+;[\s\S]*?(?:\x07|\x1b\\)|\x1bP[\s\S]*?\x1b\\)$/;

/** A working directory the shell announced with an OSC sequence. */
export interface ReportedCwd {
  /** Host part of an OSC 7 URL; "" when the sequence carried none. */
  host: string;
  path: string;
}

/** OSC 7 payload `file://host/path` (Terminal.app, WezTerm, fish, …). */
export function parseOsc7(data: string): ReportedCwd | null {
  const match = /^file:\/\/([^/]*)(\/.*)$/s.exec(data);
  if (!match) return null;
  let path = match[2];
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not percent-encoded (many prompt snippets write $PWD raw): as is.
  }
  return { host: match[1], path };
}

/** OSC 1337 payload `CurrentDir=path` (iTerm2 shell integration). */
export function parseOsc1337(data: string): ReportedCwd | null {
  const match = /^CurrentDir=(.+)$/s.exec(data);
  return match ? { host: "", path: match[1] } : null;
}

/** OSC 9 payload `9;path` (ConEmu / Windows Terminal), quotes optional. */
export function parseOsc9(data: string): ReportedCwd | null {
  if (!data.startsWith("9;")) return null;
  let path = data.slice(2);
  if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) {
    path = path.slice(1, -1);
  }
  return path ? { host: "", path } : null;
}

/** What a terminal's owner knows about the session behind a clicked link. */
interface TerminalLinkSession {
  id: string;
  kind: SessionKind;
  /** False while connecting, after a disconnect, and after an error. */
  connected: boolean;
}

/** Where a Ctrl+clicked link can go; supplied by the terminal's owner. */
interface TerminalLinkContext {
  session: TerminalLinkSession | null;
  /** The status line; a tunnel's progress and failures are reported there. */
  onStatus?: (message: string, error?: boolean) => void;
}

/**
 * One preview instance for the whole window: its map of tunnels being set up
 * is what makes two clicks on the same address share one forward. The
 * dependencies are the IPC wrappers, so nothing here reads the store.
 */
let previews: RemotePreview | null = null;

/**
 * Built on first use, not at import: every terminal that loads this module
 * would otherwise depend on the tunnel commands at load time, which ties
 * unrelated callers (and their stubbed IPC) to a feature they never use.
 */
const remotePreview = (): RemotePreview =>
  (previews ??= createRemotePreview({
    startForward: api.startPortForward,
    listForwards: api.listPortForwards,
    stopForward: api.stopPortForward,
    removeForward: api.removePortForward,
    openUrl,
  }));

/**
 * Opens a link printed in the terminal. An unmodified click does nothing:
 * opening output by accident is too easy, and native terminals ask for the
 * same modifier. Ctrl+click (⌘+click on macOS) opens public addresses as
 * written; an address on the SSH server's own loopback — `localhost`,
 * `127.0.0.1`, `0.0.0.0`, `::1` or `::` — is opened through a temporary local
 * tunnel to that server, so it reaches the service that printed it rather
 * than one running on this machine.
 */
export function openTerminalWebLink(
  event: MouseEvent,
  uri: string,
  context?: TerminalLinkContext,
): void {
  if (!event.metaKey && !event.ctrlKey) return;

  event.preventDefault();
  const session = context?.session ?? null;
  // A disconnected session has no transport to tunnel over. Passing no
  // reachable session opens the link exactly as written — the behavior before
  // tunnels existed — instead of failing the click.
  const reachable = session?.connected ? session : null;
  void remotePreview().openSessionUrl(
    reachable?.id ?? "",
    reachable?.kind ?? null,
    uri,
    context?.onStatus,
  );
}

/**
 * What the terminal underlines as an SSH target: the `ssh://` links tools and
 * tickets print. **No `g` flag here**: the addon appends one itself, and a
 * regex that already has it becomes `gig`, which throws inside the provider and
 * takes every link on the terminal down with it. The addon also drops matches
 * `new URL` rejects, so the shape here may stay generous.
 */
export const SSH_URI_REGEX = /ssh:\/\/[^\s"<>]+/i;

/**
 * The same addon handler for SSH links: a click starts a session with the
 * address instead of asking a browser to open it. Like the web-link handler
 * above, an unmodified click does nothing: selecting text or clicking into the
 * terminal on a line that happens to print an address must not dial a server.
 */
export function terminalSshLinkHandler(
  callbacks: Callbacks,
): (event: MouseEvent, uri: string) => void {
  return (event, uri) => {
    if (!event.metaKey && !event.ctrlKey) return;

    event.preventDefault();
    callbacks.onSshLink?.(uri);
  };
}

/**
 * The WebLinksAddon handler for one terminal: binds the session the owner
 * resolves at click time, plus the status line, to `openTerminalWebLink`.
 */
export function terminalWebLinkHandler(
  callbacks: Callbacks,
): (event: MouseEvent, uri: string) => void {
  return (event, uri) =>
    openTerminalWebLink(event, uri, {
      session: callbacks.linkSession?.() ?? null,
      onStatus: callbacks.onStatus,
    });
}

/** Plain Ctrl+letter: a control character to the shell (^C, ^W, ^D …). */
export const isControlLetter = (event: KeyboardEvent): boolean =>
  event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && /^[a-z]$/i.test(event.key);

/**
 * What Alt+arrow sends, by `event.key` in lower case: what xterm 5 sent for
 * the same keys (see the handler in the constructor).
 */
export const ALT_ARROW_SEQUENCES: Record<string, string | undefined> = IS_MAC
  ? { arrowleft: "\x1bb", arrowright: "\x1bf" }
  : {
      arrowleft: "\x1b[1;5D",
      arrowright: "\x1b[1;5C",
      arrowup: "\x1b[1;5A",
      arrowdown: "\x1b[1;5B",
    };

/**
 * VS Code's terminal palettes, one per theme, on the matching editor
 * backgrounds (kept in sync with --bg-terminal in styles.css). xterm.js
 * supplies the remaining 240 entries of the xterm-256color cube and grayscale
 * ramp automatically, and the enforced minimum contrast ratio keeps
 * low-contrast entries legible, as VS Code does.
 */
export const XTERM_THEMES: Record<ThemeMode, ITheme> = {
  dark: {
    background: "#1f1f1f",
    foreground: "#cccccc",
    cursor: "#aeafad",
    cursorAccent: "#1f1f1f",
    selectionBackground: "#264f78",
    selectionInactiveBackground: "#22374c",
    black: "#000000",
    red: "#cd3131",
    green: "#0dbc79",
    yellow: "#e5e510",
    blue: "#2472c8",
    magenta: "#bc3fbc",
    cyan: "#11a8cd",
    white: "#e5e5e5",
    brightBlack: "#666666",
    brightRed: "#f14c4c",
    brightGreen: "#23d18b",
    brightYellow: "#f5f543",
    brightBlue: "#3b8eea",
    brightMagenta: "#d670d6",
    brightCyan: "#29b8db",
    brightWhite: "#e5e5e5",
  },
  light: {
    background: "#ffffff",
    foreground: "#3b3b3b",
    cursor: "#005fb8",
    cursorAccent: "#ffffff",
    selectionBackground: "#add6ff",
    selectionInactiveBackground: "#e5ebf1",
    black: "#000000",
    red: "#cd3131",
    green: "#107c10",
    yellow: "#949800",
    blue: "#0451a5",
    magenta: "#bc05bc",
    cyan: "#0598bc",
    white: "#555555",
    brightBlack: "#666666",
    brightRed: "#cd3131",
    brightGreen: "#14ce14",
    brightYellow: "#b5ba00",
    brightBlue: "#0451a5",
    brightMagenta: "#bc05bc",
    brightCyan: "#0598bc",
    brightWhite: "#a5a5a5",
  },
  // serialX's own terminal palettes (its TerminalPalette::DARK / ::LIGHT).
  // Its plain red, green and yellow are the danger, success and warning inks,
  // so device colours and chrome agree; on white "bright" cannot
  // mean lighter or it would vanish, so the bright eight are the plain ones
  // lifted a little instead.
  "serialx-dark": {
    background: "#0b0d11",
    foreground: "#b2b8c4",
    cursor: "#8b87ff",
    cursorAccent: "#0b0d11",
    selectionBackground: "#34365e",
    selectionInactiveBackground: "#262a45",
    black: "#1b1f27",
    red: "#ef8a83",
    green: "#4fc38a",
    yellow: "#e0b070",
    blue: "#7aa2f7",
    magenta: "#c792ea",
    cyan: "#5fd1d8",
    white: "#b2b8c4",
    brightBlack: "#767d8c",
    brightRed: "#ff9f98",
    brightGreen: "#6ee0a2",
    brightYellow: "#f0c88a",
    brightBlue: "#99b8ff",
    brightMagenta: "#d8aaff",
    brightCyan: "#7fe6ec",
    brightWhite: "#edf0f5",
  },
  "serialx-light": {
    background: "#ffffff",
    foreground: "#3b3b42",
    cursor: "#5b57d8",
    cursorAccent: "#ffffff",
    selectionBackground: "#c4c2f2",
    selectionInactiveBackground: "#e2e1f8",
    black: "#17171b",
    red: "#cb4b40",
    green: "#2f8a5b",
    yellow: "#a8730f",
    blue: "#2f6fd6",
    magenta: "#8e44ad",
    cyan: "#1a8a96",
    white: "#3b3b42",
    brightBlack: "#86868f",
    brightRed: "#e0665b",
    brightGreen: "#3aa66f",
    brightYellow: "#c08a2a",
    brightBlue: "#4f89e8",
    brightMagenta: "#a85ec8",
    brightCyan: "#2aa3b1",
    brightWhite: "#5c5c66",
  },
};

/**
 * Find-in-buffer highlights, per theme. The Find in Selection range takes
 * the shade VS Code gives it (`editor.findRangeHighlightBackground`, laid
 * over each canvas), faint enough that the matches inside still stand out.
 */
const DARK_FIND_COLORS: FindColors = {
  match: "#623315",
  activeMatch: "#9e6a03",
  scope: "#2b2d30",
};

const LIGHT_FIND_COLORS: FindColors = {
  match: "#f5d3b0",
  activeMatch: "#a8ac94",
  scope: "#e9e9e9",
};

/** The find engine's highlight colors for the terminal's theme. */
export const FIND_COLORS: Record<ThemeMode, FindColors> = {
  dark: DARK_FIND_COLORS,
  light: LIGHT_FIND_COLORS,
  // The amber wash reads the same on serialX's two canvases; only the dark
  // one is deep enough to need its own range shade.
  "serialx-dark": { ...DARK_FIND_COLORS, scope: "#1b1e25" },
  "serialx-light": LIGHT_FIND_COLORS,
};

export interface Callbacks {
  onData: (data: string) => void;
  /** Legacy mouse reports contain byte coordinates, not UTF-8 text. */
  onBinary?: (data: Uint8Array) => void;
  /**
   * The shell announced a different working directory (OSC 7 / 1337 / 9;9).
   * Fires only on an actual change, so a prompt that repeats its report at
   * every keystroke does not sit in the Filer's path.
   */
  onReportedCwd?: (cwd: ReportedCwd) => void;
  /**
   * The session rang the bell (BEL, or a program's attention request). A
   * background tab badges itself so a build that finished while the reader was
   * elsewhere is not missed.
   */
  onBell?: () => void;
  /**
   * The program set the window title (OSC 0/2). It is what the shell says it
   * is doing — "vim notes.txt", a nested ssh prompt — so the status bar can
   * show it without renaming the tab the user may have named.
   */
  onTitleChange?: (title: string) => void;
  /**
   * A file path printed by a command was Ctrl+clicked. `cwd` is the directory
   * the line was printed in (null for an absolute path); opening the file,
   * falling back to the session's current directory and reporting failures
   * belong to the owner.
   */
  onFileLink?: (path: string, line: number | undefined, cwd: string | null) => void;
  /** An `ssh://` link clicked in the output: start a session for it. */
  onSshLink?: (uri: string) => void;
  onResize: (cols: number, rows: number) => void;
  /**
   * The controller is going away. The owner drops the work it queued for this
   * session — a resize still waiting for its trailing send, for instance —
   * before the terminal that would have delivered it is gone.
   */
  onDispose?: () => void;
  onStatus: (message: string, error?: boolean) => void;
  /**
   * The session behind this terminal, read at click time so a reconnect's new
   * state is seen. A link in a connected SSH session to the server's own
   * loopback opens through a temporary tunnel (see `openTerminalWebLink`);
   * without this, every link opens as written.
   */
  linkSession?: () => TerminalLinkSession | null;
  /**
   * Enter pressed while the session is dead and the terminal locked: the
   * one keystroke a dead session still answers, reconnecting it the way
   * WindTerm does.
   */
  onReconnect?: () => void;
  /** An executed command line, captured from the buffer after Enter. */
  onCommand: (command: string) => void;
  /**
   * Drives the background tab's running and unread-completion treatments.
   * `kind` says what the state is about: the submitted command, or one turn
   * of an agentic CLI that holds the terminal for a whole session.
   */
  /**
   * `exit` is the shell-reported status when the shell has OSC 133 integration
   * (D;<code>); null when the completion was inferred from the prompt text.
   */
  onCommandState: (
    state: "idle" | "running" | "complete",
    kind: "command" | "ai",
    exit?: number | null,
  ) => void;
  /** Actual interactive CLI recognition, independent of its activity heuristic. */
  onAiSession?: (tool: string | null) => void;
  /** Ranked history completions for the current input; [] when none. */
  suggest: (input: string) => CommandSuggestion[];
  /** Removes a command from the history behind `suggest`. */
  forgetSuggestion: (command: string) => void;
}

/**
 * Where the user's typing begins on the prompt line. Captured on the first
 * keystroke after a fresh prompt, before the shell has echoed anything, so the
 * cursor still sits at the prompt's end. The marker tracks the row across
 * scrolling; the column is fixed because prompts do not move.
 */
export interface InputAnchor {
  marker: IMarker;
  col: number;
}

export function formatTime(epochMs: number | undefined): string {
  if (!epochMs) return "[--:--:--.---]";
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const milliseconds = String(d.getMilliseconds()).padStart(3, "0");
  return `[${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${milliseconds}]`;
}
