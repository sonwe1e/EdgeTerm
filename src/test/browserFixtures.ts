import type { Tab } from "../store";

/** Install a fresh native host per test file. Input tests also record writes and expose a home directory. */
export function installBrowserHost(version: string, writes?: { command: string; args: unknown }[]) {
  let serial = 0;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: () => ++serial,
    unregisterCallback() {},
    async invoke(command: string, args: unknown) {
      if (writes) {
        if (command === "write_session" || command === "write_session_bytes") {
          writes.push({ command, args });
        }
        if (command === "local_home") return "C:/fixture";
        if (command === "local_list") return { path: "C:/fixture", entries: [] };
      }
      if (command === "plugin:event|listen") return ++serial;
      if (command.startsWith("list_")) return [];
      if (command === "plugin:app|version") return version;
      if (command === "portable_mode") return false;
      return null;
    },
  };
}

export function sshTab(
  id: string,
  { name = id, number = 1, paneId = "root", username = "deploy" } = {},
): Tab {
  const profileId = "p-" + name;
  const host = name + ".internal";
  return {
    info: {
      id,
      name,
      kind: "ssh",
      protocol: "ssh",
      profileId,
      address: host,
      color: null,
      supportsRemoteFiles: false,
      recording: null,
      legacyAlgorithms: [],
      sharedConnection: false,
    },
    profile: { id: profileId, name, kind: "ssh", host, username },
    number,
    ordinal: 0,
    state: "connected",
    commandActivity: "idle",
    activityKind: "command",
    paneId,
  };
}
