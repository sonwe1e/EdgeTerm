import type { FileEntry } from "../types";
import { useT } from "../useT";
import { ModalDialog } from "./ModalDialog";

export function MoveEntriesDialog({
  entries,
  folder,
  location,
  onCancel,
  onConfirm,
}: {
  entries: readonly FileEntry[];
  folder: string;
  location: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  const visible = entries.slice(0, 5).map((entry) => entry.path);
  if (visible.length < entries.length) {
    visible.push(t("close.andMore", { count: entries.length - visible.length }));
  }
  return (
    <ModalDialog
      open
      role="alertdialog"
      labelledBy="move-entries-title"
      contentClassName="confirm-dialog"
      initialFocus=".confirm-dialog-footer .btn:not(.is-primary)"
      onClose={onCancel}
    >
      <div className="dialog-header" id="move-entries-title">
        {entries.length === 1
          ? t("filer.moveFolderTitle")
          : t("filer.moveManyTitle", { count: entries.length })}
      </div>
      <div className="dialog-body confirm-dialog-body">
        <span>{t("filer.moveSource", { location })}</span>
        <span className="confirm-dialog-target is-multiple">{visible.join("\n")}</span>
        <span>{t("filer.moveDestination")}</span>
        <span className="confirm-dialog-target">{folder}</span>
      </div>
      <div className="dialog-footer confirm-dialog-footer">
        <button type="button" className="btn" onClick={onCancel}>
          {t("common.cancel")}
        </button>
        <button type="button" className="btn is-primary" onClick={onConfirm}>
          {t("filer.move")}
        </button>
      </div>
    </ModalDialog>
  );
}
