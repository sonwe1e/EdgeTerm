import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { transferContext, transferIndeterminate, transferPhase } from "../transferPresentation";
import { errorText } from "../errorInfo";
import * as api from "../api";
import {
  startTransferSubscription,
  transferActive,
  transferBytes,
  useFileTransfers,
  type TransferView,
} from "../fileTransfers";
import { Icon } from "./icons";
import { readTransferOptions, saveTransferOptions, validRateLimitBps } from "../transferSettings";
import { useStore } from "../store";
import { VirtualFileRows } from "./VirtualFileRows";
import { NumericSettingInput } from "./NumericSettingInput";
import { StatusPopover } from "./StatusPopover";
import { focusPopoverTrigger, usePopoverDismiss } from "./usePopoverDismiss";
import { useT } from "../useT";
import type { MessageKey } from "../i18n";

/**
 * Every queue row is exactly this tall, so VirtualFileRows can place a
 * windowed row without measuring it: identity, source/destination, progress
 * and stage/measurements each get a line.
 */
/** Exported for the test that keeps it in step with `.transfer-job`'s height. */
export const JOB_ROW_HEIGHT = 100;
/** A recovery row carries a name line and one metadata line; no progress. */
export const RECOVERY_ROW_HEIGHT = 56;
/** One failed file per line, ellipsised. */
export const FAILURE_ROW_HEIGHT = 24;

/** KiB/s the user typed, or 0 for unlimited; the backend stores bytes per second. */
function rateKib(options: api.TransferOptions): number {
  return Math.round(options.rateLimitBps / 1024);
}

/**
 * Brings a section that opened below the fold — or that the queue has grown
 * past — into the panel's viewport. Without this a reader who clicked a
 * failure count or the header's Clear failed got a section somewhere out of
 * sight and nothing on screen changed.
 */
function revealSection(node: Element | null | undefined) {
  if (node && typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "nearest" });
}

/** The wire status is a stable token; the popover shows a phrase. */
const STATUS_LABEL: Record<string, MessageKey> = {
  queued: "transfer.statusQueued",
  running: "transfer.statusRunning",
  retrying: "transfer.statusRetrying",
  pausing: "transfer.statusPausing",
  paused: "transfer.statusPaused",
  complete: "transfer.statusComplete",
  error: "transfer.statusError",
  cancelled: "transfer.statusCancelled",
  cancelling: "transfer.statusCancelling",
  dismissed: "transfer.dismissed",
};

/** Tones the pill's ink and tint; every tone is a theme token, not a colour. */
const STATUS_TONE: Record<string, string> = {
  queued: "idle",
  running: "active",
  retrying: "active",
  pausing: "active",
  cancelling: "active",
  paused: "paused",
  complete: "done",
  error: "failed",
  cancelled: "idle",
  dismissed: "idle",
};

/**
 * The in-row confirmation for clearing a failed record. It owns its focus:
 * the button that opened it is replaced by this band, so a keyboard user
 * would otherwise land on the document. Cancelling hands focus back to the
 * row that asked.
 */
function ClearFailedConfirm({
  onConfirm,
  onCancel,
}: {
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const confirm = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    confirm.current?.focus();
  }, []);
  return (
    <article
      className="transfer-job is-confirming"
      role="group"
      aria-label={t("transfer.clearFailedQuestion")}
    >
      <div className="transfer-job-head">
        <strong className="transfer-confirm-question">{t("transfer.clearFailedQuestion")}</strong>
        <div className="transfer-job-actions">
          <button ref={confirm} type="button" onClick={onConfirm}>
            {t("transfer.dismiss")}
          </button>
          <button type="button" onClick={onCancel}>
            {t("common.cancel")}
          </button>
        </div>
      </div>
      <p className="transfer-confirm-hint">{t("transfer.clearFailedHint")}</p>
    </article>
  );
}

