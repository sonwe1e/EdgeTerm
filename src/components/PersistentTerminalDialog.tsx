import { useEffect, useState } from "react";
import { openPersistentTerminal } from "../actions";
import { commands, type TmuxSession } from "../bindings";
import { errorText } from "../errorInfo";
import { useStore } from "../store";
import { useT } from "../useT";
import { validTmuxName } from "../workspaceSnapshot";
import { ModalDialog } from "./ModalDialog";

type Listing = { sessions: TmuxSession[] | null } | { error: string };

export function PersistentTerminalDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const t = useT();
  const tab = useStore((s) => s.tabs.find((item) => item.info.id === id));
  const [listing, setListing] = useState<Listing>();
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState(() => "work-" + crypto.randomUUID().slice(0, 6));
  const connected = tab?.info.kind === "ssh" && tab.state === "connected";
  useEffect(() => {
    if (!connected) {
      onClose();
      return;
    }
    let current = true;
    setListing(undefined);
    void commands.listTmuxSessions(id).then(
      (sessions) => current && setListing({ sessions }),
      (error: unknown) => current && setListing({ error: errorText(error) }),
    );
    return () => {
      current = false;
    };
  }, [id, attempt, connected, onClose]);

  const sessions = listing && "sessions" in listing ? listing.sessions : undefined;
  const conflict = sessions?.some((session) => session.name === name);
  const canCreate = connected && sessions && validTmuxName(name) && !conflict;
  const open = (target: string, create: boolean) => {
    onClose();
    openPersistentTerminal(id, target, create);
  };
  return (
    <ModalDialog
      open
      labelledBy="persistent-title"
      contentClassName="persistent-dialog"
      onClose={onClose}
    >
      <div className="dialog-header" id="persistent-title">
        {t("tmux.title")}
      </div>
      <div className="dialog-body">
        <span className="confirm-dialog-target">{tab?.info.address}</span>
        {!listing ? (
          <span role="status">{t("common.loading")}</span>
        ) : "error" in listing ? (
          <span role="alert">{listing.error}</span>
        ) : !sessions ? (
          <span role="status">{t("tmux.missing")}</span>
        ) : (
          <>
            <span>{t("tmux.hint")}</span>
            {sessions.length > 0 && (
              <div className="persistent-list" role="group" aria-label={t("tmux.restore")}>
                {sessions.map((session) => (
                  <button
                    type="button"
                    className="btn"
                    title={session.name}
                    key={session.name}
                    onClick={() => open(session.name, false)}
                  >
                    <strong>{session.name}</strong>
                    <span>{session.program}</span>
                    {session.attached ? t("tmux.attached") : t("tmux.restore")}
                  </button>
                ))}
              </div>
            )}
            <form
              id="persistent-create"
              onSubmit={(event) => {
                event.preventDefault();
                if (canCreate) open(name, true);
              }}
            >
              <label className="session-field">
                <span className="session-field-label">{t("tmux.name")}</span>
                <input
                  value={name}
                  maxLength={48}
                  spellCheck={false}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <span className="session-field-hint" aria-live="polite">
                {conflict
                  ? t("tmux.conflict")
                  : !validTmuxName(name)
                    ? t("tmux.invalid")
                    : t("tmux.exit")}
              </span>
            </form>
          </>
        )}
      </div>
      <div className="dialog-footer">
        <button className="btn" type="button" onClick={onClose}>
          {t("common.cancel")}
        </button>
        {listing && !sessions ? (
          <button
            key="retry"
            className="btn is-primary"
            type="button"
            onClick={() => setAttempt(attempt + 1)}
          >
            {t("common.retry")}
          </button>
        ) : (
          <button
            key="create"
            className="btn is-primary"
            type="submit"
            form="persistent-create"
            disabled={!canCreate}
          >
            {t("tmux.create")}
          </button>
        )}
      </div>
    </ModalDialog>
  );
}
