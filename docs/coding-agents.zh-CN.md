# 在终端中使用 Coding Agent

在 **设置 → 外观** 勾选 **显示编码助手入口**，然后在目标标签选择 **编码助手提示词**。Enter 换行，Ctrl+Enter（macOS 也可用 Command+Enter）将草稿放入终端输入区，检查后按 Enter 提交。每个终端分别保留草稿和撤销记录。

- **加入终端选区**追加当前可见的选中文字。全屏程序接管鼠标时按住 Shift 拖选。若已断线，请重连后重新选取。
- **加入文件或图片引用**插入本地路径。SSH 请先设置项目绝对目录，上传成功后插入该目录下的 `.edgeterm-attachments/` 路径。文件保留在远端，图片嵌入使用 Agent 自身的附件功能。
- 若多行草稿失去缩进，检查接收程序的 bracketed paste。无法放入草稿时，检查连接锁定、传输占用或重连状态。需要全屏程序接管 Ctrl+Tab / Ctrl+Shift+Tab 时，在状态栏的“编码助手”对话框启用透传。

## 状态与诊断

OpenCode 可主动上报工作状态。缺少报告时应用根据输入输出推断活动，长时间静默请查看终端。历史会话使用各 Agent 自己的恢复命令。

SSH 诊断使用当前连接上的独立 exec 通道，查找工具时的 PATH 可能与交互 Shell 不同。Pi 退出时若回放整段对话，在 Pi 全局配置目录的 `settings.json` 或项目的 `.pi/settings.json` 中把 `fullscreenExitOutput` 设为 `resume-hint`，重新加载或重启 Pi。[终端输入排查](terminal-input-fixes.zh-CN.md) · [真实工具检查脚本](../scripts/README.md)
