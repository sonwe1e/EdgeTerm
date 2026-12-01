import { useRef, useState } from "react";

import * as api from "../api";
import { errorText } from "../errorInfo";
import type { Translate } from "../i18n";
import { open as openDialog } from "../nativeDialog";
import type { SessionProfile } from "../types";
import { useT } from "../useT";
import { Icon } from "./icons";
import { ModalDialog } from "./ModalDialog";

interface Props {
  /** The saved session the login belongs to; its id addresses the profile. */
  profile: SessionProfile;
  /** The live SSH session the install and the check run against. */
  sessionId: string;
  /**
   * Raised once the backend saved the new login. The caller adopts it on the
   * live tab's own profile copy, so a reconnect dials with the key.
   */
  onConfigured: (login: { privateKeyPath: string; passphrase: string | null }) => void;
  onClose: () => void;
}

type Outcome = { kind: "failed"; message: string } | { kind: "ran"; setup: api.KeySetup };

type Preview = { kind: "ok"; summary: api.KeySummary } | { kind: "error"; message: string };

/** The generate row's path field, so its Enter can be told apart from others. */
const GENERATE_PATH_ID = "key-setup-generate-path";

/**
 * A typed path with `~` resolved to the home directory the backend reported.
 * `~/.ssh/id_ed25519` is what every SSH guide writes and what this dialog's own
 * placeholder shows, so it has to reach the backend as a real path — the key
 * commands take a path, not a shell expression.
 */
async function resolvePath(raw: string): Promise<string> {
  const path = raw.trim();
  if (!path.startsWith("~")) return path;
  const home = await api.localHome().catch(() => "");
  if (!home) return path;
  const rest = path.slice(1);
  if (rest === "" || rest === "/" || rest === "\\") return home;
  return home + (rest.startsWith("/") || rest.startsWith("\\") ? rest : `/${rest}`);
}

/** The folder a file path lives in, in either separator's spelling. */
function parentDirectory(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut > 0 ? path.slice(0, cut) : "";
}

/** Whether the folder is missing, so a write there will fail. */
async function directoryMissing(path: string): Promise<boolean> {
  try {
    await api.localList(path);
    return false;
  } catch {
    return true;
  }
}

/**
 * What the last run means, in the user's words. The install and the check
 * are reported apart on purpose: a key that reached the server but was not
 * proven to log in must read as exactly that, not as a plain failure.
 */
function resultLine(t: Translate, setup: api.KeySetup): string {
  if (setup.saved) return t("keySetup.verifiedSaved");
  const state =
    setup.install.outcome === "added"
      ? t("keySetup.installedNotVerified")
      : setup.install.outcome === "present"
        ? t("keySetup.presentNotVerified")
        : t("keySetup.restrictedNotVerified", {
            options: setup.install.options ?? "",
          });
  return t("keySetup.notVerified", { state, reason: setup.check.message });
}

/**
 * One-click public-key login, opened from a saved session's menu: pick a
 * private key, install its public half into the server the session runs on,
 * and check on a fresh connection that the key alone logs in. The saved
 * session is only switched to the key once that check passed; the result
 * still reports an install that stopped there, so "installed but not
 * verified" is never mistaken for "nothing happened".
 */
