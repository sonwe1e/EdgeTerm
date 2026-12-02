import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { errorText } from "../errorInfo";

import { disconnectSession, openSession } from "../actions";
import * as api from "../api";
import { forwardRoute } from "../forwardRoute";
import {
  credentialStoreHint,
  fetchCredentialStoreStatus,
  type CredentialHint,
} from "../credentialStatus";
import {
  encodingLabel,
  DEFAULT_ENCODING,
  LOCALE_SUGGESTIONS,
  TERMINAL_ENCODINGS,
} from "../encodings";
import type { MessageKey, Translate } from "../i18n";
import { ask, open as openDialog } from "../nativeDialog";
import { IS_WINDOWS } from "../platform";
import { blamedRecordingFolder } from "../recordingFolder";
import { recordingStem } from "../recordingName";
import { keepsConnectProfile } from "../sessionConnectPlan";
import { defaultSessionPort, newSessionProfile } from "../sessionDefaults";

// Kept here for the callers that already import it from the dialog.
export { newSessionProfile };
import { validateProfile, invalidField, type InvalidSessionField } from "../sessionValidation";
import { flattenGroups, groupCategory, groupPath, sectionLabel } from "../sessionGroups";
import { useStore } from "../store";
import { useT } from "../useT";
import { ComboBox } from "./ComboBox";
import { ModalDialog } from "./ModalDialog";

/** The pinned validation message, referenced by the offending field. */
const SESSION_ERROR_ID = "session-dialog-error";
import {
  colorForSession,
  isFileSession,
  isSshTransport,
  SESSION_COLORS,
  type BackspaceKey,
  type SerialPortDesc,
  type SessionGroup,
  type SessionKind,
  type SessionProfile,
} from "../types";
import { Icon, type IconName } from "./icons";

interface Props {
  initial: SessionProfile | null;
  /** The group a new session lands in, when the panel's menu chose one. */
  initialGroup?: SessionGroup;
  /** Save an open tab's settings without starting another connection. */
  saveSessionId?: string;
  onClose: () => void;
  onSaved?: (profile: SessionProfile) => void;
  sshOnly?: boolean;
}

const RAW_TEXT_INPUT = {
  autoCapitalize: "none",
  autoCorrect: "off",
  spellCheck: false,
} as const;

const defaultPort = defaultSessionPort;

/**
 * A new session's starting profile. With a group, the group decides the kind
 * and is preselected; a file-session group is stored under the canonical
 * "ftp" kind, so a session created in it starts on the encrypted protocol the
 * way picking (S)FTP by hand does.
 */

/**
 * Protocol picker entries. FTP and SFTP share one "(S)FTP" choice, and SSH
 * and Telnet one "SSH / Telnet" choice, mirroring the Session panel's merged
 * sections; a sub-toggle inside the connection section picks the actual
 * protocol. `kinds[0]` is the default when the choice is selected fresh — the
 * encrypted one (SFTP, SSH). The icon and the one-word hint are what the
 * picker cards show under the name.
 */
const PROTOCOL_KINDS: { icon: IconName; kinds: SessionKind[] }[] = [
  { icon: "server", kinds: ["ssh", "telnet"] },
  { icon: "folder", kinds: ["sftp", "ftp"] },
  { icon: "terminal", kinds: ["local"] },
  { icon: "circuit-board", kinds: ["serial"] },
];

/** The picker icon of the choice a kind belongs to; also the dialog's badge. */
const protocolIcon = (kind: SessionKind): IconName =>
  PROTOCOL_KINDS.find((option) => option.kinds.includes(kind))?.icon ?? "server";

/** The picker cards, with their labels and hints in the current language. */
const protocolOptions = (
  t: Translate,
): { label: string; hint: string; icon: IconName; kinds: SessionKind[] }[] => [
  {
    label: t("protocol.sshTelnet.label"),
    hint: t("protocol.sshTelnet.hint"),
    icon: "server",
    kinds: ["ssh", "telnet"],
  },
  {
    label: t("protocol.sftp.label"),
    hint: t("protocol.sftp.hint"),
    icon: "folder",
    kinds: ["sftp", "ftp"],
  },
  {
    label: t("protocol.shell.label"),
    hint: t("protocol.shell.hint"),
    icon: "terminal",
    kinds: ["local"],
  },
  {
    label: t("protocol.serial.label"),
    hint: t("protocol.serial.hint"),
    icon: "circuit-board",
    kinds: ["serial"],
  },
];

/** How a kind is named in the header line, where the protocol is spelled out. */
const PROTOCOL_NAMES: Record<SessionKind, string> = {
  ssh: "SSH",
  telnet: "Telnet",
  sftp: "SFTP",
  ftp: "FTP",
  local: "Shell",
  serial: "Serial",
};

/** The one-letter badge of a forward's direction, the way `ssh -L/-R/-D` writes it. */
const FORWARD_LETTER: Record<api.PortForwardSpec["direction"], MessageKey> = {
  local: "forward.letterLocal",
  remote: "forward.letterRemote",
  dynamic: "forward.letterDynamic",
};

/** The full name of a direction, for a badge's tooltip. */
const FORWARD_DIRECTION_LABEL: Record<api.PortForwardSpec["direction"], MessageKey> = {
  local: "forward.dirLocal",
  remote: "forward.dirRemote",
  dynamic: "forward.dirDynamic",
};

/** A fresh add-form row: the tunnel popover's own defaults (ForwardCenter). */
const FORWARD_DEFAULTS: api.PortForwardSpec = {
  direction: "local",
  listenHost: "127.0.0.1",
  listenPort: 0,
  targetHost: "127.0.0.1",
  targetPort: 8080,
};

const loopback = (host: string) => ["127.0.0.1", "::1", "localhost"].includes(host.toLowerCase());

/**
 * Column count of `.session-color-picker`. The arrow keys step by this number,
 * so it has to be the number the stylesheet actually lays out — exported for the
 * test that compares them.
 */
export const COLOR_PICKER_COLUMNS = 8;

const COMMON_BAUD_RATES = [
  1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200, 230400, 460800, 500000, 576000,
  921600, 1000000, 1500000, 2000000, 3000000, 4000000,
];
const BAUD_RATE_OPTIONS = COMMON_BAUD_RATES.map(String);

/**
 * Saved SSH transports `profile` may be tunnelled through: every SSH / SFTP
 * profile except itself and those whose own jump chain already leads back to
 * it, which would loop. Mirrors the cycle check in the backend's
 * `Store::save`, so the menu never offers a choice that save would refuse.
 */
function jumpHostChoices(profile: SessionProfile, profiles: SessionProfile[]): SessionProfile[] {
  const byId = new Map(profiles.map((p) => [p.id, p]));
  // A candidate whose own chain (in any order) already passes through this
  // session would close a loop, so it is not offered.
  const leadsBackHere = (candidate: SessionProfile): boolean => {
    const seen = new Set<string>();
    const queue: string[] = [candidate.id];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (id === profile.id) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      const hop = byId.get(id);
      if (hop) queue.push(...(hop.jumpProfileIds ?? []));
    }
    return false;
  };
  return profiles.filter(
    (p) =>
      p.id && p.id !== profile.id && isSshTransport(p.kind) && !(profile.id && leadsBackHere(p)),
  );
}

const describeJumpHost = (p: SessionProfile) =>
  `${p.name} — ${p.username ?? ""}@${p.host ?? ""}:${p.port ?? 22}`;

