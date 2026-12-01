import { act, createElement as h, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { translate, type Translate } from "../../i18n";
import type { RepeatSettings } from "../../senderSchedule";
import type { LineEnding } from "../../types";
import { SenderRepeat } from "./SenderRepeat";

/**
 * The repeat strip's two dead ends: a number field that snapped back to 0 the
 * moment it was cleared (and flashed the "too fast" warning on the way), and a
 * Start button that repeated whatever the panel had decided rather than the
 * command the strip was showing. Both are prop-level behaviour, so they are
 * checked without the panel around them.
 */
const t: Translate = (key, params) => translate("en", key, params);

let host: HTMLDivElement;
let root: Root;

function Harness({
  initial,
  prepared,
  text,
  beginRepeat,
}: {
  initial: RepeatSettings;
  prepared: boolean;
  text: string;
  beginRepeat: (commandText: string, ending: LineEnding) => void;
}) {
  const [repeat, setRepeat] = useState(initial);
  return h(SenderRepeat, {
    schedule: null,
    t,
    now: 0,
    repeat,
    setRepeat,
    text,
    ending: "lf",
    prepared,
    beginRepeat,
  });
}

const field = (label: string) => host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
const type = (input: HTMLInputElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const render = async (props: Parameters<typeof Harness>[0]) =>
  act(async () => root.render(h(Harness, props)));

const repeat = (over: Partial<RepeatSettings> = {}): RepeatSettings => ({
  every: 60,
  times: 0,
  ...over,
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("keeps a cleared interval editable instead of snapping to 0 and crying wolf", async () => {
  await render({
    initial: repeat(),
    prepared: false,
    text: "uptime",
    beginRepeat: vi.fn(),
  });
  const every = field("Seconds between sends");
  act(() => every.focus());
  // Clearing the field to type "600" used to hand the strip 0, which redrew
  // the value as 0 and flashed the "under 5 s" warning for a cadence nobody
  // asked for.
  type(every, "");
  expect(every.value).toBe("");
  expect(host.querySelector(".sender-repeat-warning")).toBeNull();
  type(every, "6");
  expect(every.value).toBe("6");
  await act(async () => every.blur());
  expect(every.value).toBe("6");
  // A real sub-5s cadence still says so.
  type(every, "3");
  expect(host.querySelector(".sender-repeat-warning")).not.toBeNull();
});

it("clamps an out-of-range count back into the field on blur", async () => {
  await render({
    initial: repeat({ times: 2 }),
    prepared: false,
    text: "uptime",
    beginRepeat: vi.fn(),
  });
  const times = field("Number of sends, 0 for until stopped");
  act(() => times.focus());
  type(times, "");
  expect(times.value).toBe("");
  await act(async () => times.blur());
  expect(times.value).toBe("2");
});

it("shows the row's command and waits for Start before repeating it", async () => {
  const beginRepeat = vi.fn();
  await render({
    initial: repeat({ every: 30 }),
    prepared: true,
    text: "df -h\nfree -m",
    beginRepeat,
  });
  expect(host.querySelector(".sender-repeat")!.textContent).toContain("df -h");
  expect(host.querySelector(".sender-repeat")!.textContent).not.toContain("free -m");
  // Nothing runs until the button is pressed, and it repeats the row that was
  // picked rather than whatever the compose box happens to hold.
  expect(beginRepeat).not.toHaveBeenCalled();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>(".sender-repeat .sender-save-btn")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true })),
  );
  expect(beginRepeat).toHaveBeenCalledWith("df -h\nfree -m", "lf");
});
