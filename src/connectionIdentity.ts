import type { SessionProfile } from "./types";

/** Only unauthenticated proxy endpoints may be persisted. */
export function validProxyEndpoint(value: string) {
  const endpoint = /^(?:http|socks5):\/\/([\w.-]{1,255}|\[[\da-fA-F:.]+\]):(\d+)$/.exec(value);
  if (!endpoint || Number(endpoint[2]) < 1 || Number(endpoint[2]) > 65535) return false;
  if (endpoint[1].startsWith("[")) {
    try {
      new URL("http://" + endpoint[1]);
    } catch {
      return false;
    }
  }
  return true;
}

export const validHostKeyAlias = (value: string) =>
  value.length > 0 && !/[\s,*?!|#@\u0000-\u001f\u007f-\u009f]/.test(value);

type ConnectionTarget = Pick<
  SessionProfile,
  | "kind"
  | "host"
  | "port"
  | "username"
  | "jumpProfileIds"
  | "proxy"
  | "hostKeyAlias"
  | "askUsername"
>;

export function connectionIdentity(target: ConnectionTarget): string {
  const defaultPort = target.kind === "ftp" ? 21 : target.kind === "telnet" ? 23 : 22;
  return JSON.stringify([
    target.kind,
    (target.host ?? "").trim().toLowerCase(),
    target.port ?? defaultPort,
    target.username ?? "",
    target.jumpProfileIds ?? [],
    ...(target.proxy || target.hostKeyAlias
      ? [target.proxy ?? null, target.hostKeyAlias ?? null]
      : []),
  ]);
}

export function sameConnectionIdentity(left: ConnectionTarget, right: ConnectionTarget): boolean {
  // The next login may be a different account. Never recycle secrets or its last directory.
  if (left.askUsername || right.askUsername) return false;
  return connectionIdentity(left) === connectionIdentity(right);
}