export function TransferCenter() {
  const t = useT();
  const statusLabel = (status: string) => {
    const key = STATUS_LABEL[status];
    return key ? t(key) : status;
  };
  const records = useFileTransfers((s) => s.jobs);
  const open = useFileTransfers((s) => s.open);
  const setOpen = useFileTransfers((s) => s.setOpen);
  const settingsOpen = useFileTransfers((s) => s.settingsOpen);
  const settings = useRef<HTMLDetailsElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(false);
  const pinButton = useRef<HTMLButtonElement>(null);
  const dock = document.getElementById("transfer-dock");
  usePopoverDismiss(open && !pinned, () => setOpen(false), container);
  // Focus goes into the panel when it opens. It must not move again when the
  // reader toggles one of its sections: collapsing Settings used to steal the
  // caret to the pin button, an unrelated control.
  const focusedOnOpen = useRef(false);
  useEffect(() => {
    if (!open) {
      focusedOnOpen.current = false;
      return;
    }
    if (settingsOpen) {
      settings.current?.querySelector("summary")?.focus();
      settings.current?.scrollIntoView({ block: "nearest" });
      focusedOnOpen.current = true;
    } else if (!focusedOnOpen.current) {
      pinButton.current?.focus();
      focusedOnOpen.current = true;
    }
  }, [open, settingsOpen]);
  const [error, setError] = useState<string | null>(null);
  const [options, setOptions] = useState(readTransferOptions);
  const preferencesRevision = useStore((s) => s.panelPreferencesRevision);
  useEffect(() => setOptions(readTransferOptions()), [preferencesRevision]);
  const [recoverable, setRecoverable] = useState<api.RecoverableTransfer[]>([]);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [failureJob, setFailureJob] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ jobId: string; title: string; text: string } | null>(null);
  const detailInput = useRef<HTMLTextAreaElement>(null);
  const detailTrigger = useRef<HTMLElement | null>(null);
  const failuresRef = useRef<HTMLElement>(null);
  const clearBandRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (detail && open) detailInput.current?.focus();
  }, [detail, open]);
  // Both disclosure surfaces take the keyboard when they appear: the control
  // that opened them may be the one that has just scrolled away.
  useEffect(() => {
    if (!open || !failureJob) return;
    const section = failuresRef.current;
    revealSection(section);
    section?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [open, failureJob]);
  useEffect(() => {
    if (!open || (detail && !records[detail.jobId])) setDetail(null);
  }, [open, records, detail]);
  const closeDetail = () => {
    setDetail(null);
    requestAnimationFrame(() => detailTrigger.current?.focus());
  };
  /** The failed record waiting for its explicit confirmation. */
  const [confirming, setConfirming] = useState<string | null>(null);
  /** The bulk "clear failed" awaiting confirmation. */
  const [bulkClear, setBulkClear] = useState(false);
  /** The bulk "clear interrupted" awaiting confirmation. */
  const [bulkForget, setBulkForget] = useState(false);
  useEffect(() => {
    if (!open || !bulkClear) return;
    const band = clearBandRef.current;
    revealSection(band);
    band?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [open, bulkClear]);
  const recoveryRows = useMemo(
    () => recoverable.map((entry) => ({ ...entry, path: entry.id })),
    [recoverable],
  );
  const failures = failureJob ? records[failureJob]?.failedFiles : undefined;
  const failureRows = useMemo(
    () => (failures ?? []).map((message, index) => ({ path: String(index), message })),
    [failures],
  );
  const alive = useRef(true);
  // Only the newest list request may render: an older response arriving
  // late would re-show an entry the user already resumed or forgot.
  const recoveryRequest = useRef(0);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      ++recoveryRequest.current;
    };
  }, []);
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void startTransferSubscription()
      .then((unlisten) => {
        if (disposed) unlisten();
        else stop = unlisten;
      })
      .catch((e) => {
        if (!disposed) setError(errorText(e));
      });
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);
  const refreshRecoverable = useCallback(() => {
    const request = ++recoveryRequest.current;
    api
      .listRecoverableTransfers()
      .then((found) => {
        if (alive.current && recoveryRequest.current === request) {
          setRecoverable(found);
          setRecoveryError(null);
        }
      })
      .catch((e) => {
        if (alive.current && recoveryRequest.current === request) setRecoveryError(errorText(e));
      });
  }, []);
  // Once on mount: an interrupted transfer waiting to be resumed is worth
  // naming on the status bar, not only inside the popover the user has to
  // open first. `refreshRecoverable` never changes identity, so this is the
  // one startup discovery.
  useEffect(() => {
    refreshRecoverable();
  }, [refreshRecoverable]);
  useEffect(() => {
    if (open) refreshRecoverable();
  }, [open, refreshRecoverable]);
  const recover = async (id: string) => {
    setRecoveryError(null);
    try {
      // Progress ticks ride the channel; full snapshots arrive through the
      // transfer:changed subscription like any other job.
      await api.recoverTransfer(id, () => {});
      if (alive.current) refreshRecoverable();
    } catch (e) {
      if (alive.current) setRecoveryError(errorText(e));
    }
  };
  const forget = async (id: string) => {
    setRecoveryError(null);
    try {
      await api.discardRecoverableTransfer(id);
      if (!alive.current) return;
      ++recoveryRequest.current;
      setRecoverable((found) => found.filter((entry) => entry.id !== id));
      // This row held the Clear that was just pressed. Back to the section's
      // own action, so a reader working down the list stays in it; the
      // job-queue chain is only the fallback once the list is empty.
      focusAfterInterruptedClear();
    } catch (e) {
      if (alive.current) setRecoveryError(errorText(e));
    }
  };
  /**
   * Bulk forget over the interrupted journals. Each discard is local
   * bookkeeping exactly like the single forget, so the results are
   * independent: one refusal keeps the others going, every failure is
   * reported, and each success drops out of the list locally so a late
   * discovery response cannot resurrect it.
   */
  const forgetAll = async () => {
    setBulkForget(false);
    setRecoveryError(null);
    const removed = new Set<string>();
    const problems: string[] = [];
    for (const entry of recoverable) {
      try {
        await api.discardRecoverableTransfer(entry.id);
        removed.add(entry.id);
      } catch (e) {
        problems.push(errorText(e));
      }
    }
    if (problems.length > 0 && alive.current) setRecoveryError(problems.join(" · "));
    if (!alive.current) return;
    ++recoveryRequest.current;
    setRecoverable((found) => found.filter((entry) => !removed.has(entry.id)));
    // The section is gone once the last one is cleared, so the chain's own
    // fallback is what is left.
    focusAfterInterruptedClear();
  };
  const jobs = useMemo(
    () => Object.values(records).sort((a, b) => b.id.localeCompare(a.id)),
    [records],
  );
  const jobRows = useMemo(() => jobs.map((job) => ({ ...job, path: job.id })), [jobs]);
  const active = jobs.filter((j) => transferActive(j.status)).length;
  const failedJobs = useMemo(() => jobs.filter((job) => job.status === "error"), [jobs]);
  // Only a job this app finished cleanly can be cleared without a question:
  // a cancelled job that failed during cleanup still owns remote partials.
  const finishedJobs = useMemo(
    () =>
      jobs.filter((job) => job.status === "complete" || (job.status === "cancelled" && !job.error)),
    [jobs],
  );
  // One line for the whole queue: the rows below carry the per-job detail,
  // and a queue of five files used to ask the reader to add up five bars.
  const queueTotals = useMemo(() => {
    let done = 0;
    let total = 0;
    let transferred = 0;
    let bytes = 0;
    let rate = 0;
    let remaining = 0;
    for (const job of jobs) {
      done += job.completedFiles;
      total += job.totalFiles;
      transferred += job.transferred;
      bytes += job.total;
      if (job.status === "running") rate += job.bytesPerSecond;
      // Only work that will still move counts toward the estimate: a paused,
      // cancelling or finished job's remainder would never arrive.
      if (job.status === "running" || job.status === "queued" || job.status === "retrying") {
        remaining += Math.max(0, job.total - job.transferred);
      }
    }
    return { done, total, transferred, bytes, rate, remaining };
  }, [jobs]);
  const queueEta =
    queueTotals.rate > 0 && queueTotals.remaining > 0
      ? Math.ceil(queueTotals.remaining / queueTotals.rate)
      : null;
  const totalsText = [
    t("transfer.filesCount", { done: queueTotals.done, total: queueTotals.total }),
    `${transferBytes(queueTotals.transferred)} / ${transferBytes(queueTotals.bytes)}`,
    queueTotals.rate > 0 ? `${transferBytes(queueTotals.rate)}/s` : "",
    queueEta !== null ? t("transfer.etaRemaining", { seconds: queueEta }) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  // What the status bar item says. Running work counts first, then failures;
  // an interrupted transfer waiting to be resumed names itself, because the
  // popover that would tell the user is closed until asked for.
  const statusCount =
    active > 0
      ? ` (${active})`
      : failedJobs.length > 0
        ? t("transfer.failedCountParen", { count: failedJobs.length })
        : recoverable.length > 0
          ? ` (${recoverable.length})`
          : "";
  const statusName =
    active > 0 || failedJobs.length > 0 || recoverable.length === 0
      ? t("transfer.transfers")
      : t("transfer.interrupted");
  const statusTitle = [
    t("transfer.backgroundTitle"),
    active > 0 ? ` (${active})` : "",
    failedJobs.length > 0 ? t("transfer.failedCountParen", { count: failedJobs.length }) : "",
    recoverable.length > 0 ? ` · ${t("transfer.interrupted")} (${recoverable.length})` : "",
  ].join("");
  /**
   * The row or the bulk band that held focus is gone once a clear lands, so
   * focus moves to the next failed record, then to the header actions, and
   * only then to the close control. Keyboard users never fall back to the
   * document.
   */
  // Pinned, the panel is portalled into the dock, so the controls are not
  // inside `container` and every query there would miss.
  const panelScope = () => (pinned && dock ? dock : container.current);
  const focusAfterClear = () => {
    requestAnimationFrame(() => {
      const scope = panelScope();
      const next =
        scope?.querySelector<HTMLButtonElement>("[data-clear-failed]") ??
        scope?.querySelector<HTMLButtonElement>(".transfer-head-action") ??
        scope?.querySelector<HTMLButtonElement>(".status-popover-close");
      next?.focus();
    });
  };
  /**
   * After clearing an interrupted record. The list the reader was working
   * down is still there, so its own section action is where the keyboard
   * belongs; the job-queue chain is only the fallback once that list is
   * empty and the section has unmounted.
   */
  const focusAfterInterruptedClear = () => {
    requestAnimationFrame(() => {
      const interrupted = panelScope()?.querySelector<HTMLButtonElement>(
        "[data-clear-interrupted]",
      );
      if (interrupted) {
        interrupted.focus();
        return;
      }
      focusAfterClear();
    });
  };
  const control = async (id: string, action: Parameters<typeof api.controlFileTransfer>[1]) => {
    setError(null);
    // Any control on this job ends a pending clear question: the status it
    // was asked for is about to change.
    setConfirming((current) => (current === id ? null : current));
    try {
      await api.controlFileTransfer(id, action);
      if (action === "pause" || action === "resume") {
        // Pause and Resume are the same control in two states, and the row
        // stops rendering it the moment the backend reports "pausing". Cancel
        // stays for every non-terminal status, so it is where focus goes.
        requestAnimationFrame(() => {
          panelScope()
            ?.querySelector<HTMLButtonElement>(`[data-job-actions="${id}"] button`)
            ?.focus();
        });
      }
      if (action === "dismiss") {
        useFileTransfers.getState().remove(id);
        setFailureJob((current) => (current === id ? null : current));
        focusAfterClear();
      }
    } catch (e) {
      setError(errorText(e));
    }
  };
  /**
   * Clearing a record is local bookkeeping: the row and the backend's journal
   * go, and nothing on the server is touched. A transfer that failed in
   * flight may leave partial files on the server, so this path is only
   * reachable after the explicit in-row confirmation; active jobs never
   * offer it (and the backend refuses them too).
   */
  const clearFailed = async (id: string) => {
    setConfirming(null);
    await control(id, "dismiss");
  };
  /** The header action a bulk question was opened from, once its band closes. */
  const focusHeadAction = () => {
    requestAnimationFrame(() => {
      panelScope()?.querySelector<HTMLButtonElement>(".transfer-head-action")?.focus();
    });
  };
  const cancelConfirm = (id: string) => {
    setConfirming(null);
    // The Clear button that opened the band returns with the row.
    requestAnimationFrame(() => {
      panelScope()?.querySelector<HTMLButtonElement>(`[data-clear-failed="${id}"]`)?.focus();
    });
  };
  /**
   * Bulk clear over the jobs that are safe to clear: results are independent,
   * so one refusal (the job restarted, say) keeps the others going and every
   * failure is reported instead of silently dropping the rest.
   */
  const clearJobs = async (ids: string[]) => {
    setBulkClear(false);
    setError(null);
    const problems: string[] = [];
    for (const id of ids) {
      try {
        await api.controlFileTransfer(id, "dismiss");
        useFileTransfers.getState().remove(id);
      } catch (e) {
        problems.push(errorText(e));
      }
    }
    if (problems.length > 0) setError(problems.join(" · "));
    setFailureJob((current) => (current && ids.includes(current) ? null : current));
    focusAfterClear();
  };
  const headerActions =
    failedJobs.length > 0 || finishedJobs.length > 0 ? (
      <>
        {failedJobs.length > 0 && (
          <button
            type="button"
            className="transfer-head-action"
            onClick={() => {
              setBulkClear(true);
              setConfirming(null);
              setBulkForget(false);
            }}
          >
            {t("transfer.clearFailed")}
          </button>
        )}
        {finishedJobs.length > 0 && (
          <button
            type="button"
            className="transfer-head-action"
            onClick={() => void clearJobs(finishedJobs.map((job) => job.id))}
          >
            {t("transfer.clearFinished")}
          </button>
        )}
      </>
    ) : undefined;
  const jobMeta = (job: TransferView) => {
    // A failure's own message is the one line worth showing; progress numbers
    // on a stopped job explain nothing.
    if (job.error) return job.error.message;
    const parts = [
      t("transfer.filesCount", { done: job.completedFiles, total: job.totalFiles }),
      `${transferBytes(job.transferred)} / ${transferBytes(job.total)}`,
    ];
    const phase = transferPhase(job, t);
    if (job.options.sftpChannels > 1 && job.sftpChannelsUsed != null) {
      parts.unshift(
        t("transfer.channelsUsed", { used: job.sftpChannelsUsed, limit: job.options.sftpChannels }),
      );
    }
    if (phase) parts.unshift(phase);
    if (job.status === "running" && ["transferring", "tar streaming"].includes(job.phase)) {
      if (job.bytesPerSecond > 0) parts.push(`${transferBytes(job.bytesPerSecond)}/s`);
      const eta =
        job.total > job.transferred && job.bytesPerSecond > 0
          ? Math.ceil((job.total - job.transferred) / job.bytesPerSecond)
          : null;
      if (eta !== null) parts.push(t("transfer.etaRemaining", { seconds: eta }));
      if (job.options.rateLimitBps > 0)
        parts.push(t("transfer.rateLimit", { value: transferBytes(job.options.rateLimitBps) }));
    }
    return parts.join(" · ");
  };
  const panel = open ? (
    <StatusPopover
      className={`transfer-center-popover${pinned && dock ? " is-pinned" : ""}`}
      label={t("transfer.transfers")}
      title={t("transfer.transfers")}
      closeLabel={t("transfer.closeTransfers")}
      onClose={() => {
        setOpen(false);
        focusPopoverTrigger(container);
      }}
      actions={
        <>
          {headerActions}
          <button
            ref={pinButton}
            type="button"
            className="transfer-head-action"
            disabled={!dock}
            aria-pressed={pinned}
            onClick={() => setPinned(!pinned)}
          >
            {t(pinned ? "transfer.unpin" : "transfer.pin")}
          </button>
        </>
      }
    >
      {error && (
        <div role="alert" className="status-popover-error">
          {error}
        </div>
      )}
      {bulkClear && failedJobs.length > 0 && (
        <div
          ref={clearBandRef}
          className="transfer-clear-band"
          role="group"
          aria-label={t("transfer.clearFailed")}
        >
          <span className="transfer-clear-question">
            {t("transfer.clearFailedBulk", { count: failedJobs.length })}
          </span>
          <div className="transfer-job-actions">
            <button type="button" onClick={() => void clearJobs(failedJobs.map((job) => job.id))}>
              {t("transfer.dismiss")}
            </button>
            <button
              type="button"
              onClick={() => {
                setBulkClear(false);
                focusHeadAction();
              }}
            >
              {t("common.cancel")}
            </button>
          </div>
          <span className="transfer-clear-hint">{t("transfer.clearFailedHint")}</span>
        </div>
      )}
      {jobs.length === 0 && recoverable.length === 0 && (
        <p className="status-popover-note">{t("transfer.noTransfers")}</p>
      )}
      {jobs.length > 0 && (
        <>
          <p className="transfer-center-total">{totalsText}</p>
          <div className="transfer-center-jobs">
            <VirtualFileRows entries={jobRows} rowHeight={JOB_ROW_HEIGHT} resetKey="transfer-jobs">
              {(job) => {
                if (confirming === job.id && job.status === "error") {
                  return (
                    <ClearFailedConfirm
                      key={job.id}
                      onConfirm={() => void clearFailed(job.id)}
                      onCancel={() => cancelConfirm(job.id)}
                    />
                  );
                }
                const percent =
                  job.status === "complete"
                    ? 100
                    : job.total > 0
                      ? Math.min(100, (job.transferred / job.total) * 100)
                      : 0;
                const meta = jobMeta(job);
                const context = transferContext(job, t);
                const indeterminate = transferIndeterminate(job);
                return (
                  <article className={`transfer-job is-${job.status}`} key={job.id}>
                    <div className="transfer-job-head">
                      <span className={`transfer-status is-${STATUS_TONE[job.status] ?? "idle"}`}>
                        {statusLabel(job.status)}
                      </span>
                      <strong className="transfer-job-name" title={job.name}>
                        {job.name}
                      </strong>
                      <div className="transfer-job-actions" data-job-actions={job.id}>
                        {["queued", "running", "retrying"].includes(job.status) && (
                          <button type="button" onClick={() => void control(job.id, "pause")}>
                            {t("transfer.pause")}
                          </button>
                        )}
                        {job.status === "paused" && (
                          <button type="button" onClick={() => void control(job.id, "resume")}>
                            {t("transfer.resume")}
                          </button>
                        )}
                        {job.status === "error" && (
                          <button type="button" onClick={() => void control(job.id, "retry")}>
                            {t("transfer.retryUnfinished")}
                          </button>
                        )}
                        {job.status === "cancelled" && job.error && (
                          <button type="button" onClick={() => void control(job.id, "cancel")}>
                            {t("transfer.retryCleanup")}
                          </button>
                        )}
                        {!["complete", "cancelled", "cancelling"].includes(job.status) && (
                          <button type="button" onClick={() => void control(job.id, "cancel")}>
                            {t("common.cancel")}
                          </button>
                        )}
                        {["complete", "cancelled"].includes(job.status) && !job.error && (
                          <button type="button" onClick={() => void control(job.id, "dismiss")}>
                            {t("transfer.dismiss")}
                          </button>
                        )}
                        {job.status === "error" && (
                          <button
                            type="button"
                            data-clear-failed={job.id}
                            onClick={() => setConfirming(job.id)}
                          >
                            {t("transfer.dismiss")}
                          </button>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="transfer-job-context"
                      title={context}
                      aria-label={t("transfer.viewRoute", { name: job.name })}
                      onClick={(event) => {
                        detailTrigger.current = event.currentTarget;
                        setDetail({
                          jobId: job.id,
                          title: t("transfer.routeDetails"),
                          text: context,
                        });
                      }}
                    >
                      <span>{context}</span>
                      <Icon name="info" />
                    </button>
                    <div className="transfer-job-progress">
                      <div
                        className={`transfer-job-track${indeterminate ? " is-indeterminate" : ""}`}
                        role="progressbar"
                        aria-label={t("transfer.jobProgress", { name: job.name })}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={indeterminate ? undefined : Math.round(percent)}
                        aria-valuetext={transferPhase(job, t) ?? statusLabel(job.status)}
                      >
                        <span className="transfer-job-bar" style={{ width: `${percent}%` }} />
                      </div>
                      <span className="transfer-job-percent">
                        {indeterminate ? "—" : `${Math.round(percent)}%`}
                      </span>
                    </div>
                    <div className="transfer-job-meta">
                      {job.error ? (
                        // A failure's message is the one thing on the row worth
                        // reading in full, and the row can only ellipsise it.
                        // Opening it in the detail panel makes it selectable
                        // and copyable without a hunt through the popover.
                        <span
                          className="transfer-job-meta-text is-error"
                          role="button"
                          tabIndex={0}
                          title={meta}
                          onClick={(event) => {
                            detailTrigger.current = event.currentTarget;
                            setDetail({
                              jobId: job.id,
                              title: t("transfer.failureDetails"),
                              text: job.error?.message ?? "",
                            });
                          }}
                          onKeyDown={(event) => {
                            if (event.key !== "Enter" && event.key !== " ") return;
                            event.preventDefault();
                            detailTrigger.current = event.currentTarget;
                            setDetail({
                              jobId: job.id,
                              title: t("transfer.failureDetails"),
                              text: job.error?.message ?? "",
                            });
                          }}
                        >
                          {meta}
                        </span>
                      ) : (
                        <span className="transfer-job-meta-text" title={meta}>
                          {meta}
                        </span>
                      )}
                      {job.failedFiles.length > 0 && (
                        <button
                          type="button"
                          className="transfer-job-failures"
                          data-failures-of={job.id}
                          aria-expanded={failureJob === job.id}
                          onClick={() => setFailureJob(failureJob === job.id ? null : job.id)}
                        >
                          {job.failedFiles.length === 1
                            ? t("transfer.failedFilesCountOne")
                            : t("transfer.failedFilesCount", { count: job.failedFiles.length })}
                        </button>
                      )}
                    </div>
                  </article>
                );
              }}
            </VirtualFileRows>
          </div>
        </>
      )}
      {failureJob && records[failureJob] && (
        <section
          ref={failuresRef}
          aria-label={t("transfer.failedFilesSection")}
          className="transfer-failures"
        >
          <div className="transfer-section-head">
            <strong title={records[failureJob].name}>
              {records[failureJob].name}
              {" · "}
              {failureRows.length === 1
                ? t("transfer.failedFilesCountOne")
                : t("transfer.failedFilesCount", { count: failureRows.length })}
            </strong>
            <button
              type="button"
              className="transfer-icon-button"
              aria-label={t("transfer.closeFailedFiles")}
              onClick={() => {
                const jobId = failureJob;
                setFailureJob(null);
                // The list, and this button with it, disappear; the switch
                // that opened it carries aria-expanded and is the way back.
                requestAnimationFrame(() => {
                  panelScope()
                    ?.querySelector<HTMLButtonElement>(`[data-failures-of="${jobId}"]`)
                    ?.focus();
                });
              }}
            >
              <Icon name="close" />
            </button>
          </div>
          <div className="transfer-failure-rows">
            <VirtualFileRows
              entries={failureRows}
              rowHeight={FAILURE_ROW_HEIGHT}
              resetKey={failureJob}
            >
              {(file) => (
                <button
                  type="button"
                  className="transfer-failure-row"
                  title={file.message}
                  aria-label={t("transfer.viewFailure", { name: file.message })}
                  onClick={(event) => {
                    detailTrigger.current = event.currentTarget;
                    setDetail({
                      jobId: failureJob,
                      title: t("transfer.failureDetails"),
                      text: file.message,
                    });
                  }}
                >
                  {file.message}
                </button>
              )}
            </VirtualFileRows>
          </div>
        </section>
      )}
      {detail && (
        <section className="transfer-detail" aria-label={detail.title}>
          <div className="transfer-section-head">
            <strong>{detail.title}</strong>
            <button
              type="button"
              className="transfer-icon-button"
              aria-label={t("transfer.closeDetails")}
              onClick={closeDetail}
            >
              <Icon name="close" />
            </button>
          </div>
          <textarea
            ref={detailInput}
            className="transfer-detail-text"
            aria-label={detail.title}
            readOnly
            value={detail.text}
          />
        </section>
      )}
      {(recoverable.length > 0 || recoveryError) && (
        <section className="transfer-recovery">
          <div className="transfer-section-head">
            <strong>
              {t("transfer.interrupted")}
              {recoverable.length > 0 ? ` (${recoverable.length})` : ""}
            </strong>
            {recoverable.length > 0 && (
              <button
                type="button"
                className="transfer-head-action"
                data-clear-interrupted=""
                onClick={() => {
                  setBulkForget(true);
                  setBulkClear(false);
                  setConfirming(null);
                }}
              >
                {t("transfer.clearInterrupted")}
              </button>
            )}
          </div>
          {bulkForget && recoverable.length > 0 && (
            <div
              className="transfer-clear-band"
              role="group"
              aria-label={t("transfer.clearInterrupted")}
            >
              <span className="transfer-clear-question">
                {t("transfer.clearInterruptedBulk", { count: recoverable.length })}
              </span>
              <div className="transfer-job-actions">
                <button type="button" onClick={() => void forgetAll()}>
                  {t("transfer.dismiss")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBulkForget(false);
                    // The band is about to unmount, so the keyboard it held has
                    // to go back to the action that opened it - not to the
                    // first head action in document order, which is the header's
                    // Pin button.
                    requestAnimationFrame(() =>
                      panelScope()
                        ?.querySelector<HTMLButtonElement>("[data-clear-interrupted]")
                        ?.focus(),
                    );
                  }}
                >
                  {t("common.cancel")}
                </button>
              </div>
              <span className="transfer-clear-hint">{t("transfer.clearFailedHint")}</span>
            </div>
          )}
          <p className="status-popover-note transfer-recovery-note">{t("transfer.recoveryNote")}</p>
          {recoveryError && (
            <div role="alert" className="status-popover-error">
              {recoveryError}
            </div>
          )}
          <div className="transfer-recovery-rows">
            <VirtualFileRows
              entries={recoveryRows}
              rowHeight={RECOVERY_ROW_HEIGHT}
              resetKey="recovery"
            >
              {(entry) => {
                const whom =
                  [entry.username, entry.host].filter(Boolean).join("@") +
                  (entry.port ? `:${entry.port}` : "");
                // An unattributable journal says so once; there is no endpoint or
                // item count it could honestly report.
                const meta = entry.unrecognized
                  ? t("transfer.unrecognized")
                  : [
                      entry.kind,
                      whom || t("transfer.unknownEndpoint"),
                      t("transfer.itemsCount", { count: entry.items }),
                    ]
                      .filter(Boolean)
                      .join(" · ");
                return (
                  <article className="transfer-recovery-row" key={entry.id}>
                    <div className="transfer-recovery-main">
                      <strong title={entry.name}>{entry.name}</strong>
                      <span className="transfer-job-meta-text" title={meta}>
                        {meta}
                      </span>
                    </div>
                    <div className="transfer-job-actions">
                      {!entry.unrecognized && (
                        <button type="button" onClick={() => void recover(entry.id)}>
                          {t("transfer.resume")}
                        </button>
                      )}
                      <button type="button" onClick={() => void forget(entry.id)}>
                        {t("transfer.forget")}
                      </button>
                    </div>
                  </article>
                );
              }}
            </VirtualFileRows>
          </div>
        </section>
      )}
      <details
        className="transfer-settings"
        ref={settings}
        open={settingsOpen}
        onToggle={(event) => useFileTransfers.getState().setSettingsOpen(event.currentTarget.open)}
      >
        <summary>{t("transfer.settings")}</summary>
        <div className="transfer-settings-grid">
          <label title={t("transfer.requestsHint")}>
            {t("transfer.requestsLabel")}
            <NumericSettingInput
              aria-label={t("transfer.requestsLabel")}
              min={1}
              max={32}
              value={options.requests}
              onCommit={(requests) => {
                const next = { ...options, requests };
                setOptions(next);
                saveTransferOptions(next);
              }}
            />
          </label>
          <label title={t("transfer.chunkHint")}>
            {t("transfer.chunkLabel")}
            <NumericSettingInput
              aria-label={t("transfer.chunkLabel")}
              min={16}
              max={256}
              value={options.chunkKib}
              onCommit={(chunkKib) => {
                const next = { ...options, chunkKib };
                setOptions(next);
                saveTransferOptions(next);
              }}
            />
          </label>
          <label title={t("transfer.filesHint")}>
            {t("transfer.filesLabel")}
            <NumericSettingInput
              aria-label={t("transfer.filesLabel")}
              min={1}
              max={32}
              value={options.files}
              onCommit={(files) => {
                const next = { ...options, files };
                setOptions(next);
                saveTransferOptions(next);
              }}
            />
          </label>
          <label title={t("transfer.rateLimitHint")}>
            {t("transfer.rateLimitLabel")}
            <NumericSettingInput
              aria-label={t("transfer.rateLimitLabel")}
              min={0}
              max={1048576}
              value={rateKib(options)}
              onCommit={(kib) => {
                const rateLimitBps = kib * 1024;
                if (!validRateLimitBps(rateLimitBps)) return;
                const next = { ...options, rateLimitBps };
                setOptions(next);
                saveTransferOptions(next);
              }}
            />
          </label>
          <label title={t("transfer.channelsHint")}>
            {t("transfer.channelsLabel")}
            <NumericSettingInput
              aria-label={t("transfer.channelsLabel")}
              min={1}
              max={4}
              value={options.sftpChannels}
              onCommit={(sftpChannels) => {
                const next = { ...options, sftpChannels };
                setOptions(next);
                saveTransferOptions(next);
              }}
            />
          </label>
          <span className="transfer-channel-note">{t("transfer.channelsNote")}</span>
          <label className="transfer-settings-toggle" title={t("transfer.durableHint")}>
            <input
              type="checkbox"
              checked={options.durable}
              onChange={(e) => {
                const next = { ...options, durable: e.target.checked };
                setOptions(next);
                saveTransferOptions(next);
              }}
            />{" "}
            {t("transfer.durableLabel")}
          </label>
          <label className="transfer-settings-toggle" title={t("transfer.tarHint")}>
            <input
              type="checkbox"
              checked={options.tar}
              onChange={(e) => {
                const next = { ...options, tar: e.target.checked };
                setOptions(next);
                saveTransferOptions(next);
              }}
            />{" "}
            {t("transfer.tarLabel")}
          </label>
        </div>
      </details>
    </StatusPopover>
  ) : null;
  return (
    <div className="transfer-center" ref={container}>
      <button
        className={`status-item${failedJobs.length > 0 ? " is-error" : ""}`}
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        title={statusTitle}
      >
        <Icon name="cloud-download" /> {statusName}
        {statusCount}
      </button>
      {pinned && dock ? createPortal(panel, dock) : panel}
    </div>
  );
}
