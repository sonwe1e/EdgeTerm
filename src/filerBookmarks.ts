import { readJsonSetting, saveSetting } from "./settingsStorage";
import type { StateCreator } from "zustand";
import { connectionIdentity, validProxyEndpoint, validHostKeyAlias } from "./connectionIdentity";
import { FILER_BOOKMARKS_KEY } from "./persistKeys";
import type { AppStore } from "./storeTypes";

export interface FilerBookmark {
  connection: string;
  path: string;
  name: string;
}

function parseBookmarkConnection(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const fields: unknown = JSON.parse(value);
    if (!Array.isArray(fields) || (fields.length !== 5 && fields.length !== 7)) return null;
    const [kind, host, port, username, jumps, proxy, hostKeyAlias] = fields;
    if (
      fields.length === 7 &&
      ((proxy !== null && (typeof proxy !== "string" || !validProxyEndpoint(proxy))) ||
        (hostKeyAlias !== null &&
          (typeof hostKeyAlias !== "string" || !validHostKeyAlias(hostKeyAlias))))
    )
      return null;
    if (
      kind !== "ssh" ||
      typeof host !== "string" ||
      !host.trim() ||
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      typeof username !== "string" ||
      !Array.isArray(jumps) ||
      !jumps.every((jump) => typeof jump === "string")
    )
      return null;
    return connectionIdentity({
      kind,
      host,
      port,
      username,
      jumpProfileIds: jumps,
      proxy,
      hostKeyAlias,
    });
  } catch {
    return null;
  }
}

function isRemoteDirectoryPath(path: unknown): path is string {
  return typeof path === "string" && path.startsWith("/") && !path.includes("\0");
}

export function parseFilerBookmarks(value: unknown): FilerBookmark[] | null {
  if (!Array.isArray(value)) return null;
  const bookmarks: FilerBookmark[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { connection, path, name } = item as Record<string, unknown>;
    const target = parseBookmarkConnection(connection);
    if (
      !target ||
      !isRemoteDirectoryPath(path) ||
      typeof name !== "string" ||
      !name ||
      name.includes("\0")
    )
      continue;
    const key = JSON.stringify([target, path]);
    if (seen.has(key)) continue;
    seen.add(key);
    bookmarks.push({ connection: target, path, name });
  }
  return bookmarks;
}

export function loadFilerBookmarks(): FilerBookmark[] {
  return parseFilerBookmarks(readJsonSetting(FILER_BOOKMARKS_KEY)) ?? [];
}

export function saveFilerBookmarks(bookmarks: readonly FilerBookmark[]): void {
  saveSetting(FILER_BOOKMARKS_KEY, bookmarks);
}

export const createFilerBookmarkActions: StateCreator<
  AppStore,
  [],
  [],
  Pick<
    AppStore,
    "filerBookmarks" | "addFilerBookmark" | "renameFilerBookmark" | "removeFilerBookmark"
  >
> = (set, get) => {
  const update = (filerBookmarks: FilerBookmark[]) => {
    saveFilerBookmarks(filerBookmarks);
    set({ filerBookmarks });
  };

  return {
    filerBookmarks: loadFilerBookmarks(),

    addFilerBookmark(connection, path) {
      const target = parseBookmarkConnection(connection);
      if (!target || !isRemoteDirectoryPath(path)) return;
      const bookmarks = get().filerBookmarks;
      if (bookmarks.some((item) => item.connection === target && item.path === path)) return;
      const segments = path.split("/").filter(Boolean);
      const name = segments[segments.length - 1] ?? "/";
      update([{ connection: target, path, name }, ...bookmarks]);
    },

    renameFilerBookmark(connection, path, name) {
      const target = parseBookmarkConnection(connection);
      const nextName = name.trim();
      if (!target || !nextName || nextName.includes("\0")) return;
      const bookmarks = get().filerBookmarks;
      const index = bookmarks.findIndex((item) => item.connection === target && item.path === path);
      if (index < 0 || bookmarks[index].name === nextName) return;
      const next = [...bookmarks];
      next[index] = { ...next[index], name: nextName };
      update(next);
    },

    removeFilerBookmark(connection, path) {
      const target = parseBookmarkConnection(connection);
      if (!target) return;
      const bookmarks = get().filerBookmarks;
      const next = bookmarks.filter((item) => item.connection !== target || item.path !== path);
      if (next.length !== bookmarks.length) update(next);
    },
  };
};
