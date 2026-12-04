/** Dock widths and the Sender's expanded state; see panelSizing.ts. */
export const PANEL_SIZING_KEY = "edgeterm.panelSizing";

/** The Sender's last repeat interval and count; see senderSchedule.ts. */
export const SENDER_REPEAT_KEY = "edgeterm.senderRepeat";

/** The Sender's last save-picker level; see senderScope.ts. */
export const SENDER_SAVE_LEVEL_KEY = "edgeterm.senderSaveLevel";

/** Applications files were last opened with; see the Filer panel. */
export const FILER_OPEN_WITH_KEY = "edgeterm.filerOpenWith";

/** Saved SSH directories; see filerBookmarks.ts. */
export const FILER_BOOKMARKS_KEY = "edgeterm.filerBookmarks";

/**
 * Dragged widths of the docked Filer's old table columns. The dock is a list
 * now, so nothing reads or writes this; the key stays registered so an older
 * settings export still imports cleanly and "restore defaults" still clears it.
 */
export const FILER_COLUMNS_KEY = "edgeterm.filerColumns";

/** Whether the Filer shows its size column; see filerColumns.ts. */
export const FILER_SIZE_VISIBLE_KEY = "edgeterm.filerSizeVisible";

/** How panels sharing one dock divide it; see dockSplits.ts. */
export const DOCK_SPLITS_KEY = "edgeterm.dockSplits";

/**
 * The command palette's recently run commands, newest first; see
 * commandPalette.ts. A preference like any other: "restore default settings"
 * clears it and an export carries it.
 */
export const COMMAND_RECENTS_KEY = "edgeterm.commandPalette.recents";

/** Hosts connected from the palette's own field, newest first; see
 *  quickConnectRecents.ts. A preference like the command recents above. */
export const QUICK_CONNECT_RECENTS_KEY = "edgeterm.quickConnect.recents";

/** Saved profiles that were connected to, newest first; see recentProfiles.ts. */
export const RECENT_PROFILES_KEY = "edgeterm.recentProfiles";

/** Saved commands and the command a profile runs after connecting. Both are
 * preferences the reader wrote, so reset clears them and an export carries
 * them; their modules validate the stored JSON on every load. */
export const SNIPPETS_STORAGE_KEY = "edgeterm.snippets";
export const STARTUP_COMMANDS_STORAGE_KEY = "edgeterm.startupCommands";

/** Concurrency and durability of file transfers; see transferSettings.ts. */
export const TRANSFER_OPTIONS_KEY = "edgeterm.transfer-options";
export const RESOURCE_MONITOR_KEY = "edgeterm.resource-monitor";
/** Legacy history/recovery metadata: retained only for export/reset cleanup. */
export const AGENT_SETTINGS_KEY = "edgeterm.agents";
/** Seamless cold-history switch; `storePreferences` re-exports this constant. */
export const TERMINAL_COLD_HISTORY_KEY = "edgeterm.terminalColdHistory";
