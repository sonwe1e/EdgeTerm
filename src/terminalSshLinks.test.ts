import { describe, expect, it, vi } from "vitest";

import { SSH_URI_REGEX, terminalSshLinkHandler, type Callbacks } from "./terminalShared";

/**
 * The regex the terminal hands the web-links addon for `ssh://` links. The
 * addon clones it with the `g` flag and drops matches `new URL` rejects, so
 * these cases pin what reaches that filter, not the final underline.
 */
const matches = (line: string): string[] => {
  const found: string[] = [];
  for (const match of line.matchAll(new RegExp(SSH_URI_REGEX.source, "gi"))) found.push(match[0]);
  return found;
};

describe("SSH_URI_REGEX", () => {
  it("finds the addresses a ticket or a script prints", () => {
    expect(matches("connect: ssh://root@10.0.0.5:2222 now")).toEqual(["ssh://root@10.0.0.5:2222"]);
    expect(matches("ssh://example.com")).toEqual(["ssh://example.com"]);
    expect(matches("SSH://build.lab:2200")).toEqual(["SSH://build.lab:2200"]);
  });

  it("stops at the characters that end an address", () => {
    expect(matches('see "ssh://example.com/x" here')).toEqual(["ssh://example.com/x"]);
    expect(matches("ssh://example.com/path?a=1&b=2")).toEqual(["ssh://example.com/path?a=1&b=2"]);
  });

  it("carries no global flag, because the addon appends its own", () => {
    // The addon builds `new RegExp(source, flags + "g")`; a regex that already
    // has `g` throws there and every link in the terminal stops working.
    expect(SSH_URI_REGEX.global).toBe(false);
    expect(SSH_URI_REGEX.ignoreCase).toBe(true);
  });

  it("leaves other schemes and bare words alone", () => {
    expect(matches("https://example.com")).toEqual([]);
    expect(matches("ssh example.com")).toEqual([]);
  });
});

/**
 * The addon handler runs on every click of a recognised address. Web links in
 * the same output already require Ctrl (⌘ on macOS); an SSH link that dialled a
 * server on a plain click turned "click into the terminal to scroll" and
 * "select the line" into connection attempts.
 */
describe("terminalSshLinkHandler", () => {
  const callbacks = (onSshLink: (uri: string) => void): Callbacks => ({
    onData() {},
    onResize() {},
    onStatus() {},
    onCommand() {},
    onCommandState() {},
    suggest: () => [],
    forgetSuggestion() {},
    onSshLink,
  });
  const click = (init: MouseEventInit = {}) =>
    new MouseEvent("click", { bubbles: true, cancelable: true, ...init });

  it("ignores an unmodified click", () => {
    const onSshLink = vi.fn();
    const handler = terminalSshLinkHandler(callbacks(onSshLink));
    const event = click();

    handler(event, "ssh://root@10.0.0.5");

    expect(onSshLink).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("opens the session on Ctrl+click or Cmd+click", () => {
    const onSshLink = vi.fn();
    const handler = terminalSshLinkHandler(callbacks(onSshLink));

    const ctrl = click({ ctrlKey: true });
    handler(ctrl, "ssh://root@10.0.0.5:2222");
    expect(onSshLink).toHaveBeenCalledWith("ssh://root@10.0.0.5:2222");
    expect(ctrl.defaultPrevented).toBe(true);

    const meta = click({ metaKey: true });
    handler(meta, "ssh://example.com");
    expect(onSshLink).toHaveBeenCalledTimes(2);
    expect(onSshLink).toHaveBeenLastCalledWith("ssh://example.com");
  });
});
