import { afterEach, describe, expect, it, vi } from "vitest";
import { commands } from "./bindings";
import { TERMINAL_COLD_HISTORY_KEY } from "./storePreferences";
import { COLD_SEARCH_BUDGET_MS, COLD_SEARCH_LIMIT, searchColdHistory } from "./terminalColdSearch";

vi.mock("./bindings", () => ({
  commands: { historySearch: vi.fn() },
}));

const historySearch = vi.mocked(commands.historySearch);
const plain = { regex: false, wholeWord: false, caseSensitive: true };

const enableColdHistory = () => window.localStorage.setItem(TERMINAL_COLD_HISTORY_KEY, "1");

afterEach(() => {
  window.localStorage.clear();
  historySearch.mockReset();
});

describe("searchColdHistory", () => {
  // Regression 0042b4b e60d5dd 89bc78a
  it("only forwards supported queries and preserves the reason or truncation for every option combination", async () => {
    for (let mask = 0; mask < 32; mask++) {
      const options = { regex: !!(mask & 1), wholeWord: !!(mask & 2), caseSensitive: !!(mask & 4) };
      const enabled = !!(mask & 8);
      const truncated = !!(mask & 16);
      localStorage.clear();
      if (enabled) enableColdHistory();
      historySearch.mockReset().mockResolvedValue({ hits: [{ absLine: 1, column: 0 }], truncated });
      const result = await searchColdHistory("s", "a", options);
      const skipped = options.regex
        ? "regex"
        : options.wholeWord
          ? "wholeWord"
          : !enabled
            ? "off"
            : !options.caseSensitive
              ? "case"
              : null;
      expect(historySearch).toHaveBeenCalledTimes(skipped ? 0 : 1);
      expect(result).toEqual({
        skipped,
        count: skipped ? 0 : 1,
        newestAbsLine: skipped ? null : 1,
        truncated: !skipped && truncated,
      });
    }
  });

  it("queries the cold store with the contract shape, newest hit first", async () => {
    enableColdHistory();
    historySearch.mockResolvedValue({
      hits: [
        { absLine: 412, column: 8 },
        { absLine: 407, column: 0 },
      ],
      truncated: false,
    });
    const outcome = await searchColdHistory("session-1", "needle", plain);
    expect(historySearch).toHaveBeenCalledTimes(1);
    expect(historySearch).toHaveBeenCalledWith(
      "session-1",
      "needle",
      COLD_SEARCH_LIMIT,
      COLD_SEARCH_BUDGET_MS,
    );
    expect(outcome).toEqual({ count: 2, newestAbsLine: 412, truncated: false, skipped: null });
  });

  it("ignores an empty needle", async () => {
    enableColdHistory();
    await searchColdHistory("session-1", "", plain);
    expect(historySearch).not.toHaveBeenCalled();
  });

  it("reports zero when the request fails or finds nothing", async () => {
    enableColdHistory();
    historySearch.mockRejectedValue(new Error("store gone"));
    expect(await searchColdHistory("session-1", "needle", plain)).toEqual({
      count: 0,
      newestAbsLine: null,
      truncated: false,
      skipped: null,
    });
    historySearch.mockResolvedValue({ hits: [], truncated: false });
    expect(await searchColdHistory("session-1", "needle", plain)).toEqual({
      count: 0,
      newestAbsLine: null,
      truncated: false,
      skipped: null,
    });
  });
});
