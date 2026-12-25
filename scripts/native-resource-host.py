"""Windows-only child of measure-native-resources.mjs. All IPC is JSON over stdio."""
import ctypes as c
from ctypes import wintypes as w
import json
import os
from pathlib import Path
import shutil
import socket
import sys
import time
import uuid

import psutil


class Startup(c.Structure):
    _fields_ = [
        ("cb", w.DWORD), ("reserved", w.LPWSTR), ("desktop", w.LPWSTR),
        ("title", w.LPWSTR),
        *[(n, w.DWORD) for n in ("x", "y", "width", "height", "cols", "rows", "fill", "flags")],
        ("show", w.WORD), ("count", w.WORD), ("bytes", c.c_void_p),
        *[(n, w.HANDLE) for n in ("stdin", "stdout", "stderr")],
    ]


class Process(c.Structure):
    _fields_ = [
        ("process", w.HANDLE), ("thread", w.HANDLE), ("pid", w.DWORD), ("tid", w.DWORD),
    ]


kernel = c.WinDLL("kernel32", use_last_error=True)
user = c.WinDLL("user32", use_last_error=True)
user.CreateDesktopW.argtypes = [w.LPCWSTR, w.LPCWSTR, c.c_void_p, w.DWORD, w.DWORD, c.c_void_p]
user.CreateDesktopW.restype = w.HANDLE
user.CloseDesktop.argtypes = [w.HANDLE]
kernel.CreateProcessW.argtypes = [
    w.LPCWSTR, w.LPWSTR, c.c_void_p, c.c_void_p, w.BOOL, w.DWORD, c.c_void_p,
    w.LPCWSTR, c.POINTER(Startup), c.POINTER(Process),
]
kernel.CloseHandle.argtypes = [w.HANDLE]
kernel.TerminateProcess.argtypes = [w.HANDLE, w.UINT]
kernel.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
enum_proc = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
user.EnumDesktopWindows.argtypes = [w.HANDLE, enum_proc, w.LPARAM]
user.IsWindowVisible.argtypes = [w.HWND]
user.GetWindowThreadProcessId.argtypes = [w.HWND, c.POINTER(w.DWORD)]
user.GetClientRect.argtypes = [w.HWND, c.POINTER(w.RECT)]
dwm = c.WinDLL("dwmapi")
dwm.DwmGetWindowAttribute.argtypes = [w.HWND, w.DWORD, c.c_void_p, w.DWORD]


def wait_for_window(desktop, info, start):
    # The frontend asks Windows to remove its startup cloak after two frames.
    # Ignore shell cloaking associated with using a non-interactive desktop.
    revealed = False

    @enum_proc
    def visit(hwnd, _):
        nonlocal revealed
        pid, rect, cloak = w.DWORD(), w.RECT(), w.DWORD()
        user.GetWindowThreadProcessId(hwnd, c.byref(pid))
        if pid.value == info.pid and user.IsWindowVisible(hwnd):
            if user.GetClientRect(hwnd, c.byref(rect)) and rect.right >= 400 and rect.bottom >= 300:
                if dwm.DwmGetWindowAttribute(hwnd, 14, c.byref(cloak), c.sizeof(cloak)) == 0:
                    revealed = not (cloak.value & 1)
        return not revealed

    while time.perf_counter() - start < 20:
        if kernel.WaitForSingleObject(info.process, 0) != 258:
            break
        user.EnumDesktopWindows(desktop, visit, 0)
        if revealed:
            return (time.perf_counter() - start) * 1000
        time.sleep(0.005)
    raise RuntimeError("No visible main window on the disposable desktop")


def snapshot(app):
    rows = []
    for process in [app, *app.children(recursive=True)]:
        try:
            with process.oneshot():
                name = process.name().lower()
                group = "host" if process == app else "children"
                role = None
                if name == "msedgewebview2.exe":
                    group = "webview"
                    try:
                        role = next((arg[7:] for arg in process.cmdline()
                                     if arg.startswith("--type=")), "browser")
                    except psutil.AccessDenied:
                        role = "unknown"
                memory = process.memory_info()
                cpu = process.cpu_times()
                rows.append(dict(pid=process.pid, created=process.create_time(), name=name,
                                 group=group, role=role, privateBytes=memory.private, rss=memory.rss,
                                 cpu=cpu.user + cpu.system))
        except psutil.NoSuchProcess:
            continue
    return dict(at=time.perf_counter(), rows=rows)


def reply(value):
    print(json.dumps(value), flush=True)


def run():
    folder = Path(sys.argv[2]).resolve()
    if not folder.is_relative_to(Path(".tmp").resolve()):
        raise ValueError("Use a fresh folder inside .tmp")
    folder.mkdir()
    data = folder / "data"
    data.mkdir()
    exe = folder / "EdgeTerm.exe"
    shutil.copyfile(sys.argv[1], exe)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={port}"
    os.environ["WEBVIEW2_USER_DATA_FOLDER"] = str(data / "webview")
    name = "EdgeTermBench" + uuid.uuid4().hex
    desktop = user.CreateDesktopW(name, None, None, 0, 0x1FF, None)
    if not desktop:
        raise c.WinError(c.get_last_error())
    startup, info = Startup(), Process()
    startup.cb = c.sizeof(startup)
    startup.desktop = "winsta0\\" + name
    try:
        started = time.time_ns() / 1e6
        start = time.perf_counter()
        if not kernel.CreateProcessW(str(exe), None, None, None, False, 0, None, str(folder),
                                    c.byref(startup), c.byref(info)):
            raise c.WinError(c.get_last_error())
        reveal = wait_for_window(desktop, info, start)
        app = psutil.Process(info.pid)
        reply(dict(port=port, started=started, revealMs=reveal, cores=psutil.cpu_count()))
        for line in sys.stdin:
            if kernel.WaitForSingleObject(info.process, 0) != 258:
                raise RuntimeError("Disposable instance exited")
            if line.strip() == "owner":
                children = {p.pid for p in app.children(recursive=True)
                            if p.name().lower() == "msedgewebview2.exe"}
                reply(any(row.pid in children and row.laddr.port == port and
                          row.laddr.ip == "127.0.0.1" and row.status == psutil.CONN_LISTEN
                          for row in psutil.net_connections(kind="tcp4")))
            elif line.strip() == "sample":
                reply(snapshot(app))
            else:
                raise ValueError("Unexpected request")
    finally:
        if info.process:
            if kernel.WaitForSingleObject(info.process, 0) == 258:
                kernel.TerminateProcess(info.process, 0)
            kernel.WaitForSingleObject(info.process, 8000)
            kernel.CloseHandle(info.thread)
            kernel.CloseHandle(info.process)
        user.CloseDesktop(desktop)


if __name__ == "__main__":
    run()
