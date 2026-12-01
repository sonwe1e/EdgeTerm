import { describe, expect, it } from "vitest";

import dialogs from "./dialogs.styles.css?raw";
import status from "./status.styles.css?raw";
import tabs from "./tabs.styles.css?raw";

/**
 * The stylesheet cannot be measured for contrast or overflow in jsdom (no
 * layout, no colours), so these assert the declarations the two fixes rest on.
 * A browser layout audit is what proves the 900px bar no longer overflows and
 * that the ink tokens reach 4.5:1; the negative side is that a later rule
 * overriding these declarations would pass here as long as this text survives.
 */
const rule = (css: string, selectorWithBrace: string): string => {
  const at = css.indexOf(selectorWithBrace);
  if (at < 0) return "";
  // The selector argument ends with its opening brace, so the body starts
  // right after it — searching past it would return the following rule.
  const open = at + selectorWithBrace.length - 1;
  const close = css.indexOf("}", open);
  return close < 0 ? "" : css.slice(open, close);
};

describe("narrow-window and large-type polish", () => {
  it("lets the remote program title shrink, unlike the fixed items beside it", () => {
    const body = rule(status, ".status-remote-title {");
    expect(body).toContain("flex: 0 1 auto");
    expect(body).toContain("min-width: 0");
    // It still ellipsises instead of pushing the message out.
    expect(body).toContain("text-overflow: ellipsis");
  });

  it("sizes the inline tab rename with the panel font, not a fixed 18px", () => {
    const body = rule(tabs, ".tab-rename {");
    expect(body).not.toContain("height: 18px");
    expect(body).toContain("height: 1.6em");
  });

  it("uses the light-theme ink tokens for the warning banners' text", () => {
    expect(rule(dialogs, ".dialog-error {")).toContain("color: var(--red-ink)");
    expect(rule(dialogs, ".key-setup-result.is-ok {")).toContain("color: var(--green-ink)");
    expect(rule(dialogs, ".key-setup-result.is-warn {")).toContain("color: var(--yellow-ink)");
  });
});
