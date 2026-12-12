import { cleanSnippet, MAX_SNIPPETS, type Snippet } from "./snippets";

/**
 * Saved commands travel as one small JSON document, on the clipboard or in a
 * file: names and commands only. Ids are local bookkeeping and would collide
 * on the machine that receives them.
 */
const SNIPPETS_FORMAT = "edgeterm-snippets";
const SNIPPETS_VERSION = 1;

interface SnippetEntry {
  name: string;
  command: string;
}

type ImportFailure = "not-json" | "wrong-format" | "empty";

type ImportResult =
  | { ok: true; entries: SnippetEntry[]; skipped: number }
  | { ok: false; reason: ImportFailure };

/** The clipboard text for a whole list: pretty JSON, so it stays readable. */
export function exportSnippets(snippets: readonly Snippet[]): string {
  const body = {
    format: SNIPPETS_FORMAT,
    version: SNIPPETS_VERSION,
    snippets: snippets.map((snippet) => ({ name: snippet.name, command: snippet.command })),
  };
  return JSON.stringify(body, null, 2);
}

/**
 * Reads a bundle back. Unknown shapes are refused as a whole rather than
 * partly imported: a half-restored list looks like success and is not.
 */
export function importSnippets(text: string): ImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not-json" };
  }
  if (typeof parsed !== "object" || parsed === null) return { ok: false, reason: "wrong-format" };
  const bundle = parsed as { format?: unknown; snippets?: unknown };
  if (bundle.format !== SNIPPETS_FORMAT || !Array.isArray(bundle.snippets)) {
    return { ok: false, reason: "wrong-format" };
  }
  const entries = new Map<string, SnippetEntry>();
  let skipped = 0;
  for (const raw of bundle.snippets.slice(0, MAX_SNIPPETS)) {
    const entry = cleanSnippet(raw);
    if (!entry) {
      skipped += 1;
      continue;
    }
    // Last one wins: a bundle that repeats a name means the later command.
    entries.set(entry.name, entry);
  }
  if (!entries.size) return { ok: false, reason: "empty" };
  return { ok: true, entries: [...entries.values()], skipped };
}
