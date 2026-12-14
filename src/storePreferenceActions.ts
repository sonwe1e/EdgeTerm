import type { StateCreator } from "zustand";
import { parseFilerBookmarks, saveFilerBookmarks } from "./filerBookmarks";
import { DEFAULT_FILE_SORT, parseFileSort, saveFileSort, SORT_STORAGE_KEY } from "./fileSort";
import { commandHistory } from "./history";
import {
  DEFAULT_LINE_HEIGHT,
  LINE_HEIGHT_KEY,
  normalizeLineHeight,
  saveLineHeight,
} from "./storePreferences";
import { detectLanguage, parseLanguage, setCurrentLanguage } from "./i18n";
import { parseProgramClipboardMode } from "./osc52";
import {
  defaultPanelDocks,
  parsePanelDocks,
  movePanel as placePanel,
  samePanelDocks,
} from "./panelDock";
import * as panelKeys from "./persistKeys";
import { loadRecentTargets } from "./quickConnectRecents";
import { loadRecentProfiles } from "./recentProfiles";
import { loadSnippets } from "./snippets";
import { loadStartupCommands } from "./startupCommands";
import { HAS_TRAY, IS_MAC } from "./platform";
import {
  defaultShortcuts,
  parseShortcuts,
  setActiveShortcuts,
  shortcutOverrides,
} from "./shortcuts";
import {
  AGENT_CONTROLS_KEY,
  BUFFER_FONT_FAMILY_KEY,
  BUFFER_FONT_SIZE,
  BUFFER_FONT_SIZE_KEY,
  CLOSE_ACTION_BEFORE_TRAY_KEY,
  CLOSE_ACTION_KEY,
  COPY_ON_SELECT_KEY,
  CURSOR_BLINK_KEY,
  CURSOR_STYLE_KEY,
  DEFAULT_PANELS,
  GPU_RENDERER_KEY,
  GUTTER_MODE_KEY,
  LANGUAGE_KEY,
  PANELS_KEY,
  PANEL_DOCKS_KEY,
  PANEL_FONT_FAMILY_KEY,
  PANEL_FONT_SIZE,
  PANEL_FONT_SIZE_KEY,
  PASTE_WARNING_KEY,
  PROGRAM_CLIPBOARD_KEY,
  RIGHT_CLICK_KEY,
  SHORTCUTS_KEY,
  DEFAULT_SHELL_KEY,
  SSH_AUTO_REUSE_KEY,
  SUGGESTIONS_KEY,
  TERMINAL_SCROLLBACK,
  TERMINAL_SCROLLBACK_KEY,
  THEME_KEY,
  defaultCopyOnSelect,
  defaultRightClickAction,
  normalizeFontFamily,
  normalizeFontSize,
  normalizeScrollback,
  parseCloseAction,
  parseCursorStyle,
  parseGutterMode,
  parsePanels,
  parseRightClickAction,
  parseTheme,
  saveFontFamily,
  saveFontSize,
  savePanelDocks,
  savePanels,
  saveScrollback,
  saveSetting,
  saveShortcuts,
} from "./storePreferences";
import { AppSettings, AppStore } from "./storeTypes";

/**
 * Settings an imported data file never applies. Both exist to stop a paste or a
 * remote program doing something the user did not ask for; a file that flips
 * them would do so behind a dialog that never mentions them. The user can still
 * change them in Settings, where they are looking at the consequences.
 */
export const IMPORT_PROTECTED_SETTINGS = ["pasteWarning", "programClipboard"] as const;

const panelPreferenceKeys: readonly string[] = Object.values(panelKeys);

export const createPreferenceActions: StateCreator<
  AppStore,
  [],
  [],
  Pick<
    AppStore,
    | "panelsCollapsed"
    | "toggleWorkspaceFocus"
    | "togglePanel"
    | "movePanel"
    | "resetPanelLayout"
    | "setGutterMode"
    | "setFilerSort"
    | "setTheme"
    | "setLanguage"
    | "setPanelFontSize"
    | "setBufferFontSize"
    | "setLineHeight"
    | "setPanelFontFamily"
    | "setBufferFontFamily"
    | "setSymbolFontFamilies"
    | "setSystemMonoFamily"
    | "setTerminalScrollback"
    | "setCursorStyle"
    | "setCursorBlink"
    | "setGpuRenderer"
    | "setDefaultShell"
    | "setSshAutoReuse"
    | "setPasteWarning"
    | "setCopyOnSelect"
    | "setPastePrompt"
    | "setProgramClipboard"
    | "setClipboardPrompt"
    | "setSuggestionsEnabled"
    | "setAgentControlsVisible"
    | "setRightClickAction"
    | "setCloseAction"
    | "setShortcuts"
    | "resetSettings"
    | "exportSettings"
    | "applySettings"
  >
