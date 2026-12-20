import * as api from "./api";
import { t } from "./i18n";
import type { SendUnit } from "./senderUnits";
import { recipientLabel } from "./sessionPresentation";
import { useStore } from "./store";
import { getController } from "./terminalRegistry";
import { onTransferStart } from "./terminalOwnership";
import type { Tab } from "./storeTypes";
import { isFileSession, type LineEnding } from "./types";

/** Manual sends and scheduled ticks can only reach connected terminals. */
export function senderTargetIds(
  tabs: readonly Tab[],
  activeId: string | null,
  target: "all" | "current",
): string[] {
  return tabs
    .filter(
      (tab) =>
        (target === "all" || (!!activeId && tab.info.id === activeId)) &&
        tab.state === "connected" &&
        !isFileSession(tab.info.kind),
    )
    .map((tab) => tab.info.id);
}

// The Sender's write path, shared by the panel's Run button and the repeat
// schedule (`senderSchedule.ts`). A script goes to a session one line at a
// time: a line the terminal can track (it has a line ending and the shell
// is at a prompt) is followed only once its prompt is back, so `cd` and a
// slow command are done before the next line arrives, instead of the whole
// script landing as typeahead that a password prompt or a pager would eat.

/**
 * Pause between lines the terminal cannot track — no line ending, an
 * agentic CLI holding the terminal, a serial device without a shell — the
 * way a paste is paced for such a device.
 */
const LINE_GAP_MS = 100;
/**
 * Longest wait for a tracked line's prompt before the next line goes
 * anyway: a prompt the heuristics never recognise again must not hang the
 * script, and typeahead is what a plain paste would have done from the
 * start.
 */
const LINE_TIMEOUT_MS = 30_000;

/** Lets a send in progress be abandoned between lines. */
export interface StopSignal {
  readonly stopped: boolean;
  stop(): void;
  readonly promise: Promise<void>;
}

export function newStopSignal(): StopSignal {
  let stopped = false;
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    get stopped() {
      return stopped;
    },
    stop() {
      stopped = true;
      resolve();
    },
    promise,
  };
}

const busy = new Set<string>();

export interface FixedRecipient {
  readonly id: string;
  readonly generation: string;
  readonly label: string;
}

/** Capture before the confirmation dialog. Never rebuild the list after the user reviews it. */
export function captureSenderRecipients(tabs: readonly Tab[]): FixedRecipient[] {
  const eligible = new Set(senderTargetIds(tabs, null, "all"));
  return tabs
    .filter((tab) => eligible.has(tab.info.id))
    .map((tab) => {
      const { id } = tab.info;
      const label = recipientLabel(tab);
      const generation = api.sessionGeneration(id);
      if (!generation) throw new Error(t("sender.fixedUnavailable", { label }));
      return { id, generation, label };
    });
}

/** Fixed sends advance one line at a time across the whole group. No automatic retries. */
export async function sendFixedUnits(
  recipients: readonly FixedRecipient[],
  units: SendUnit[],
  ending: LineEnding,
  stop: StopSignal,
  onProgress?: (sent: number, total: number) => void,
): Promise<void> {
  if (!recipients.length) throw new Error(t("sender.noConnectedTerminals"));
  const owned = new Set<string>();
  const unsubscribe = onTransferStart((id) => {
    if (owned.has(id)) stop.stop();
  });
  try {
    for (let index = 0; index < units.length && !stop.stopped; index++) {
      const live = new Set(senderTargetIds(useStore.getState().tabs, null, "all"));
      for (const { id, generation, label } of recipients) {
        if (
          !generation ||
          !live.has(id) ||
          api.sessionGeneration(id) !== generation ||
          getController(id)?.isTransferActive() ||
          (index === 0 && busy.has(id))
        ) {
          throw new Error(t("sender.fixedUnavailable", { label }));
        }
        if (index === 0) {
          busy.add(id);
          owned.add(id);
        }
      }
      const unit = units[index];
      const tracked = recipients.map(({ id }) => trackLine(id, unit, ending));
      // Validate all generations under one backend lock before the first enqueue.
      // A disconnect during dispatch still leaves the batch outcome uncertain.
      try {
        await api.writeFixedSessions(
          recipients.map(({ id, generation }) => [id, generation]),
          unit,
        );
      } catch {
        for (const controller of tracked) controller?.cancelCommandSent();
        throw new Error(t("sender.fixedFailed", { line: index + 1 }));
      }
      onProgress?.(index + 1, units.length);
      if (index + 1 < units.length && !stop.stopped) {
        await Promise.race([
          Promise.all(
            tracked.map((controller) =>
              controller ? controller.waitForCommand(LINE_TIMEOUT_MS) : delay(LINE_GAP_MS),
            ),
          ),
          stop.promise,
        ]);
      }
    }
  } finally {
    unsubscribe();
    for (const id of owned) busy.delete(id);
  }
}

