import { useEffect, useRef, useState } from "react";
import { errorText } from "../../errorInfo";
import type { Translate } from "../../i18n";
import { ask } from "../../nativeDialog";
import {
  clampRepeat,
  loadRepeatSettings,
  startSchedule,
  storeRepeatSettings,
  useSchedule,
} from "../../senderSchedule";
import {
  captureSenderRecipients,
  type FixedRecipient,
  newStopSignal,
  senderTargetIds,
  sendFixedUnits,
  sendUnits,
  type StopSignal,
} from "../../senderSend";
import { buildUnits, type SendUnit } from "../../senderUnits";
import type { Tab } from "../../store";
import { useStore } from "../../store";
import { isFileSession, type LineEnding } from "../../types";
import { Target } from "./senderShared";

interface Options {
  tabs: Tab[];
  activeId: string | null;
  setStatus: (status: string) => void;
  t: Translate;
  activeTab: Tab | undefined;
}

export function useSenderSend({ tabs, activeId, setStatus, t, activeTab }: Options) {
  const [target, setTarget] = useState<Target>("current");
  const [running, setRunning] = useState(false);
  // Which saved command is on its way out, and how far through its lines.
  // The quickbar marks that command's tag; the compose row reads the counter.
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [sentLines, setSentLines] = useState(0);
  const [totalLines, setTotalLines] = useState(0);
  // Repeat: the strip under the compose row and its settings. The schedule
  // itself lives outside the panel (`senderSchedule.ts`), so hiding the
  // panel does not stop a keepalive; the strip shows and stops it.
  const [repeatOpen, setRepeatOpen] = useState(false);
  const [repeat, setRepeat] = useState(loadRepeatSettings);
  /**
   * The saved command the strip is about to repeat. A menu entry used to start
   * the schedule on the spot with the stored interval, count and target, so the
   * first send went out before the reader had seen any of them; the strip now
   * opens pre-filled and waits for Start.
   */
  const [repeatDraft, setRepeatDraft] = useState<{ text: string; ending: LineEnding } | null>(null);
  const preferencesRevision = useStore((s) => s.panelPreferencesRevision);
  useEffect(() => {
    setRepeat(loadRepeatSettings());
  }, [preferencesRevision]);
  const schedule = useSchedule();
  const [now, setNow] = useState(() => Date.now());
  /** Abandons the send in progress between its lines. */
  const stopRef = useRef<StopSignal | null>(null);

  // The countdown to the next scheduled send.
  useEffect(() => {
    if (!schedule) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [schedule]);

  // A manual send does not outlive the panel; a schedule does.
  const review = useRef<symbol | null>(null);
  useEffect(
    () => () => {
      review.current = null;
      stopRef.current?.stop();
    },
    [],
  );

  // Use one eligible-target list for both the actual send and its UI count.
  // The repeating Sender follows the same connected-terminal contract.
  const allTargetIds = senderTargetIds(tabs, activeId, "all");

  const reviewFixed = async (repeating: boolean): Promise<FixedRecipient[] | null> => {
    if (review.current) return null;
    const request = Symbol();
    review.current = request;
    try {
      const recipients = captureSenderRecipients(tabs);
      if (!recipients.length) {
        setStatus(t("sender.noConnectedTerminals"));
        return null;
      }
      const confirmed = await ask(
        t(repeating ? "sender.fixedReviewRepeat" : "sender.fixedReview", {
          count: recipients.length,
          list: recipients.map(({ label }) => label).join("\n"),
        }),
        { kind: "warning", title: t("sender.fixedTitle"), cancelLabel: t("common.cancel") },
      );
      return confirmed && review.current === request ? recipients : null;
    } catch (error) {
      setStatus(t("sender.error", { error: errorText(error) }));
      return null;
    } finally {
      if (review.current === request) review.current = null;
    }
  };

  /**
   * Sends `commandText`. `commandId` names the saved command it came from, so
   * the quickbar can mark that tag while the send is in flight; a typed
   * command leaves it null and only the compose row's counter shows.
   */
  const sendCommand = async (
    commandText: string,
    commandEnding: LineEnding,
    commandId?: string,
  ) => {
    if (running || review.current) return;
    const targetIds = target === "fixed" ? allTargetIds : senderTargetIds(tabs, activeId, target);
    if (targetIds.length === 0) {
      // The reader has a session selected; it is simply not one a command can
      // be written to. Saying "no session selected" leaves them looking for a
      // selection they already made.
      const tab = tabs.find((item) => item.info.id === activeId);
      if (target !== "current") setStatus(t("sender.noConnectedTerminals"));
      else if (!tab) setStatus(t("sender.noSession"));
      else if (isFileSession(tab.info.kind)) setStatus(t("snippets.needsShell"));
      else setStatus(t("sender.noConnectedTerminals"));
      return;
    }

    const units: SendUnit[] = buildUnits(commandText, commandEnding);
    if (units.length === 0) return;

    const stop = newStopSignal();
    stopRef.current = stop;
    setRunning(true);
    setSendingId(commandId ?? null);
    setSentLines(0);
    setTotalLines(units.length);
    try {
      const progress = (done: number, total: number) => {
        setSentLines(done);
        setTotalLines(total);
      };
      if (target === "fixed") {
        const recipients = await reviewFixed(false);
        if (!recipients || stop.stopped) return;
        await sendFixedUnits(recipients, units, commandEnding, stop, progress);
        setStatus(
          stop.stopped
            ? t("sender.fixedStopped")
            : t("sender.fixedQueued", { count: recipients.length }),
        );
        return;
      }
      const { sent, skipped } = await sendUnits(targetIds, units, commandEnding, stop, progress);
      if (sent.length === 0) {
        setStatus(t("sender.blocked"));
      } else if (stop.stopped) {
        setStatus(t("sender.stopped"));
      } else {
        const what =
          units.length > 1
            ? t("sender.sentLines", { count: units.length })
            : t("sender.sentCommand");
        setStatus(
          skipped.length === 0
            ? t("sender.sentOnly", { what })
            : t(skipped.length === 1 ? "sender.skippedOneSession" : "sender.sentSkipped", {
                what,
                count: skipped.length,
              }),
        );
      }
    } catch (e) {
      setStatus(t("sender.error", { error: errorText(e) }));
    } finally {
      stopRef.current = null;
      setRunning(false);
      setSendingId(null);
      setSentLines(0);
      setTotalLines(0);
    }
  };

  const stopSending = () => stopRef.current?.stop();

  /** Starts repeating a command with the strip's interval and count. */
  const beginRepeat = async (commandText: string, commandEnding: LineEnding) => {
    if (review.current) return;
    const recipients = target === "fixed" ? await reviewFixed(true) : undefined;
    if (recipients === null) return;
    const settings = clampRepeat(repeat);
    setRepeat(settings);
    storeRepeatSettings(settings);
    const sessionId =
      target === "current" && activeTab && !isFileSession(activeTab.info.kind)
        ? activeTab.info.id
        : null;
    const problem = startSchedule({
      text: commandText,
      ending: commandEnding,
      target,
      recipients,
      sessionId,
      every: settings.every,
      times: settings.times,
    });
    if (problem) {
      setStatus(
        t("sender.scheduleProblem", { problem: "key" in problem ? t(problem.key) : problem.text }),
      );
      return;
    }
    setRepeatDraft(null);
    setRepeatOpen(true);
  };

  /**
   * Opens the strip for `commandText` without sending anything: the reader
   * checks the interval, count and target, then presses Start.
   */
  const prepareRepeat = (commandText: string, commandEnding: LineEnding) => {
    setRepeatOpen(true);
    setRepeatDraft({ text: commandText, ending: commandEnding });
  };

  /** Drops the pre-filled command; Start goes back to the compose box. */
  const clearRepeatDraft = () => setRepeatDraft(null);

  return {
    running,
    sendingId,
    sentLines,
    totalLines,
    sendCommand,
    stopSending,
    schedule,
    target,
    setTarget,
    allTargetCount: allTargetIds.length,
    repeatOpen,
    setRepeatOpen,
    now,
    repeat,
    setRepeat,
    beginRepeat,
    repeatDraft,
    prepareRepeat,
    clearRepeatDraft,
  };
}
