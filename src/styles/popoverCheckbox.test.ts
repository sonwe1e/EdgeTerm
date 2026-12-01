import { describe, expect, it } from "vitest";

import foundation from "./foundation.styles.css?raw";
import monitor from "./monitor.styles.css?raw";
import popover from "./popover.styles.css?raw";
import shell from "../styles.css?raw";

/**
 * The status popovers share one field rule (popover.styles.css) that loads
 * after foundation, where checkboxes and radios are drawn. A `:where()` rule
 * weighs one class either way, so the later file's background/padding won:
 * a checked box inside a popover lost its accent fill and its 15px box was
 * squeezed by 4px 6px of padding. jsdom cannot resolve the `:checked` /
 * `:where()` cascade for a computed colour, so this asserts the selector
 * contract the cascade depends on rather than a rendered colour; the browser
 * suite is where a computed background could be read.
 */
const POPOVER_FIELDS =
  '.status-popover :where(input:not([type="checkbox"]):not([type="radio"]), select)';

describe("status popover fields", () => {
  it("excludes checkboxes and radios, leaving their checked paint to foundation", () => {
    expect(popover).toContain(POPOVER_FIELDS);
    // The old rule is what painted --bg-field over the checked accent and
    // padded the 15px box: its element part must not match a checkbox.
    expect(popover).not.toContain(".status-popover :where(input, select)");
    // The font/colour inheritance rule above may still include every control:
    // it sets neither background nor padding, so it cannot repaint the box.
    expect(popover).toContain(".status-popover :where(button, input, select)");
    // Foundation still owns the box and both halves of "checked": the fill
    // and the tick it draws in --accent-contrast.
    expect(foundation).toContain(':where(input[type="checkbox"]) {');
    expect(foundation).toContain(':where(input[type="checkbox"]):checked,');
    expect(foundation).toContain("background: var(--accent);");
    expect(foundation).toContain("var(--accent-contrast)");
  });

  it("loads after the foundation layer, which is why the exclusion is required", () => {
    const foundationAt = shell.indexOf("./styles/foundation.styles.css");
    const popoverAt = shell.indexOf("./styles/popover.styles.css");
    expect(foundationAt).toBeGreaterThanOrEqual(0);
    expect(popoverAt).toBeGreaterThan(foundationAt);
  });

  it("leaves no dead accent-color on the monitor switches", () => {
    // `appearance: none` ignores accent-color; keeping it made the rule look
    // like it still tinted the box after the real paint moved to foundation.
    // Comments may name the property they explain, so strip them first.
    const declarations = monitor.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(declarations).not.toContain("accent-color");
    // The monitor keeps its own smaller box, though.
    expect(monitor).toContain('.status-popover .monitor-toggle input[type="checkbox"]');
  });
});
