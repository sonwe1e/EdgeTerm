import type { Dispatch, SetStateAction } from "react";
import type { Translate } from "../../i18n";
import type { RepeatSettings, ScheduleState } from "../../senderSchedule";
import { REPEAT_LIMITS, stopSchedule } from "../../senderSchedule";
import { firstLine } from "../../senderUnits";
import { type LineEnding } from "../../types";
import { Icon } from "../icons";
import { NumericSettingInput } from "../NumericSettingInput";
import { describeEvery } from "./senderShared";

interface Props {
  schedule: ScheduleState | null;
  t: Translate;
  now: number;
  repeat: RepeatSettings;
  setRepeat: Dispatch<SetStateAction<RepeatSettings>>;
  /** The command Start will repeat: the one picked from a row, or the compose box. */
  text: string;
  ending: LineEnding;
  /** True when `text` came from a saved row rather than the compose box. */
  prepared: boolean;
  beginRepeat: (commandText: string, commandEnding: LineEnding) => void;
}

export function SenderRepeat({
  schedule,
  t,
  now,
  repeat,
  setRepeat,
  text,
  ending,
  prepared,
  beginRepeat,
}: Props) {
  return (
    <div
      className={`sender-repeat${schedule ? " is-running" : ""}`}
      role="group"
      aria-label={t("sender.repeat")}
    >
      <Icon name="watch" />
      {schedule ? (
        <>
          {/* The running schedule on one compact line: the command, then the
              cadence and the target it goes to, then how far through it is.
              The command ellipsises first and the meta second, so a narrow
              panel drops text rather than pushing the numbers off the edge. */}
          <span className="sender-repeat-text">
            <code>{firstLine(schedule.spec.text)}</code>
            <span className="sender-repeat-meta">
              {t("sender.everyWord")} {describeEvery(schedule.spec.every)}
              {" · "}
              {schedule.spec.target === "all"
                ? t("sender.allSessionsWord")
                : t("sender.oneSession")}
            </span>
            <span className="sender-repeat-count">
              {schedule.sent}
              {schedule.spec.times > 0 ? `/${schedule.spec.times}` : ""}
            </span>
            {schedule.nextAt !== null && (
              <span className="sender-repeat-next">
                {t("sender.nextIn", {
                  seconds: Math.max(0, Math.ceil((schedule.nextAt - now) / 1000)),
                })}
              </span>
            )}
          </span>
          <button type="button" className="sender-save-btn" onClick={stopSchedule}>
            {t("sender.stop")}
          </button>
        </>
      ) : (
        <>
          {/* Picked from a saved row: name what is about to repeat, because the
              compose box above still holds the draft and Start would otherwise
              run a command the reader cannot see. */}
          {prepared && (
            <span className="sender-repeat-text" title={text}>
              <span className="sender-repeat-meta">{t("sender.repeat")}</span>
              <code>{firstLine(text)}</code>
            </span>
          )}
          <label className="sender-field">
            <span>{t("sender.every")}</span>
            <NumericSettingInput
              aria-label={t("sender.secondsBetween")}
              min={REPEAT_LIMITS.minEvery}
              max={REPEAT_LIMITS.maxEvery}
              value={repeat.every}
              onCommit={(every) => setRepeat({ ...repeat, every })}
            />
            <span>s</span>
            {/* A cadence the session's prompt cannot keep up with: the send
                would land as typeahead rather than one command at a time. */}
            {repeat.every < 5 && (
              <span className="sender-repeat-warning">{t("sender.everyTooFast")}</span>
            )}
          </label>
          <label className="sender-field">
            <span>{t("sender.times")}</span>
            <NumericSettingInput
              aria-label={t("sender.numberOfSends")}
              min={0}
              max={REPEAT_LIMITS.maxTimes}
              value={repeat.times}
              onCommit={(times) => setRepeat({ ...repeat, times })}
            />
            <span>{t("sender.untilStopped")}</span>
          </label>
          {!prepared && <span className="sender-repeat-hint">{t("sender.repeatHint")}</span>}
          <button
            type="button"
            className="sender-save-btn"
            disabled={text.length === 0}
            onClick={() => beginRepeat(text, ending)}
          >
            {t("sender.start")}
          </button>
        </>
      )}
    </div>
  );
}
