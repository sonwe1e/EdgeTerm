// Hidden scrollback grows by allocating a row for each line feed. Give the
// browser an opportunity to run input tasks between large bursts from tabs.
// One task per turn, independent of animation frames and background timer
// clamping. Output credit remains with the native stream until xterm parses it.
const waiting = new Set<BackgroundWrites>();
let channel: MessageChannel | undefined;
let scheduled = false;

function schedule() {
  if (scheduled || !waiting.size) return;
  if (!channel) {
    channel = new MessageChannel();
    channel.port1.onmessage = () => {
      scheduled = false;
      const next = waiting.values().next().value;
      try {
        next?.drain(64 * 1024);
      } finally {
        schedule();
      }
    };
  }
  scheduled = true;
  channel.port2.postMessage(null);
}

type Write = { size: number; send: () => void; consumed: () => void };

export class BackgroundWrites {
  private queue: Write[] = [];

  enqueue(size: number, send: () => void, consumed: () => void) {
    this.queue.push({ size, send, consumed });
    waiting.add(this);
    schedule();
  }

  drain(limit = Infinity) {
    if (!this.queue.length) return;
    waiting.delete(this);
    // Keep chunks intact, even if a future transport exceeds today's 64 KiB.
    let remaining = Math.max(limit, this.queue[0].size);
    try {
      while (this.queue.length && this.queue[0].size <= remaining) {
        const write = this.queue.shift()!;
        remaining -= write.size;
        write.send();
      }
    } finally {
      // Rotate busy tabs to the end so one producer cannot starve the rest.
      if (this.queue.length) waiting.add(this);
    }
  }

  dispose() {
    waiting.delete(this);
    const pending = this.queue;
    this.queue = [];
    for (const write of pending) write.consumed();
  }
}
