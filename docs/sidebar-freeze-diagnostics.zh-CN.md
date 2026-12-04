# Windows 窗口无响应排查

如果调整侧栏或系统缩放后窗口持续无响应，在故障仍存在时从应用外部采样。记录 EdgeTerm 版本及来源、Windows/WebView2 版本、GPU 和驱动、显示器缩放、会话数与输出负载。记录最后一次操作（拖动方向、松手、移出窗口、切换焦点或改变 DPI），以及终端输出、菜单和键盘各自是否响应。

## 采集现场

在仓库根目录运行以下命令。只有一个 `edgeterm.exe` 时可省略 PID；多个实例时先核对出问题的进程，再将示例中的 1234 替换为该 PID。

```powershell
Get-Process edgeterm | Select-Object Id, Path, MainWindowHandle
./scripts/diagnose-hang.ps1 -ProcessId 1234
```

报告默认写到桌面的 `EdgeTerm-diagnostics`，可用 `-OutputDirectory` 指定目录。脚本采集应用哈希、窗口消息响应、DPI、相关 WebView2 子进程及两次 CPU/内存样本，运行时保留现有会话。[采集脚本](../scripts/diagnose-hang.ps1)

| 故障当时的观察 | 接着检查 |
| --- | --- |
| 菜单和 JavaScript 响应，松手后鼠标仍是调整尺寸样式 | 在专用实例检查 `.splitter.is-dragging` 和 pointerup、pointercancel、lostpointercapture、窗口失焦或 Escape 的清理路径。[Splitter](../src/components/Splitter.tsx) |
| 窗口原生消息有响应，renderer 持续高 CPU，JavaScript 无响应 | 采集 renderer 堆栈或 Performance trace，定位持续运行的函数。记录历史量、是否全屏程序、是否有大量折行 |
| JavaScript 响应，画面停止变化 | 核对 renderer/GPU 进程和绘制 trace，分别对照终端 GPU 设置开关与相同负载 |
| 原生消息超时或低 CPU 长时间等待 | 结合探测错误码，保留宿主及对应 WebView2 子进程的转储，分析线程等待链 |

可以在任务管理器“详细信息”中按 PID 创建转储。转储含进程内存，可能包含终端内容和凭据，分享前检查。涉及复现时使用可丢弃的独立实例，一次改变一个变量；系统中其他应用也可能使用 WebView2。

## 已确认的一种阻塞

2026-11-01 的现场中，宿主原生消息仍响应，renderer 热线程位于 `logicalLine → refreshSemanticColors`。备用屏幕的 37 行全部标为折行；旧实现扫描下一行时缺少长度判断，在 xterm 6 的环形缓冲区越界后循环。向下扫描现在受 `buf.length` 限制。复查这一路径可运行真实 xterm 回归，或使用独立浏览器进程的超时探针。其他无响应现场需要各自的堆栈。[语义着色回归](../src/terminalSemanticRenderer.test.ts) · [响应探针](../scripts/check-terminal-wrap-responsiveness.mjs)

桌面复现工具的隔离环境和适用条件见[脚本说明](../scripts/README.md)。
