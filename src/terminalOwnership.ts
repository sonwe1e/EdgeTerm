// A transfer may start and finish between two scheduled writes. Sampling
// isTransferActive at dispatch alone would let the old operation resume.
const listeners = new Set<(id: string) => void>();

export function onTransferStart(listener: (id: string) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function transferStarted(id: string) {
  for (const listener of listeners) listener(id);
}
