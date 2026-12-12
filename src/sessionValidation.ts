import { validProxyEndpoint, validHostKeyAlias } from "./connectionIdentity";
import { LOCALE_NAME } from "./encodings";
import { t } from "./i18n";
import { isSshTransport, type SessionProfile } from "./types";

/**
 * What must be true before a session can be saved or dialled. Kept apart from
 * the dialog so the rules are testable without mounting the largest form in
 * the app.
 *
 * A remote transport without a host used to pass: Connect then saved a
 * profile named after the empty host and opened a tab that failed, leaving a
 * dead entry in the tree. Ports outside 1–65535 are rejected for the same
 * reason — the backend would refuse them after the same round trip. The last
 * two are the same kind of round trip: a serial session with no device has
 * nothing to open, and public-key authentication without a key path is refused
 * by the backend (`authentication.rs` needs the path to load the key).
 */
export type InvalidSessionField =
  | "proxy"
  | "hostKeyAlias"
  | "locale"
  | "baudRate"
  | "host"
  | "port"
  | "serialPort"
  | "privateKey";

/**
 * The first field that blocks Save/Connect. The dialog uses the field name to
 * put the caret where the fix belongs; `validateProfile` turns the same answer
 * into the message shown to the user, so the two cannot drift.
 */
export function invalidField(profile: SessionProfile): InvalidSessionField | null {
  if (profile.locale && !LOCALE_NAME.test(profile.locale)) {
    return "locale";
  }
  if (profile.kind === "serial") {
    const baudRate = profile.baudRate;
    if (baudRate == null || !Number.isInteger(baudRate) || baudRate <= 0 || baudRate > 0xffffffff) {
      return "baudRate";
    }
    if (!profile.portName?.trim()) return "serialPort";
    return null;
  }
  if (profile.kind === "local") return null;

  if (!profile.host?.trim()) return "host";
  const port = profile.port;
  if (port != null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    return "port";
  }
  if (profile.proxy && (!validProxyEndpoint(profile.proxy) || profile.jumpProfileIds?.length))
    return "proxy";
  if (profile.hostKeyAlias && !validHostKeyAlias(profile.hostKeyAlias)) return "hostKeyAlias";
  if (profile.auth === "publicKey" && isSshTransport(profile.kind)) {
    if (!profile.privateKeyPath?.trim()) return "privateKey";
  }
  return null;
}

export function validateProfile(profile: SessionProfile): string | null {
  switch (invalidField(profile)) {
    case "proxy":
      return t(profile.jumpProfileIds?.length ? "session.proxyJumpError" : "session.proxyError");
    case "hostKeyAlias":
      return t("session.aliasError");
    case "locale":
      return t("session.localeError");
    case "baudRate":
      return t("session.baudError");
    case "host":
      return t("session.hostRequired");
    case "port":
      return t("session.portError");
    case "serialPort":
      return t("session.serialPortRequired");
    case "privateKey":
      return t("session.privateKeyRequired");
    default:
      return null;
  }
}