interface SendOutcome {
  sent: string[];
  /** Sessions left out: a file transfer or another send owned them. */
  skipped: string[];
}

/**
 * Writes `units` to each session in `ids`, in order per session and all
 * sessions in parallel. A session with a transfer or a send in progress is
 * skipped rather than interleaved. Rejects with the first write failure.
 *
 * `onProgress` fires once per line as it goes out, with how many lines have
 * been written and how many the script holds. It reports the furthest line
 * any session has reached, so a send to several sessions shows one number
 * rather than one per session.
 */
export async function sendUnits(
  ids: string[],
  units: SendUnit[],
  ending: LineEnding,
  stop: StopSignal,
  onProgress?: (sent: number, total: number) => void,
): Promise<SendOutcome> {
  const { sent, skipped, pending } = startSend(ids, units, ending, stop, onProgress);
  // Settle every session before reporting: rejecting on the first failure left
  // the panel with no stop signal while the other sessions were still writing.
  const results = await Promise.allSettled(pending);
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw (failure as PromiseRejectedResult).reason;
  return { sent, skipped };
}

/** Wait for the whole tick so repeats count writes even when a sibling fails first. */
export async function sendScheduledUnits(
  ids: string[],
  units: SendUnit[],
  ending: LineEnding,
  stop: StopSignal,
): Promise<{ wrote: boolean; failure: { reason: unknown } | undefined }> {
  let wrote = false;
  const { pending } = startSend(ids, units, ending, stop, () => {
    wrote = true;
  });
  const results = await Promise.allSettled(pending);
  return { wrote, failure: results.find((result) => result.status === "rejected") };
}

function startSend(
  ids: string[],
  units: SendUnit[],
  ending: LineEnding,
  stop: StopSignal,
  onProgress?: (sent: number, total: number) => void,
) {
  const sent: string[] = [];
  const skipped: string[] = [];
  for (const id of new Set(ids)) {
    if (busy.has(id) || getController(id)?.isTransferActive()) skipped.push(id);
    else sent.push(id);
  }
  for (const id of sent) busy.add(id);
  let reached = 0;
  const pending = sent.map((id) =>
    sendSequence(id, units, ending, stop, (index) => {
      reached = Math.max(reached, index + 1);
      onProgress?.(reached, units.length);
    }).finally(() => busy.delete(id)),
  );
  return { sent, skipped, pending };
}

async function sendSequence(
  id: string,
  units: SendUnit[],
  ending: LineEnding,
  stop: StopSignal,
  onLine?: (index: number) => void,
): Promise<void> {
  for (let index = 0; index < units.length; index += 1) {
    if (stop.stopped) return;
    const unit = units[index];
    const tracked = trackLine(id, unit, ending);
    try {
      await api.writeSession(id, unit);
    } catch (error) {
      tracked?.cancelCommandSent();
      throw error;
    }
    onLine?.(index);
    if (index === units.length - 1) return;
    await Promise.race([
      tracked ? tracked.waitForCommand(LINE_TIMEOUT_MS) : delay(LINE_GAP_MS),
      stop.promise,
    ]);
  }
}

function trackLine(id: string, unit: SendUnit, ending: LineEnding) {
  const controller = getController(id);
  // Register before writing so the visible prompt becomes the completion signature.
  return ending !== "none" && controller?.noteCommandSent(unit) ? controller : undefined;
}

const delay = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
