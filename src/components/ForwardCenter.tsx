import { memo, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { errorText } from "../errorInfo";
import * as api from "../api";
import { endpoint } from "../forwardRoute";
import { transferBytes } from "../fileTransfers";
import { tabTitle, useActiveTab, useStore } from "../store";
import { ask } from "../nativeDialog";
import { StatusPopover } from "./StatusPopover";
import { focusPopoverTrigger, usePopoverDismiss } from "./usePopoverDismiss";
import { useT } from "../useT";
import type { MessageKey } from "../i18n";
import { localTunnelAddress, remotePreview, type RemoteService } from "../remotePreview";
import { writeSystemClipboard } from "../systemClipboard";
import { ForwardServices, type ServiceAction } from "./ForwardServices";

const defaults: api.PortForwardSpec = {
  direction: "local",
  listenHost: "127.0.0.1",
  listenPort: 0,
  targetHost: "127.0.0.1",
  targetPort: 8080,
};
const DIRECTIONS: readonly api.PortForwardSpec["direction"][] = ["local", "remote", "dynamic"];
const DIRECTION_LABEL: Record<api.PortForwardSpec["direction"], MessageKey> = {
  local: "forward.dirLocal",
  remote: "forward.dirRemote",
  dynamic: "forward.dirDynamic",
};
const DIRECTION_BADGE: Record<api.PortForwardSpec["direction"], MessageKey> = {
  local: "forward.badgeLocal",
  remote: "forward.badgeRemote",
  dynamic: "forward.badgeDynamic",
};
const STATUS_LABEL: Record<string, MessageKey> = {
  starting: "forward.statusStarting",
  listening: "forward.statusListening",
  stopping: "forward.statusStopping",
  stopped: "forward.statusStopped",
  error: "forward.statusError",
};
const active = (row: api.PortForward) => ["starting", "listening", "stopping"].includes(row.status);
const loopback = (host: string) => ["127.0.0.1", "::1", "localhost"].includes(host.toLowerCase());

interface Props {
  onSaveSession?: (id: string, forward: api.PortForwardSpec) => void;
}

export const ForwardCenter = memo(function ForwardCenter({ onSaveSession }: Props) {
  const t = useT();
  const statusLabel = (status: string) => {
    const key = STATUS_LABEL[status];
    return key ? t(key) : status;
  };
  const tab = useActiveTab();
  const owner = tab?.info.id;
  const eligible =
    tab?.state === "connected" && (tab.info.kind === "ssh" || tab.info.kind === "sftp");
  const profile = useStore((state) =>
    state.profiles.find((item) => item.id === tab?.info.profileId),
  );
  const [open, setOpen] = useState(false);
  const tabs = useStore((state) => (open ? state.tabs : null));
  const container = useRef<HTMLDivElement>(null);
  usePopoverDismiss(open, () => setOpen(false), container);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [rows, setRows] = useState<api.PortForward[]>([]);
  const [spec, setSpec] = useState(defaults);
  const [customOpen, setCustomOpen] = useState(false);
  const customId = useId();
  const targetPortInput = useRef<HTMLInputElement>(null);
  const [saveDraft, setSaveDraft] = useState<{
    id: string;
    name: string;
    listenPort: string;
  } | null>(null);
  const saveNameInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const mutation = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  useEffect(() => {
    setSpec(defaults);
    setCustomOpen(false);
    setSaveDraft(null);
    setError(null);
    setNotice(null);
    setBusy(false);
    ++mutation.current;
  }, [owner, eligible]);
  const saveId = saveDraft?.id;
  useEffect(() => {
    if (saveId) saveNameInput.current?.focus();
  }, [saveId]);
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const found = await api.listPortForwards();
        if (!disposed) setRows(found);
      } catch (e) {
        if (!disposed) setError(errorText(e));
      } finally {
        if (!disposed) timer = setTimeout(poll, open ? 1000 : 4000);
      }
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [open, visible, refresh]);
  const perform = async (operation: () => Promise<unknown>, onSuccess?: () => void) => {
    const version = ++mutation.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const message = await operation();
      if (mounted.current && mutation.current === version) {
        if (typeof message === "string") setNotice(message);
        onSuccess?.();
      }
    } catch (e) {
      if (mounted.current && mutation.current === version) setError(errorText(e));
    } finally {
      if (mounted.current && mutation.current === version) {
        setRefresh((value) => value + 1);
        setBusy(false);
      }
    }
  };
  const count = rows.filter(active).length;
  // A tunnel that failed — including one a login tried to restore — used to be
  // visible only after opening the popover; the button said nothing. The count
  // is a running one, so failures get their own word beside it.
  const failed = rows.filter((row) => row.status === "error").length;
  const badge = [
    count ? String(count) : "",
    failed ? t("forward.failedCount", { count: failed }) : "",
  ]
    .filter(Boolean)
    .join(", ");
  const dynamic = spec.direction === "dynamic";
  const valid =
    spec.listenHost.trim().length > 0 &&
    Number.isInteger(spec.listenPort) &&
    spec.listenPort >= 0 &&
    spec.listenPort <= 65535 &&
    (dynamic ||
      ((spec.targetHost?.trim().length ?? 0) > 0 &&
        Number.isInteger(spec.targetPort) &&
        (spec.targetPort ?? 0) >= 1 &&
        (spec.targetPort ?? 0) <= 65535));
  const auto = t("forward.autoPort");
  const savedForwards = (profile ?? tab?.profile)?.forwards ?? [];
  const orderedRows = [
    ...rows.filter((row) => row.owner === owner),
    ...rows.filter((row) => row.owner !== owner),
  ];
  const saveRow = saveDraft && rows.find((row) => row.id === saveDraft.id && row.owner === owner);
  const listenPort = Number(saveDraft?.listenPort ?? 0);
  const validSavedPort = Number.isInteger(listenPort) && listenPort >= 0 && listenPort <= 65535;

  const accessService = (service: RemoteService, action: ServiceAction) => {
    if (!eligible || !owner || busy) return;
    void perform(async () => {
      const tunnel = await remotePreview().ensureTunnel(owner, service);
      if (action === "open") {
        const url = await remotePreview().openTunnel(tunnel);
        return t("status.linkOpened", { url });
      }
      const address = localTunnelAddress(tunnel);
      await writeSystemClipboard(address);
      return t("forward.localAddressCopied", { address });
    });
  };

  const configureService = (service: RemoteService) => {
    setSpec({
      ...spec,
      direction: dynamic ? "local" : spec.direction,
      targetHost: service.targetHost,
      targetPort: service.targetPort,
    });
    setCustomOpen(true);
    requestAnimationFrame(() => {
      if (useStore.getState().activeId === owner) targetPortInput.current?.focus();
    });
  };

  const editSavedTunnel = (row: api.PortForward) => {
    const rules = savedForwards.filter(
      (rule) =>
        rule.direction === "local" &&
        rule.listenHost === row.spec.listenHost &&
        rule.targetHost === row.spec.targetHost &&
        rule.targetPort === row.spec.targetPort,
    );
    const rule =
      rules.find((item) => item.listenPort === row.requestedListenPort) ??
      (rules.length === 1 ? rules[0] : undefined);
    setSaveDraft({
      id: row.id,
      name: rule?.name ?? row.spec.name ?? "",
      listenPort: String((rule?.listenPort ?? row.requestedListenPort) || ""),
    });
  };

  const saveTunnel = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !owner ||
      !saveDraft ||
      !saveRow ||
      saveRow.status !== "listening" ||
      !validSavedPort ||
      busy
    )
      return;
    if (!profile) {
      if (!onSaveSession) return;
      onSaveSession(owner, { ...saveRow.spec, name: saveDraft.name.trim() || null, listenPort });
      setSaveDraft(null);
      setOpen(false);
      return;
    }
    void perform(
      async () => {
        const saved = await api.savePortForward(saveRow.id, profile.id, saveDraft.name, listenPort);
        useStore.setState((state) => ({
          profiles: state.profiles.map((item) => (item.id === saved.id ? saved : item)),
        }));
        return t("forward.savedToConnection");
      },
      () => setSaveDraft(null),
    );
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!eligible || !owner || !valid || busy) return;
    void perform(() =>
      api.startPortForward(
        owner,
        dynamic
          ? {
              direction: "dynamic",
              listenHost: spec.listenHost.trim(),
              listenPort: spec.listenPort,
            }
          : {
              ...spec,
              listenHost: spec.listenHost.trim(),
              targetHost: (spec.targetHost ?? "").trim(),
            },
      ),
    );
  };
  return (
    <div className="forward-center" ref={container}>
      <button
        type="button"
        className="status-item"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {t("forward.tunnels")}
        {badge ? ` (${badge})` : ""}
      </button>
      {open && (
        <StatusPopover
          className="forward-popover"
          label={t("forward.sshPortForwarding")}
          title={t("forward.sshPortForwarding")}
          closeLabel={t("forward.closeTunnels")}
          onClose={() => {
            setOpen(false);
            focusPopoverTrigger(container);
          }}
        >
          {error && (
            <div role="alert" className="status-popover-error">
              {error}
            </div>
          )}
          {notice && (
            <p role="status" className="status-popover-note forward-feedback">
              {notice}
            </p>
          )}
          {eligible && owner && tab ? (
            <ForwardServices
              key={owner}
              owner={owner}
              title={tabTitle(tab) || tab.info.address}
              address={tab.info.address}
              visible={visible}
              busy={busy}
              saved={savedForwards}
              onAccess={accessService}
              onConfigure={configureService}
            />
          ) : (
            <p className="status-popover-note">{t("forward.connectHint")}</p>
          )}
          {saveDraft && saveRow && eligible && (
            <form
              className="status-popover-section forward-save"
              aria-label={t("forward.saveToConnection")}
              onSubmit={saveTunnel}
            >
              <strong>{t("forward.saveToConnection")}</strong>
              <div className="forward-save-fields">
                <label>
                  <span>{t("forward.saveName")}</span>
                  <input
                    ref={saveNameInput}
                    value={saveDraft.name}
                    onChange={(event) => setSaveDraft({ ...saveDraft, name: event.target.value })}
                  />
                </label>
                <label>
                  <span>{t("forward.listenerPortAria")}</span>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={saveDraft.listenPort}
                    placeholder={auto}
                    onChange={(event) =>
                      setSaveDraft({ ...saveDraft, listenPort: event.target.value })
                    }
                  />
                </label>
              </div>
              <p className="status-popover-note">{t("forward.saveOnReconnect")}</p>
              <div className="forward-service-actions">
                <button
                  type="submit"
                  disabled={busy || !validSavedPort || saveRow.status !== "listening"}
                >
                  {t("common.save")}
                </button>
                <button type="button" onClick={() => setSaveDraft(null)}>
                  {t("common.cancel")}
                </button>
              </div>
            </form>
          )}
          {orderedRows.length > 0 && (
            <div className="forward-list forward-jobs" key={`jobs-${owner}`}>
              {orderedRows.map((row) => {
                const local = row.spec.direction === "local";
                const listening = row.status === "listening";
                const current = eligible && row.owner === owner;
                const { targetHost, targetPort } = row.spec;
                const target = endpoint(row.spec.targetHost ?? "", row.spec.targetPort ?? 0, auto);
                const tabOwner = tabs?.find((item) => item.info.id === row.owner);
                const connection = row.targetConnection;
                const conflict = local && row.status === "error" && row.localPortInUse;
                const listenerError = conflict
                  ? t("forward.localPortInUse", { port: row.requestedListenPort })
                  : row.error;
                const remoteStatus =
                  connection?.status === "failed"
                    ? t("forward.remoteConnectionFailed", { target, error: connection.error })
                    : connection
                      ? t("forward.remoteConnected")
                      : t("forward.remoteNotChecked");
                return (
                  <article className="forward-job" key={row.id}>
                    <div className="forward-job-head">
                      <span className="forward-job-badge">
                        {t(DIRECTION_BADGE[row.spec.direction])}
                      </span>
                      <span className={`forward-job-status is-${row.status}`}>
                        <span className="forward-job-dot" aria-hidden="true" />
                        {local && listening ? t("forward.localListening") : statusLabel(row.status)}
                      </span>
                      <button
                        type="button"
                        className="forward-job-action"
                        disabled={busy || row.status === "stopping"}
                        onClick={() =>
                          void perform(async () => {
                            if (active(row)) return api.stopPortForward(row.id);
                            if (
                              row.status === "error" &&
                              !(await ask(t("forward.removeFailedConfirm", { name: row.address }), {
                                title: t("forward.removeFailedTitle"),
                                kind: "warning",
                                okLabel: t("forward.removeTunnel"),
                                cancelLabel: t("common.cancel"),
                              }))
                            ) {
                              return;
                            }
                            return api.removePortForward(row.id);
                          })
                        }
                      >
                        {active(row) ? t("forward.stopTunnel") : t("forward.removeTunnel")}
                      </button>
                    </div>
                    <div className="forward-route">
                      <span>{endpoint(row.spec.listenHost, row.spec.listenPort, auto)}</span>
                      <span aria-hidden="true">→</span>
                      <span>
                        {row.spec.direction === "dynamic" ? t("forward.socksProxy") : target}
                      </span>
                    </div>
                    <div className="forward-job-footer">
                      <span className="forward-job-address" title={row.address}>
                        {[tabOwner && tabTitle(tabOwner), row.address].filter(Boolean).join(" · ")}
                      </span>
                      <span className="forward-job-stats">
                        {row.connections > 0 && (
                          <span>
                            {row.connections === 1
                              ? t("forward.connectionOne")
                              : t("forward.connections", { count: row.connections })}
                          </span>
                        )}
                        {(row.sentBytes > 0 || row.receivedBytes > 0) && (
                          <span title={t("forward.trafficTitle")}>
                            ↑ {transferBytes(row.sentBytes)} ↓ {transferBytes(row.receivedBytes)}
                          </span>
                        )}
                      </span>
                    </div>
                    {row.spec.name && <strong className="forward-job-name">{row.spec.name}</strong>}
                    {listenerError && (
                      <p
                        className="forward-job-result status-popover-error"
                        title={row.error ?? undefined}
                      >
                        {listenerError}
                      </p>
                    )}
                    {local && listening && (
                      <p
                        className={`forward-job-result${connection?.status === "failed" ? " status-popover-error" : ""}`}
                      >
                        {remoteStatus}
                      </p>
                    )}
                    {current && local && listening && (
                      <div className="forward-service-actions">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void perform(() => remotePreview().checkTarget(row))}
                        >
                          {t(
                            connection?.status === "failed"
                              ? "forward.retryTarget"
                              : "forward.checkTarget",
                          )}
                        </button>
                        {(profile || onSaveSession) && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => editSavedTunnel(row)}
                          >
                            {t("forward.saveToConnection")}
                          </button>
                        )}
                      </div>
                    )}
                    {current && conflict && targetHost && targetPort && (
                      <div className="forward-service-actions">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void perform(async () => {
                              const alternate = await remotePreview().ensureTunnel(
                                row.owner,
                                {
                                  targetHost,
                                  targetPort,
                                },
                                { automatic: true },
                              );
                              return t("forward.localAddressReady", {
                                address: localTunnelAddress(alternate),
                              });
                            })
                          }
                        >
                          {t("forward.temporaryPort")}
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
          {eligible && owner && (
            <div className="status-popover-section">
              <button
                type="button"
                className="forward-custom-toggle"
                aria-expanded={customOpen}
                aria-controls={customId}
                onClick={() => setCustomOpen(!customOpen)}
              >
                {t("forward.customTunnel")}
              </button>
              <div id={customId} hidden={!customOpen}>
                <form className="forward-form" onSubmit={submit}>
                  <fieldset className="forward-directions">
                    <legend className="sr-only">{t("forward.directionAria")}</legend>
                    {DIRECTIONS.map((direction) => (
                      <label key={direction} className="forward-direction">
                        <input
                          type="radio"
                          name="forward-direction"
                          value={direction}
                          checked={spec.direction === direction}
                          onChange={() => setSpec({ ...spec, direction })}
                        />
                        <span>{t(DIRECTION_LABEL[direction])}</span>
                      </label>
                    ))}
                  </fieldset>
                  <div className="forward-endpoints">
                    <div className="forward-endpoint" aria-hidden="true">
                      <span />
                      <span className="forward-column">{t("forward.hostColumn")}</span>
                      <span className="forward-column">{t("forward.portColumn")}</span>
                    </div>
                    <div className="forward-endpoint">
                      <span className="forward-endpoint-label">{t("forward.listenRow")}</span>
                      <input
                        aria-label={t("forward.listenerHostAria")}
                        value={spec.listenHost}
                        onChange={(event) => setSpec({ ...spec, listenHost: event.target.value })}
                      />
                      <input
                        aria-label={t("forward.listenerPortAria")}
                        type="number"
                        min={0}
                        max={65535}
                        placeholder={auto}
                        value={spec.listenPort || ""}
                        onChange={(event) =>
                          setSpec({
                            ...spec,
                            listenPort: event.target.value === "" ? 0 : Number(event.target.value),
                          })
                        }
                      />
                    </div>
                    {!dynamic && (
                      <div className="forward-endpoint">
                        <span className="forward-endpoint-label">{t("forward.targetRow")}</span>
                        <input
                          aria-label={t("forward.targetHostAria")}
                          value={spec.targetHost ?? ""}
                          onChange={(event) => setSpec({ ...spec, targetHost: event.target.value })}
                        />
                        <input
                          ref={targetPortInput}
                          aria-label={t("forward.targetPortAria")}
                          type="number"
                          min={1}
                          max={65535}
                          value={spec.targetPort || ""}
                          onChange={(event) =>
                            setSpec({
                              ...spec,
                              targetPort:
                                event.target.value === "" ? 0 : Number(event.target.value),
                            })
                          }
                        />
                      </div>
                    )}
                  </div>
                  {(!loopback(spec.listenHost) || dynamic || spec.direction === "remote") && (
                    <div className="forward-notes">
                      {!loopback(spec.listenHost) && (
                        <p className="forward-note is-warning">{t("forward.listenerWarning")}</p>
                      )}
                      {spec.direction === "remote" && (
                        <p className="forward-note">{t("forward.gatewayNote")}</p>
                      )}
                      {dynamic && <p className="forward-note">{t("forward.dynamicNote")}</p>}
                    </div>
                  )}
                  <button type="submit" className="forward-submit" disabled={!valid || busy}>
                    {t("forward.createTunnel")}
                  </button>
                </form>
              </div>
            </div>
          )}
        </StatusPopover>
      )}
    </div>
  );
});
