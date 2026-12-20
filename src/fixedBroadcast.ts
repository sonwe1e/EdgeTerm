import { sessionGeneration } from "./api";
import type { FixedBroadcast } from "./broadcast";
import type { AppStore } from "./storeTypes";
import { getController } from "./terminalRegistry";
import { isFileSession } from "./types";

/** Check at review, on tab changes and again before dispatching queued input. */
export function fixedRecipientsAvailable(state: AppStore, targets: FixedBroadcast): boolean {
  if (targets.length < 2 || state.activeId !== targets[0][0]) return false;
  const byId = new Map(state.tabs.map((tab) => [tab.info.id, tab]));
  return targets.every(([id, generation]) => {
    const tab = byId.get(id);
    return (
      tab?.state === "connected" &&
      !isFileSession(tab.info.kind) &&
      !!generation &&
      sessionGeneration(id) === generation &&
      !getController(id)?.isTransferActive()
    );
  });
}
