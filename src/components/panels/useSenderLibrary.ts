import type { Dispatch, SetStateAction } from "react";
import { errorText } from "../../errorInfo";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../../api";
import type { Translate } from "../../i18n";
import {
  loadSaveLevel,
  sameScope,
  scopeChain,
  scopeKey,
  scopeLabel,
  storeSaveLevel,
  type ScopeLevel,
} from "../../senderScope";
import { firstLine } from "../../senderUnits";
import { byName } from "../../sessionGroups";
import type { Tab } from "../../store";
import { useStore } from "../../store";
import { type CommandScope, type LineEnding, type SavedCommand } from "../../types";
import {
  CommandContextMenu,
  COMMANDS_PER_PAGE,
  Editing,
  MAX_SAVED_COMMANDS,
  SavePicker,
} from "./senderShared";

interface Options {
  t: Translate;
  activeTab: Tab | undefined;
  text: string;
  tagName: string;
  ending: LineEnding;
  setTagName: Dispatch<SetStateAction<string>>;
  setEnding: (ending: LineEnding) => void;
  compact: boolean;
  onExpandedChange: (expanded: boolean) => void;
  closeMore: () => void;
  /** Where focus goes when the row the reader was on has been removed. */
  focusComposer: () => void;
  setText: Dispatch<SetStateAction<string>>;
}

/**
 * Whether the row whose options button held focus is about to be unmounted.
 * Its removal has to hand focus somewhere named, or the next Tab restarts at the
 * top of the window.
 */
export function senderRowHadFocus(): boolean {
  return document.activeElement?.closest("[data-sender-row]") != null;
}

