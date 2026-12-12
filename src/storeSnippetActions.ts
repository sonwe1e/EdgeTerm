import type { StateCreator } from "zustand";

import { cleanSnippet, MAX_SNIPPETS, loadSnippets, saveSnippets, type Snippet } from "./snippets";
import type { AppStore } from "./storeTypes";

/** Why adding a command would not land, or null when it would. */
export type SnippetAddProblem = "empty" | "nameTaken" | "limit";

/**
 * What adding `name`/`command` to the list would hit. Saving a *new* command
 * upserts by name (see `saveSnippet`), so the dialog has to ask before it
 * overwrites an existing command or silently drops one at the cap: the reader
 * pressed a button whose answer was "saved", and neither of those is that.
 */
export function snippetAddProblem(
  snippets: readonly Snippet[],
  name: string,
  command: string,
): SnippetAddProblem | null {
  const entry = cleanSnippet({ name, command });
  if (!entry) return "empty";
  if (snippets.some((item) => item.name === entry.name)) return "nameTaken";
  if (snippets.length >= MAX_SNIPPETS) return "limit";
  return null;
}

/**
 * Saved commands live in the store so every surface (the dialog, later the
 * palette) shares one list and one persistence point. Saving is upsert by
 * name: the reader who re-saves "restart nginx" means the same command, and
 * two rows with one name would be a puzzle.
 */
export const createSnippetActions: StateCreator<
  AppStore,
  [],
  [],
  Pick<AppStore, "snippets" | "saveSnippet" | "deleteSnippet" | "replaceSnippet" | "importSnippets">
> = (set, get) => ({
  snippets: loadSnippets(),

  saveSnippet(name, command) {
    get().importSnippets([{ name, command }]);
  },

  replaceSnippet(id, name, command) {
    const snippets = get().snippets;
    const entry = cleanSnippet({ name, command });
    const index = snippets.findIndex((item) => item.id === id);
    if (!entry || index < 0 || snippets.some((item) => item.id !== id && item.name === entry.name))
      return false;
    const next = [...snippets];
    next[index] = { id, ...entry };
    saveSnippets(next);
    set({ snippets: next });
    return true;
  },

  importSnippets(entries) {
    const next = [...get().snippets];
    // Keep the first match even in legacy lists with duplicate names.
    const byName = new Map<string, number>();
    for (let i = next.length - 1; i >= 0; i--) byName.set(next[i].name, i);
    let landed = 0;
    for (const raw of entries) {
      const entry = cleanSnippet(raw);
      if (!entry) continue;
      const index = byName.get(entry.name);
      if (index !== undefined) next[index] = { ...next[index], ...entry };
      else {
        if (next.length >= MAX_SNIPPETS) continue;
        byName.set(entry.name, next.length);
        next.push({ id: crypto.randomUUID(), ...entry });
      }
      landed += 1;
    }
    if (landed > 0) {
      saveSnippets(next);
      set({ snippets: next });
    }
    return landed;
  },

  deleteSnippet(id) {
    const next = get().snippets.filter((item) => item.id !== id);
    if (next.length === get().snippets.length) return;
    saveSnippets(next);
    set({ snippets: next });
  },
});
