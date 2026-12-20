import { create } from "zustand";
import { createFilerBookmarkActions } from "./filerBookmarks";
import { loadWorkspaceSnapshot } from "./workspaceSnapshot";
import { ROOT_PANE_ID } from "./storeLayout";
import { createBroadcastActions } from "./storeBroadcastActions";
import { fixedRecipientsAvailable } from "./fixedBroadcast";
import { onTransferStart } from "./terminalOwnership";
import { getController } from "./terminalRegistry";
import { createPreferenceActions } from "./storePreferenceActions";
import {
  BUFFER_FONT_FAMILY_KEY,
  BUFFER_FONT_SIZE,
  BUFFER_FONT_SIZE_KEY,
  PANEL_FONT_FAMILY_KEY,
  PANEL_FONT_SIZE,
  PANEL_FONT_SIZE_KEY,
  initialLanguage,
  initialShortcuts,
  loadCloseAction,
  loadCopyOnSelect,
  loadCursorBlink,
  loadCursorStyle,
  loadFontFamily,
  loadLineHeight,
  loadFontSize,
  loadGpuRenderer,
  loadGutterMode,
  loadPanelDocks,
  loadPanels,
  loadPasteWarning,
  loadProgramClipboard,
  loadRightClickAction,
  loadScrollback,
  loadDefaultShell,
  loadSshAutoReuse,
  loadSuggestionsEnabled,
  loadAgentControlsVisible,
  loadTheme,
} from "./storePreferences";
import { createProfileActions } from "./storeProfileActions";
import { createPromptActions } from "./storePromptActions";
import { createSnippetActions } from "./storeSnippetActions";
import { createStartupActions } from "./storeStartupActions";
import { createTabActions } from "./storeTabActions";
import { AppStore, Tab } from "./storeTypes";
export { tabTitle } from "./storeLayout";
export { closeOthersTargets } from "./storeTabActions";
export {
  BUFFER_FONT_SIZE,
  PANEL_FONT_SIZE,
  TERMINAL_SCROLLBACK,
  loadTheme,
  scrollbackMegabytes,
} from "./storePreferences";
export type {
  ActivityKind,
  AppSettings,
  ClipboardPrompt,
  DropTarget,
  HostKeyPrompt,
  Pane,
  PanelName,
  PastePrompt,
  Tab,
} from "./storeTypes";

import { loadFileSort } from "./fileSort";
import { loadRecentTargets } from "./quickConnectRecents";
import { loadRecentProfiles } from "./recentProfiles";
import { t } from "./i18n";
import { leaf } from "./layout";

export const useStore = create<AppStore>((set, get, store) => ({
  profiles: [],
  groups: [],
  tabs: [],
  activeId: null,
  tabFocusTarget: "terminal",
  tabSizes: {},
  gutterMode: loadGutterMode(),
  filerSort: loadFileSort(),
  quickConnectRecents: loadRecentTargets(),
  recentProfiles: loadRecentProfiles(),
  panelPreferencesRevision: 0,
  theme: loadTheme(),
  language: initialLanguage,
  panelFontSize: loadFontSize(PANEL_FONT_SIZE_KEY, PANEL_FONT_SIZE),
  bufferFontSize: loadFontSize(BUFFER_FONT_SIZE_KEY, BUFFER_FONT_SIZE),
  panelFontFamily: loadFontFamily(PANEL_FONT_FAMILY_KEY),
  bufferFontFamily: loadFontFamily(BUFFER_FONT_FAMILY_KEY),
  lineHeight: loadLineHeight(),
  symbolFontFamilies: [],
  systemMonoFamily: "",
  terminalScrollback: loadScrollback(),
  cursorStyle: loadCursorStyle(),
  cursorBlink: loadCursorBlink(),
  gpuRenderer: loadGpuRenderer(),
  defaultShell: loadDefaultShell(),
  sshAutoReuse: loadSshAutoReuse(),
  suggestionsEnabled: loadSuggestionsEnabled(),
  agentControlsVisible: loadAgentControlsVisible(),
  pasteWarning: loadPasteWarning(),
  copyOnSelect: loadCopyOnSelect(),
  pastePrompt: null,
  programClipboard: loadProgramClipboard(),
  clipboardPrompt: null,
  rightClickAction: loadRightClickAction(),
  closeAction: loadCloseAction(),
  shortcuts: initialShortcuts,
  panels: loadPanels(),
  panelDocks: loadPanelDocks(),
  status: t("status.ready"),
  error: null,
  errorSessionId: null,
  errorRequestId: null,
  hostKeyPrompt: null,
  sshConfigImport: null,
  authPrompts: [],
  closePrompt: null,
  filerTarget: null,
  localFilerPath: loadWorkspaceSnapshot()?.localFilerPath,
  filerFollow: {},
  senderLibraryVersion: 0,

  panes: [{ id: ROOT_PANE_ID, activeTabId: null }],
  layout: leaf(ROOT_PANE_ID),
  activePaneId: ROOT_PANE_ID,
  draggingTabId: null,
  dropTarget: null,
  ...createProfileActions(set, get, store),

  ...createTabActions(set, get, store),

  ...createPreferenceActions(set, get, store),
  ...createFilerBookmarkActions(set, get, store),

  ...createBroadcastActions(set, get, store),

  ...createPromptActions(set, get, store),
  ...createSnippetActions(set, get, store),
  ...createStartupActions(set, get, store),
}));

export const useActiveTab = (): Tab | undefined =>
  useStore((s) => s.tabs.find((tab) => tab.info.id === s.activeId));

// Synchronous invalidation catches even a switch away and back before React paints.
useStore.subscribe((state, previous) => {
  const targets = state.fixedBroadcast;
  if (targets !== previous.fixedBroadcast) {
    const priorSource = previous.fixedBroadcast?.[0][0];
    const source = targets?.[0][0];
    if (priorSource) getController(priorSource)?.invalidateDelayedInput();
    if (source && source !== priorSource) getController(source)?.invalidateDelayedInput();
  }
  if (!targets || (previous.activeId === state.activeId && previous.tabs === state.tabs)) return;
  if (!fixedRecipientsAvailable(state, targets)) {
    useStore.setState({
      broadcastInput: false,
      fixedBroadcast: null,
      status: t("broadcast.changed"),
    });
  }
});

onTransferStart((id) => {
  if (useStore.getState().fixedBroadcast?.some(([target]) => id === target)) {
    useStore.setState({
      broadcastInput: false,
      fixedBroadcast: null,
      status: t("broadcast.changed"),
    });
  }
});