export function useSenderLibrary({
  t,
  activeTab,
  text,
  tagName,
  ending,
  setTagName,
  setEnding,
  compact,
  onExpandedChange,
  closeMore,
  setText,
  focusComposer,
}: Options) {
  const profiles = useStore((s) => s.profiles);
  const groups = useStore((s) => s.groups);
  const setStatus = useStore((s) => s.setStatus);
  const libraryVersion = useStore((s) => s.senderLibraryVersion);
  const [savedCommands, setSavedCommands] = useState<SavedCommand[]>([]);
  const [selectedCommandId, setSelectedCommandId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<CommandContextMenu | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const composeEndingRevision = useRef(0);
  const setComposeEnding = (next: LineEnding) => {
    composeEndingRevision.current += 1;
    setEnding(next);
  };
  const [page, setPage] = useState(1);
  const [commandsLoading, setCommandsLoading] = useState(true);
  // A failed load is not an empty library: saying "save one to add it here"
  // to someone whose commands exist but could not be read is a lie the status
  // bar can only correct for three seconds.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [libraryBusy, setLibraryBusy] = useState(false);
  // Save / Update open a picker for the scope; the last choice's level is
  // preselected in it.
  const [savePicker, setSavePicker] = useState<SavePicker | null>(null);
  const [saveLevel, setSaveLevel] = useState<ScopeLevel>(loadSaveLevel);
  const libraryPreferencesRevision = useStore((s) => s.panelPreferencesRevision);
  useEffect(() => setSaveLevel(loadSaveLevel()), [libraryPreferencesRevision]);
  const saveButtonRef = useRef<HTMLButtonElement>(null);

  // Loads the library on mount and again after it changed outside this
  // panel (a data import, a deleted profile or group); an edit in progress
  // would then update stale contents, so it is dropped.
  useEffect(() => {
    let cancelled = false;
    setCommandsLoading(true);
    setLoadError(null);
    void api
      .listSenderCommands()
      .then((commands) => {
        if (cancelled) return;
        setSavedCommands(commands);
        // Dropping the edit target while the inputs keep the edited text turns
        // the next Save into a second copy of a command that still exists. Keep
        // editing the row that survived; only let go when it is really gone.
        setEditing((current) =>
          current && commands.some((saved) => saved.id === current.command.id) ? current : null,
        );
      })
      .catch((error) => {
        if (cancelled) return;
        setLoadError(errorText(error));
        setStatus(t("sender.loadFailed", { error: errorText(error) }));
      })
      .finally(() => {
        if (!cancelled) setCommandsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [setStatus, libraryVersion, t]);

  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const closeSavePicker = useCallback(() => setSavePicker(null), []);

  const chain = useMemo(
    () => scopeChain(activeTab, profiles, groups),
    [activeTab, profiles, groups],
  );
  const labelOf = (scope: CommandScope) => scopeLabel(scope, profiles, groups, t);

  // Commands the active tab sees, in one alphabetical list regardless of
  // scope; the tooltip names each tag's scope.
  const visibleCommands = useMemo(() => {
    const keys = new Set(chain.map(scopeKey));
    return savedCommands.filter((command) => keys.has(scopeKey(command.scope))).sort(byName);
  }, [chain, savedCommands]);

  /**
   * The scopes the Save / Update picker offers: the active tab's chain, plus
   * the one the command being edited already has. Switching to another tab
   * mid-edit used to drop that scope out of the list, leaving nothing checked
   * and every entry on offer a different scope — so updating the command moved
   * it to the other session without saying so.
   */
  const pickScopes = useMemo(() => {
    if (!editing) return chain;
    const own = editing.command.scope;
    if (chain.some((scope) => sameScope(scope, own))) return chain;
    const rank: Record<CommandScope["type"], number> = { global: 0, kind: 1, group: 2, profile: 3 };
    return [...chain, own].sort((a, b) => rank[a.type] - rank[b.type]);
  }, [chain, editing]);

  // The expanded library's own finder. A full library is a thousand tags and
  // forty pages; paging to the one that says "restart nginx" is not a way to
  // find it. The filter matches the same three things the compact finder does:
  // the tag, the command body and the scope it is listed under.
  const [libraryQuery, setLibraryQueryState] = useState("");
  /** Sets the library filter and rewinds it to its first page. */
  const setLibraryQuery = (value: string) => {
    setLibraryQueryState(value);
    setPage(1);
  };
  const matchedCommands = useMemo(() => {
    const needle = libraryQuery.trim().toLocaleLowerCase();
    if (!needle) return visibleCommands;
    return visibleCommands.filter((command) =>
      `${command.name}\n${command.text}\n${scopeLabel(command.scope, profiles, groups, t)}`
        .toLocaleLowerCase()
        .includes(needle),
    );
  }, [visibleCommands, libraryQuery, profiles, groups, t]);

  const pageCount = Math.max(1, Math.ceil(matchedCommands.length / COMMANDS_PER_PAGE));
  // Switching tabs can shrink the list under the current page.
  const currentPage = Math.min(page, pageCount);
  const pageCommands = matchedCommands.slice(
    (currentPage - 1) * COMMANDS_PER_PAGE,
    currentPage * COMMANDS_PER_PAGE,
  );

  /**
   * Save and Update both go through the picker: it checks the input first
   * so an empty command is reported instead of asking where to file it.
   */
  const openSavePicker = () => {
    if (commandsLoading || libraryBusy) return;
    if (text.length === 0) {
      setStatus(editing ? t("sender.enterBeforeUpdate") : t("sender.enterBeforeSave"));
      return;
    }
    if (!editing && savedCommands.length >= MAX_SAVED_COMMANDS) {
      setStatus(t("sender.limitReached", { max: MAX_SAVED_COMMANDS }));
      return;
    }
    const rect = saveButtonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setSavePicker({ x: rect.right, y: rect.bottom + 2 });
  };

  const pickSaveScope = (scope: CommandScope) => {
    setSaveLevel(scope.type);
    storeSaveLevel(scope.type);
    if (editing) void updateCommand(scope);
    else void saveCommand(scope);
  };

  const saveCommand = async (scope: CommandScope) => {
    if (commandsLoading || libraryBusy) return;
    if (text.length === 0) {
      setStatus(t("sender.enterBeforeSave"));
      return;
    }
    if (savedCommands.length >= MAX_SAVED_COMMANDS) {
      setStatus(t("sender.limitReached", { max: MAX_SAVED_COMMANDS }));
      return;
    }

    const newCommand: SavedCommand = {
      id: "",
      name: tagName.trim() || firstLine(text),
      text,
      ending,
      scope,
    };
    const nextLength = savedCommands.length + 1;
    setLibraryBusy(true);
    try {
      const saved = await api.saveSenderCommand(newCommand);
      setSavedCommands((current) => [...current, saved]);
      setSelectedCommandId(saved.id);
      setTagName("");
      setStatus(
        t("sender.savedCommand", {
          n: nextLength,
          max: MAX_SAVED_COMMANDS,
          scope: labelOf(saved.scope),
        }),
      );
    } catch (error) {
      setStatus(t("sender.saveFailed", { error: errorText(error) }));
    } finally {
      setLibraryBusy(false);
    }
  };

  const replaceSaved = (saved: SavedCommand) =>
    setSavedCommands((current) =>
      current.map((candidate) => (candidate.id === saved.id ? saved : candidate)),
    );

  /** Saves `command` with `patch` applied, keeping an open edit in step. */
  const updateSaved = async (
    command: SavedCommand,
    patch: Partial<Pick<SavedCommand, "ending" | "scope" | "color">>,
  ) => {
    if (libraryBusy) return;
    setLibraryBusy(true);
    const endingRevisionAtRequest = composeEndingRevision.current;
    try {
      const saved = await api.saveSenderCommand({ ...command, ...patch });
      replaceSaved(saved);
      setEditing((current) =>
        current?.command.id === saved.id ? { ...current, command: saved } : current,
      );
      // The saved row always updates, but a later compose choice (including
      // Escape restoring the original draft) owns the editor's ending.
      if (
        patch.ending !== undefined &&
        editing?.command.id === saved.id &&
        composeEndingRevision.current === endingRevisionAtRequest
      ) {
        setComposeEnding(saved.ending);
      }
    } catch (error) {
      setStatus(t("sender.updateFailed", { error: errorText(error) }));
    } finally {
      setLibraryBusy(false);
    }
  };

  /** Loads a saved tag into the inputs; Save becomes Update until done. */
  const beginEdit = (command: SavedCommand) => {
    if (libraryBusy) return;
    if (compact) onExpandedChange(true);
    closeMore();
    // The first Edit remembers whatever was typed; switching tags mid-edit
    // keeps that original draft so Cancel still restores it.
    const draft = editing?.draft ?? { text, tagName, ending };
    setEditing({ command, draft });
    setSelectedCommandId(command.id);
    setText(command.text);
    setTagName(
      command.name === command.text || command.name === firstLine(command.text) ? "" : command.name,
    );
    setComposeEnding(command.ending);
  };

  const cancelEdit = () => {
    if (!editing) return;
    const { draft } = editing;
    setEditing(null);
    setText(draft.text);
    setTagName(draft.tagName);
    setComposeEnding(draft.ending);
  };

  const updateCommand = async (scope: CommandScope) => {
    if (!editing || libraryBusy) return;
    if (text.length === 0) {
      setStatus(t("sender.enterBeforeUpdate"));
      return;
    }
    setLibraryBusy(true);
    try {
      const saved = await api.saveSenderCommand({
        ...editing.command,
        name: tagName.trim() || firstLine(text),
        text,
        ending,
        scope,
      });
      replaceSaved(saved);
      setSelectedCommandId(saved.id);
      setEditing(null);
      setTagName("");
      setStatus(t("sender.updated", { scope: labelOf(saved.scope) }));
    } catch (error) {
      setStatus(t("sender.updateFailed", { error: errorText(error) }));
    } finally {
      setLibraryBusy(false);
    }
  };

  const removeCommand = async (id: string) => {
    if (libraryBusy) return;
    setLibraryBusy(true);
    try {
      const removed = savedCommands.find((command) => command.id === id);
      await api.deleteSenderCommand(id);
      const rowHadFocus = senderRowHadFocus();
      setSavedCommands((current) => current.filter((command) => command.id !== id));
      setStatus(t("sender.deleted", { name: removed?.name ?? "" }));
      if (selectedCommandId === id) setSelectedCommandId(null);
      if (contextMenu?.commandId === id) setContextMenu(null);
      if (editing?.command.id === id) cancelEdit();
      // The row's options button held focus and has just been unmounted;
      // without a target the next Tab restarts at the top of the window.
      if (rowHadFocus) requestAnimationFrame(focusComposer);
    } catch (error) {
      setStatus(t("sender.deleteFailed", { error: errorText(error) }));
    } finally {
      setLibraryBusy(false);
    }
  };

  const emptyMessage = commandsLoading
    ? t("sender.loadingCommands")
    : loadError
      ? t("sender.loadFailed", { error: loadError })
      : savedCommands.length === 0
        ? t("sender.saveToAdd")
        : t("sender.noneApply");

  return {
    setStatus,
    loadError,
    retryLibrary: () => useStore.getState().bumpSenderLibrary(),
    visibleCommands,
    labelOf,
    emptyMessage,
    setSelectedCommandId,
    setContextMenu,
    editing,
    closeSavePicker,
    cancelEdit,
    setComposeEnding,
    openSavePicker,
    saveButtonRef,
    libraryBusy,
    savePicker,
    commandsLoading,
    savedCommands,
    chain,
    pickScopes,
    saveLevel,
    pickSaveScope,
    pageCount,
    currentPage,
    setPage,
    pageCommands,
    matchCount: matchedCommands.length,
    libraryQuery,
    setLibraryQuery,
    selectedCommandId,
    contextMenu,
    beginEdit,
    updateSaved,
    removeCommand,
    closeContextMenu,
  };
}
