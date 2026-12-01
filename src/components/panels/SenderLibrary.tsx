import type { Dispatch, SetStateAction } from "react";
import type { Translate } from "../../i18n";
import { senderColor, senderColorStyle } from "../../senderColors";
import { type LineEnding, type SavedCommand } from "../../types";
import { Icon } from "../icons";
import { SenderCommandOptions } from "./SenderCommandOptions";
import { COMMANDS_PER_PAGE, type CommandContextMenu, type Editing } from "./senderShared";

interface Props {
  pageCount: number;
  t: Translate;
  visibleCommands: SavedCommand[];
  /** How many of `visibleCommands` the finder matched (all of them when it is empty). */
  matchCount: number;
  /** The expanded library's finder, for a library too long to scan by eye. */
  query: string;
  onQuery: (value: string) => void;
  currentPage: number;
  setPage: Dispatch<SetStateAction<number>>;
  pageCommands: SavedCommand[];
  emptyMessage: string;
  /** Set when the library could not be read; the empty state offers Retry. */
  loadError: string | null;
  retryLibrary: () => void;
  /** Opens the composer, for the empty state's call to action. */
  openComposer: () => void;
  selectedCommandId: string | null;
  editing: Editing | null;
  hideCommandTooltip: () => void;
  setSelectedCommandId: Dispatch<SetStateAction<string | null>>;
  setContextMenu: Dispatch<SetStateAction<CommandContextMenu | null>>;
  /** The row whose command menu is open, so its trigger can report it. */
  contextMenu: CommandContextMenu | null;
  running: boolean;
  showCommandTooltip: (command: SavedCommand, element: HTMLElement) => void;
  sendCommand: (
    commandText: string,
    commandEnding: LineEnding,
    commandId?: string,
  ) => Promise<void>;
}

export function SenderLibrary({
  pageCount,
  t,
  visibleCommands,
  matchCount,
  query,
  onQuery,
  currentPage,
  setPage,
  pageCommands,
  emptyMessage,
  loadError,
  retryLibrary,
  openComposer,
  selectedCommandId,
  editing,
  hideCommandTooltip,
  setSelectedCommandId,
  setContextMenu,
  contextMenu,
  running,
  showCommandTooltip,
  sendCommand,
}: Props) {
  const searching = query.trim().length > 0;
  const listed = searching ? matchCount : visibleCommands.length;
  return (
    <div className="sender-library">
      {/* A library that runs past one page is a list to search, not a list to
          page through: the finder is the same field the compact panel's menu
          uses, and it filters the same three things (tag, body, scope). */}
      {visibleCommands.length > COMMANDS_PER_PAGE && (
        <div className="sender-more-search sender-library-search">
          <Icon name="search" />
          <input
            type="search"
            value={query}
            placeholder={t("sender.findSavedCommand")}
            aria-label={t("sender.findSavedCommand")}
            onChange={(event) => onQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape" && searching) {
                // Escaping the field clears it; it must not also reach the
                // panel below and do something else.
                event.preventDefault();
                event.stopPropagation();
                onQuery("");
              }
            }}
          />
        </div>
      )}
      {(pageCount > 1 || searching) && (
        <div className="sender-library-head">
          <span>{t("sender.savedCommandsCount", { count: listed })}</span>
          {pageCount > 1 && (
            <div className="sender-pagination">
              <button
                type="button"
                disabled={currentPage === 1}
                onClick={() => setPage(currentPage - 1)}
                title={t("sender.previousPage")}
                aria-label={t("sender.previousPage")}
              >
                <Icon name="chevron-left" />
              </button>
              <span>
                {currentPage} / {pageCount}
              </span>
              <button
                type="button"
                disabled={currentPage === pageCount}
                onClick={() => setPage(currentPage + 1)}
                title={t("sender.nextPage")}
                aria-label={t("sender.nextPage")}
              >
                <Icon name="chevron-right" />
              </button>
            </div>
          )}
        </div>
      )}

      {pageCommands.length === 0 ? (
        /* An unused library gets a way in; a library filtered to nothing by
           the active session's scope only gets the explanation, and one
           filtered to nothing by the finder says which of the two it is. */
        <div className="sender-library-empty">
          <p>{searching ? t("sender.noMatching") : emptyMessage}</p>
          {/* A failed load keeps its commands; offering "create the first one"
              there would invite a duplicate. Retry is the way out. */}
          {loadError ? (
            <button type="button" className="sender-save-btn" onClick={retryLibrary}>
              {t("common.retry")}
            </button>
          ) : (
            visibleCommands.length === 0 && (
              <button type="button" className="sender-save-btn" onClick={openComposer}>
                {t("sender.createFirst")}
              </button>
            )
          )}
        </div>
      ) : (
        <div className="sender-command-tags">
          {pageCommands.map((command) => (
            <div
              data-sender-row=""
              className={[
                "sender-command-tag",
                senderColor(command.color) ? "has-color" : "",
                selectedCommandId === command.id ? "is-selected" : "",
                editing?.command.id === command.id ? "is-editing" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              style={senderColorStyle(command.color)}
              key={command.id}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                hideCommandTooltip();
                setSelectedCommandId(command.id);
                setContextMenu({
                  commandId: command.id,
                  x: event.clientX,
                  y: event.clientY,
                });
              }}
            >
              <button
                className="sender-command-load"
                type="button"
                data-own-tooltip
                aria-label={t("sender.sendAria", { name: command.name, text: command.text })}
                // Not `disabled`, which would swallow the right-click shortcut.
                aria-disabled={running}
                onMouseEnter={(event) => showCommandTooltip(command, event.currentTarget)}
                onMouseLeave={(event) => {
                  if (document.activeElement !== event.currentTarget) hideCommandTooltip();
                }}
                onFocus={(event) => showCommandTooltip(command, event.currentTarget)}
                onBlur={hideCommandTooltip}
                // A press here must not move the focus: the point of a
                // saved command is to send it and keep typing in the
                // session, and the default focus change would leave the
                // keyboard on the button (or on the body, which is where
                // WebKit puts it for a button) until the terminal is
                // clicked again. Keyboard activation still focuses it.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  if (running) return;
                  setSelectedCommandId(command.id);
                  void sendCommand(command.text, command.ending);
                }}
              >
                {command.name}
              </button>
              <SenderCommandOptions
                command={command}
                t={t}
                hideCommandTooltip={hideCommandTooltip}
                setSelectedCommandId={setSelectedCommandId}
                setContextMenu={setContextMenu}
                expanded={contextMenu?.commandId === command.id}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
