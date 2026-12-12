/** UI preferences remain usable when the WebView denies storage or its quota is full. */
export function readSetting(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** The caller validates the shape before applying a stored value. */
export function readJsonSetting(key: string): unknown {
  const raw = readSetting(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Strings are stored verbatim. Undefined restores the default by removing the key. */
export function saveSetting(key: string, value: unknown): boolean {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
