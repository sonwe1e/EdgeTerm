import { describe, expect, it } from "vitest";

import { invalidField, validateProfile } from "./sessionValidation";
import type { SessionProfile } from "./types";

const ssh = (overrides: Partial<SessionProfile> = {}): SessionProfile => ({
  id: "web-prod-01",
  name: "web-prod-01",
  kind: "ssh",
  host: "10.20.4.17",
  port: 22,
  ...overrides,
});

describe("validateProfile", () => {
  it("refuses proxy credentials, invalid addresses and ambiguous jump chains", () => {
    for (const proxy of [
      "http://a:b@proxy:80",
      "socks5://proxy:0",
      "http://proxy:65536",
      "socks5://proxy:80/x",
      "socks5://[:::]:80",
      "http://[abcd]:3128",
      "http://" + "x".repeat(256) + ":80",
    ]) {
      expect(invalidField(ssh({ proxy }))).toBe("proxy");
    }
    expect(invalidField(ssh({ proxy: "socks5://[::1]:1080" }))).toBeNull();
    expect(invalidField(ssh({ proxy: "http://gateway:3128", jumpProfileIds: ["jump"] }))).toBe(
      "proxy",
    );
    expect(invalidField(ssh({ hostKeyAlias: "host,other" }))).toBe("hostKeyAlias");
    expect(invalidField(ssh({ hostKeyAlias: "host\u0000other" }))).toBe("hostKeyAlias");
  });

  it("accepts a complete remote profile", () => {
    expect(validateProfile(ssh())).toBeNull();
  });

  it("refuses a remote profile without a host", () => {
    expect(validateProfile(ssh({ host: "" }))).toContain("host");
    expect(validateProfile(ssh({ host: "   " }))).toContain("host");
    expect(validateProfile(ssh({ host: null }))).toContain("host");
  });

  it("refuses a port outside 1..65535", () => {
    expect(validateProfile(ssh({ port: 0 }))).toContain("port");
    expect(validateProfile(ssh({ port: 65536 }))).toContain("port");
    expect(validateProfile(ssh({ port: 22.5 }))).toContain("port");
  });

  it("keeps the serial and local rules", () => {
    expect(
      validateProfile({
        id: "console",
        name: "console",
        kind: "serial",
        baudRate: 9600,
        portName: "COM3",
      }),
    ).toBeNull();
    expect(validateProfile({ id: "console", name: "console", kind: "serial" })).toContain("Baud");
    expect(validateProfile({ id: "shell", name: "shell", kind: "local" })).toBeNull();
  });

  it("refuses a serial session with no device to open", () => {
    // The backend has nothing to open without a port name; catching it here
    // replaces a failed Connect with the caret on the port list.
    expect(
      validateProfile({ id: "console", name: "console", kind: "serial", baudRate: 9600 }),
    ).toContain("serial port");
    expect(
      validateProfile({
        id: "console",
        name: "console",
        kind: "serial",
        baudRate: 9600,
        portName: "   ",
      }),
    ).toContain("serial port");
  });

  it("refuses public-key authentication without a key to load", () => {
    // `authentication.rs` needs the path: without one the handshake fails with
    // "public-key auth needs a private key path" after the round trip.
    expect(validateProfile(ssh({ auth: "publicKey" }))).toContain("private key");
    expect(validateProfile(ssh({ auth: "publicKey", privateKeyPath: "  " }))).toContain(
      "private key",
    );
    expect(validateProfile(ssh({ auth: "publicKey", privateKeyPath: "~/.ssh/id_ed25519" }))).toBe(
      null,
    );
    // The rule belongs to the key method, and to the transports that offer it.
    expect(validateProfile(ssh({ auth: "password", privateKeyPath: null }))).toBeNull();
    expect(
      validateProfile({ id: "telnet-1", name: "telnet-1", kind: "telnet", host: "10.0.0.9" }),
    ).toBeNull();
  });

  it("still checks a locale before anything else", () => {
    expect(validateProfile(ssh({ locale: "en_US.UTF-8" }))).toBeNull();
    expect(validateProfile(ssh({ locale: "not a locale" }))).toContain("Locale");
  });
});

describe("invalidField", () => {
  it("names the field the message is about, in the same order", () => {
    expect(invalidField(ssh())).toBeNull();
    expect(invalidField(ssh({ host: "   " }))).toBe("host");
    expect(invalidField(ssh({ port: 70000 }))).toBe("port");
    expect(invalidField(ssh({ locale: "not a locale" }))).toBe("locale");
    expect(invalidField({ id: "console", name: "console", kind: "serial" })).toBe("baudRate");
    expect(invalidField({ id: "shell", name: "shell", kind: "local" })).toBeNull();
  });

  it("points at the serial port list and the private-key field", () => {
    const serial = { id: "console", name: "console", kind: "serial", baudRate: 9600 } as const;
    expect(invalidField(serial)).toBe("serialPort");
    expect(invalidField({ ...serial, portName: "COM3" })).toBeNull();
    expect(invalidField(ssh({ auth: "publicKey" }))).toBe("privateKey");
    const withKey = ssh({ auth: "publicKey", privateKeyPath: "/home/me/.ssh/id_ed25519" });
    expect(invalidField(withKey)).toBeNull();
  });
});
