import { useState } from "react";
import * as api from "../api";
import { errorText } from "../errorInfo";
import type { FileEntry } from "../types";
import { useT } from "../useT";
import { ModalDialog } from "./ModalDialog";
import { entryTitle } from "./panels/filerPresentation";

interface Props {
  entry: FileEntry;
  /** Only a live SFTP-backed listing supplies an id. */
  sessionId: string | null;
  onChanged: () => void;
  onClose: () => void;
}

export function FilePropertiesDialog({ entry, sessionId, onChanged, onClose }: Props) {
  const t = useT();
  const initial = entry.permissions == null ? null : entry.permissions & 0o7777;
  const [draft, setDraft] = useState(() => initial?.toString(8).padStart(4, "0") ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editable = !!sessionId && !entry.isSymlink && initial !== null;
  const mode = /^[0-7]{3,4}$/.test(draft) ? Number.parseInt(draft, 8) : null;
  const canApply = editable && mode !== null && mode !== initial && !busy;
  const apply = async () => {
    if (!canApply || !sessionId || mode === null) return;
    setBusy(true);
    setError(null);
    try {
      await api.sftpChmod(sessionId, entry.path, mode);
      onChanged();
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <ModalDialog
      open
      labelledBy="properties-title"
      contentClassName="confirm-dialog"
      onClose={onClose}
      dismissable={!busy}
      closeOnEscape={!busy}
    >
      <div className="dialog-header" id="properties-title">
        {t("filer.properties")}
      </div>
      <div className="dialog-body confirm-dialog-body">
        <span className="confirm-dialog-target is-multiple">{entryTitle(entry, t)}</span>
        {editable ? (
          <>
            <label className="session-field">
              <span className="session-field-label">{t("filer.permissions")}</span>
              <input
                value={draft}
                disabled={busy}
                inputMode="numeric"
                aria-invalid={mode === null}
                aria-describedby="permission-hint"
                onChange={(e) => {
                  setDraft(e.target.value);
                  setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  void apply();
                }}
              />
            </label>
            <span id="permission-hint" className="confirm-dialog-hint">
              {t("filer.permissionHint")}
            </span>
          </>
        ) : (
          <span className="confirm-dialog-hint">{t("filer.readOnlyMode")}</span>
        )}
        {error && (
          <div role="alert" className="dialog-error">
            {error}
          </div>
        )}
      </div>
      <div className="dialog-footer confirm-dialog-footer">
        <button className="btn" type="button" disabled={busy} onClick={onClose}>
          {t(editable ? "common.cancel" : "common.close")}
        </button>
        {editable && (
          <button
            className="btn is-primary"
            type="button"
            disabled={!canApply}
            onClick={() => void apply()}
          >
            {t("filer.applyMode")}
          </button>
        )}
      </div>
    </ModalDialog>
  );
}
