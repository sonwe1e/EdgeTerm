import { openUrl } from "@tauri-apps/plugin-opener";
import * as api from "./api";
import type { PortForward, PortForwardSpec } from "./api";
import { errorText } from "./errorInfo";
import { endpoint } from "./forwardRoute";
import { t } from "./i18n";
import type { SessionKind } from "./types";

/**
 * Links printed in an SSH terminal that point at the server's own loopback
 * (`http://localhost:6006/`) cannot be opened from this machine: that address
 * would reach a service on the local computer, not the one on the SSH host.
 * Ctrl+clicking one opens it through a temporary local SSH tunnel instead.
 *
 * The rules and the start/open sequence are plain functions over injected
 * dependencies, so the behaviour is testable without Tauri: see
 * `classifyTerminalUrl` and `createRemotePreview`.
 */

/** How long a freshly started tunnel may take to report `listening`. */
const TUNNEL_READY_TIMEOUT_MS = 10_000;

/** How often a starting tunnel is re-read while the click waits for it. */
const TUNNEL_READY_POLL_MS = 100;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface TerminalUrlDecision {
  /**
   * `forward`: the address belongs to the SSH server and needs a tunnel.
   * `direct`: open the link as written.
   */
  kind: "direct" | "forward";
  /** The host the SSH server dials; "" unless `kind` is `forward`. */
  targetHost: string;
  /** The port the SSH server dials; 0 unless `kind` is `forward`. */
  targetPort: number;
  /** The link's path, query and fragment as written; "" for a direct open. */
  suffixPath: string;
}

interface ParsedWebUrl {
  scheme: "http" | "https";
  hostname: string;
  port: number;
  suffixPath: string;
}

/** Loopback and wildcard names that mean the server's own machine. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0", "::"]);

/**
 * `URL.hostname` keeps the brackets of an IPv6 literal; comparisons and the
 * addresses built below want the bare form. A trailing root dot is ignored.
 */
function bareHostname(hostname: string): string {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return bare.replace(/\.$/, "").toLowerCase();
}

/** The address the SSH server dials for a wildcard or loopback listener. */
export function remoteTarget(hostname: string): string {
  switch (hostname) {
    // A wildcard listener accepts the loopback of the same address family.
    case "*":
    case "0.0.0.0":
      return "127.0.0.1";
    case "::":
      return "::1";
    // The server's "localhost" is this side of the tunnel, where 127.0.0.1 is
    // the address most programs bind for a local preview server.
    case "localhost":
      return "127.0.0.1";
    default:
      return hostname;
  }
}

function parseWebUrl(raw: string): ParsedWebUrl | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // URL normalises an explicit default port away, so put it back for dialling.
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    scheme: url.protocol === "https:" ? "https" : "http",
    hostname: url.hostname,
    port,
    suffixPath: `${url.pathname}${url.search}${url.hash}`,
  };
}

/**
 * Whether a terminal link opens as written or needs a tunnel through an SSH
 * session. Only SSH has a remote side to forward to: a local, serial or telnet
 * terminal's loopback already is this machine's. Public addresses and
 * non-web schemes always open directly, as do links that cannot be parsed.
 */
export function classifyTerminalUrl(
  sessionKind: SessionKind | null | undefined,
  rawUrl: string,
): TerminalUrlDecision {
  const direct: TerminalUrlDecision = {
    kind: "direct",
    targetHost: "",
    targetPort: 0,
    suffixPath: "",
  };
  if (sessionKind !== "ssh") return direct;
  const parsed = parseWebUrl(rawUrl);
  if (!parsed) return direct;
  const hostname = bareHostname(parsed.hostname);
  if (!LOOPBACK_HOSTS.has(hostname) && !/^127(?:\.\d{1,3}){3}$/.test(hostname)) return direct;
  return {
    kind: "forward",
    targetHost: remoteTarget(hostname),
    targetPort: parsed.port,
    suffixPath: parsed.suffixPath,
  };
}

export interface RemoteService {
  targetHost: string;
  targetPort: number;
}

