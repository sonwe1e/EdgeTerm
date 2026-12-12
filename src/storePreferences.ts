import { readJsonSetting, readSetting, saveSetting } from "./settingsStorage";
import { detectLanguage, parseLanguage, setCurrentLanguage, type Language } from "./i18n";
import { parseProgramClipboardMode, type ProgramClipboardMode } from "./osc52";
import { defaultPanelDocks, parsePanelDocks, samePanelDocks, type PanelDocks } from "./panelDock";
import { HAS_TRAY, IS_MAC } from "./platform";
import {
  DEFAULT_SHORTCUTS,
  defaultShortcuts,
  parseShortcuts,
  setActiveShortcuts,
  shortcutOverrides,
  type ShortcutBindings,
} from "./shortcuts";
import { PanelName, type CloseAction } from "./storeTypes";
import type { CursorStyle, GutterMode, RightClickAction } from "./terminal";
import type { ThemeMode } from "./types";
import { THEME_MODES } from "./types";

/**
 * The panel chrome is set in this size, and the steps below it derive from
 * it with a floor (see --fs-* in foundation.styles.css). 10px is the
 * smallest base that still leaves a readable 8px step; the old 9px setting
 * rendered derived text at 7px, below any usable minimum.
 */
export const PANEL_FONT_SIZE = { min: 10, max: 18, default: 12 } as const;

export const BUFFER_FONT_SIZE = { min: 8, max: 32, default: 14 } as const;

export const TERMINAL_SCROLLBACK = {
  min: 0,
  max: 1_000_000,
  default: 10_000,
} as const;

/**
 * Rough memory a session holds for `lines` of history: xterm keeps three
 * 32-bit words per cell (CELL_SIZE in its BufferLine.ts) for every column of
 * every line. Per-line objects for wide or styled text come on top, so this
 * is a floor, shown to help choosing a number, not a measured figure.
 */
export const scrollbackMegabytes = (lines: number, cols = 200): number =>
  (Math.max(0, lines) * cols * 12) / (1024 * 1024);

// A fresh install shows only the session list; the Filer and Sender stay
// hidden until the user opens them from the View menu.
export const DEFAULT_PANELS: Record<PanelName, boolean> = {
  filer: false,
  sessions: true,
  sender: false,
};

// Line spacing sits with the other display preferences so the store has one
// import source for everything it loads at start-up.
export {
  DEFAULT_LINE_HEIGHT,
  LINE_HEIGHT_KEY,
  LINE_HEIGHT_RANGE,
  LINE_HEIGHTS,
  lineHeightPercent,
  loadLineHeight,
  normalizeLineHeight,
  saveLineHeight,
} from "./lineHeight";

export const PANEL_FONT_SIZE_KEY = "edgeterm.panelFontSize";

export const BUFFER_FONT_SIZE_KEY = "edgeterm.bufferFontSize";

export const PANEL_FONT_FAMILY_KEY = "edgeterm.panelFontFamily";

export const BUFFER_FONT_FAMILY_KEY = "edgeterm.bufferFontFamily";

export const TERMINAL_SCROLLBACK_KEY = "edgeterm.terminalScrollback";

export const GUTTER_MODE_KEY = "edgeterm.gutterMode";

export const PANELS_KEY = "edgeterm.panels";

export const PANEL_DOCKS_KEY = "edgeterm.panelDocks";

export const THEME_KEY = "edgeterm.theme";

export const SUGGESTIONS_KEY = "edgeterm.suggestions";
export const AGENT_CONTROLS_KEY = "edgeterm.agentControlsVisible";

export const RIGHT_CLICK_KEY = "edgeterm.rightClick";

export const CLOSE_ACTION_KEY = "edgeterm.closeAction";
/** What closing did before the tray checkbox was ticked. */
export const CLOSE_ACTION_BEFORE_TRAY_KEY = "edgeterm.closeActionBeforeTray";

export const SHORTCUTS_KEY = "edgeterm.shortcuts";

export const CURSOR_STYLE_KEY = "edgeterm.cursorStyle";

export const CURSOR_BLINK_KEY = "edgeterm.cursorBlink";

import { TERMINAL_COLD_HISTORY_KEY } from "./persistKeys";

/**
 * Seamless cold history (roadmap A2, D14): trimmed lines spill into the
 * Rust-side compressed store behind this opt-in switch, and scrolling to the
 * buffer top re-inserts them. Default off until the A2 acceptance gates pass.
 *
 * The key itself lives in `persistKeys.ts`, where settings reset and export
 * read it. A second literal here could drift to a different storage entry, and
 * the switch would then silently stop persisting with nothing to show for it.
 */
export { TERMINAL_COLD_HISTORY_KEY };

/** Non-reactive read for terminal controllers (the dialog writes the key). */
export function terminalColdHistoryEnabled(): boolean {
  return readSetting(TERMINAL_COLD_HISTORY_KEY) === "1";
}

