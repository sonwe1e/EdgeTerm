import type { Dispatch, RefObject, SetStateAction } from "react";
import type { Translate } from "../../i18n";
import { senderColor, senderColorStyle } from "../../senderColors";
import type { ScheduleState } from "../../senderSchedule";
import { stopSchedule } from "../../senderSchedule";
import { firstLine } from "../../senderUnits";
import { type LineEnding, type SavedCommand } from "../../types";
import { Icon } from "../icons";
import { showAgentComposer } from "../../agents/model";
import { SenderCommandOptions } from "./SenderCommandOptions";
import {
  describeEvery,
  describeRepeatTarget,
  type CommandContextMenu,
  type Editing,
} from "./senderShared";
import { Target } from "./senderShared";

interface Props {
  t: Translate;
  agentControlsVisible: boolean;
  visibleCommands: SavedCommand[];
  emptyMessage: string;
  running: boolean;
  /** The saved command currently being sent, so its tag can be marked. */
  sendingId: string | null;
  showCommandTooltip: (command: SavedCommand, element: HTMLElement) => void;
  hideCommandTooltip: () => void;
  setSelectedCommandId: Dispatch<SetStateAction<string | null>>;
  sendCommand: (
    commandText: string,
    commandEnding: LineEnding,
    commandId?: string,
  ) => Promise<void>;
  setContextMenu: Dispatch<SetStateAction<CommandContextMenu | null>>;
  /** The row whose command menu is open, so its trigger can report it. */
  contextMenu: CommandContextMenu | null;
  moreButtonRef: RefObject<HTMLButtonElement | null>;
  moreAnchor: { left: number; bottom: number } | null;
  closeMore: () => void;
  setMoreQuery: Dispatch<SetStateAction<string>>;
  setMoreAnchor: Dispatch<SetStateAction<{ left: number; bottom: number } | null>>;
  stopSending: () => void | undefined;
  schedule: ScheduleState | null;
  target: Target;
  setTarget: Dispatch<SetStateAction<Target>>;
  allTargetCount: number;
  openComposer: () => void;
  editing: Editing | null;
}

export function SenderQuickbar({
  t,
  agentControlsVisible,
  visibleCommands,
  emptyMessage,
  running,
  sendingId,
  showCommandTooltip,
  hideCommandTooltip,
  setSelectedCommandId,
  sendCommand,
  setContextMenu,
  contextMenu,
  moreButtonRef,
  moreAnchor,
  closeMore,
  setMoreQuery,
  setMoreAnchor,
  stopSending,
  schedule,
  target,
  setTarget,
  allTargetCount,
  openComposer,
  editing,
}: Props) {
  // The bar has no room for the repeat strip, so a running schedule carries its
  // cadence and target here — the target select shows what a new start would
  // use, not what the schedule is already sending to.
  const repeatCadence = schedule
    ? `${t("sender.everyWord")} ${describeEvery(schedule.spec.every)} · ${describeRepeatTarget(
        schedule,
        t,
      )}`
    : "";
  return (
    <div className="panel-header sender-quickbar">
      <div className="panel-title is-sender sender-quick-title">
        <Icon name="send" />
        {t("panel.sender")}
      </div>
      <div
        className="sender-quick-tags"
        aria-label={t("sender.savedCommands")}
        onWheel={(event) => {
          if (event.currentTarget.scrollWidth > event.currentTarget.clientWidth) {
            event.currentTarget.scrollLeft += event.deltaY;
          }
        }}
      >
        {visibleCommands.length === 0 ? (
          <span className="sender-quick-empty">{emptyMessage}</span>
        ) : (
          visibleCommands.map((command) => (
            <div
              className={[
                "sender-command-tag",
                "sender-quick-tag",
                sendingId === command.id ? "is-sending" : "",
                senderColor(command.color) ? "has-color" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              style={senderColorStyle(command.color)}
              key={command.id}
              onContextMenu={(event) => {
                event.preventDefault();
                // The header under the tags has its own dock menu.
                event.stopPropagation();
                hideCommandTooltip();
                setContextMenu({ commandId: command.id, x: event.clientX, y: event.clientY });
              }}
            >
              <button
                type="button"
                className="sender-command-load"
                data-own-tooltip
                aria-label={t("sender.sendAria", { name: command.name, text: command.text })}
                // Not `disabled`: a disabled button swallows the existing
                // right-click shortcut while a command is being sent.
                aria-disabled={running}
                onMouseEnter={(event) => showCommandTooltip(command, event.currentTarget)}
                onMouseLeave={(event) => {
                  if (document.activeElement !== event.currentTarget) hideCommandTooltip();
                }}
                onFocus={(event) => showCommandTooltip(command, event.currentTarget)}
                onBlur={hideCommandTooltip}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  if (running) return;
                  setSelectedCommandId(command.id);
                  void sendCommand(command.text, command.ending, command.id);
                }}
              >
                <Icon name="run-compact" />
                <span>{command.name}</span>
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
          ))
        )}
      </div>
      <button
        ref={moreButtonRef}
        type="button"
        className="sender-quick-button"
        aria-expanded={moreAnchor !== null}
        onClick={() => {
          if (moreAnchor) return closeMore();
          hideCommandTooltip();
          const rect = moreButtonRef.current?.getBoundingClientRect();
          if (!rect) return;
          setMoreQuery("");
          const width = Math.min(340, Math.max(0, window.innerWidth - 16));
          setMoreAnchor({
            left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
            bottom: window.innerHeight - rect.top + 4,
          });
        }}
      >
        {t("sender.more")} <span className="sender-quick-count">{visibleCommands.length}</span>
        <Icon name="chevron-down" />
      </button>
      {running && (
        <button
          type="button"
          className="sender-quick-button is-stop"
          title={t("sender.stopAfterLine")}
          onClick={stopSending}
        >
          <Icon name="debug-stop" />
          {t("sender.stopSending")}
        </button>
      )}
      {schedule && (
        <button
          type="button"
          className="sender-quick-button is-running"
          title={`${t("sender.repeating", {
            text: firstLine(schedule.spec.text),
          })} · ${repeatCadence}`}
          onClick={stopSchedule}
        >
          <Icon name="watch" />
          {t("sender.stopRepeat")} · {describeEvery(schedule.spec.every)}
        </button>
      )}
      <label className="sender-quick-target select-wrap">
        <select
          className="select"
          value={target}
          aria-label={t("sender.targets")}
          onChange={(event) => setTarget(event.target.value as Target)}
        >
          <option value="current">{t("sender.currentSession")}</option>
          <option value="all">{t("sender.allSessions", { count: allTargetCount })}</option>
          <option value="fixed">{t("sender.fixed", { count: allTargetCount })}</option>
        </select>
        <Icon name="chevron-down" className="select-chevron" />
      </label>
      <button type="button" className="sender-quick-button is-primary" onClick={openComposer}>
        <Icon name="add" />
        {editing ? t("sender.continueEditing") : t("sender.new")}
      </button>
      {agentControlsVisible && (
        <button type="button" className="sender-quick-button" onClick={showAgentComposer}>
          <Icon name="edit" />
          {t("agent.prompt")}
        </button>
      )}
      <button
        type="button"
        className="sender-quick-button is-icon"
        title={t("sender.expand")}
        aria-label={t("sender.expand")}
        onClick={openComposer}
      >
        <Icon name="arrow-up" />
      </button>
    </div>
  );
}
