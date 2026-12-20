import { useSyncExternalStore } from "react";
import { errorText } from "./errorInfo";
import { t } from "./i18n";

import { SENDER_REPEAT_KEY } from "./persistKeys";
import {
  type FixedRecipient,
  newStopSignal,
  senderTargetIds,
  sendFixedUnits,
  sendScheduledUnits,
  type StopSignal,
} from "./senderSend";
import { buildUnits, type SendUnit } from "./senderUnits";
import { onTransferStart } from "./terminalOwnership";
import { useStore } from "./store";
import type { LineEnding } from "./types";

// Repeated sending: one command on a timer, for keeping a session alive
// past a server's idle timeout or running a check every few minutes. The
// schedule lives here, outside the Sender panel, so hiding the panel does
// not stop it; the panel shows and stops whatever is running.

/** Seconds between sends, and how many sends in all (0: until stopped). */
export interface RepeatSettings {
  every: number;
  times: number;
}

export const REPEAT_LIMITS = {
  minEvery: 1,
  maxEvery: 86_400,
  maxTimes: 100_000,
} as const;

const REPEAT_KEY = SENDER_REPEAT_KEY;
const DEFAULT_REPEAT: RepeatSettings = { every: 60, times: 0 };

export function clampRepeat(settings: RepeatSettings): RepeatSettings {
  const clamp = (value: number, min: number, max: number) =>
    Math.min(max, Math.max(min, Math.round(Number.isFinite(value) ? value : min)));
  return {
    every: clamp(settings.every, REPEAT_LIMITS.minEvery, REPEAT_LIMITS.maxEvery),
    times: clamp(settings.times, 0, REPEAT_LIMITS.maxTimes),
  };
}

/** The interval and count used last time; a per-browser convenience. */
export function loadRepeatSettings(): RepeatSettings {
  try {
    const raw = localStorage.getItem(REPEAT_KEY);
    if (!raw) return DEFAULT_REPEAT;
    const parsed = JSON.parse(raw) as Partial<RepeatSettings>;
    return clampRepeat({
      every: Number(parsed.every ?? DEFAULT_REPEAT.every),
      times: Number(parsed.times ?? DEFAULT_REPEAT.times),
    });
  } catch {
    return DEFAULT_REPEAT;
  }
}

export function storeRepeatSettings(settings: RepeatSettings): void {
  try {
    localStorage.setItem(REPEAT_KEY, JSON.stringify(clampRepeat(settings)));
  } catch {
    // Storage may be unavailable; the values still apply for this run.
  }
}

interface ScheduleSpec {
  text: string;
  ending: LineEnding;
  /**
   * `all` resolves the open terminal sessions at every tick; `current`
   * pins the session that was active when the schedule started. Fixed
   * schedules retain only the connections reviewed before starting.
   */
  target: "current" | "all" | "fixed";
  recipients?: readonly FixedRecipient[];
  sessionId: string | null;
  /** Seconds between sends. */
  every: number;
  /** Sends in all, 0 for until stopped. */
  times: number;
}

export interface ScheduleState {
  spec: ScheduleSpec;
  sent: number;
  /** Unix milliseconds of the next send, null while one is in progress. */
  nextAt: number | null;
}

interface Active {
  state: ScheduleState;
  units: SendUnit[];
  timer: number | null;
  stop: StopSignal;
  unsubscribe?: () => void;
}

