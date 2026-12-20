import type { Translate } from "./i18n";
import type { Tab } from "./storeTypes";

/** Silence from an agent can mean it wants attention, not a successful exit. */
export function activityLabel(tab: Tab, t: Translate): string | null {
  if (tab.commandActivity === "idle") return null;
  if (tab.failedExit !== undefined) return t("tab.failedExit", { code: tab.failedExit });
  if (tab.activityKind === "ai") {
    return `${t("tab.ai")} ${t(tab.commandActivity === "running" ? "tab.aiActive" : "tab.aiAttention")}`;
  }
  return [
    t("tab.command"),
    t(tab.commandActivity === "running" ? "tab.running" : "tab.finished"),
  ].join(" ");
}

export function needsReview(tab: Pick<Tab, "state" | "commandActivity" | "attention">) {
  return tab.state === "error" || tab.commandActivity === "complete" || !!tab.attention;
}

export function sessionPath(tab: Tab) {
  const paths = tab.directories;
  return (
    (tab.info.kind === "ftp" || tab.info.kind === "sftp" ? paths?.filer : paths?.terminal) ?? ""
  );
}

/** Keep each reviewed recipient on one line, even with a remote-supplied path. */
export function recipientLabel(tab: Tab): string {
  const user = tab.profile.username;
  const host = tab.info.address || tab.profile.host || "";
  return [
    `#${tab.number} ${tab.title || tab.info.name}`,
    user && !host.includes("@") ? `${user}@${host}` : host,
    sessionPath(tab),
  ]
    .filter(Boolean)
    .join(" · ")
    .replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, " ");
}

export function toolName(tool: string | null | undefined) {
  return tool === "opencode"
    ? "OpenCode"
    : tool === "pi" || tool === "pi-coding-agent"
      ? "Pi"
      : (tool ?? "");
}
