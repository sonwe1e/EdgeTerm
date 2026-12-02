# 启动崩溃排查：主线程栈溢出（2026-12-02）

## 现象

安装 2026-12-01 的开发构建（易用性修复后的 1.8.1，见 [build-1.8.1-dev-20261201.md](build-1.8.1-dev-20261201.md)）后，双击应用没有界面：进程在 1 秒内退出。Windows 事件日志（Application Error 1000）：

- 异常代码 `0xC00000FD`（`STATUS_STACK_OVERFLOW`），出错模块 `edgeterm.exe`，偏移 `0x6C9DD7`。
- 崩溃转储显示主线程：`thread 'main' has overflowed its stack`，命中 `__chkstk`（栈探针）。
- 用已发布 1.8.1 安装包（`d94a0231…`，见 [releases.zh-CN.md](../releases.zh-CN.md)）在同一台机器上覆盖安装后可正常打开，说明不是环境整体故障，而是该开发构建的差异。

## 诊断

1. **符号化崩溃位置**：用构建产物 PDB 解析，`0x6C9DD7` 落在 `__chkstk` 内 —— 是“某个函数申请了超过当前栈余量的栈帧”，不是可复现的业务逻辑递归。
2. **主线程栈深采样**：用 `NtQueryInformationThread` + TEB 定位主线程，`SuspendThread` + `GetThreadContext` 每 2 ms 读一次 `RSP`：
   - 该构建在启动约 390 ms 处主线程栈已用到 **约 1.2 MB**（继续增长）；
   - 已发布 1.8.1 在同一机器上的峰值约 **0.65 MB**；
   - PE 头 `SizeOfStackReserve` 为 **1 MB**（MSVC 默认）——因此新构建在首绘阶段越界。
3. **深层帧内容**：读取主线程 1.2 MB 栈内存按模块归类，帧落在 `edgeterm.exe`、`embeddedbrowserwebview.dll`（WebView2）、`ntdll`、`user32`、`comctl32`、`uxtheme`，以及注入的输入法钩子 DLL `wetype_tip_core.dll` / `wetype_tip.dll`（微信输入法）。栈深集中在 `show_main_window` → `window.show()` 的首次显示/绘制与消息嵌套路径。
4. **对照实验**：
   - 将崩溃构建的 PE `SizeOfStackReserve` 改为 1.5 MB、2 MB、3 MB、64 MB 后，均可正常启动并显示界面；
   - 同一构建把用户数据换成空的 portable 数据目录仍崩溃（排除会话恢复/用户配置损坏）。

结论：启动首绘路径（WebView2 + DWM/Win32 + 注入的输入法钩子）的实际栈需求超过了 MSVC 默认的 1 MB；该开发构建的首绘栈深约为已发布构建的两倍，恰好越过阈值。没有找到业务代码中的递归调用，也没有找到单个巨大的栈分配；这是消息嵌套深度的差异。

## 修复

`src-tauri/build.rs` 为 `edgeterm` 主程序增加链接参数：

```text
/STACK:8388608,65536
```

即主线程保留 8 MB 栈空间、初始提交 64 KB，后续按需提交（保留量只是地址空间，不预先占用物理内存）。只作用于应用二进制，测试可执行文件保持默认，避免影响 `cargo test`。

## 验证

- 重建 `npm run tauri:build` 退出 0；产物 PE `SizeOfStackReserve=8.00 MB`、`SizeOfStackCommit=64 KB`。
- 直接运行重建后的 `edgeterm.exe`：正常启动，窗口标题 `shell (1) - EdgeTerm`。
- 静默安装重建后的 NSIS 包：安装目录中的 `edgeterm.exe` 启动正常（同一台机器、同一用户数据、同一 WebView2 版本）。
- 既有门禁不受影响：该改动只加链接参数；上一轮的 `typecheck`、单测 241/2145、Rust 566 通过结论针对同一提交的源码，重建未改动源码语义。

## 产物（修复后重建）

| 产物 | 大小 | SHA-256 |
| --- | --- | --- |
| `EdgeTerm_1.8.1_x64-setup.exe` | 4,277,423 B | `A9BB235F698343FCF974DF62242CD6C78F835D7FD4772D7E17A7D3ECB2D3E68D` |
| `EdgeTerm_1.8.1_x64_en-US.msi` | 5,550,080 B | `FED50E7790A6DEC83DF0E44D08F86FA7C1C2D010E13B8684E5D7C408998F2839` |

> 这两份产物随后被完整门禁修复后的重建覆盖；最终产物、校验和与门禁结果见 [build-1.8.1-dev-20261201.md](build-1.8.1-dev-20261201.md) 的「2026-12-02 完整门禁后的最终重建」一节。

## 未解释与边界

- 未逐项定位“为什么这次构建的首绘栈深约为已发布构建的两倍”（前端首绘期间的窗口消息/IPC 数量差异是主要嫌疑）；8 MB 保留提供余量，但若未来首绘路径继续加深，需要重新评估。
- 只在 Windows x64、本机（含微信输入法注入 DLL、WebView2 158）验证；未在无输入法钩子的环境复测。
- 提高栈保留只解决主线程；未发现工作线程受影响。
- 版本号仍是 1.8.1，本包仍是开发构建，未签名、未替换已发布二进制。
