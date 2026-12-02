import { useEffect, useState, type CSSProperties } from "react";
import * as api from "../api";
import { errorText } from "../errorInfo";
import { endpoint } from "../forwardRoute";
import { remoteTarget, type RemoteService } from "../remotePreview";
import { useStore } from "../store";
import { useT } from "../useT";
import { Icon } from "./icons";
import { VirtualFileRows } from "./VirtualFileRows";

export type ServiceAction = "open" | "copy";

type Service = RemoteService & { path: string; name?: string | null; process?: string | null };

function services(discovery: api.PortDiscovery | null, saved: readonly api.PortForwardSpec[]) {
  const entries = new Map<string, Service>();
  for (const rule of saved) {
    if (rule.direction !== "local" || !rule.targetHost || !rule.targetPort) continue;
    const path = endpoint(rule.targetHost, rule.targetPort, "");
    entries.set(path, {
      path,
      targetHost: rule.targetHost,
      targetPort: rule.targetPort,
      name: rule.name,
    });
  }
  for (const port of discovery?.ports ?? []) {
    const targetHost = remoteTarget(port.host);
    const path = endpoint(targetHost, port.port, "");
    const existing = entries.get(path);
    entries.set(path, {
      path,
      targetHost,
      targetPort: port.port,
      name: existing?.name,
      process: port.process ?? existing?.process,
    });
  }
  return [...entries.values()];
}

interface Props {
  owner: string;
  title: string;
  address: string;
  visible: boolean;
  busy: boolean;
  saved: readonly api.PortForwardSpec[];
  onAccess: (service: RemoteService, action: ServiceAction) => void;
  onConfigure: (service: RemoteService) => void;
}

export function ForwardServices({
  owner,
  title,
  address,
  visible,
  busy,
  saved,
  onAccess,
  onConfigure,
}: Props) {
  const t = useT();
  const [discovery, setDiscovery] = useState<api.PortDiscovery | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanVersion, setScanVersion] = useState(0);
  const [port, setPort] = useState("");
  const panelFontSize = useStore((state) => state.panelFontSize);
  const rowHeight = Math.max(44, (panelFontSize - 1) * 2.7 + 8);

  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let requestId: string | undefined;
    const poll = async () => {
      requestId = crypto.randomUUID();
      setScanning(true);
      let unsupported = false;
      try {
        const found = await api.discoverListeningPorts(owner, requestId);
        if (!disposed) {
          setDiscovery(found);
          setScanError(null);
          unsupported = found.status === "unsupported";
        }
      } catch (error) {
        if (!disposed) setScanError(errorText(error));
      } finally {
        requestId = undefined;
        if (!disposed) {
          setScanning(false);
          if (!unsupported) timer = setTimeout(poll, 5000);
        }
      }
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
      if (requestId) void api.cancelPortDiscovery(requestId).catch(() => {});
    };
  }, [owner, visible, scanVersion]);

  const entries = services(discovery, saved);
  const targetPort = Number(port);
  const validPort = Number.isInteger(targetPort) && targetPort >= 1 && targetPort <= 65535;
  const manual = (action: ServiceAction) => {
    if (validPort && !busy) onAccess({ targetHost: "127.0.0.1", targetPort }, action);
  };

  return (
    <section
      className="forward-services status-popover-section"
      aria-label={t("forward.remoteServices")}
    >
      <div className="forward-services-head">
        <div className="forward-service-context">
          <h3>{t("forward.remoteServices")}</h3>
          <div title={address}>
            <strong>{title}</strong>
            {title !== address && <span>{address}</span>}
          </div>
        </div>
        <button
          type="button"
          disabled={scanning}
          onClick={() => setScanVersion((value) => value + 1)}
        >
          {t("forward.refreshPorts")}
        </button>
      </div>
      {scanning && !discovery && !scanError && (
        <p className="status-popover-note" role="status">
          {t("forward.readingListeners")}
        </p>
      )}
      {scanError && (
        <p className="status-popover-error" role="status">
          {scanError}
        </p>
      )}
      {discovery?.status === "unsupported" && (
        <p className="status-popover-note">{t("forward.discoveryUnsupported")}</p>
      )}
      {discovery?.status === "ok" && discovery.ports.length === 0 && (
        <p className="status-popover-note">{t("forward.noListeners")}</p>
      )}
      {discovery?.truncated && <p className="status-popover-note">{t("forward.truncated")}</p>}
      {entries.length > 0 && (
        <div
          className="forward-list forward-listeners"
          style={{ "--forward-service-h": `${rowHeight}px` } as CSSProperties}
        >
          <VirtualFileRows entries={entries} rowHeight={rowHeight} resetKey={owner}>
            {(service) => {
              const process = service.process?.match(/^users:\(\("([^"]+)/)?.[1] ?? service.process;
              const label = service.name || process;
              const open = t("forward.openServiceTitle", { target: service.path });
              const copy = t("forward.copyServiceTitle", { target: service.path });
              return (
                <div className="forward-listener" key={service.path}>
                  <div
                    className="forward-listener-address"
                    title={[service.name, service.path, service.process]
                      .filter(Boolean)
                      .join(" · ")}
                  >
                    {label && <strong>{label}</strong>}
                    <span>{service.path}</span>
                  </div>
                  <div className="forward-service-actions">
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={open}
                      title={open}
                      onClick={() => onAccess(service, "open")}
                    >
                      {t("forward.openInBrowser")}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={copy}
                      title={copy}
                      onClick={() => onAccess(service, "copy")}
                    >
                      {t("forward.copyLocalAddress")}
                    </button>
                    <button
                      type="button"
                      className="forward-configure-service"
                      title={t("forward.usePortTitle", { port: service.targetPort })}
                      aria-label={t("forward.usePortTitle", { port: service.targetPort })}
                      onClick={() => onConfigure(service)}
                    >
                      <Icon name="settings-gear" />
                    </button>
                  </div>
                </div>
              );
            }}
          </VirtualFileRows>
        </div>
      )}
      <form
        className="forward-manual"
        onSubmit={(event) => {
          event.preventDefault();
          manual("open");
        }}
      >
        <label>
          <span>{t("forward.manualPort")}</span>
          <input
            type="number"
            min={1}
            max={65535}
            value={port}
            placeholder="6006"
            onChange={(event) => setPort(event.target.value)}
          />
        </label>
        <div className="forward-service-actions">
          <button type="submit" disabled={!validPort || busy}>
            {t("forward.openInBrowser")}
          </button>
          <button type="button" disabled={!validPort || busy} onClick={() => manual("copy")}>
            {t("forward.copyLocalAddress")}
          </button>
        </div>
      </form>
    </section>
  );
}