export function PublicKeyLoginDialog({ profile, sessionId, onConfigured, onClose }: Props) {
  const t = useT();
  const [keyPath, setKeyPath] = useState(profile.privateKeyPath ?? "");
  const [passphrase, setPassphrase] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const requestId = useRef<string | null>(null);
  /** Only the newest inspection may write; an earlier one can land later. */
  const previewSerial = useRef(0);
  /** The generate-a-key row, once the user opened it: the path to write. */
  const [generating, setGenerating] = useState<{ path: string } | null>(null);
  const [generateBusy, setGenerateBusy] = useState(false);
  /** A folder the last generation could not write into, with a way to create it. */
  const [missingParent, setMissingParent] = useState<string | null>(null);

  const target = `${profile.username ?? ""}@${profile.host ?? ""}:${profile.port ?? 22}`;

  const inspect = async (rawPath: string, pass: string) => {
    const serial = ++previewSerial.current;
    if (!rawPath.trim()) {
      setPreview(null);
      return;
    }
    try {
      const summary = await api.inspectPrivateKey(await resolvePath(rawPath), pass || undefined);
      if (serial === previewSerial.current) setPreview({ kind: "ok", summary });
    } catch (error) {
      if (serial === previewSerial.current) {
        setPreview({ kind: "error", message: errorText(error) });
      }
    }
  };

  /** A blur must not start a read that the button just started writing. */
  const inspectOnBlur = () => {
    if (busy || generateBusy) return;
    void inspect(keyPath, passphrase);
  };

  const browse = async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        title: t("keySetup.pickKey"),
        defaultPath: keyPath.trim() || undefined,
      });
      if (typeof picked !== "string") return;
      setKeyPath(picked);
      setOutcome(null);
      await inspect(picked, passphrase);
    } catch (error) {
      setPreview({ kind: "error", message: errorText(error) });
    }
  };

  /**
   * Opens the generate row at the conventional default path. The home
   * directory is read only once the user asks for a new key, so opening the
   * dialog itself stays free of IPC.
   */
  const startGenerate = async () => {
    try {
      const home = await api.localHome();
      setGenerating({ path: `${home}/.ssh/id_ed25519` });
      setPreview(null);
      setOutcome(null);
    } catch (error) {
      setPreview({ kind: "error", message: errorText(error) });
    }
  };

  /**
   * Writes a brand-new key at the chosen path, encrypted with the dialog's
   * passphrase when one is set. The backend refuses to overwrite an existing
   * file; that refusal is reported like any other preview error and the row
   * stays open, so another path can be tried. On success the path lands in
   * the form and the new key's fingerprint becomes the preview.
   *
   * A folder that does not exist yet (`.ssh` on a fresh machine) is the one
   * first-run failure worth naming: the row offers to create it and write the
   * key again instead of leaving "No such file or directory" on screen.
   */
  const writeKey = async (typed: string) => {
    const serial = ++previewSerial.current;
    setMissingParent(null);
    try {
      const path = await resolvePath(typed);
      const summary = await api.generatePrivateKey(path, passphrase);
      if (serial !== previewSerial.current) return;
      setKeyPath(path);
      setPreview({ kind: "ok", summary });
      setOutcome(null);
      setGenerating(null);
    } catch (error) {
      if (serial !== previewSerial.current) return;
      setPreview({ kind: "error", message: errorText(error) });
      const parent = parentDirectory(await resolvePath(typed));
      if (parent && (await directoryMissing(parent))) setMissingParent(parent);
    }
  };

  const generate = async () => {
    const typed = generating?.path ?? "";
    if (!typed.trim() || generateBusy) return;
    setGenerateBusy(true);
    try {
      await writeKey(typed);
    } finally {
      setGenerateBusy(false);
    }
  };

  const createParentDirectory = async () => {
    const parent = missingParent;
    if (!parent || generateBusy) return;
    setGenerateBusy(true);
    try {
      await api.localMkdir(parent);
      setMissingParent(null);
      await writeKey(generating?.path ?? "");
    } catch (error) {
      setPreview({ kind: "error", message: errorText(error) });
    } finally {
      setGenerateBusy(false);
    }
  };

  const run = async () => {
    const typed = keyPath.trim();
    if (!typed || busy) return;
    const id = api.newKeyCheckId();
    requestId.current = id;
    // A preview still in flight must not land on top of the report this run is
    // about to write.
    previewSerial.current += 1;
    setBusy(true);
    setStopping(false);
    setOutcome(null);
    setPreview(null);
    try {
      const path = await resolvePath(typed);
      if (path !== typed) setKeyPath(path);
      const setup = await api.configurePublicKeyLogin(
        sessionId,
        id,
        profile.id,
        path,
        passphrase || null,
      );
      setOutcome({ kind: "ran", setup });
      if (setup.saved) {
        onConfigured({ privateKeyPath: path, passphrase: passphrase || null });
      }
    } catch (error) {
      setOutcome({ kind: "failed", message: errorText(error) });
    } finally {
      setBusy(false);
      setStopping(false);
      requestId.current = null;
    }
  };

  /**
   * Accepts the key the check was refused by, then runs the check again. The
   * backend hands the change back for exactly this decision; ignoring it left
   * "installed, but not verified" as a dead end.
   */
  const acceptNewHostKey = async () => {
    const change = outcome?.kind === "ran" ? outcome.setup.check.change : null;
    if (!change || busy) return;
    setBusy(true);
    try {
      await api.acceptHostKey(change);
    } catch (error) {
      setOutcome({
        kind: "failed",
        message: t("keySetup.acceptHostKeyFailed", { message: errorText(error) }),
      });
      setBusy(false);
      return;
    }
    setBusy(false);
    await run();
  };

  /**
   * A press while the setup runs asks the backend to stop the check — the
   * key may already be installed by then, so the dialog stays up to report
   * it. A key generation in flight closes nothing either: its result (the
   * path and the fingerprint) would be lost. Any other time the press
   * closes.
   */
  const cancel = () => {
    if (!busy && !generateBusy) {
      onClose();
      return;
    }
    if (requestId.current) {
      void api.cancelKeyCheck(requestId.current);
      setStopping(true);
    }
  };

  return (
    <ModalDialog
      open
      dismissable={false}
      contentClassName="key-setup-dialog"
      labelledBy="key-setup-title"
      title={t("keySetup.title")}
      onClose={cancel}
      // The generate row is a sub-panel: Escape closes the row first, and
      // Enter in its path field writes the key. Both used to fall through —
      // Escape shut the whole dialog and Enter did nothing.
      onKeyDown={(event) => {
        if (generating === null) return;
        if (event.key === "Escape") {
          if (generateBusy) return;
          event.preventDefault();
          setGenerating(null);
          setMissingParent(null);
          return;
        }
        if (event.key !== "Enter") return;
        if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.nativeEvent.isComposing) return;
        if ((event.target as HTMLElement).id !== GENERATE_PATH_ID) return;
        event.preventDefault();
        void generate();
      }}
    >
      <div className="dialog-body key-setup-body">
        <p className="key-setup-intro">{t("keySetup.intro", { target })}</p>

        <label className="session-field is-wide">
          <span className="session-field-label">{t("keySetup.privateKey")}</span>
          <div className="key-setup-path">
            <input
              autoFocus
              value={keyPath}
              placeholder={t("keySetup.pathPlaceholder")}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              disabled={busy || generateBusy}
              onChange={(event) => {
                setKeyPath(event.target.value);
                setPreview(null);
                setOutcome(null);
              }}
              onBlur={inspectOnBlur}
            />
            <button
              type="button"
              className="btn"
              onClick={() => void browse()}
              disabled={busy || generateBusy}
            >
              {t("keySetup.browse")}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => void startGenerate()}
              disabled={busy || generating !== null}
            >
              {t("keySetup.generate")}
            </button>
          </div>
        </label>

        {/* Where a brand-new key is written: the path defaults to the
            conventional one, an existing file is never overwritten, and the
            passphrase above (when set) encrypts the new key. */}
        {generating && (
          <div className="session-field is-wide">
            <div className="key-setup-path">
              <input
                autoFocus
                id={GENERATE_PATH_ID}
                value={generating.path}
                placeholder={t("keySetup.pathPlaceholder")}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                disabled={generateBusy}
                aria-label={t("keySetup.generatePathAria")}
                onChange={(event) => {
                  setGenerating({ path: event.target.value });
                  setPreview(null);
                  setMissingParent(null);
                }}
              />
              <button
                type="button"
                className="btn is-primary"
                onClick={() => void generate()}
                disabled={generateBusy || !generating.path.trim()}
              >
                {generateBusy ? t("keySetup.generating") : t("keySetup.generateRun")}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setGenerating(null);
                  setMissingParent(null);
                }}
                disabled={generateBusy}
              >
                {t("keySetup.cancel")}
              </button>
            </div>
            <span className="confirm-dialog-hint">{t("keySetup.generateHint")}</span>
            {/* A first run on a fresh machine has no ~/.ssh yet: name the
                folder and offer to create it instead of only repeating the
                operating system's "No such file or directory". */}
            {missingParent && (
              <>
                <div className="session-note is-warning is-wide">
                  <Icon name="warning" />
                  <span>{t("keySetup.missingParent", { path: missingParent })}</span>
                </div>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void createParentDirectory()}
                  disabled={generateBusy}
                >
                  {t("keySetup.createParent")}
                </button>
              </>
            )}
          </div>
        )}

        <label className="session-field is-wide">
          <span className="session-field-label">{t("keySetup.passphrase")}</span>
          <div className="key-setup-field">
            <input
              type="password"
              value={passphrase}
              autoComplete="off"
              disabled={busy || generateBusy}
              onChange={(event) => {
                setPassphrase(event.target.value);
                setPreview(null);
              }}
              onBlur={inspectOnBlur}
            />
            <span className="confirm-dialog-hint">{t("keySetup.passphraseHint")}</span>
          </div>
        </label>

        {preview?.kind === "ok" && (
          <div className="key-setup-result" role="status">
            <Icon name="key" />
            <span>
              {t("keySetup.preview", {
                type: preview.summary.keyType,
                fingerprint: preview.summary.fingerprint,
              })}
            </span>
          </div>
        )}
        {preview?.kind === "error" && (
          <div className="dialog-error session-dialog-error" role="alert">
            <Icon name="error" />
            <span>{preview.message}</span>
          </div>
        )}

        {outcome?.kind === "failed" && (
          <div className="dialog-error session-dialog-error" role="alert">
            <Icon name="error" />
            <span>{t("keySetup.failed", { message: outcome.message })}</span>
          </div>
        )}
        {outcome?.kind === "ran" && (
          <>
            <div
              className={`key-setup-result ${outcome.setup.saved ? "is-ok" : "is-warn"}`}
              role={outcome.setup.saved ? "status" : "alert"}
            >
              <Icon name={outcome.setup.saved ? "check" : "warning"} />
              <span>{resultLine(t, outcome.setup)}</span>
            </div>
            <div className="key-setup-entry">
              {t("keySetup.entry", { path: outcome.setup.install.path })}
            </div>
            {!outcome.setup.saved && (
              <div className="key-setup-entry is-plain">{t("keySetup.notSaved")}</div>
            )}
            {/* The server's own key changed. Nothing was proven about the key,
                and accepting the new host key is the reader's decision — the
                backend sends it here for exactly that. */}
            {outcome.setup.check.change && (
              <>
                <div className="key-setup-entry is-plain">{t("keySetup.hostKeyChanged")}</div>
                <div className="key-setup-entry">{outcome.setup.check.change.fingerprint}</div>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void acceptNewHostKey()}
                  disabled={busy}
                >
                  {t("keySetup.acceptHostKey")}
                </button>
              </>
            )}
          </>
        )}
      </div>

      <div className="dialog-footer">
        <button type="button" className="btn" onClick={cancel} disabled={generateBusy}>
          {busy ? (stopping ? t("keySetup.stopping") : t("keySetup.cancel")) : t("keySetup.close")}
        </button>
        <button
          type="button"
          className="btn is-primary"
          onClick={() => void run()}
          disabled={busy || generateBusy || !keyPath.trim()}
        >
          <Icon name="key" />
          {busy ? t("keySetup.running") : t("keySetup.run")}
        </button>
      </div>
    </ModalDialog>
  );
}
