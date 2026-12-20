/**
 * Passive observation only. A busy shell may send unrelated output before
 * echoing input, and the first bytes arrive before xterm parses or paints.
 * Keep timestamps only, never input or output text.
 */

/** How many samples the median is taken over. */
const SAMPLE_WINDOW = 5;

/** Older than this and the reading is stale; the chip hides rather than lie. */
export const LATENCY_FRESH_MS = 15_000;

type Listener = () => void;

export class InputLatency {
  private sentAt: number | null = null;
  private samples: { at: number; ms: number }[] = [];
  private expiry: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly notify: () => void = () => {}) {}

  /** During a burst, only the most recent input starts the interval. */
  markSent(now: number) {
    this.sentAt = now;
  }

  /** Consume a pending interval once, even when the input has expired. */
  markOutput(now: number): boolean {
    const sent = this.sentAt;
    if (sent === null) return false;
    this.sentAt = null;
    const ms = now - sent;
    if (!Number.isFinite(ms) || ms < 0 || ms > LATENCY_FRESH_MS) return false;
    this.samples.push({ at: now, ms });
    if (this.samples.length > SAMPLE_WINDOW) this.samples.shift();
    this.scheduleExpiry(now);
    this.notify();
    return true;
  }

  /** Median of the samples still fresh, or null when there is nothing to show. */
  reading(now: number): { ms: number; samples: number } | null {
    const sorted = this.samples
      .filter(({ at }) => now - at <= LATENCY_FRESH_MS)
      .map(({ ms }) => ms)
      .sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = sorted.length >> 1;
    const ms = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    return { ms: Math.round(ms), samples: sorted.length };
  }

  reset() {
    this.sentAt = null;
    this.samples = [];
    if (this.expiry !== null) clearTimeout(this.expiry);
    this.expiry = null;
    this.notify();
  }

  /** Recompute the median when the oldest remaining observation expires. */
  private scheduleExpiry(now: number) {
    if (this.expiry !== null) clearTimeout(this.expiry);
    this.expiry = null;
    this.samples = this.samples.filter(({ at }) => now - at <= LATENCY_FRESH_MS);
    if (!this.samples.length) return;
    const remaining = this.samples[0].at + LATENCY_FRESH_MS - now;
    this.expiry = setTimeout(() => {
      this.expiry = null;
      this.scheduleExpiry(performance.now());
      this.notify();
    }, remaining + 1);
  }
}

const meters = new Map<string, InputLatency>();
const listeners = new Set<Listener>();

const notifyAll = () => {
  for (const listener of listeners) listener();
};

export function latencyMeter(sessionId: string): InputLatency {
  let meter = meters.get(sessionId);
  if (!meter) {
    meter = new InputLatency(notifyAll);
    meters.set(sessionId, meter);
  }
  return meter;
}

/** Drops a session's samples; its chip must not outlive the session. */
export function forgetLatency(sessionId: string) {
  const meter = meters.get(sessionId);
  if (!meter) return;
  meter.reset();
  meters.delete(sessionId);
}

export function subscribeLatency(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * What the status bar shows, as a stable string so React's snapshot comparison
 * does not spin: "" when there is nothing fresh to report.
 */
export function latencyLabel(
  sessionId: string | null,
  now: number,
  format: (ms: number) => string,
) {
  if (!sessionId) return "";
  const reading = meters.get(sessionId)?.reading(now);
  return reading ? format(reading.ms) : "";
}

/** Clears everything; tests use it so one file's samples cannot leak. */
export function resetLatency() {
  for (const id of [...meters.keys()]) forgetLatency(id);
}
