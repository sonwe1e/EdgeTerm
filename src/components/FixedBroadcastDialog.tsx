import { useState } from "react";
import { sessionGeneration } from "../api";
import { broadcastTargets } from "../broadcast";
import { fixedRecipientsAvailable } from "../fixedBroadcast";
import { recipientLabel } from "../sessionPresentation";
import { useStore } from "../store";
import { getController } from "../terminalRegistry";
import { isFileSession } from "../types";
import { useT } from "../useT";
import { ModalDialog } from "./ModalDialog";

// Snapshot labels and connection identities together. A late arrival must
// never enter the review, even if the user takes a long time to confirm.
function review() {
  const { tabs, activeId, broadcastExcluded, broadcastExcludedGroups } = useStore.getState();
  const included = new Set(
    broadcastTargets(tabs, activeId, broadcastExcluded, broadcastExcludedGroups),
  );
  const rows = tabs
    .filter((tab) => tab.state === "connected" && !isFileSession(tab.info.kind))
    .map((tab) => ({
      id: tab.info.id,
      label: recipientLabel(tab),
      generation: sessionGeneration(tab.info.id) ?? "",
      included: included.has(tab.info.id),
    }));
  return {
    source: rows.find((row) => row.id === activeId),
    peers: rows.filter((row) => row.id !== activeId),
  };
}

export function FixedBroadcastDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [{ source, peers }] = useState(review);
  const [selected, setSelected] = useState(() =>
    peers.filter((peer) => peer.included).map((peer) => peer.id),
  );
  const [stale, setStale] = useState(false);
  const start = () => {
    if (!source) return;
    const targets = [source, ...peers.filter((peer) => selected.includes(peer.id))].map(
      ({ id, generation }) => [id, generation] as const,
    );
    const state = useStore.getState();
    if (state.broadcastInput || !fixedRecipientsAvailable(state, targets)) {
      setStale(true);
      return;
    }
    useStore.setState({
      fixedBroadcast: targets,
      broadcastInput: true,
      status: t("broadcast.fixed", { count: targets.length - 1 }),
    });
    onClose();
    requestAnimationFrame(() => {
      if (useStore.getState().fixedBroadcast === targets) getController(source.id)?.focus();
    });
  };
  return (
    <ModalDialog
      open
      title={t("broadcast.review")}
      labelledBy="fixed-broadcast-title"
      onClose={onClose}
      contentClassName="confirm-dialog"
      initialFocus=".broadcast-cancel"
    >
      <div className="dialog-body confirm-dialog-body">
        {source && peers.length > 0 ? (
          <>
            <strong className="broadcast-identity">
              {t("broadcast.source", { label: source.label })}
            </strong>
            <p className="broadcast-hint">{t("broadcast.fixedHint")}</p>
            <ul className="broadcast-list">
              {peers.map(({ id, label }) => (
                <li key={id}>
                  <label className="broadcast-peer">
                    <input
                      type="checkbox"
                      checked={selected.includes(id)}
                      onChange={(event) => {
                        setSelected(
                          event.target.checked
                            ? [...selected, id]
                            : selected.filter((peer) => peer !== id),
                        );
                        setStale(false);
                      }}
                    />
                    <span className="broadcast-identity">{label}</span>
                  </label>
                </li>
              ))}
            </ul>
            {stale && (
              <div className="dialog-error" role="alert">
                {t("broadcast.changed")}
              </div>
            )}
          </>
        ) : (
          <p>{t("broadcast.needsSecondSession")}</p>
        )}
      </div>
      <div className="dialog-footer confirm-dialog-footer">
        <button type="button" className="btn broadcast-cancel" onClick={onClose}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="btn is-primary"
          disabled={!source || !selected.length}
          onClick={start}
        >
          {t("broadcast.startFixed", { count: selected.length })}
        </button>
      </div>
    </ModalDialog>
  );
}
