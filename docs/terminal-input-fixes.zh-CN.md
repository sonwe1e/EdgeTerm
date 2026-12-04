# 终端键盘与鼠标输入排查

判断输入异常时先确认终端类型、正常屏或备用屏、鼠标上报模式、已识别的前台程序、用户快捷键，以及会话是否正被锁定或传输占用。SSH 的启动命令回显可能迟于按下 Enter。

## 快捷键与二进制输入

- Windows 默认用 Ctrl+Tab / Ctrl+Shift+Tab 循环切换标签。显式改绑和 Agent 的按键透传会影响实际去向。检查应用动作与终端实际收到的字节，避免一次操作既切标签又向 shell 发送方向键。
- Alt 组合键需要与单独 Alt 唤起菜单区分。检查 xterm 已消费按键、重复 keydown 和松开 Alt 的顺序。
- 传统鼠标报告可能包含高位字节。xterm 的 `onBinary` 经二进制 IPC 转发，以字节核对结果。锁定会话或占用输入的传输期间应阻止这类写入。

入口为 [Windows 快捷键用例](../src/shortcutsWindows.test.ts) 和 [终端输入浏览器用例](../src/test/terminalInput.browser.test.ts)。

## 2026-11-05：SSH Pi 滚轮误切换输入历史

已识别的 Pi 在备用屏幕运行且鼠标上报意外关闭时，xterm 会为滚轮生成上下方向键，Pi 可能据此替换输入草稿。兼容处理仅把这条滚轮路径转换为 PageUp/PageDown。分别检查正常鼠标上报、真实方向键、普通屏幕、切回 shell，以及延迟到达的启动回显。

历史复验使用 Windows WebView2、WSL OpenSSH、Pi 1.5.0 和 200 ms SSH 下行延迟。人为关闭鼠标上报后，旧版的四次向上滚轮产生四个方向上键并替换草稿，修复版产生四个 PageUp 并保留草稿。实际远端首次丢失鼠标模式的原因需从对应会话取证。[原生复测脚本](../scripts/check-native-pi-ssh.mjs)

Pi 退出时整段历史回到 shell 与滚轮路径分别排查，先查看当前项目和全局的退出输出设置。[Coding Agent 诊断](coding-agents.zh-CN.md)
