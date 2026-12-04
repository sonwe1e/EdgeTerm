# 在终端中使用 Coding Agent

## 编写与放入提示词

在目标终端标签上选择 **编码助手提示词**，即可在发送面板编写多行文本。Enter 换行，Ctrl+Enter（macOS 可用 Command+Enter）将整段草稿放入终端输入区。在终端检查内容后按 Enter 提交。命令与提示词分别保留草稿，每个终端有自己的提示词和撤销记录。

- **加入终端选区**把当前连接的可见文字追加到草稿。全屏程序接管鼠标时可按住 Shift 拖选。断线、重新选取或清除选区后，旧快照失效。
- **加入文件或图片引用**会插入本地路径。在 SSH 会话中先设置项目绝对目录，选中的文件上传到该目录的 `.edgeterm-attachments/`，成功后才插入远端路径。上传后的文件留在远端，图片嵌入沿用 Agent 自身的附件功能。
- **放入终端输入区**使用 bracketed paste 以保留换行和缩进。接收程序需要启用此模式。连接锁定、文件传输占用输入或目标已重连时，先检查目标状态再操作。

可在状态栏的“编码助手”对话框选择连接、配置目录和检查兼容性。需要由全屏程序接管 Ctrl+Tab / Ctrl+Shift+Tab 时可启用透传。[输入与引用实现](../src/agents/composer.ts) · [浏览器回归](../src/test/agents.browser.test.ts)

## 活动状态与兼容诊断

支持 OSC 7501 的程序（如 OpenCode）通过现有终端上报状态。`working` 保持运行提示，`idle` 停止动画，阻塞、结束和错误提示查看终端。子任务分别跟踪。缺少有效报告时按输入输出活动推断，因此长时间静默仍需要使用者查看程序。会话历史与恢复使用各 Agent 自身的命令。[状态解析](../src/terminalProgramStatus.ts)

检查 Pi/OpenCode 时，诊断读取所选工具的版本、入口与配置路径。SSH 检查使用已认证连接的独立 exec 通道，该通道的 PATH 可能与交互 Shell 不同。Pi 退出时回放整段对话，可检查全局配置目录中的 `settings.json` 和项目中的 `.pi/settings.json`，在对应文件设置 `fullscreenExitOutput` 为 `resume-hint`，然后在 Pi 中重新加载或重启。[Pi 配置读写](../src/agents/diagnostics.ts) · [终端输入排查](terminal-input-fixes.zh-CN.md)

维护选区时分别覆盖普通拖选、Shift、重绘后引用和撤销。维护活动提示时覆盖 SSH 延迟回显、空闲重绘、退出回到 shell。真实工具的隔离复测入口包括 [Codex 选区脚本](../scripts/check-native-codex-selection.mjs) 和 [OpenCode SSH 脚本](../scripts/check-native-opencode-ssh.mjs)。