export function setTerminalColdHistory(enabled: boolean): void {
  saveSetting(TERMINAL_COLD_HISTORY_KEY, enabled ? "1" : "0");
}

export const GPU_RENDERER_KEY = "edgeterm.gpuRenderer";

// A shell command is machine-local. Never load it from imported settings.
export const DEFAULT_SHELL_KEY = "edgeterm.defaultShell";
export const loadDefaultShell = () => readSetting(DEFAULT_SHELL_KEY) ?? "";
export const SSH_AUTO_REUSE_KEY = "edgeterm.sshAutoReuse";

export const PASTE_WARNING_KEY = "edgeterm.pasteWarning";

export const COPY_ON_SELECT_KEY = "edgeterm.copyOnSelect";

export const PROGRAM_CLIPBOARD_KEY = "edgeterm.programClipboard";

export const LANGUAGE_KEY = "edgeterm.language";

// On by default: a paste that would run several commands is confirmed first
// (see `TerminalController.paste`). Only an explicit "off" turns it off, so a
// storage failure keeps the guard rather than dropping it.
export const loadPasteWarning = (): boolean => readSetting(PASTE_WARNING_KEY) !== "off";

// On by default on Windows / Linux, where the people who asked for it come
// from PuTTY, MobaXterm and Xshell and pair it with a right click that
// pastes (issue #66). Off on macOS: no Mac terminal but iTerm2 does it, and
// a clipboard replaced by merely selecting something surprises everyone
// who is not used to it.
export const defaultCopyOnSelect = (): boolean => !IS_MAC;

export const loadCopyOnSelect = (): boolean => {
  const stored = readSetting(COPY_ON_SELECT_KEY);
  return stored === "on" || stored === "off" ? stored === "on" : defaultCopyOnSelect();
};

// Ask by default (WindTerm): anything on the far end of a session can send
// OSC 52, and the clipboard is what the user pastes into the next shell.
export const loadProgramClipboard = (): ProgramClipboardMode =>
  parseProgramClipboardMode(readSetting(PROGRAM_CLIPBOARD_KEY)) ?? "ask";

// The interface language: whatever the user chose, else the machine's (see
// detectLanguage). Kept in step with i18n.ts's module state so imperative
// status strings translate with it too.
export const loadLanguage = (): Language =>
  parseLanguage(readSetting(LANGUAGE_KEY)) ?? detectLanguage();

const loadOptIn = (key: string): boolean => readSetting(key) === "on";

export const loadSuggestionsEnabled = () => loadOptIn(SUGGESTIONS_KEY);
export const loadAgentControlsVisible = () => loadOptIn(AGENT_CONTROLS_KEY);

// The parse* helpers validate a stored or imported value and return null for
// anything unknown, so both localStorage and a data file get the same checks.
export const parseTheme = (value: unknown): ThemeMode | null =>
  typeof value === "string" && THEME_MODES.includes(value as ThemeMode)
    ? (value as ThemeMode)
    : null;

export const parseGutterMode = (value: unknown): GutterMode | null =>
  value === "both" || value === "line" || value === "time" || value === "off" ? value : null;

export const parseRightClickAction = (value: unknown): RightClickAction | null =>
  value === "menu" || value === "copyPaste" ? value : null;

export const parseCloseAction = (value: unknown): CloseAction | null =>
  value === "ask" || value === "tray" || value === "exit" ? value : null;

/**
 * What closing the window does by default: ask every time. Hiding into the
 * tray is a deliberate opt-in (Windows / macOS; there is no tray icon on
 * Linux, so a stored "tray" degrades to "ask" there — see `HAS_TRAY`).
 */
export const loadCloseAction = (): CloseAction =>
  HAS_TRAY ? (parseCloseAction(readSetting(CLOSE_ACTION_KEY)) ?? "ask") : "ask";

/**
 * The two-state tray checkbox mirrors a three-valued setting, so un-ticking it
 * has to restore what the reader had picked rather than overwrite it with
 * "ask" — a reader who suppressed the close prompt would get it back.
 */
export const loadCloseActionBeforeTray = (): CloseAction =>
  readSetting(CLOSE_ACTION_BEFORE_TRAY_KEY) === "exit" ? "exit" : "ask";

/**
 * Where a right click goes by default: the console convention on Windows and
 * Linux — copy the selection, or paste when there is none — which is what
 * conhost, PuTTY, Xshell and SecureCRT all do, and the users of those arrive
 * expecting it (issue #63 reported it missing while it was only unset).
 * Edit → Right Click switches to the context menu.
 *
 * macOS terminals have no such convention, so the value is pinned to the menu
 * there: a stored or imported `copyPaste` never applies and the menu doesn't
 * offer it.
 */
export const defaultRightClickAction = (): RightClickAction => (IS_MAC ? "menu" : "copyPaste");

export const loadRightClickAction = (): RightClickAction =>
  IS_MAC
    ? "menu"
    : (parseRightClickAction(readSetting(RIGHT_CLICK_KEY)) ?? defaultRightClickAction());

