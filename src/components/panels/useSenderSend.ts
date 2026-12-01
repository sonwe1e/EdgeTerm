import { useEffect, useRef, useState } from "react";
import { errorText } from "../../errorInfo";
import type { Translate } from "../../i18n";
import {
  clampRepeat,
  loadRepeatSettings,
  startSchedule,
  storeRepeatSettings,
  useSchedule,
} from "../../senderSchedule";
import { newStopSignal, sendUnits, type StopSignal } from "../../senderSend";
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

/**
 * The sessions a send may reach. Only a connected terminal takes a line: a tab
 * mid-handshake would receive it inside the login prompt, and a closed one
 * answers with the backend's own error, so both fall to the panel's "no
 * session" message instead. File sessions are never targets — the Sender
 * writes to terminals.
 */
export function senderTargetIds(
  tabs: readonly Tab[],
  activeId: string | null,
  target: Target,
): string[] {
  const eligible = (tab: Tab) => !isFileSession(tab.info.kind) && tab.state === "connected";
  if (target === "all") return tabs.filter(eligible).map((tab) => tab.info.id);
  if (!activeId) return [];
  return tabs.some((tab) => tab.info.id === activeId && eligible(tab)) ? [activeId] : [];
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
  useEffect(() => () => stopRef.current?.stop(), []);

  // Use one eligible-target list for both the actual send and its UI count.
  // The repeating Sender follows the same connected-terminal contract.
  const allTargetIds = senderTargetIds(tabs, activeId, "all");

  const targets = (): string[] => senderTargetIds(tabs, activeId, target);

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
    if (running) return;
    const targetIds = targets();
    if (targetIds.length === 0) {
      // The reader has a session selected; it is simply not one a command can
      // be written to. Saying "no session selected" leaves them looking for a
      // selection they already made.
      const tab = tabs.find((item) => item.info.id === activeId);
      if (target === "all") setStatus(t("sender.noConnectedTerminals"));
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
      const { sent, skipped } = await sendUnits(
        targetIds,
        units,
        commandEnding,
        stop,
        (done, total) => {
          setSentLines(done);
          setTotalLines(total);
        },
      );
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
  const beginRepeat = (commandText: string, commandEnding: LineEnding) => {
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
