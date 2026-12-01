import type { Terminal } from "@xterm/xterm";
import { commands } from "./bindings";
import { errorText } from "./errorInfo";
import { t } from "./i18n";
import { createHistoryCapture } from "./terminalHistoryCapture";
import type { HistoryRecord } from "./terminalHistory";
import { prependRecords } from "./terminalHistoryMaterialize";

/**
 * The A2 glue between one terminal and the Rust cold store (D14): trimmed
 * lines leave through the capture's batches, and scrolling past the buffer
 * top re-inserts them through the prepend primitive so the hot window and
 * the cold blocks form one seamless buffer. Everything is inert while the
 * preference is off; the capture starts lazily on the first write after the
 * switch turns on, and a cleared or closed session releases its store.
 */
const LOAD_CHUNK_RECORDS = 500;

interface ColdHistoryOptions {
  terminal: Terminal;
  sessionId: string;
  /** Read per write; the settings dialog flips it at runtime. */
  enabled: () => boolean;
  /** Rows were re-inserted at the top; the gutter renumbers by this. */
  onPrepended?: (rows: number) => void;
  /** Diagnostics surface (mismatch detail, dropped-line counts). */
  onNotice?: (text: string) => void;
}

export class TerminalColdHistory {
  private readonly options: ColdHistoryOptions;
  private capture: ReturnType<typeof createHistoryCapture> | null = null;
  private loading = false;
  /** The dropped-line total already reported, so a repeated count stays quiet. */
  private reportedDrops = 0;
  private exhausted = false;
  /**
   * Exclusive upper bound for the next pull: the oldest line already
   * re-inserted. Zero means "start at the newest end". The store pages
   * newest-first, so without this cursor every scroll to the top answered
   * with the same 500 lines and the older history stayed out of reach.
   */
  private cursor = 0;
  private wheelElement: HTMLElement | null = null;
  /**
   * Bumped by every clear: a page requested before the clear belongs to the
   * numbering and the store that the clear just discarded, so it must not be
   * re-inserted afterwards as if it were the new epoch's history.
   */
  private generation = 0;

  constructor(options: ColdHistoryOptions) {
    this.options = options;
  }

  /** Called from the controller's onWriteParsed hook. */
  outputParsed(): void {
    if (!this.options.enabled()) return;
    if (!this.capture) {
      this.capture = createHistoryCapture(this.options.terminal, {
        onBatch: (bytes) => {
          void this.sendBatch(bytes);
        },
        onMismatch: (detail) => this.options.onNotice?.(detail),
      });
    }
    this.capture.notifyWriteParsed();
  }

  private async sendBatch(bytes: Uint8Array): Promise<void> {
    try {
      const outcome = await commands.historyAppend(this.options.sessionId, Array.from(bytes));
      // New lines reached the store, so the top of the live buffer is no
      // longer the oldest line the store holds: one wheel to the top used to
      // set `exhausted` for the rest of the session and cold-loading stayed
      // dead even though the store had grown since.
      this.exhausted = false;
      if (outcome.droppedLines > 0) {
        // `droppedLines` is the session's running total: repeating it on every
        // batch says the same thing forever. Only the growth is news.
        const dropped = Math.max(0, outcome.droppedLines - this.reportedDrops);
        if (dropped > 0) {
          this.reportedDrops = outcome.droppedLines;
          this.options.onNotice?.(t("history.droppedLines", { n: dropped }));
        }
      }
    } catch (error) {
      this.options.onNotice?.(t("history.appendFailed", { error: errorText(error) }));
    }
  }

  /** Binds after term.open: wheels past the top pull one cold chunk in. */
  attachWheel(element: HTMLElement | null): void {
    this.detachWheel();
    this.wheelElement = element;
    element?.addEventListener("wheel", this.onWheel, { capture: true, passive: true });
  }

  private detachWheel(): void {
    this.wheelElement?.removeEventListener("wheel", this.onWheel, { capture: true });
    this.wheelElement = null;
  }

  private readonly onWheel = (event: WheelEvent) => {
    if (event.deltaY >= 0) return;
    if (!this.options.enabled() || this.loading || this.exhausted) return;
    // vim, less and the other full-screen programs own their own scrolling.
    // Pulling this session's cold history in there paints rows the program
    // never asked for over its screen.
    if (this.options.terminal.buffer.active.type !== "normal") return;
    if (this.options.terminal.buffer.active.viewportY > 0) return;
    void this.loadOlder();
  };

  private async loadOlder(): Promise<void> {
    this.loading = true;
    const generation = this.generation;
    try {
      // history_read pages newest-first; the prepend wants oldest-first.
      // The cursor keeps the next pull strictly older than this one.
      const records: HistoryRecord[] = await commands.historyRead(
        this.options.sessionId,
        1,
        this.cursor,
        LOAD_CHUNK_RECORDS,
      );
      // A clear happened while this page was in flight: its lines belong to a
      // numbering and a store that no longer exist.
      if (generation !== this.generation) return;
      if (records.length === 0) {
        this.exhausted = true;
        return;
      }
      const prepended = await prependRecords(this.options.terminal, [...records].reverse());
      if (generation !== this.generation) return;
      if (prepended <= 0) {
        this.exhausted = true;
        return;
      }
      // Newest-first, so the last record is the oldest line of the page.
      this.cursor = records[records.length - 1].absLine;
      this.capture?.notePrepended(prepended);
      this.options.onPrepended?.(prepended);
      if (records.length < LOAD_CHUNK_RECORDS) this.exhausted = true;
      // Stay on the top row: the cold block just became the buffer top.
      this.options.terminal.scrollToTop();
    } catch (error) {
      this.options.onNotice?.(t("history.loadOlderFailed", { error: errorText(error) }));
    } finally {
      this.loading = false;
    }
  }

  /** ED 3 / "clear buffer": the line numbering and the store both reset. */
  cleared(): void {
    this.generation += 1;
    this.capture?.noteClear();
    this.exhausted = false;
    // A fresh epoch starts at the newest end. Keeping the old cursor made the
    // next wheel skip everything the new session appended, and the old drop
    // total silenced the new epoch's first "dropped" notice.
    this.cursor = 0;
    this.reportedDrops = 0;
    void commands.historyClear(this.options.sessionId).catch(() => undefined);
  }

  dispose(): void {
    this.detachWheel();
    this.capture?.dispose();
    this.capture = null;
    void commands.historyClear(this.options.sessionId).catch(() => undefined);
  }
}