/** Fills fields missing from `value` with `base`; null if it is no object. */
export const parsePanels = (
  value: unknown,
  base: Record<PanelName, boolean>,
): Record<PanelName, boolean> | null => {
  if (!value || typeof value !== "object") return null;
  const parsed = value as Partial<Record<PanelName, unknown>>;
  return {
    filer: typeof parsed.filer === "boolean" ? parsed.filer : base.filer,
    sessions: typeof parsed.sessions === "boolean" ? parsed.sessions : base.sessions,
    sender: typeof parsed.sender === "boolean" ? parsed.sender : base.sender,
  };
};

export const loadTheme = (): ThemeMode => parseTheme(readSetting(THEME_KEY)) ?? "dark";

export const loadPanels = (): Record<PanelName, boolean> =>
  parsePanels(readJsonSetting(PANELS_KEY), DEFAULT_PANELS) ?? { ...DEFAULT_PANELS };

export const savePanels = (panels: Record<PanelName, boolean>) => {
  saveSetting(PANELS_KEY, panels);
};

export const loadPanelDocks = (): PanelDocks =>
  parsePanelDocks(readJsonSetting(PANEL_DOCKS_KEY)) ?? defaultPanelDocks();

// Only a layout that differs from the default is stored, like the shortcut
// overrides, so a later change of the default reaches untouched installs.
export const savePanelDocks = (docks: PanelDocks) => {
  saveSetting(PANEL_DOCKS_KEY, samePanelDocks(docks, defaultPanelDocks()) ? undefined : docks);
};

export const loadGutterMode = (): GutterMode =>
  parseGutterMode(readSetting(GUTTER_MODE_KEY)) ?? "both";

const normalizeInteger = (value: number, range: { min: number; max: number; default: number }) => {
  if (!Number.isFinite(value)) return range.default;
  return Math.min(range.max, Math.max(range.min, Math.round(value)));
};

export const normalizeFontSize = normalizeInteger;

const loadInteger = (key: string, range: { min: number; max: number; default: number }) =>
  normalizeInteger(Number(readSetting(key) ?? range.default), range);

export const loadFontSize = loadInteger;

export const saveFontSize = (key: string, value: number) => {
  saveSetting(key, String(value));
};

/**
 * A font family is stored as the bare family name, empty meaning "whatever
 * the platform default stack picks". Only the name is kept: the fallbacks
 * come from `fonts.ts`, which is the single place that knows them.
 */
export const normalizeFontFamily = (value: unknown): string =>
  typeof value === "string" ? value.trim().slice(0, 100) : "";

export const loadFontFamily = (key: string): string => normalizeFontFamily(readSetting(key));

export const saveFontFamily = (key: string, value: string) => {
  saveSetting(key, value || undefined);
};

export const normalizeScrollback = (value: number) => normalizeInteger(value, TERMINAL_SCROLLBACK);

export const loadScrollback = () => loadInteger(TERMINAL_SCROLLBACK_KEY, TERMINAL_SCROLLBACK);

export const saveScrollback = (value: number) => {
  saveSetting(TERMINAL_SCROLLBACK_KEY, String(value));
};

export const parseCursorStyle = (value: unknown): CursorStyle | null =>
  value === "block" || value === "underline" || value === "bar" ? value : null;

export const loadCursorStyle = (): CursorStyle =>
  parseCursorStyle(readSetting(CURSOR_STYLE_KEY)) ?? "block";

// Stored as "on" / "off" like the other switches; absent means blinking, the
// default every session had before the setting existed.
export const loadCursorBlink = (): boolean => readSetting(CURSOR_BLINK_KEY) !== "off";

// Same shape: absent means the WebGL renderer, an explicit "off" the DOM one.
export const loadGpuRenderer = (): boolean => readSetting(GPU_RENDERER_KEY) !== "off";

export const loadSshAutoReuse = (): boolean => readSetting(SSH_AUTO_REUSE_KEY) !== "off";

export { saveSetting };

/**
 * Keyboard bindings are stored as the difference from this platform's
 * defaults, so a command the user never touched follows a later release's
 * default instead of being pinned to the one it shipped with.
 */
export const loadShortcuts = (): ShortcutBindings =>
  parseShortcuts(readJsonSetting(SHORTCUTS_KEY), DEFAULT_SHORTCUTS) ?? defaultShortcuts();

export const saveShortcuts = (bindings: ShortcutBindings) => {
  const overrides = shortcutOverrides(bindings);
  saveSetting(SHORTCUTS_KEY, Object.keys(overrides).length ? overrides : undefined);
};

// The key matchers are not React and cannot subscribe, so the table in force
// is pushed into `shortcuts.ts` here and again from `setShortcuts`.
export const initialShortcuts = loadShortcuts();

setActiveShortcuts(initialShortcuts);

// Same push for localisation: imperative status strings (actions.ts, the
// store's own "Ready") translate with the language the interface opens in.
export const initialLanguage = loadLanguage();

setCurrentLanguage(initialLanguage);