let active: Active | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribeSchedule(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The running schedule; the same object until something about it changes. */
export function getSchedule(): ScheduleState | null {
  return active?.state ?? null;
}

export function useSchedule(): ScheduleState | null {
  return useSyncExternalStore(subscribeSchedule, getSchedule);
}

/**
 * Why a repeat could not start: a sentence the reader's language supplies, or
 * text from a parser that already says what is wrong.
 */
type ScheduleProblem =
  | { key: "sender.emptyRepeat" | "sender.noSession" | "sender.noConnectedTerminals" }
  | { text: string };

/**
 * Starts sending `spec` on its timer, replacing any schedule running. The
 * first send is immediate. Returns a problem with the command, or null.
 */
export function startSchedule(spec: ScheduleSpec): ScheduleProblem | null {
  let units: SendUnit[];
  try {
    units = buildUnits(spec.text, spec.ending);
  } catch (error) {
    return { text: errorText(error) };
  }
  if (units.length === 0) return { key: "sender.emptyRepeat" };
  if (spec.target === "current" && !spec.sessionId) return { key: "sender.noSession" };
  if (spec.target === "fixed" && !spec.recipients?.length)
    return { key: "sender.noConnectedTerminals" };

  stopSchedule();
  const entry: Active = {
    state: { spec, sent: 0, nextAt: null },
    units,
    timer: null,
    stop: newStopSignal(),
  };
  active = entry;
  const setStatus = (message: string) => useStore.getState().setStatus(message);
  if (spec.target === "fixed") {
    // A long interval must not leave a disconnected schedule looking armed.
    const recipients = spec.recipients ?? [];
    const unsubscribeTransfer = onTransferStart((id) => {
      const busy = recipients.find((peer) => peer.id === id);
      if (active !== entry || !busy) return;
      stopSchedule();
      setStatus(t("sender.fixedUnavailable", { label: busy.label }));
    });
    const unsubscribeTabs = useStore.subscribe((state, previous) => {
      if (active !== entry || state.tabs === previous.tabs) return;
      const live = new Set(senderTargetIds(state.tabs, null, "all"));
      const lost = recipients.find(({ id }) => !live.has(id));
      if (!lost) return;
      stopSchedule();
      setStatus(t("sender.fixedUnavailable", { label: lost.label }));
    });
    entry.unsubscribe = () => {
      unsubscribeTransfer();
      unsubscribeTabs();
    };
  }
  notify();

  const tick = async () => {
    if (active !== entry) return;
    entry.timer = null;
    entry.state = { ...entry.state, nextAt: null };
    notify();

    const tabs = useStore.getState().tabs;
    if (spec.target === "current" && !tabs.some((tab) => tab.info.id === spec.sessionId)) {
      stopSchedule();
      setStatus(t("sender.repeatStopped"));
      return;
    }
    // Only a tick that actually wrote to a session counts as one of the
    // repeats. With nothing connected, or every target busy with a transfer,
    // the timer keeps waiting and the count keeps saying what happened.
    let wrote = false;
    let failure: { reason: unknown } | undefined;
    if (spec.target === "fixed") {
      try {
        await sendFixedUnits(spec.recipients ?? [], entry.units, spec.ending, entry.stop);
        wrote = true;
      } catch (error) {
        if (active === entry) {
          stopSchedule();
          setStatus(t("sender.error", { error: errorText(error) }));
        }
        return;
      }
    } else {
      const ids = senderTargetIds(tabs, spec.sessionId, spec.target);
      try {
        ({ wrote, failure } = await sendScheduledUnits(ids, entry.units, spec.ending, entry.stop));
      } catch (reason) {
        failure = { reason };
      }
    }
    if (active !== entry) return;

    const errorStatus = failure ? t("sender.error", { error: errorText(failure.reason) }) : null;
    const sent = wrote ? entry.state.sent + 1 : entry.state.sent;
    if (spec.times > 0 && sent >= spec.times) {
      stopSchedule();
      setStatus(
        errorStatus ??
          t(spec.target === "fixed" ? "sender.fixedRepeatDone" : "sender.repeatDone", {
            count: sent,
          }),
      );
      return;
    }
    if (errorStatus) setStatus(errorStatus);
    const nextAt = Date.now() + spec.every * 1000;
    entry.state = { spec, sent, nextAt };
    notify();
    entry.timer = window.setTimeout(() => void tick(), spec.every * 1000);
  };
  void tick();
  return null;
}

/** Ends the running schedule, abandoning a send in progress between lines. */
export function stopSchedule(): void {
  const entry = active;
  if (!entry) return;
  active = null;
  entry.unsubscribe?.();
  if (entry.timer !== null) window.clearTimeout(entry.timer);
  entry.stop.stop();
  notify();
}