> = (set, get) => ({
  panelsCollapsed: false,
  toggleWorkspaceFocus() {
    set({ panelsCollapsed: !get().panelsCollapsed });
  },
  togglePanel(panel) {
    const { panels, panelsCollapsed } = get();
    if (panelsCollapsed && panels[panel]) {
      set({ panelsCollapsed: false });
      return;
    }
    const nextPanels = { ...panels, [panel]: !panels[panel] };
    set({ panels: nextPanels, panelsCollapsed: false });
    savePanels(nextPanels);
  },

  movePanel(panel, dock, before = null) {
    const { panelDocks, panels } = get();
    const nextDocks = placePanel(panelDocks, panel, dock, before);
    if (!samePanelDocks(panelDocks, nextDocks)) {
      set({ panelDocks: nextDocks });
      savePanelDocks(nextDocks);
    }
    if (!panels[panel] || get().panelsCollapsed) get().togglePanel(panel);
  },

  resetPanelLayout() {
    const panelDocks = defaultPanelDocks();
    set({ panelDocks, panelsCollapsed: false });
    savePanelDocks(panelDocks);
  },

  setGutterMode(mode) {
    set({ gutterMode: mode });
    saveSetting(GUTTER_MODE_KEY, mode);
  },

  setFilerSort(sort) {
    set({ filerSort: sort });
    saveFileSort(sort);
  },

  setTheme(theme) {
    set({ theme });
    saveSetting(THEME_KEY, theme);
  },

  setLanguage(language) {
    if (parseLanguage(language) === null) return;
    set({ language });
    // Imperative status strings translate with the new language from here on.
    setCurrentLanguage(language);
    saveSetting(LANGUAGE_KEY, language);
  },

  setPanelFontSize(size) {
    const panelFontSize = normalizeFontSize(size, PANEL_FONT_SIZE);
    set({ panelFontSize });
    saveFontSize(PANEL_FONT_SIZE_KEY, panelFontSize);
  },

  setBufferFontSize(size) {
    const bufferFontSize = normalizeFontSize(size, BUFFER_FONT_SIZE);
    set({ bufferFontSize });
    saveFontSize(BUFFER_FONT_SIZE_KEY, bufferFontSize);
  },

  setLineHeight(height) {
    const lineHeight = normalizeLineHeight(height);
    if (get().lineHeight === lineHeight) return;
    set({ lineHeight });
    saveLineHeight(lineHeight);
  },

  setPanelFontFamily(family) {
    const panelFontFamily = normalizeFontFamily(family);
    set({ panelFontFamily });
    saveFontFamily(PANEL_FONT_FAMILY_KEY, panelFontFamily);
  },

  setBufferFontFamily(family) {
    const bufferFontFamily = normalizeFontFamily(family);
    set({ bufferFontFamily });
    saveFontFamily(BUFFER_FONT_FAMILY_KEY, bufferFontFamily);
  },

  setSymbolFontFamilies(families) {
    // The dialog rescans on every open; finding the same families keeps the
    // same array, so nothing keyed on it re-renders.
    const current = get().symbolFontFamilies;
    if (
      families.length === current.length &&
      families.every((name, index) => name === current[index])
    ) {
      return;
    }
    set({ symbolFontFamilies: families });
  },

  setSystemMonoFamily(systemMonoFamily) {
    set({ systemMonoFamily });
  },

  setTerminalScrollback(rows) {
    const terminalScrollback = normalizeScrollback(rows);
    set({ terminalScrollback });
    saveScrollback(terminalScrollback);
  },

  setCursorStyle(style) {
    const cursorStyle = parseCursorStyle(style) ?? "block";
    set({ cursorStyle });
    saveSetting(CURSOR_STYLE_KEY, cursorStyle);
  },

  setCursorBlink(blink) {
    set({ cursorBlink: blink });
    saveSetting(CURSOR_BLINK_KEY, blink ? "on" : "off");
  },

  setGpuRenderer(enabled) {
    set({ gpuRenderer: enabled });
    saveSetting(GPU_RENDERER_KEY, enabled ? "on" : "off");
  },

  setDefaultShell(defaultShell) {
    set({ defaultShell });
    saveSetting(DEFAULT_SHELL_KEY, defaultShell.trim() || undefined);
  },
  setSshAutoReuse(enabled) {
    set({ sshAutoReuse: enabled });
    saveSetting(SSH_AUTO_REUSE_KEY, enabled ? "on" : "off");
  },

  setPasteWarning(enabled) {
    set({ pasteWarning: enabled });
    saveSetting(PASTE_WARNING_KEY, enabled ? "on" : "off");
  },

  setCopyOnSelect(enabled) {
    set({ copyOnSelect: enabled });
    saveSetting(COPY_ON_SELECT_KEY, enabled ? "on" : "off");
  },

  setPastePrompt(prompt) {
    set({ pastePrompt: prompt });
  },

  setProgramClipboard(mode) {
    set({ programClipboard: mode });
    saveSetting(PROGRAM_CLIPBOARD_KEY, mode);
  },

  setClipboardPrompt(prompt) {
    set({ clipboardPrompt: prompt });
  },

  setAgentControlsVisible(visible) {
    set({ agentControlsVisible: visible });
    saveSetting(AGENT_CONTROLS_KEY, visible ? "on" : "off");
  },

  setSuggestionsEnabled(enabled) {
    set({ suggestionsEnabled: enabled });
    // The history is only fetched once someone opts in (load() is a no-op on
    // repeat calls).
    if (enabled) commandHistory.load();
    saveSetting(SUGGESTIONS_KEY, enabled ? "on" : "off");
  },

  setRightClickAction(action) {
    // Nothing to choose on macOS; see loadRightClickAction.
    if (IS_MAC) return;
    set({ rightClickAction: action });
    saveSetting(RIGHT_CLICK_KEY, action);
  },

  setCloseAction(action) {
    // A stored "tray" already degrades to "ask" without a tray (see
    // loadCloseAction); the setter mirrors that so an imported value cannot
    // arm a tray the platform does not have. Syncing the tray's own check
    // item is App's business (it owns the backend calls).
    const next = HAS_TRAY ? action : action === "exit" ? "exit" : "ask";
    set({ closeAction: next });
    try {
      localStorage.setItem(CLOSE_ACTION_KEY, next);
      // Remembered so un-ticking the tray checkbox can put this back.
      if (next !== "tray") localStorage.setItem(CLOSE_ACTION_BEFORE_TRAY_KEY, next);
    } catch {
      // The setting still applies for this run when storage is unavailable.
    }
  },

  setShortcuts(bindings) {
    const shortcuts = { ...bindings };
    set({ shortcuts });
    setActiveShortcuts(shortcuts);
    saveShortcuts(shortcuts);
  },

  resetSettings() {
    const shortcuts = defaultShortcuts();
    const language = detectLanguage();
    setActiveShortcuts(shortcuts);
    setCurrentLanguage(language);
    set({
      language,
      shortcuts,
      panels: { ...DEFAULT_PANELS },
      panelsCollapsed: false,
      panelDocks: defaultPanelDocks(),
      gutterMode: "both",
      filerSort: DEFAULT_FILE_SORT,
      theme: "dark",
      panelFontSize: PANEL_FONT_SIZE.default,
      bufferFontSize: BUFFER_FONT_SIZE.default,
      lineHeight: DEFAULT_LINE_HEIGHT,
      panelFontFamily: "",
      bufferFontFamily: "",
      terminalScrollback: TERMINAL_SCROLLBACK.default,
      cursorStyle: "block",
      cursorBlink: true,
      gpuRenderer: true,
      defaultShell: "",
      sshAutoReuse: true,
      suggestionsEnabled: false,
      agentControlsVisible: false,
      pasteWarning: true,
      copyOnSelect: defaultCopyOnSelect(),
      programClipboard: "ask",
      rightClickAction: defaultRightClickAction(),
      closeAction: "ask",
    });
    try {
      localStorage.removeItem(PANELS_KEY);
      localStorage.removeItem(PANEL_DOCKS_KEY);
      localStorage.removeItem(GUTTER_MODE_KEY);
      localStorage.removeItem(SORT_STORAGE_KEY);
      // Panel drafts re-read these values after the revision below changes.
      for (const key of panelPreferenceKeys) localStorage.removeItem(key);
      localStorage.removeItem(THEME_KEY);
      localStorage.removeItem(PANEL_FONT_SIZE_KEY);
      localStorage.removeItem(BUFFER_FONT_SIZE_KEY);
      localStorage.removeItem(LINE_HEIGHT_KEY);
      localStorage.removeItem(PANEL_FONT_FAMILY_KEY);
      localStorage.removeItem(BUFFER_FONT_FAMILY_KEY);
      localStorage.removeItem(TERMINAL_SCROLLBACK_KEY);
      localStorage.removeItem(CURSOR_STYLE_KEY);
      localStorage.removeItem(CURSOR_BLINK_KEY);
      localStorage.removeItem(GPU_RENDERER_KEY);
      localStorage.removeItem(DEFAULT_SHELL_KEY);
      localStorage.removeItem(SSH_AUTO_REUSE_KEY);
      localStorage.removeItem(SUGGESTIONS_KEY);
      localStorage.removeItem(AGENT_CONTROLS_KEY);
      localStorage.removeItem(PASTE_WARNING_KEY);
      localStorage.removeItem(COPY_ON_SELECT_KEY);
      localStorage.removeItem(PROGRAM_CLIPBOARD_KEY);
      localStorage.removeItem(RIGHT_CLICK_KEY);
      localStorage.removeItem(CLOSE_ACTION_KEY);
      localStorage.removeItem(CLOSE_ACTION_BEFORE_TRAY_KEY);
      localStorage.removeItem(LANGUAGE_KEY);
      localStorage.removeItem(SHORTCUTS_KEY);
    } catch {
      // The defaults still apply for this run when storage is unavailable.
    }
    // Saved commands and startup commands live in the store as well as in
    // storage: restoring defaults must empty both, not just the keys.
    set({
      snippets: [],
      startupCommands: {},
      // The remembered targets are stored under a registered key, so restoring
      // defaults has already removed it; the copy in memory must go as well.
      quickConnectRecents: [],
      recentProfiles: [],
      filerBookmarks: [],
      panelPreferencesRevision: get().panelPreferencesRevision + 1,
    });
  },

  exportSettings() {
    const state = get();
    return {
      panels: { ...state.panels },
      panelDocks: {
        left: [...state.panelDocks.left],
        right: [...state.panelDocks.right],
        bottom: [...state.panelDocks.bottom],
      },
      gutterMode: state.gutterMode,
      filerSort: state.filerSort,
      preferences: Object.fromEntries(
        panelPreferenceKeys.flatMap((key) => {
          const raw = localStorage.getItem(key);
          if (key === panelKeys.FILER_BOOKMARKS_KEY) {
            return raw !== null || state.filerBookmarks.length > 0
              ? [[key, state.filerBookmarks]]
              : [];
          }
          if (raw === null) return [];
          // Most preferences are JSON; a few (the save level) are plain
          // text. An unparseable value is carried as the string it is, and
          // written back verbatim on import.
          try {
            return [[key, JSON.parse(raw)]];
          } catch {
            return [[key, raw]];
          }
        }),
      ),
      theme: state.theme,
      language: state.language,
      panelFontSize: state.panelFontSize,
      bufferFontSize: state.bufferFontSize,
      lineHeight: state.lineHeight,
      panelFontFamily: state.panelFontFamily,
      bufferFontFamily: state.bufferFontFamily,
      terminalScrollback: state.terminalScrollback,
      cursorStyle: state.cursorStyle,
      cursorBlink: state.cursorBlink,
      gpuRenderer: state.gpuRenderer,
      sshAutoReuse: state.sshAutoReuse,
      suggestionsEnabled: state.suggestionsEnabled,
      agentControlsVisible: state.agentControlsVisible,
      pasteWarning: state.pasteWarning,
      copyOnSelect: state.copyOnSelect,
      programClipboard: state.programClipboard,
      rightClickAction: state.rightClickAction,
      closeAction: state.closeAction,
      shortcuts: shortcutOverrides(state.shortcuts),
    };
  },

  applySettings(settings) {
    if (!settings || typeof settings !== "object") return;
    // Copy first: the caller still reads the object afterwards to say which
    // protected settings were kept, and deleting from it here made that note
    // unreachable.
    const values = { ...settings } as Partial<Record<keyof AppSettings, unknown>>;
    for (const key of IMPORT_PROTECTED_SETTINGS) delete values[key as keyof AppSettings];
    // An imported file is not a place to switch these off: both protect the
    // user from a paste or a remote program doing something they did not ask
    // for, and the dialog in front of the import says nothing about them. The
    // file's other settings still apply, and these two stay reachable in
    // Settings where the user is looking at them.

    const state = get();
    // Each setter validates and persists the way the menus do, so a partial
    // or hand-edited file can only ever change the fields it names.
    const theme = parseTheme(values.theme);
    if (theme) state.setTheme(theme);
    const language = parseLanguage(values.language);
    if (language) state.setLanguage(language);
    const gutterMode = parseGutterMode(values.gutterMode);
    if (gutterMode) state.setGutterMode(gutterMode);
    const filerSort = parseFileSort(values.filerSort);
    if (filerSort) state.setFilerSort(filerSort);
    const preferences = values.preferences;
    if (preferences && typeof preferences === "object" && !Array.isArray(preferences)) {
      // Only registered keys are written. Bookmarks are also state shared by
      // open panels, so validate and publish them as part of the import.
      for (const [key, value] of Object.entries(preferences as Record<string, unknown>)) {
        if (!panelPreferenceKeys.includes(key) || value === undefined) continue;
        if (key === panelKeys.FILER_BOOKMARKS_KEY) {
          const filerBookmarks = parseFilerBookmarks(value);
          if (filerBookmarks !== null) {
            saveFilerBookmarks(filerBookmarks);
            set({ filerBookmarks });
          }
          continue;
        }
        saveSetting(key, value);
      }
    }
    // These two are store state as well as stored preferences: an import that
    // changed them must show up now, not after a restart.
    set({
      snippets: loadSnippets(),
      startupCommands: loadStartupCommands(),
      quickConnectRecents: loadRecentTargets(),
      recentProfiles: loadRecentProfiles(),
    });
    const panels = parsePanels(values.panels, state.panels);
    set({ panelPreferencesRevision: get().panelPreferencesRevision + 1 });
    if (panels) {
      set({ panels, panelsCollapsed: false });
      savePanels(panels);
    }
    const panelDocks = parsePanelDocks(values.panelDocks);
    if (panelDocks) {
      set({ panelDocks, panelsCollapsed: false });
      savePanelDocks(panelDocks);
    }
    if (typeof values.panelFontSize === "number") {
      state.setPanelFontSize(values.panelFontSize);
    }
    if (typeof values.bufferFontSize === "number") {
      state.setBufferFontSize(values.bufferFontSize);
    }
    if (typeof values.lineHeight === "number") {
      state.setLineHeight(values.lineHeight);
    }
    if (typeof values.panelFontFamily === "string") {
      state.setPanelFontFamily(values.panelFontFamily);
    }
    if (typeof values.bufferFontFamily === "string") {
      state.setBufferFontFamily(values.bufferFontFamily);
    }
    if (typeof values.terminalScrollback === "number") {
      state.setTerminalScrollback(values.terminalScrollback);
    }
    const cursorStyle = parseCursorStyle(values.cursorStyle);
    if (cursorStyle) state.setCursorStyle(cursorStyle);
    if (typeof values.cursorBlink === "boolean") {
      state.setCursorBlink(values.cursorBlink);
    }
    if (typeof values.gpuRenderer === "boolean") {
      state.setGpuRenderer(values.gpuRenderer);
    }
    if (typeof values.sshAutoReuse === "boolean") state.setSshAutoReuse(values.sshAutoReuse);
    if (typeof values.suggestionsEnabled === "boolean") {
      state.setSuggestionsEnabled(values.suggestionsEnabled);
    }
    if (typeof values.agentControlsVisible === "boolean") {
      state.setAgentControlsVisible(values.agentControlsVisible);
    }
    if (typeof values.pasteWarning === "boolean") {
      state.setPasteWarning(values.pasteWarning);
    }
    if (typeof values.copyOnSelect === "boolean") {
      state.setCopyOnSelect(values.copyOnSelect);
    }
    const programClipboard = parseProgramClipboardMode(values.programClipboard);
    if (programClipboard) state.setProgramClipboard(programClipboard);
    const rightClickAction = parseRightClickAction(values.rightClickAction);
    if (rightClickAction) state.setRightClickAction(rightClickAction);
    const closeAction = parseCloseAction(values.closeAction);
    if (closeAction) state.setCloseAction(closeAction);
    const shortcuts = parseShortcuts(values.shortcuts, state.shortcuts);
    if (shortcuts) state.setShortcuts(shortcuts);
  },
});