export interface RemotePreviewDeps {
  startForward: (owner: string, spec: PortForwardSpec) => Promise<PortForward>;
  listForwards: () => Promise<PortForward[]>;
  stopForward: (id: string) => Promise<void>;
  removeForward: (id: string) => Promise<void>;
  checkTarget: (id: string) => Promise<void>;
  /** Opens a URL in the system browser; rejects when it cannot. */
  openUrl: (url: string) => Promise<void>;
  /** Test seam for the poll interval; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** Reports a message on the terminal's status line; `error` paints it as one. */
type StatusNotify = (message: string, error?: boolean) => void;

const READY_ATTEMPTS = Math.ceil(TUNNEL_READY_TIMEOUT_MS / TUNNEL_READY_POLL_MS);

/** Address usable by a client on this machine once the listener is ready. */
export function localTunnelAddress(row: PortForward): string {
  const host = bareHostname(row.spec.listenHost.trim());
  const connectHost = host === "::" ? "::1" : host === "0.0.0.0" ? "127.0.0.1" : host;
  return endpoint(connectHost, row.spec.listenPort, "");
}

/** Whether `row` is the tunnel this session would reuse for that endpoint. */
function ownsEndpoint(row: PortForward, owner: string, target: RemoteService): boolean {
  return (
    row.owner === owner &&
    row.spec.direction === "local" &&
    bareHostname((row.spec.targetHost ?? "").trim()) === bareHostname(target.targetHost) &&
    row.spec.targetPort === target.targetPort
  );
}

function share<T>(
  pending: Map<string, Promise<T>>,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const existing = pending.get(key);
  if (existing) return existing;
  const work = run();
  pending.set(key, work);
  const clear = () => pending.delete(key);
  void work.then(clear, clear);
  return work;
}

/**
 * Terminal links and the service list share the same pending tunnel per owner
 * and target. A listening tunnel belongs to the session after a request ends.
 */
export function createRemotePreview(deps: RemotePreviewDeps) {
  const sleep = deps.sleep ?? defaultSleep;
  const pending = new Map<string, Promise<PortForward>>();
  const opening = new Map<string, Promise<string>>();

  async function openInBrowser(uri: string): Promise<void> {
    try {
      await deps.openUrl(uri);
    } catch (error) {
      throw new Error(t("status.linkOpenError", { error: errorText(error) }));
    }
  }

  function startError(row: PortForward): Error {
    return new Error(
      row.localPortInUse
        ? t("forward.localPortInUse", { port: row.requestedListenPort })
        : (row.error ?? t("forward.tunnelStartFailed")),
    );
  }

  async function waitUntilReady(initial: PortForward): Promise<PortForward> {
    let row = initial;
    for (let attempt = 0; attempt <= READY_ATTEMPTS; attempt++) {
      if (row.status === "listening") return row;
      if (row.status === "error") throw startError(row);
      if (row.status === "stopped" || row.status === "stopping") {
        throw new Error(t("forward.tunnelStoppedBeforeReady"));
      }
      if (attempt === READY_ATTEMPTS) break;
      await sleep(TUNNEL_READY_POLL_MS);
      const next = (await deps.listForwards()).find((entry) => entry.id === row.id);
      if (!next) throw new Error(t("forward.tunnelStoppedBeforeReady"));
      row = next;
    }
    throw new Error(t("forward.tunnelStartTimeout"));
  }

  /** Stops and forgets a tunnel this click created but could not use. */
  async function discard(id: string): Promise<void> {
    try {
      await deps.stopForward(id);
    } catch {
      // Still stopping: leave the record for the Tunnels list to settle it.
      return;
    }
    try {
      await deps.removeForward(id);
    } catch {
      // The listener is closed; a leftover record is harmless and removable.
    }
  }

  async function startOrReuse(
    owner: string,
    target: RemoteService,
    automatic: boolean,
    onStarting?: () => void,
  ): Promise<PortForward> {
    const rows = await deps.listForwards().catch(() => []);
    const matching = rows.filter(
      (row) => ownsEndpoint(row, owner, target) && (!automatic || row.requestedListenPort === 0),
    );
    const existing =
      matching.find((row) => row.status === "listening") ??
      matching.find((row) => row.status === "starting");
    if (existing) return waitUntilReady(existing);
    const conflict = matching.find((row) => row.status === "error" && row.localPortInUse);
    if (conflict) throw startError(conflict);

    onStarting?.();
    const started = await deps.startForward(owner, {
      direction: "local",
      listenHost: "127.0.0.1",
      listenPort: 0,
      targetHost: target.targetHost,
      targetPort: target.targetPort,
    });
    try {
      return await waitUntilReady(started);
    } catch (error) {
      // Only a tunnel this click started is ever torn down: a forward the user
      // made in the Tunnels list belongs to them even when it is unusable.
      await discard(started.id);
      throw error;
    }
  }

  function ensureTunnel(
    owner: string,
    target: RemoteService,
    options: { automatic?: boolean; onStarting?: () => void } = {},
  ): Promise<PortForward> {
    const { automatic = false, onStarting } = options;
    const key = JSON.stringify([
      owner,
      bareHostname(target.targetHost),
      target.targetPort,
      automatic,
    ]);
    return share(pending, key, () => startOrReuse(owner, target, automatic, onStarting));
  }

  async function checkTarget(row: PortForward): Promise<void> {
    try {
      await deps.checkTarget(row.id);
    } catch (error) {
      throw new Error(
        t("forward.remoteConnectionFailed", {
          target: endpoint(row.spec.targetHost ?? "", row.spec.targetPort ?? 0, ""),
          error: errorText(error),
        }),
      );
    }
  }

  function openTunnel(row: PortForward, scheme: "http" | "https" = "http", suffix = "/") {
    const url = `${scheme}://${localTunnelAddress(row)}${suffix}`;
    return share(opening, `${row.id}\u0000${url}`, async () => {
      await checkTarget(row);
      await openInBrowser(url);
      return url;
    });
  }

  async function openSessionUrl(
    sessionId: string,
    sessionKind: SessionKind | null | undefined,
    uri: string,
    notify?: StatusNotify,
  ): Promise<void> {
    const decision = classifyTerminalUrl(sessionKind, uri);
    if (decision.kind === "direct") {
      try {
        await openInBrowser(uri);
      } catch (error) {
        notify?.(errorText(error), true);
      }
      return;
    }
    if (!sessionId) {
      notify?.(t("status.linkReconnect"), true);
      return;
    }
    let row: PortForward;
    try {
      row = await ensureTunnel(sessionId, decision, {
        onStarting: () => notify?.(t("status.linkForwarding", { url: uri })),
      });
    } catch (error) {
      notify?.(t("status.linkOpenFailed", { path: uri, error: errorText(error) }), true);
      return;
    }
    try {
      const localUrl = await openTunnel(row, parseWebUrl(uri)?.scheme, decision.suffixPath);
      notify?.(t("status.linkOpened", { url: localUrl }));
    } catch (error) {
      notify?.(errorText(error), true);
    }
  }

  return { ensureTunnel, checkTarget, openTunnel, openSessionUrl };
}

let previews: ReturnType<typeof createRemotePreview> | undefined;

export const remotePreview = () =>
  (previews ??= createRemotePreview({
    startForward: api.startPortForward,
    listForwards: api.listPortForwards,
    stopForward: api.stopPortForward,
    removeForward: api.removePortForward,
    checkTarget: api.checkPortForwardTarget,
    openUrl,
  }));
