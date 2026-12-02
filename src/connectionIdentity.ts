import type { SessionProfile } from "./types";

type ConnectionTarget = Pick<
  SessionProfile,
  "kind" | "host" | "port" | "username" | "jumpProfileIds"
>;

export function connectionIdentity(target: ConnectionTarget): string {
  const defaultPort = target.kind === "ftp" ? 21 : target.kind === "telnet" ? 23 : 22;
  return JSON.stringify([
    target.kind,
    (target.host ?? "").trim().toLowerCase(),
    target.port ?? defaultPort,
    target.username ?? "",
    target.jumpProfileIds ?? [],
  ]);
}

export function sameConnectionIdentity(left: ConnectionTarget, right: ConnectionTarget): boolean {
  return connectionIdentity(left) === connectionIdentity(right);
}
