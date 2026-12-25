# EdgeTerm 1.10.0 · 1.x 最终版

这是 EdgeTerm 1.x 系列的最后一个版本。从 [1.9.9](https://github.com/sonwe1e/EdgeTerm/releases/tag/v1.9.9) 升级后，可以先核对接收输入的终端，再开始同步。长时间放在后台的标签也会释放图形资源。

## 固定同步输入和发送目标

- 在「会话 → 同步输入到固定终端…」中核对目标。之后新开的终端不会加入。目标断线重连后需要重新选择，即使标签没变。原有的动态同步仍可使用。
- 发送器支持固定目标。隐藏面板后重复发送仍会继续，可以在状态栏停止。已排队的内容仍可能送达，遇到中断请先核对各终端再重试。

## 终端体验与资源占用

- 隐藏标签保留约 5 秒的快速切回时间，随后释放 WebGL 渲染器，保留会话、选区和回滚历史。减少本地终端输出和文件写入时的数据复制。
- 在同一台 Windows x64 机器上开启 10 个和 30 个空闲本地终端，应用与 WebView2 进程组的平均私有提交量分别从 669 降至 340 MiB、从 669 降至 422 MiB。Shell 进程另计。对照基线为优化前的 `cab09f9`，每档两轮。单终端均值从 287 升至 319 MiB，波动主要来自 GPU 进程。启动耗时基本持平，CPU 和回显延迟没有一致改善。[测量方法与完整结果](https://github.com/sonwe1e/EdgeTerm/blob/v1.10.0/docs/native-resources.zh-CN.md)
- 修复局部滚动区域清屏时上下边缘的残字，以及面板高度短暂变为零时终端被缩成一行的问题。状态栏的输入耗时逐条淘汰过期样本，显示从输入到下一次输出的时间。
- Windows 便携版把 WebView2 数据目录限定在当前窗口，保留用户指定的外部目录。[上游变更核对记录](https://github.com/sonwe1e/EdgeTerm/blob/v1.10.0/docs/upstream-ports.zh-CN.md)

## Windows x64 下载

- 安装版使用 `EdgeTerm_1.10.0_x64-setup.exe`。
- 便携版使用 `EdgeTerm_1.10.0_x64-portable.zip`。升级前退出程序并备份原有的 `data` 目录，解压时保留该目录的内容。
- 诊断工具为独立附件。可在 PowerShell 中运行 `Get-FileHash <文件名> -Algorithm SHA256`，与下方摘要或 `SHA256SUMS.txt` 比对。

本版采用手动下载安装，主程序与安装包均未签名。

## 验证范围

[标签源码 018fc46](https://github.com/sonwe1e/EdgeTerm/commit/018fc464e4ea2b612045ac64a3919ebfffc57f4b) · [GitHub Actions](https://github.com/sonwe1e/EdgeTerm/actions/runs/51730822468)

- 在隔离的 Windows x64 桌面实际运行 1.10.0 便携包。WebView2 159、默认便携目录与用户自设目录、双 ConPTY 固定同步和发送器均通过检查。解包比对安装版和便携版，主程序仅打包类型标记不同。
- 通过 WebView2 自动化检查设置搜索、会话切换、深目录导航、8 个 1 MiB 文件的读写和 6 轮侧栏拖动。使用合成输出在 8 个本地终端间切换 24 次，仍能查到第 20,000 行标记，三轮采样未发现隐藏终端 DOM 变化。
- 本地完整回归在定版前通过 2,276 项单元测试、391 项 Chromium 测试和 610 项默认 Rust 测试。清屏和零高度缩放问题使用控制序列和模拟尺寸复现。另以本机 ConPTY 和 WSL 回环 OpenSSH 验证固定目标、同标签重连和输出积压恢复。
- 未覆盖现有安装的原地升级、公网生产服务器或 macOS、Linux 桌面实机。

## 附件校验

| 文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `EdgeTerm_1.10.0_windows-diagnostics.zip` | 5471 | `e9e4d35e56384c9c8c0a353e8a6392e66968d2de04241ca8e6f0bf9916bfcaff` |
| `EdgeTerm_1.10.0_x64-portable.zip` | 5394203 | `2dc6c6580178feba9b8406bec9e55d5b9deb7c15cfcdeae983e86291707a25cc` |
| `EdgeTerm_1.10.0_x64-setup.exe` | 4333297 | `1afaa913602b161c656fec6aaab9103a7d76aadf50bd845d1c11a71bbe7a061d` |
| `SHA256SUMS.txt` | 301 | `255cf493902b3ae81c7ca938cf1506a00e93badb35bbc7cb7be8f553759d789f` |
