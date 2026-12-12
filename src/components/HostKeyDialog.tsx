import { useState } from "react";
import { errorText } from "../errorInfo";

import type { HostKeyPrompt } from "../store";
import { useT } from "../useT";
import { ModalDialog } from "./ModalDialog";

interface Props {
  prompt: HostKeyPrompt;
  /** Records the new key and reconnects; rejects if known_hosts can't be updated. */
  onAccept: () => Promise<void>;
  onCancel: () => void;
}

/** The file under /etc/ssh whose fingerprint the user can compare against. */
function serverKeyFile(keyType: string): string {
  const family = ["ed25519", "ecdsa", "rsa"].find((name) => keyType.includes(name));
  return `/etc/ssh/ssh_host_${family ?? "<type>"}_key.pub`;
}

/**
 * Shown when an SSH server presents a key that differs from the one recorded
 * for it. The safe answer is the default: Cancel has focus (show-modal focus
 * algorithm picks the first focusable), Esc cancels through the primitive,
 * and accepting takes a deliberate click — no Enter shortcut exists, so a
 * stray Enter cannot accept a new host key.
 */
export function HostKeyDialog({ prompt, onAccept, onCancel }: Props) {
  const { change } = prompt;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const t = useT();

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      // On success the prompt is cleared and this dialog unmounts.
      await onAccept();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <ModalDialog
      open
      initialFocus=".btn:not(.is-danger)"
      role="alertdialog"
      labelledBy="host-key-title"
      contentClassName="confirm-dialog host-key-dialog"
      onClose={() => {
        if (!busy) onCancel();
      }}
      dismissable={!busy}
    >
      <div className="dialog-header" id="host-key-title">
        {t("hostKey.title")}
      </div>
      <div className="dialog-body confirm-dialog-body">
        <span>
          <strong>
            {change.host}:{change.port}
          </strong>
          {t("hostKey.presented")}
        </span>
        <dl className="host-key-facts">
          {change.hostKeyAlias && (
            <>
              <dt>HostKeyAlias</dt>
              <dd>{change.hostKeyAlias}</dd>
            </>
          )}
          <dt>{t("hostKey.newKey")}</dt>
          <dd>
            {change.keyType} {change.fingerprint}
          </dd>
          <dt>{t("hostKey.recordedIn")}</dt>
          <dd>
            {t("hostKey.recordedInValue", {
              file: change.knownHosts,
              line: change.line,
            })}
          </dd>
        </dl>
        <span className="confirm-dialog-hint">
          {t("hostKey.hintStart")}
          <code>ssh-keygen -lf {serverKeyFile(change.keyType)}</code>
          {t("hostKey.hintEnd")}
        </span>
        {error && <div className="dialog-error">{error}</div>}
      </div>
      <div className="dialog-footer confirm-dialog-footer">
        <span className="confirm-dialog-keys">
          <kbd>Esc</kbd> {t("keys.cancel")}
        </span>
        <button autoFocus type="button" className="btn" onClick={onCancel} disabled={busy}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="btn is-danger"
          onClick={() => void accept()}
          disabled={busy}
        >
          {busy ? t("hostKey.accepting") : t("hostKey.accept")}
        </button>
      </div>
    </ModalDialog>
  );
}
