import { afterEach, expect, it, vi } from "vitest";

vi.mock("./platform", () => ({ HAS_TRAY: true, IS_MAC: false, IS_WINDOWS: true }));

import { TerminalController } from "./terminal";
import type { TransferNoticeKind } from "./terminalTransfer";

// The transfer notice is the only surface an automatic ZMODEM transfer owns,
// so it takes the keyboard when the transfer starts — once. Progress lines
// arrive every ~50 ms and used to re-grab focus each time, which made switching
// to a field or another pane impossible while a transfer ran.
const controllers: TerminalController[] = [];
const roots: HTMLElement[] = [];

type NoticeInternals = {
  showTransferNotice(message: string, kind: TransferNoticeKind): void;
};

function fixture() {
  const controller = new TerminalController(
    "transfer-notice-test",
    {
      onData() {},
      onResize() {},
      onStatus() {},
      onCommand() {},
      onCommandState() {},
      suggest: () => [],
      forgetSuggestion() {},
    },
    13,
    100,
  );
  const root = document.createElement("div");
  document.body.append(root);
  controller.attach(root);
  controllers.push(controller);
  roots.push(root);
  const notice = root.querySelector<HTMLElement>(".transfer-notice");
  if (!notice) throw new Error("the notice was not attached");
  const cancel = root.querySelector<HTMLButtonElement>(".transfer-notice-cancel");
  if (!cancel) throw new Error("the cancel control was not attached");
  return { controller, root, notice, cancel };
}

const show = (controller: TerminalController, message: string, kind: TransferNoticeKind) =>
  (controller as unknown as NoticeInternals).showTransferNotice(message, kind);

const outsideInput = () => {
  const input = document.createElement("input");
  document.body.append(input);
  input.focus();
  return input;
};

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  for (const root of roots.splice(0)) root.remove();
  document.body.querySelectorAll("input").forEach((input) => input.remove());
});

it("takes the keyboard when a transfer starts", () => {
  const { controller, notice } = fixture();

  show(controller, "ZMODEM receiving big.bin: 10%", "active");

  expect(document.activeElement).toBe(notice);
});

it("keeps the keyboard where the reader put it on later progress lines", () => {
  const { controller, notice } = fixture();
  show(controller, "ZMODEM receiving big.bin: 10%", "active");
  expect(document.activeElement).toBe(notice);
  const elsewhere = outsideInput();

  show(controller, "ZMODEM receiving big.bin: 20%", "active");

  expect(document.activeElement).toBe(elsewhere);
});

it("does not take the keyboard for a transfer running in the background", () => {
  const { controller } = fixture();
  const elsewhere = outsideInput();

  show(controller, "ZMODEM receiving big.bin: 5%", "active");

  expect(document.activeElement).toBe(elsewhere);
});

it("returns focus to the terminal when a transfer ends on its Cancel button", () => {
  const { controller, root, cancel } = fixture();
  show(controller, "ZMODEM receiving big.bin: 50%", "active");
  cancel.focus();
  expect(document.activeElement).toBe(cancel);

  show(controller, "ZMODEM: canceled - big.bin is incomplete (1.00 MiB)", "error");

  expect(cancel.hidden, "the cancel control is gone").toBe(true);
  expect(document.activeElement).not.toBe(cancel);
  expect(root.contains(document.activeElement), "focus is back in the terminal").toBe(true);
});
