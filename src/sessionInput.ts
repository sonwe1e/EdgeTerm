import * as api from "./api";
import { broadcastTargets, type FixedBroadcast, isTerminalResponse } from "./broadcast";
import { fixedRecipientsAvailable } from "./fixedBroadcast";
import { t } from "./i18n";
import { latencyMeter } from "./inputLatency";
import { bufferPendingInput } from "./pendingInput";
import { useStore } from "./store";

// Only one invoke per operation can be in flight. The snapshot's identity
// invalidates queued events on Stop, even if the same peers are re-armed.
const queues = new WeakMap<FixedBroadcast, Promise<void>>();

function queueFixedInput(targets: FixedBroadcast, id: string, data: string) {
  const previous = queues.get(targets) ?? Promise.resolve();
  const next = previous.then(async () => {
    const state = useStore.getState();
    if (state.fixedBroadcast !== targets) return;
    if (id !== targets[0][0] || !fixedRecipientsAvailable(state, targets)) {
      useStore.setState({
        broadcastInput: false,
        fixedBroadcast: null,
        status: t("broadcast.changed"),
      });
      return;
    }
    latencyMeter(id).markSent(performance.now());
    try {
      await api.writeFixedSessions(targets, data);
    } catch {
      if (useStore.getState().fixedBroadcast === targets) {
        useStore.setState({
          broadcastInput: false,
          fixedBroadcast: null,
          status: t("broadcast.failed"),
        });
      }
    }
  });
  queues.set(targets, next);
}

/**
 * Every byte the reader types in a terminal leaves through here. It used to be
 * the controller's callback body; it is its own module so two behaviours that
 * are easy to get wrong can be tested without a terminal: input typed during
 * the handshake is held (never dropped), and synchronized input writes the
 * same bytes to every other connected shell — but not while the source is
 * still connecting, where the bytes have not reached a shell yet either.
 */
export function sendSessionInput(id: string, data: string): void {
  const store = useStore.getState();
  const tab = store.tabs.find((item) => item.info.id === id);
  if (tab?.state === "connecting") {
    bufferPendingInput(id, data);
    return;
  }
  // A protocol reply is this pane's answer to this pane's program; every
  // other shell would be answering a question it never asked.
  const response = isTerminalResponse(data);
  if (!response && store.fixedBroadcast) {
    queueFixedInput(store.fixedBroadcast, id, data);
    return;
  }
  void api.writeSession(id, data).catch(() => undefined);
  if (response) return;
  latencyMeter(id).markSent(performance.now());
  if (!store.broadcastInput) return;
  for (const target of broadcastTargets(
    store.tabs,
    id,
    store.broadcastExcluded,
    store.broadcastExcludedGroups,
  )) {
    void api.writeSession(target, data).catch(() => undefined);
  }
}