function nextColorIndex(
  key: string,
  current: number,
  count: number,
  columns: number,
): number | null {
  switch (key) {
    case "ArrowRight":
      return (current + 1) % count;
    case "ArrowLeft":
      return (current - 1 + count) % count;
    case "ArrowDown":
      return current + columns < count ? current + columns : current % columns;
    case "ArrowUp": {
      if (current - columns >= 0) return current - columns;
      const lastRowStart = Math.floor((count - 1) / columns) * columns;
      const target = lastRowStart + (current % columns);
      return target < count ? target : target - columns;
    }
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

export function SessionDialog({
  initial,
  initialGroup,
  saveSessionId,
  onClose,
  onSaved,
  sshOnly = false,
}: Props) {
  const attemptTabId = useRef<string | undefined>(undefined);
  const colorPickerRef = useRef<HTMLDivElement>(null);
  // The fields a failed Save/Connect can point at, so the caret lands where
  // the fix belongs instead of on the button that was just pressed.
  const fieldRefs = useRef<Partial<Record<InvalidSessionField | "name", HTMLElement | null>>>({});
  /** The field a validation message is about, marked while the message shows. */
  const invalidFieldRef = useRef<HTMLElement | null>(null);
  const focusField = (field: InvalidSessionField) => {
    const element = fieldRefs.current[field];
    if (!element) return;
    const previous = invalidFieldRef.current;
    if (previous && previous !== element) {
      previous.removeAttribute("aria-invalid");
      previous.removeAttribute("aria-describedby");
    }
    // The message is role="alert" and pinned above the buttons; pointing the
    // field at it makes the relationship explicit instead of relying on the
    // announcement alone.
    element.setAttribute("aria-invalid", "true");
    element.setAttribute("aria-describedby", SESSION_ERROR_ID);
    invalidFieldRef.current = element;
    let ancestor = element.parentElement;
    while (ancestor) {
      if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
      ancestor = ancestor.parentElement;
    }
    element.focus();
  };
  const t = useT();
  const [profile, setProfile] = useState<SessionProfile>(() =>
    initial
      ? {
          ...initial,
          color: initial.color ?? colorForSession(initial.id || initial.name),
        }
      : newSessionProfile(initialGroup),
  );
  const [ports, setPorts] = useState<SerialPortDesc[]>([]);
  // The port box keeps exactly what was typed. Deriving the input from the
  // profile (`Number(value) || 22`) meant emptying `22` to type `8022` snapped
  // straight back to the default and produced `228022`; an empty draft is a
  // real state here, and an empty draft means "the default port".
  const [portText, setPortText] = useState(() =>
    profile.port == null ? "" : String(profile.port),
  );
  // The connection attempt can be abandoned mid-handshake, and the reader can
  // try again before its promise settles. A sequence number says which attempt
  // is still the one whose answer matters; an older one's failure and its
  // `finally` must not touch the form the newer one is using.
  const connectSeq = useRef(0);
  // The add-form row of the port-forward section below; kept across edits so
  // several forwards with one target can be added in a row.
  const [forwardDraft, setForwardDraft] = useState<api.PortForwardSpec>(FORWARD_DEFAULTS);
  // Where recordings go when the profile names no folder; the placeholder.
  const [defaultRecordDir, setDefaultRecordDir] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState(false);
  // A field stays marked only while the message that explains it is shown.
  useEffect(() => {
    if (error || !invalidFieldRef.current) return;
    invalidFieldRef.current.removeAttribute("aria-invalid");
    invalidFieldRef.current.removeAttribute("aria-describedby");
    invalidFieldRef.current = null;
  }, [error]);
  const [busy, setBusy] = useState(false);
  /** Which handler is running, so only its own button reports the wait. */
  const [busyAction, setBusyAction] = useState<"save" | "connect" | null>(null);
  // The note to show where a password is typed when it will not survive a
  // restart (portable mode, an unreachable OS credential store) or cannot be
  // saved at all (an unreadable stored file); null shows nothing.
  const [secretsHint, setSecretsHint] = useState<CredentialHint | null>(null);

  const upsertProfile = useStore((s) => s.upsertProfile);
  const saveTabProfile = useStore((s) => s.saveTabProfile);
  const groups = useStore((s) => s.groups);
  const profiles = useStore((s) => s.profiles);
  const groupChoices = flattenGroups(groups, profile.kind);
  const jumpChoices = jumpHostChoices(profile, profiles);
  // A hop that was deleted (or now loops back here) stays visible so the user
  // sees what is wrong; saving drops it.
  const jumpChain = profile.jumpProfileIds ?? [];
  const jumpNames = new Map(jumpChoices.map((p) => [p.id, describeJumpHost(p)]));

  useEffect(() => {
    if (profile.kind !== "serial") return;
    api
      .listSerialPorts()
      .then(setPorts)
      .catch(() => setPorts([]));
  }, [profile.kind]);

  useEffect(() => {
    api
      .defaultRecordingDir()
      .then(setDefaultRecordDir)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void fetchCredentialStoreStatus().then((status) => setSecretsHint(credentialStoreHint(status)));
  }, []);

  const startupCommands = useStore((s) => s.startupCommands);
  const setStartupCommand = useStore((s) => s.setStartupCommand);
  // The command is saved with the profile, not on every keystroke: a new
  // connection has no id to file it under until Save or Connect returns one.
  const [startupDraft, setStartupDraft] = useState(() =>
    initial?.id ? (startupCommands[initial.id] ?? "") : "",
  );
  const commitStartup = (saved: SessionProfile) => {
    if (saved.id) setStartupCommand(saved.id, startupDraft);
  };
  const patch = (fields: Partial<SessionProfile>) => {
    setProfile((prev) => ({ ...prev, ...fields }));
    // A port change made anywhere but the port box (the protocol switch) has
    // to move the box with it, or the field contradicts the profile.
    if ("port" in fields) setPortText(fields.port == null ? "" : String(fields.port));
    // The message described the attempt as it was; editing the form makes it
    // stale, and a stale error pinned above the buttons contradicts the values
    // the user is now looking at.
    setError(null);
  };

  /**
   * The port box's own handler: the text is kept verbatim, and only a whole
   * number becomes the profile's port. An empty box means the default port
   * (the backend's own rule), so it stays empty until the reader types again.
   */
  const changePort = (text: string) => {
    setPortText(text);
    const value = Number(text);
    const port = text.trim() !== "" && Number.isInteger(value) ? value : null;
    setProfile((prev) => ({ ...prev, port }));
    setError(null);
  };

  /**
   * A draft that is not a whole number of digits. `changePort` stores `null`
   * for those, which the backend reads as "the default port" — so Connect used
   * to dial the default while the field still showed `22.5` or `2e3`.
   */
  const portDraftInvalid = (): boolean => {
    const text = portText.trim();
    return text !== "" && !/^\d+$/.test(text);
  };

  const defaultName = () => {
    if (profile.kind === "ssh") return profile.host ?? "ssh";
    if (profile.kind === "telnet") return profile.host ?? "telnet";
    if (profile.kind === "sftp") return profile.host ?? "sftp";
    if (profile.kind === "ftp") return profile.host ?? "ftp";
    if (profile.kind === "serial") return profile.portName ?? "serial";
    return "shell";
  };

  const normalized = (): SessionProfile => ({
    ...profile,
    // Pasting an address usually brings a trailing blank with it, and an
    // untrimmed host is an invisible DNS failure ("unknown host 'example.com '").
    host: profile.kind === "serial" ? profile.host : profile.host?.trim() || null,
    username: profile.kind === "serial" ? profile.username : profile.username?.trim() || null,
    // An empty port box means the default port, which the backend spells as
    // "no port"; the draft is the only place that distinction lives.
    ...(profile.kind === "serial" ? {} : { port: profile.port ?? null }),
    // Telnet has no authentication method of its own: a username and
    // password are typed at the server's prompts (issue #89), and the SSH
    // form's key settings are not kept. The store drops a password saved
    // under the other protocol when the protocol is switched.
    ...(profile.kind === "telnet"
      ? {
          username: profile.username?.trim() || null,
          auth: null,
          privateKeyPath: null,
          passphrase: null,
        }
      : {}),
    name: profile.name.trim() || defaultName(),
    // Jump hosts only mean something on an SSH transport; drop any left over
    // from before the protocol was switched.
    jumpProfileIds: isSshTransport(profile.kind) ? jumpChain : [],
    // Encoding and locale belong to terminal sessions; UTF-8 and "automatic"
    // are stored as nothing, so an untouched profile stays as it was.
    encoding:
      !isFileSession(profile.kind) && encodingLabel(profile.encoding) !== DEFAULT_ENCODING
        ? encodingLabel(profile.encoding)
        : null,
    // ^? is xterm's own and stored as nothing.
    backspace: !isFileSession(profile.kind) && profile.backspace === "controlH" ? "controlH" : null,
    locale:
      profile.kind === "local" || profile.kind === "ssh" ? profile.locale?.trim() || null : null,
    // Recording is a terminal thing and off unless the box was ticked; the
    // folder is kept while the box is off so ticking it again finds it.
    record: !isFileSession(profile.kind) && profile.record === true,
    recordDir: isFileSession(profile.kind) ? null : profile.recordDir?.trim() || null,
    // A forward only means something on an SSH transport, which is the only
    // place the backend starts them; drop any left over from before the
    // protocol was switched, the way a jump host is dropped.
    forwards: isSshTransport(profile.kind) ? (profile.forwards ?? []) : [],
  });

  // One line under the title saying what the form connects to as it is filled
  // in, so the header always names the target rather than repeating the mode.
  const summary = (): string => {
    const name = PROTOCOL_NAMES[profile.kind];
    if (profile.kind === "local") {
      // A blank profile has no shell, and the subtitle is not the place for an
      // environment-variable name: "Shell · %COMSPEC%" names an internal detail
      // where the app already owns the phrase "default shell". (The form field
      // below still uses the variable name as its placeholder, where it is
      // legitimately telling the reader what an empty field means.)
      return `${name} · ${profile.shell?.trim() || t("session.defaultShell")}`;
    }
    if (profile.kind === "serial") {
      const port = profile.portName?.trim();
      return port
        ? `${name} · ${port} · ${profile.baudRate ?? 115200}${t("session.baud")}`
        : `${name} · ${t("session.noPort")}`;
    }
    const host = profile.host?.trim();
    if (!host) return `${name} · ${t("session.noHost")}`;
    const user = profile.username?.trim();
    return `${name} · ${user ? `${user}@` : ""}${host}:${profile.port ?? defaultPort(profile.kind)}`;
  };

  // What the session's bytes mean, for every terminal kind, and the locale
  // to ask the shell for — a local shell gets it as LANG, an SSH server is
  // asked for it; a serial device has no environment to hand it to.
  const renderTextFields = (withLocale: boolean) => {
    const encoding = encodingLabel(profile.encoding);
    const choices = TERMINAL_ENCODINGS.some((e) => e.label === encoding)
      ? TERMINAL_ENCODINGS
      : [...TERMINAL_ENCODINGS, { label: encoding, name: encoding }];
    return (
      <>
        <label className="session-field">
          <span className="session-field-label">{t("session.encoding")}</span>
          <select value={encoding} onChange={(event) => patch({ encoding: event.target.value })}>
            {choices.map((choice) => (
              <option key={choice.label} value={choice.label}>
                {choice.name}
              </option>
            ))}
          </select>
        </label>
        <label className="session-field">
          <span className="session-field-label">{t("session.backspaceSends")}</span>
          <select
            value={profile.backspace ?? "delete"}
            onChange={(event) => patch({ backspace: event.target.value as BackspaceKey })}
          >
            <option value="delete">^? (DEL, 0x7f)</option>
            <option value="controlH">^H (BS, 0x08)</option>
          </select>
        </label>
        {withLocale && (
          <>
            <label className="session-field">
              <span className="session-field-label">{t("session.locale")}</span>
              <input
                {...RAW_TEXT_INPUT}
                list="session-locale-suggestions"
                data-field="locale"
                ref={(element) => {
                  fieldRefs.current.locale = element;
                }}
                value={profile.locale ?? ""}
                placeholder={t("session.automatic")}
                onChange={(event) => patch({ locale: event.target.value })}
              />
              <datalist id="session-locale-suggestions">
                {LOCALE_SUGGESTIONS.map((locale) => (
                  <option key={locale} value={locale} />
                ))}
              </datalist>
            </label>
            <div className="session-note is-wide">
              <Icon name="info" />
              <span>
                {profile.kind === "ssh" ? t("session.localeNoteSsh") : t("session.localeNoteLocal")}
              </span>
            </div>
          </>
        )}
      </>
    );
  };

  const browseRecordDir = async () => {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: t("session.recordingFolderTitle"),
        defaultPath: profile.recordDir?.trim() || defaultRecordDir || undefined,
      });
      if (typeof picked === "string") patch({ recordDir: picked });
    } catch (e) {
      setError(errorText(e));
    }
  };

  // Session recording: off by default, one file per connection in the
  // profile's folder (or the app's default). Terminal kinds only — a file
  // session has no output stream to record.
  const renderRecordingSection = () => (
    <section className="session-section">
      <div className="session-section-heading">
        <Icon name="record" />
        <span>{t("session.recording")}</span>
        <small>{t("session.recordingHint")}</small>
      </div>
      <div className="session-form-grid">
        <label className="session-check is-wide">
          <input
            type="checkbox"
            checked={profile.record === true}
            onChange={(event) => patch({ record: event.target.checked })}
          />
          <span>{t("session.recordOutput")}</span>
        </label>
        {profile.record === true && (
          <>
            <div className="session-field is-wide">
              <label className="session-field-label" htmlFor="session-record-dir">
                {t("session.folder")}
              </label>
              <div className="serial-port-row">
                <input
                  {...RAW_TEXT_INPUT}
                  id="session-record-dir"
                  value={profile.recordDir ?? ""}
                  placeholder={defaultRecordDir || t("session.defaultFolder")}
                  onChange={(event) => patch({ recordDir: event.target.value })}
                />
                <button
                  type="button"
                  className="btn serial-refresh"
                  onClick={() => void browseRecordDir()}
                  title={t("session.chooseFolder")}
                  aria-label={t("session.chooseFolder")}
                >
                  <Icon name="folder-opened" />
                </button>
              </div>
              <small className="session-field-hint">
                {t("session.recordNameHint", {
                  name: `${recordingStem(profile.name.trim() || defaultName())}_<date>_<time>.log`,
                })}
              </small>
            </div>
            <div className="session-note is-wide">
              <Icon name="info" />
              <span>{t("session.recordNote", { command: IS_WINDOWS ? "type" : "cat" })}</span>
            </div>
          </>
        )}
      </div>
    </section>
  );

  // ProxyJump: tunnel this session through saved SSH sessions, first hop
  // first — the order is the path, so it is a list rather than one select.
  // Offered for SSH and SFTP alike, since both ride the same transport.
  const renderJumpHostField = () => {
    const unused = jumpChoices.filter((p) => !jumpChain.includes(p.id));
    return (
      <>
        <div className="session-field is-wide">
          <span className="session-field-label">{t("session.jumpHost")}</span>
          {jumpChain.length === 0 ? (
            <p className="session-note">{t("session.jumpNone")}</p>
          ) : (
            <ol className="session-jump-chain">
              {jumpChain.map((id, index) => (
                <li key={id} className="session-jump-hop">
                  <span className="session-jump-step">{index + 1}</span>
                  <span className="session-jump-name">
                    {jumpNames.get(id) ?? t("session.jumpDeleted")}
                  </span>
                  <button
                    type="button"
                    className="panel-action"
                    aria-label={t("session.jumpRemove", {
                      name: jumpNames.get(id) ?? t("session.jumpDeleted"),
                    })}
                    onClick={() => patch({ jumpProfileIds: jumpChain.filter((hop) => hop !== id) })}
                  >
                    <Icon name="close" />
                  </button>
                </li>
              ))}
            </ol>
          )}
          <select
            value=""
            aria-label={t("session.jumpAdd")}
            onChange={(event) => {
              if (!event.target.value) return;
              patch({ jumpProfileIds: [...jumpChain, event.target.value] });
            }}
          >
            <option value="">{t("session.jumpAdd")}</option>
            {unused.map((p) => (
              <option key={p.id} value={p.id}>
                {describeJumpHost(p)}
              </option>
            ))}
          </select>
        </div>
        <div className="session-note is-wide">
          <Icon name="info" />
          <span>{t("session.jumpNote")}</span>
        </div>
      </>
    );
  };

  // Port forwards saved with the profile: the backend starts them when a
  // session opens (`commands/sessions.rs`), so they are listed, added and
  // removed here rather than only being discovered after connecting. An SSH
  // transport carries them; the form speaks the tunnel popover's field
  // pattern (ForwardCenter) and its message keys.
  const forwards = profile.forwards ?? [];
  const forwardDynamic = forwardDraft.direction === "dynamic";
  // The same rule the tunnel popover applies before it submits: a host to
  // listen on, a port in range, and — unless the forward is dynamic — a
  // target to send to. Without it an unusable rule would reach save_profile.
  const forwardValid =
    forwardDraft.listenHost.trim().length > 0 &&
    Number.isInteger(forwardDraft.listenPort) &&
    forwardDraft.listenPort >= 0 &&
    forwardDraft.listenPort <= 65535 &&
    (forwardDynamic ||
      ((forwardDraft.targetHost?.trim().length ?? 0) > 0 &&
        Number.isInteger(forwardDraft.targetPort) &&
        (forwardDraft.targetPort ?? 0) >= 1 &&
        (forwardDraft.targetPort ?? 0) <= 65535));

  const addForward = () => {
    if (!forwardValid) return;
    const spec: api.PortForwardSpec = forwardDynamic
      ? {
          direction: "dynamic",
          listenHost: forwardDraft.listenHost.trim(),
          listenPort: forwardDraft.listenPort,
        }
      : {
          ...forwardDraft,
          listenHost: forwardDraft.listenHost.trim(),
          targetHost: (forwardDraft.targetHost ?? "").trim(),
        };
    patch({ forwards: [...forwards, spec] });
  };

  const removeForward = async (index: number) => {
    const spec = forwards[index];
    const route = `${t(FORWARD_LETTER[spec.direction])} ${forwardRoute(spec, t("forward.autoPort"))}`;
    const confirmed = await ask(t("session.deleteForwardPrompt", { route }), {
      title: t("session.deleteForwardTitle"),
      kind: "warning",
      okLabel: t("common.delete"),
      cancelLabel: t("common.cancel"),
    });
    if (!confirmed) return;
    patch({ forwards: forwards.filter((_, i) => i !== index) });
  };

  const renderForwardsSection = () => (
    <section className="session-section">
      <div className="session-section-heading">
        <Icon name="arrow-swap" />
        <span>{t("session.forwards")}</span>
        <small>{t("session.forwardsHint")}</small>
      </div>
      <div className="session-forwards-list">
        {forwards.length === 0 ? (
          <p className="session-forwards-empty">{t("session.forwardsEmpty")}</p>
        ) : (
          forwards.map((spec, index) => (
            <div className="session-forward-row" key={index}>
              <span
                className="session-forward-badge"
                title={t(FORWARD_DIRECTION_LABEL[spec.direction])}
              >
                {t(FORWARD_LETTER[spec.direction])}
              </span>
              <span
                className="session-forward-route"
                title={[spec.name, forwardRoute(spec, t("forward.autoPort"))]
                  .filter(Boolean)
                  .join(" · ")}
              >
                {spec.name && <strong>{spec.name} · </strong>}
                {forwardRoute(spec, t("forward.autoPort"))}
              </span>
              <button
                type="button"
                className="btn session-forward-remove"
                onClick={() => void removeForward(index)}
                title={t("common.delete")}
                aria-label={t("common.delete")}
              >
                <Icon name="trash" />
              </button>
            </div>
          ))
        )}
      </div>
      <form
        className="forward-form session-forwards-form"
        onSubmit={(event) => {
          event.preventDefault();
          addForward();
        }}
      >
        <fieldset className="forward-directions">
          <legend className="sr-only">{t("forward.directionAria")}</legend>
          {(["local", "remote", "dynamic"] as const).map((direction) => (
            <label key={direction} className="forward-direction">
              <input
                type="radio"
                name="session-forward-direction"
                value={direction}
                checked={forwardDraft.direction === direction}
                onChange={() => setForwardDraft({ ...forwardDraft, direction })}
              />
              <span>{t(FORWARD_DIRECTION_LABEL[direction])}</span>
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
              value={forwardDraft.listenHost}
              onChange={(event) =>
                setForwardDraft({ ...forwardDraft, listenHost: event.target.value })
              }
            />
            <input
              aria-label={t("forward.listenerPortAria")}
              type="number"
              min={0}
              max={65535}
              placeholder={t("forward.autoPort")}
              value={forwardDraft.listenPort || ""}
              onChange={(event) =>
                setForwardDraft({
                  ...forwardDraft,
                  listenPort: event.target.value === "" ? 0 : Number(event.target.value),
                })
              }
            />
          </div>
          {!forwardDynamic && (
            <div className="forward-endpoint">
              <span className="forward-endpoint-label">{t("forward.targetRow")}</span>
              <input
                aria-label={t("forward.targetHostAria")}
                value={forwardDraft.targetHost ?? ""}
                onChange={(event) =>
                  setForwardDraft({ ...forwardDraft, targetHost: event.target.value })
                }
              />
              <input
                aria-label={t("forward.targetPortAria")}
                type="number"
                min={1}
                max={65535}
                value={forwardDraft.targetPort || ""}
                onChange={(event) =>
                  setForwardDraft({
                    ...forwardDraft,
                    targetPort: event.target.value === "" ? 0 : Number(event.target.value),
                  })
                }
              />
            </div>
          )}
        </div>
        {(!loopback(forwardDraft.listenHost) ||
          forwardDynamic ||
          forwardDraft.direction === "remote") && (
          <div className="forward-notes">
            {!loopback(forwardDraft.listenHost) && (
              <p className="forward-note is-warning">{t("forward.listenerWarning")}</p>
            )}
            {forwardDraft.direction === "remote" && (
              <p className="forward-note">{t("forward.gatewayNote")}</p>
            )}
            {forwardDynamic && <p className="forward-note">{t("forward.dynamicNote")}</p>}
          </div>
        )}
        <button type="submit" className="btn is-primary" disabled={!forwardValid}>
          {t("session.addForward")}
        </button>
      </form>
    </section>
  );

  // One note, wherever a password or passphrase is typed, when it will not be
  // kept across restarts; a warning when saving is refused outright.
  const renderSecretsHint = () =>
    secretsHint ? (
      <div className={`session-note is-wide${secretsHint.warning ? " is-warning" : ""}`}>
        <Icon name={secretsHint.warning ? "warning" : "info"} />
        <span>{t(secretsHint.key)}</span>
      </div>
    ) : null;

  /** Editing a session that may already hold a secret the backend never sends back. */
  const editingSaved = Boolean(initial?.id);

  /**
   * What an empty secret box means. A new session's blank box means "ask me
   * when connecting" (issue #88); an edited one's means "leave whatever is
   * stored alone" — the backend reads `None` as keep. Neither the dialog nor
   * the profile listing says whether anything is stored (saved secrets never
   * reach the webview), so the wording must not claim one is.
   */
  const secretPlaceholder = (): string =>
    editingSaved ? t("session.secretKept") : t("session.askOnConnect");

  /**
   * A way out of a stored secret: the backend reads an empty string as "clear
   * this", but only a change event can send one, and a blank box cannot be
   * emptied again. Shown for an edited session only, and phrased as an action
   * plus "if any" because the dialog cannot tell whether one is stored.
   */
  const secretClearButton = (value: string | null | undefined, clear: () => void) => {
    if (!editingSaved || value === "") return null;
    return (
      <button type="button" className="btn" onClick={clear}>
        {t("session.clearSecret")}
      </button>
    );
  };

  /** Confirms that the clear is queued, because the blank box looks unchanged. */
  const secretClearNote = (value: string | null | undefined) =>
    editingSaved && value === "" ? (
      <small className="session-field-hint">{t("session.secretWillClear")}</small>
    ) : null;

  const browsePrivateKey = async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        title: t("session.chooseKey"),
        defaultPath: profile.privateKeyPath?.trim() || undefined,
      });
      if (typeof picked === "string") patch({ privateKeyPath: picked });
    } catch (e) {
      setError(errorText(e));
    }
  };

  // The authentication block shared by SSH and SFTP: they ride the same
  // transport, so both offer password, public-key, and ssh-agent auth with the
  // exact same inputs.
  const renderServerAuthFields = () => (
    <>
      <label className="session-field">
        <span className="session-field-label">{t("session.authentication")}</span>
        <select
          value={profile.auth ?? "password"}
          onChange={(event) => patch({ auth: event.target.value as SessionProfile["auth"] })}
        >
          <option value="password">{t("session.authPassword")}</option>
          <option value="publicKey">{t("session.authPublicKey")}</option>
          <option value="agent">{t("session.authAgent")}</option>
        </select>
      </label>

      {profile.auth === "password" && (
        <>
          <div className="session-field is-wide">
            <label className="session-field-label" htmlFor="session-password">
              {t("session.password")}
            </label>
            <div className="serial-port-row">
              <input
                {...RAW_TEXT_INPUT}
                id="session-password"
                type="password"
                value={profile.password ?? ""}
                // Left empty, the password is asked for at each connection
                // (issue #88). Only a new session can say so: a saved password
                // never reaches this dialog, so an existing one's empty field
                // may hold one.
                placeholder={secretPlaceholder()}
                onChange={(event) => patch({ password: event.target.value })}
              />
              {secretClearButton(profile.password, () => patch({ password: "" }))}
            </div>
            {secretClearNote(profile.password)}
          </div>
          {renderSecretsHint()}
        </>
      )}

      {profile.auth === "publicKey" && (
        <>
          <div className="session-field is-wide">
            <label className="session-field-label" htmlFor="session-private-key">
              {t("session.privateKey")}
            </label>
            <div className="serial-port-row">
              <input
                {...RAW_TEXT_INPUT}
                id="session-private-key"
                data-field="privateKey"
                ref={(element) => {
                  fieldRefs.current.privateKey = element;
                }}
                value={profile.privateKeyPath ?? ""}
                placeholder="~/.ssh/id_ed25519"
                onChange={(event) => patch({ privateKeyPath: event.target.value })}
              />
              <button
                type="button"
                className="btn serial-refresh"
                onClick={() => void browsePrivateKey()}
                title={t("session.chooseKey")}
                aria-label={t("session.chooseKey")}
              >
                <Icon name="folder-opened" />
              </button>
            </div>
          </div>
          <div className="session-field is-wide">
            <label className="session-field-label" htmlFor="session-passphrase">
              {t("session.passphrase")}
            </label>
            <div className="serial-port-row">
              <input
                {...RAW_TEXT_INPUT}
                id="session-passphrase"
                type="password"
                value={profile.passphrase ?? ""}
                // An encrypted key asks for its passphrase during the
                // handshake when this is left empty; that prompt is the
                // authentication dialog, not this form.
                placeholder={secretPlaceholder()}
                onChange={(event) => patch({ passphrase: event.target.value })}
              />
              {secretClearButton(profile.passphrase, () => patch({ passphrase: "" }))}
            </div>
            {secretClearNote(profile.passphrase)}
          </div>
          {renderSecretsHint()}
        </>
      )}
    </>
  );

  // Save and Connect must agree about what counts as valid and about where the
  // caret lands when it is not. They were two copies of the same eleven lines,
  // so adding a rule to one and not the other split the two entry points
  // silently.
  const prepare = (): ReturnType<typeof normalized> | null => {
    setConnectionError(false);
    // The port draft is checked first: the profile only carries a whole port,
    // so an unparseable draft would otherwise pass every other rule and dial
    // the default port with the typed text still on screen.
    if (portDraftInvalid()) {
      setError(t("session.portError"));
      focusField("port");
      return null;
    }
    const candidate = normalized();
    const validationError = validateProfile(candidate);
    if (validationError) {
      setError(validationError);
      // Put the caret on the field the message is about; the error itself is
      // pinned above the buttons so it is visible wherever the body scrolled.
      const field = invalidField(candidate);
      if (field) focusField(field);
      return null;
    }
    return candidate;
  };

  const save = async () => {
    const candidate = prepare();
    if (!candidate) return;

    setBusyAction("save");
    setBusy(true);
    setError(null);
    try {
      const saved = saveSessionId
        ? await saveTabProfile(saveSessionId, candidate)
        : await upsertProfile(candidate);
      commitStartup(saved);
      onSaved?.(saved);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  };

  const connect = async () => {
    const candidate = prepare();
    if (!candidate) return;

    const seq = ++connectSeq.current;
    const superseded = () => seq !== connectSeq.current;
    // The tab id is minted before the save round trip, not after it: the footer
    // offers "Cancel connection" from the first moment of the attempt, and a
    // press during the profile save needs an id to retire.
    attemptTabId.current ??= crypto.randomUUID();
    setBusyAction("connect");
    setBusy(true);
    setError(null);
    try {
      // Saving first keeps the profile in the tree and stores its credentials
      // in the operating system's secure credential vault. A one-off local
      // shell is the exception: the tree already has its built-in row, and
      // saving "shell" on every Connect left a pile of identical profiles.
      const saved = keepsConnectProfile({
        kind: candidate.kind,
        name: candidate.name,
        existingId: initial?.id,
        startup: startupDraft,
      })
        ? await upsertProfile(candidate)
        : candidate;
      commitStartup(saved);
      setProfile((current) => ({ ...current, id: saved.id }));
      // A cancel pressed while the profile was being saved retired this
      // attempt already; opening the session now would race that cancel.
      if (superseded()) return;
      const id = await openSession(
        {
          ...saved,
          password: candidate.password,
          passphrase: candidate.passphrase,
        },
        undefined,
        attemptTabId.current,
      );
      // The reader abandoned this attempt from the Cancel button while the
      // handshake ran (or started another one): its failure is their own
      // decision, not news.
      if (superseded()) return;
      if (id) {
        onSaved?.(saved);
        onClose();
      } else {
        setConnectionError(true);
        setError(useStore.getState().error ?? t("session.connectionFailed"));
      }
    } catch (e) {
      if (!superseded()) setError(errorText(e));
    } finally {
      if (!superseded()) {
        setBusy(false);
        setBusyAction(null);
      }
    }
  };

  /**
   * Abandons the attempt this dialog started. The tab is created just before
   * the backend is asked to connect, so `disconnectSession` is the existing way
   * to retire the attempt: it invalidates the reply, closes whatever the
   * backend opened, and parks the tab on its documented "connection cancelled"
   * state. Pressed while the profile is still being saved there is no tab yet
   * and nothing to close — the tab id minted up front is simply never opened.
   * The dialog stays open so the form can be corrected and tried again.
   */
  const cancelConnect = () => {
    // Retires this attempt's reply and its `finally` as well: a retry started
    // right after this press owns the form now.
    connectSeq.current += 1;
    const id = attemptTabId.current;
    if (id) void disconnectSession(id);
    setBusy(false);
    setBusyAction(null);
  };

  /**
   * Escape while connecting abandons the attempt and leaves the form up; the
   * dismissed-header × instead stays inert, because closing it hid the form
   * while the attempt kept running (see the footer, which is the way out).
   */
  const requestClose = () => {
    if (busyAction === "connect") {
      cancelConnect();
      return;
    }
    if (busy) return;
    onClose();
  };

  /** What the dialog's primary button does; Enter in the form does the same. */
  const primaryAction = () => {
    if (!sshOnly && !saveSessionId) void connect();
    else void save();
  };

  /**
   * Enter submits the form. There is no `<form>` around the body (the
   * port-forward row has its own), so the fields had no Enter at all and a
   * connect meant Tab to the footer or a mouse trip.
   */
  const onBodyKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // A field that already answered this key wins: the baud ComboBox takes
    // Enter to pick its highlighted suggestion and only calls preventDefault,
    // so without this the same Enter also pressed Connect.
    if (event.defaultPrevented || event.nativeEvent.defaultPrevented) return;
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    if (event.nativeEvent.isComposing || busy) return;
    const target = event.target as HTMLElement;
    // A button activates itself, a select opens, a summary toggles, and the
    // forward row has its own form: Enter already means something there.
    if (target.closest("button, select, textarea, summary, form, a")) return;
    event.preventDefault();
    primaryAction();
  };

  const selectedPort = ports.find((port) => port.portName === profile.portName);
  const parityCode = profile.parity === "odd" ? "O" : profile.parity === "even" ? "E" : "N";

  return (
    <ModalDialog
      open
      onClose={requestClose}
      dismissable={false}
      draggable
      contentClassName="session-dialog"
      headerClassName="session-dialog-header"
      initialFocus={
        profile.kind === "local"
          ? '[data-field="shell"]'
          : profile.kind === "serial"
            ? '[data-field="serialPort"]'
            : '[data-field="host"]'
      }
      titleId="session-dialog-title"
      title={
        <>
          {/* The badge carries the session colour picked below, so the
              dialog wears the identity the tab will have. */}
          <span
            className="session-dialog-badge"
            style={
              {
                "--session-color": profile.color ?? "var(--accent)",
              } as CSSProperties
            }
            aria-hidden="true"
          >
            <Icon name={protocolIcon(profile.kind)} />
          </span>
          <div className="session-dialog-heading">
            <div className="session-dialog-title" id="session-dialog-title">
              {saveSessionId
                ? t("session.saveTitle")
                : initial?.id
                  ? t("session.editTitle")
                  : t("session.newTitle")}
            </div>
            <div className="session-dialog-subtitle">{summary()}</div>
          </div>
          <button
            className="panel-action"
            type="button"
            // Closing mid-connect hid the form while the attempt kept running,
            // so a tab could still appear afterwards; the footer's own button is
            // the cancel path, and this one stays inert until the attempt ends.
            onClick={() => {
              if (!busy) onClose();
            }}
            aria-label={t("common.close")}
          >
            <Icon name="close" />
          </button>
        </>
      }
    >
      <div className="dialog-body session-dialog-body" onKeyDown={onBodyKeyDown}>
        <section className="session-section">
          <div className="session-section-heading">
            <Icon name="tag" />
            <span>{t("session.protocol")}</span>
          </div>
          <div className="session-form-grid">
            <div className="session-field is-wide">
              <div className="protocol-picker" role="radiogroup" aria-label={t("session.protocol")}>
                {protocolOptions(t)
                  .filter((option) => !sshOnly || option.kinds.includes("ssh"))
                  .map((option) => {
                    const active = option.kinds.includes(profile.kind);
                    // Keep the current sub-choice when the group already
                    // matches; otherwise select the option's default kind.
                    const target = active ? profile.kind : option.kinds[0];
                    return (
                      <button
                        key={option.kinds[0]}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`protocol-option${active ? " is-active" : ""}`}
                        onClick={() =>
                          patch({
                            kind: target,
                            port: defaultPort(
                              target,
                              profile.kind === target ? profile.port : null,
                            ),
                            // Groups belong to one category; FTP and SFTP share
                            // theirs, so the choice survives switching between
                            // them but is cleared across categories.
                            groupId:
                              groupCategory(profile.kind) === groupCategory(target)
                                ? profile.groupId
                                : null,
                          })
                        }
                      >
                        <span className="protocol-option-icon">
                          <Icon name={option.icon} />
                        </span>
                        <span className="protocol-option-label">{option.label}</span>
                        <small className="protocol-option-hint">{option.hint}</small>
                      </button>
                    );
                  })}
              </div>
            </div>
          </div>
        </section>

        {(profile.kind === "ssh" || profile.kind === "telnet") && (
          <section className="session-section">
            <div className="session-section-heading">
              <Icon name="server" />
              <span>
                {profile.kind === "ssh"
                  ? t("session.sshConnection")
                  : t("session.telnetConnection")}
              </span>
              <small>
                {profile.kind === "ssh" ? t("session.serverAndAuth") : t("session.telnetSubtitle")}
              </small>
            </div>
            <div className="session-form-grid">
              <div className="session-field is-wide">
                <span className="session-field-label">{t("session.protocol")}</span>
                <div className="kind-picker">
                  {(sshOnly ? ["ssh"] : (["ssh", "telnet"] as SessionKind[])).map((sub) => (
                    <button
                      key={sub}
                      className={`kind-option${profile.kind === sub ? " is-active" : ""}`}
                      onClick={() =>
                        patch({
                          kind: sub as SessionKind,
                          // Swap the default port when it is still the old
                          // default; keep a custom port untouched. The group
                          // survives — SSH and Telnet share one category.
                          port:
                            profile.port === defaultPort(profile.kind)
                              ? defaultPort(sub as SessionKind)
                              : profile.port,
                        })
                      }
                    >
                      {sub === "ssh" ? "SSH" : "Telnet"}
                    </button>
                  ))}
                </div>
              </div>

              <label className="session-field">
                <span className="session-field-label">{t("session.host")}</span>
                <input
                  {...RAW_TEXT_INPUT}
                  data-field="host"
                  ref={(element) => {
                    fieldRefs.current.host = element;
                  }}
                  value={profile.host ?? ""}
                  placeholder={profile.kind === "ssh" ? "example.com" : "192.168.1.1"}
                  onChange={(event) => patch({ host: event.target.value })}
                />
              </label>

              <label className="session-field">
                <span className="session-field-label">{t("session.port")}</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  data-field="port"
                  ref={(element) => {
                    fieldRefs.current.port = element;
                  }}
                  value={portText}
                  placeholder={String(defaultPort(profile.kind) ?? "")}
                  onChange={(event) => changePort(event.target.value)}
                />
              </label>

              {profile.kind === "ssh" ? (
                <>
                  <label className="session-field">
                    <span className="session-field-label">{t("session.username")}</span>
                    <input
                      {...RAW_TEXT_INPUT}
                      value={profile.username ?? ""}
                      placeholder="user"
                      onChange={(event) => patch({ username: event.target.value })}
                    />
                  </label>

                  {renderServerAuthFields()}
                </>
              ) : (
                <>
                  <label className="session-field">
                    <span className="session-field-label">{t("session.username")}</span>
                    <input
                      {...RAW_TEXT_INPUT}
                      value={profile.username ?? ""}
                      placeholder={t("session.optional")}
                      onChange={(event) => patch({ username: event.target.value })}
                    />
                  </label>
                  <div className="session-field">
                    <label className="session-field-label" htmlFor="session-telnet-password">
                      {t("session.password")}
                    </label>
                    <div className="serial-port-row">
                      <input
                        {...RAW_TEXT_INPUT}
                        id="session-telnet-password"
                        type="password"
                        value={profile.password ?? ""}
                        // As for SSH, a saved password never reaches this
                        // dialog, so only a new session can say "optional".
                        placeholder={editingSaved ? t("session.secretKept") : t("session.optional")}
                        onChange={(event) => patch({ password: event.target.value })}
                      />
                      {secretClearButton(profile.password, () => patch({ password: "" }))}
                    </div>
                    {secretClearNote(profile.password)}
                  </div>
                  {renderSecretsHint()}
                  <div className="session-note is-wide">
                    <Icon name="info" />
                    <span>{t("session.telnetLoginNote")}</span>
                  </div>
                  {renderTextFields(false)}
                  <div className="session-note is-wide">
                    <Icon name="info" />
                    <span>{t("session.telnetPortNote")}</span>
                  </div>
                  <div className="session-note is-warning is-wide">
                    <Icon name="warning" />
                    <span>{t("session.telnetWarning")}</span>
                  </div>
                </>
              )}
            </div>
          </section>
        )}

        {(profile.kind === "sftp" || profile.kind === "ftp") && (
          <section className="session-section">
            <div className="session-section-heading">
              <Icon name="folder" />
              <span>{t("session.sftpConnection")}</span>
              <small>
                {profile.kind === "sftp" ? t("session.sftpSubtitle") : t("session.ftpSubtitle")}
              </small>
            </div>
            <div className="session-form-grid">
              <div className="session-field is-wide">
                <span className="session-field-label">{t("session.protocol")}</span>
                <div className="kind-picker">
                  {(["sftp", "ftp"] as SessionKind[]).map((sub) => (
                    <button
                      key={sub}
                      className={`kind-option${profile.kind === sub ? " is-active" : ""}`}
                      onClick={() =>
                        patch({
                          kind: sub,
                          // Swap the default port when it is still the old
                          // default; keep a custom port untouched. The group
                          // survives — FTP and SFTP share one category.
                          port:
                            profile.port === defaultPort(profile.kind)
                              ? defaultPort(sub)
                              : profile.port,
                        })
                      }
                    >
                      {sub === "sftp" ? t("session.sftpOverSsh") : t("session.ftp")}
                    </button>
                  ))}
                </div>
              </div>

              <label className="session-field">
                <span className="session-field-label">{t("session.host")}</span>
                <input
                  {...RAW_TEXT_INPUT}
                  data-field="host"
                  ref={(element) => {
                    fieldRefs.current.host = element;
                  }}
                  value={profile.host ?? ""}
                  placeholder={profile.kind === "sftp" ? "sftp.example.com" : "ftp.example.com"}
                  onChange={(event) => patch({ host: event.target.value })}
                />
              </label>

              <label className="session-field">
                <span className="session-field-label">{t("session.port")}</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  data-field="port"
                  ref={(element) => {
                    fieldRefs.current.port = element;
                  }}
                  value={portText}
                  placeholder={String(defaultPort(profile.kind) ?? "")}
                  onChange={(event) => changePort(event.target.value)}
                />
              </label>

              <label className="session-field">
                <span className="session-field-label">{t("session.username")}</span>
                <input
                  {...RAW_TEXT_INPUT}
                  value={profile.username ?? ""}
                  placeholder={profile.kind === "sftp" ? "user" : "anonymous"}
                  onChange={(event) => patch({ username: event.target.value })}
                />
              </label>

              {profile.kind === "sftp" ? (
                <>
                  {renderServerAuthFields()}
                  {renderJumpHostField()}
                </>
              ) : (
                <>
                  <div className="session-field">
                    <label className="session-field-label" htmlFor="session-ftp-password">
                      {t("session.password")}
                    </label>
                    <div className="serial-port-row">
                      <input
                        {...RAW_TEXT_INPUT}
                        id="session-ftp-password"
                        type="password"
                        value={profile.password ?? ""}
                        // "Optional for anonymous FTP" is only true of a profile
                        // with nothing saved; an edited one may hold a password
                        // the backend will not send back.
                        placeholder={
                          editingSaved ? t("session.secretKept") : t("session.optionalAnonFtp")
                        }
                        onChange={(event) => patch({ password: event.target.value })}
                      />
                      {secretClearButton(profile.password, () => patch({ password: "" }))}
                    </div>
                    {secretClearNote(profile.password)}
                  </div>
                  {renderSecretsHint()}

                  <div className="session-note is-warning is-wide">
                    <Icon name="warning" />
                    <span>{t("session.ftpWarning")}</span>
                  </div>
                </>
              )}
            </div>
          </section>
        )}

        {isSshTransport(profile.kind) && (
          <details
            className="session-section session-advanced"
            open={Boolean(
              initial?.jumpProfileIds?.length ||
                initial?.forwards?.length ||
                initial?.locale ||
                (initial?.encoding && initial.encoding !== "UTF-8") ||
                initial?.backspace === "controlH",
            )}
          >
            <summary className="session-section-heading">
              <Icon name="chevron-right" />
              {t("session.advanced")}
            </summary>
            {profile.kind === "ssh" && (
              <div className="session-form-grid">
                {renderJumpHostField()}
                {renderTextFields(true)}
              </div>
            )}
            {renderForwardsSection()}
          </details>
        )}

        {profile.kind === "local" && (
          <section className="session-section">
            <div className="session-section-heading">
              <Icon name="terminal" />
              <span>{t("session.localShell")}</span>
              <small>{t("session.processAndCwd")}</small>
            </div>
            <div className="session-form-grid">
              <label className="session-field is-wide">
                <span className="session-field-label">{t("session.shell")}</span>
                <input
                  {...RAW_TEXT_INPUT}
                  value={profile.shell ?? ""}
                  data-field="shell"
                  placeholder={IS_WINDOWS ? "%COMSPEC%" : "$SHELL"}
                  onChange={(event) => patch({ shell: event.target.value })}
                />
              </label>
              <label className="session-field is-wide">
                <span className="session-field-label">{t("session.directory")}</span>
                <input
                  {...RAW_TEXT_INPUT}
                  value={profile.cwd ?? ""}
                  placeholder={t("session.homeDirectory")}
                  onChange={(event) => patch({ cwd: event.target.value })}
                />
              </label>
              {renderTextFields(true)}
            </div>
          </section>
        )}

        {profile.kind === "serial" && (
          <section className="session-section">
            <div className="session-section-heading">
              <Icon name="circuit-board" />
              <span>{t("session.serialConnection")}</span>
              <small>
                {profile.dataBits ?? 8}-{parityCode}-{profile.stopBits ?? 1}
                {profile.flowControl && profile.flowControl !== "none"
                  ? ` · ${
                      profile.flowControl === "software"
                        ? t("session.flowWordSoftware")
                        : t("session.flowWordHardware")
                    } ${t("session.flowControl")}`
                  : t("session.noFlowControl")}
              </small>
            </div>
            <div className="session-form-grid">
              <div className="session-field is-wide">
                <span className="session-field-label">{t("session.port")}</span>
                <div className="serial-port-row">
                  <select
                    value={profile.portName ?? ""}
                    data-field="serialPort"
                    aria-label={t("session.port")}
                    ref={(element) => {
                      fieldRefs.current.serialPort = element;
                    }}
                    onChange={(event) => patch({ portName: event.target.value })}
                  >
                    <option value="">{t("session.selectPort")}</option>
                    {/* A saved port this machine no longer lists - the
                      adapter is gone, or a refresh dropped it. Without an
                      entry for it the box reads blank while the subtitle and
                      Connect still name it, so the field would contradict the
                      dialog's own header. */}
                    {profile.portName && !selectedPort && (
                      <option value={profile.portName}>{profile.portName}</option>
                    )}
                    {ports.map((port) => (
                      <option key={port.portName} value={port.portName}>
                        {port.portName}
                        {port.description ? ` — ${port.description}` : ""}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn serial-refresh"
                    onClick={() =>
                      api
                        .listSerialPorts()
                        .then(setPorts)
                        .catch(() => undefined)
                    }
                    title={t("session.refreshPorts")}
                    aria-label={t("session.refreshPorts")}
                  >
                    <Icon name="refresh" />
                  </button>
                </div>
                <small className="session-field-hint">
                  {selectedPort?.description ||
                    (ports.length ? t("session.portHintDetected") : t("session.portHintNone"))}
                </small>
              </div>

              <div className="session-field is-wide">
                <label className="session-field-label" htmlFor="serial-baud-rate">
                  {t("session.baudRate")}
                </label>
                {/* Text rather than a number input: no spinner, and
                      nothing but digits gets in. */}
                <ComboBox
                  id="serial-baud-rate"
                  inputMode="numeric"
                  maxLength={10}
                  value={profile.baudRate?.toString() ?? ""}
                  placeholder="115200"
                  options={BAUD_RATE_OPTIONS}
                  suffix={t("session.baudUnit")}
                  listLabel={t("session.baudRates")}
                  inputRef={(element) => {
                    fieldRefs.current.baudRate = element;
                  }}
                  onChange={(text) => {
                    const digits = text.replace(/\D/g, "");
                    patch({ baudRate: digits ? Number(digits) : null });
                  }}
                />
                <small className="session-field-hint">{t("session.baudHint")}</small>
              </div>

              <label className="session-field">
                <span className="session-field-label">{t("session.dataBits")}</span>
                <select
                  value={profile.dataBits ?? 8}
                  onChange={(event) => patch({ dataBits: Number(event.target.value) })}
                >
                  {[5, 6, 7, 8].map((bits) => (
                    <option key={bits} value={bits}>
                      {t("session.bitsCount", { count: bits })}
                    </option>
                  ))}
                </select>
              </label>

              <label className="session-field">
                <span className="session-field-label">{t("session.stopBits")}</span>
                <select
                  value={profile.stopBits ?? 1}
                  onChange={(event) => patch({ stopBits: Number(event.target.value) })}
                >
                  <option value={1}>{t("session.stopBitOne")}</option>
                  <option value={2}>{t("session.stopBitTwo")}</option>
                </select>
              </label>

              <label className="session-field">
                <span className="session-field-label">{t("session.parity")}</span>
                <select
                  value={profile.parity ?? "none"}
                  onChange={(event) => patch({ parity: event.target.value })}
                >
                  <option value="none">{t("session.parityNone")}</option>
                  <option value="odd">{t("session.parityOdd")}</option>
                  <option value="even">{t("session.parityEven")}</option>
                </select>
              </label>

              <label className="session-field">
                <span className="session-field-label">{t("session.flowControlField")}</span>
                <select
                  value={profile.flowControl ?? "none"}
                  onChange={(event) => patch({ flowControl: event.target.value })}
                >
                  <option value="none">{t("session.flowNone")}</option>
                  <option value="software">{t("session.flowSoftware")}</option>
                  <option value="hardware">{t("session.flowHardware")}</option>
                </select>
              </label>
              {renderTextFields(false)}
            </div>
          </section>
        )}

        <details
          className="session-section session-organization"
          open={initial?.id ? true : undefined}
        >
          <summary className="session-section-heading">
            <Icon name="chevron-right" />
            {t("session.organization")}
          </summary>
          <div className="session-form-grid">
            <label className="session-field">
              <span className="session-field-label">{t("session.name")}</span>
              <input
                {...RAW_TEXT_INPUT}
                data-field="name"
                ref={(element) => {
                  fieldRefs.current.name = element;
                }}
                value={profile.name}
                placeholder={defaultName()}
                onChange={(event) => patch({ name: event.target.value })}
              />
            </label>

            <div className="session-field">
              <span className="session-field-label">{t("session.color")}</span>
              <div
                ref={colorPickerRef}
                className="session-color-picker"
                role="radiogroup"
                aria-label={t("session.sessionColor")}
                onKeyDown={(event) => {
                  const current = SESSION_COLORS.indexOf(
                    (event.target as HTMLElement).dataset.color ?? "",
                  );
                  if (current < 0) return;
                  const next = nextColorIndex(
                    event.key,
                    current,
                    SESSION_COLORS.length,
                    COLOR_PICKER_COLUMNS,
                  );
                  if (next == null) return;
                  event.preventDefault();
                  const color = SESSION_COLORS[next];
                  patch({ color });
                  colorPickerRef.current
                    ?.querySelector<HTMLButtonElement>(`[data-color="${color}"]`)
                    ?.focus();
                }}
              >
                {SESSION_COLORS.map((color, index) => {
                  const selected = profile.color === color;
                  // Roving tabindex: only the selected swatch is a Tab stop,
                  // so Tab moves on to the next field and arrow keys pick colors.
                  const tabbable =
                    selected || (!SESSION_COLORS.includes(profile.color ?? "") && index === 0);
                  return (
                    <button
                      key={color}
                      type="button"
                      role="radio"
                      data-color={color}
                      tabIndex={tabbable ? 0 : -1}
                      className={`session-color-option${selected ? " is-selected" : ""}`}
                      style={{ background: color }}
                      aria-checked={selected}
                      aria-label={t("session.useColor", { color })}
                      title={color}
                      onClick={() => patch({ color })}
                    />
                  );
                })}
              </div>
            </div>
            <div className="session-field is-wide">
              <label className="session-field-label" htmlFor="session-group">
                {t("session.group")}
              </label>
              <select
                id="session-group"
                value={profile.groupId ?? ""}
                onChange={(event) => patch({ groupId: event.target.value || null })}
              >
                <option value="">
                  {t("session.noGroup", { section: sectionLabel(profile.kind, t) })}
                </option>
                {groupChoices.map(({ group }) => (
                  <option key={group.id} value={group.id}>
                    {groupPath(groups, group.id).join(" / ")}
                  </option>
                ))}
              </select>
              {groupChoices.length === 0 && (
                <small className="session-field-hint">{t("session.groupHint")}</small>
              )}
            </div>
            {/* Every shell profile may carry a first command; a brand-new one
                gets it when Save or Connect hands back an id. */}
            {(profile.kind === "ssh" || profile.kind === "local") && (
              <div className="session-field is-wide">
                <label className="session-field-label" htmlFor="session-startup">
                  {t("session.startupTitle")}
                </label>
                <input
                  {...RAW_TEXT_INPUT}
                  id="session-startup"
                  value={startupDraft}
                  placeholder={t("session.startupPlaceholder")}
                  onChange={(event) => setStartupDraft(event.target.value)}
                />
                <small className="session-field-hint">{t("session.startupHint")}</small>
              </div>
            )}
          </div>
        </details>

        {!isFileSession(profile.kind) && renderRecordingSection()}
      </div>

      {/* Outside the scrolling body: a failed Connect must be visible even
            when the form is scrolled to the top. */}
      {error && (
        <div className="dialog-error session-dialog-error" id={SESSION_ERROR_ID} role="alert">
          <Icon name="error" />
          {connectionError ? (
            <div>
              <strong>
                {t(profile.kind === "local" ? "session.localStartHelp" : "session.connectionHelp")}
              </strong>
              <div>{t("session.retryHint")}</div>
              {blamedRecordingFolder(profile, defaultRecordDir) && (
                // The recording folder is created before the transport starts,
                // so an unusable one is the failure's whole cause; without this
                // line the headline blames the address, network and credentials.
                <div>
                  {t("session.recordFolderBlamed", {
                    path: blamedRecordingFolder(profile, defaultRecordDir) ?? "",
                  })}
                </div>
              )}
              <details>
                <summary>{t("session.errorDetails")}</summary>
                <pre>{error}</pre>
              </details>
            </div>
          ) : (
            <span>{error}</span>
          )}
        </div>
      )}

      <div className="dialog-footer">
        {/* While the handshake runs this button is the documented way out:
            it cancels the attempt instead of being disabled, which is what
            "cannot cancel a connect in progress" used to mean. */}
        <button
          type="button"
          className="btn"
          onClick={busyAction === "connect" ? cancelConnect : onClose}
          disabled={busy && busyAction !== "connect"}
        >
          {busyAction === "connect"
            ? t("session.cancelConnect")
            : t(profile.id && !initial?.id ? "common.close" : "common.cancel")}
        </button>
        <button
          type="button"
          className={`btn${saveSessionId ? " is-primary" : ""}`}
          onClick={save}
          disabled={busy}
        >
          <Icon name="save" />
          {busyAction === "save" || (saveSessionId && busy)
            ? t("session.saving")
            : t("common.save")}
        </button>
        {!sshOnly && !saveSessionId && (
          <button
            type="button"
            className={`btn is-primary${busyAction === "connect" ? " is-loading" : ""}`}
            onClick={connect}
            disabled={busy}
          >
            <Icon name="plug" />
            {busyAction === "connect"
              ? t("session.connecting")
              : t(
                  profile.kind === "local" && !initial?.id
                    ? "session.connect"
                    : "session.saveConnect",
                )}
          </button>
        )}
      </div>
    </ModalDialog>
  );
}
