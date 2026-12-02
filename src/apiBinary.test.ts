import { describe, expect, it, vi } from "vitest";
const ipc = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke, Channel: class {} }));
import {
  closeSession,
  openSession,
  previewImageFile,
  writeSessionBytes,
  zmodemReadBytes,
  zmodemWriteBytes,
} from "./api";

describe("binary transfer IPC", () => {
  it("acknowledges raw terminal bytes after a postMessage fallback", async () => {
    const id = "shell-output";
    const onOutput = vi.fn<(bytes: Uint8Array, consumed: () => void) => void>();
    ipc.invoke.mockResolvedValueOnce({ status: "connected" });
    await openSession({ id: "", name: "Shell", kind: "local" }, id, onOutput);
    const { onOutput: channel, outputToken: token } = ipc.invoke.mock.lastCall![1];

    try {
      const raw = Uint8Array.of(0, 128, 255);
      channel.onmessage(raw.buffer);
      const [first, consumeFirst] = onOutput.mock.calls[0];
      expect(first.buffer).toBe(raw.buffer);
      consumeFirst();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(ipc.invoke).toHaveBeenLastCalledWith("acknowledge_session_output", {
        token,
        consumed: 3,
      });

      channel.onmessage([17, 255, 0, 128]);
      const [second, consumeSecond] = onOutput.mock.calls[1];
      expect(second).toEqual(Uint8Array.of(17, 255, 0, 128));
      consumeSecond();
      await Promise.resolve();
      expect(ipc.invoke).toHaveBeenLastCalledWith("acknowledge_session_output", {
        token,
        consumed: 7,
      });
    } finally {
      ipc.invoke.mockResolvedValueOnce(undefined);
      await closeSession(id);
    }
  });

  it("sends typed subviews unchanged with Unicode metadata separately encoded", async () => {
    const view = Uint8Array.of(99, 0, 128, 255, 99).subarray(1, 4);
    const path = "C:\\测试\\é #%.bin";
    await zmodemWriteBytes(path, 1048576, view);
    const [command, bytes, options] = ipc.invoke.mock.lastCall!;
    expect(command).toBe("zmodem_write_bytes");
    expect(bytes).toBe(view);
    const metadata = new TextDecoder().decode(
      Uint8Array.from(atob(options.headers["x-edgeterm-metadata"]), (c) => c.charCodeAt(0)),
    );
    expect(JSON.parse(metadata)).toEqual({ path, offset: 1048576 });
    await writeSessionBytes("test-session", view);
    expect(ipc.invoke.mock.lastCall![0]).toBe("write_session_bytes");
    expect(ipc.invoke.mock.lastCall![1]).toBe(view);
  });
  it("keeps a raw read response in the same buffer and propagates errors", async () => {
    const buffer = Uint8Array.of(0, 128, 255).buffer;
    ipc.invoke.mockResolvedValueOnce(buffer);
    expect((await zmodemReadBytes("file", 7, 3)).buffer).toBe(buffer);
    expect(ipc.invoke).toHaveBeenLastCalledWith("zmodem_read_bytes", {
      path: "file",
      offset: 7,
      length: 3,
    });
    ipc.invoke.mockRejectedValueOnce(new Error("read failed"));
    await expect(zmodemReadBytes("file", 7, 3)).rejects.toThrow("read failed");
  });
  it("reads images as raw IPC bytes without copying, encoding, or writing", async () => {
    const buffer = Uint8Array.of(0x89, 0x50, 0x4e, 0x47).buffer;
    ipc.invoke.mockResolvedValueOnce(buffer);
    const result = await previewImageFile("ssh-tab-1", "/tmp/示例.png");
    expect(result.buffer).toBe(buffer);
    expect(ipc.invoke).toHaveBeenLastCalledWith("preview_image_file", {
      id: "ssh-tab-1",
      path: "/tmp/示例.png",
    });
    ipc.invoke.mockRejectedValueOnce(new Error("disconnected"));
    await expect(previewImageFile(null, "C:\\tmp\\test.png")).rejects.toThrow("disconnected");
  });
});
