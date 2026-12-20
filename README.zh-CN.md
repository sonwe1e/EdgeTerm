<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.png">
    <img src="docs/logo.png" alt="EdgeTerm" width="480">
  </picture>
</h1>

[English](README.md)

EdgeTerm 是面向本地 Shell、SSH、Telnet 和串口设备的桌面终端，内置 SFTP/FTP 文件浏览器、文本编辑器，以及适用于本地和 SSH 工作区的 Git 工具。本 Windows 发行分支由 sonwe1e 维护，源自 [miskin 的 EdgeTerm](https://github.com/miskin-lee/EdgeTerm)。

## 安装与升级

从同一发布页下载 Windows x64 安装程序（`.exe`）或便携包（`.zip`），以及 `SHA256SUMS.txt`。在 PowerShell 运行 `Get-FileHash <文件名> -Algorithm SHA256`，核对一致后打开文件。安装包未签名，Windows 可能显示 SmartScreen 提示。[下载 EdgeTerm](https://github.com/sonwe1e/EdgeTerm/releases/latest)

便携版升级时，保留 `EdgeTerm.exe` 旁的 `data` 目录，里面存有会话配置。便携模式下密码仅在本次运行期间保留。后续可从「帮助 → 下载与更新…」打开发布页手动升级。使用 1.2.8 或更早版本时，请用上面的下载链接，这些旧包的更新入口指向上游。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot-light.png" alt="EdgeTerm 工作区，含会话树、终端分屏、文件浏览器与命令发送器">
</picture>

## 快速上手

1. 选择「会话 → 新建会话…」（Windows 默认 `Alt+N`）。使用本机终端时选择「本地 Shell」，连接 SSH 时填写主机、用户和认证方式。选「连接」或「保存并连接」立即打开，也可选「保存」，以后从会话面板双击连接。
2. 右击标签页可分屏或选择「移到其他窗格」，也可以直接拖动标签。「视图 → 快捷键…」列出当前按键绑定。
3. 从「视图 → 文件面板」打开当前会话的文件列表（Windows 默认 `Ctrl+Alt+→`）。Shell 能报告工作目录时，Windows 上按 `Ctrl+Shift+J` 即可定位。将本地文件拖入远端文件视图可上传。在双栏视图中选择两侧文件，点「比较」查看本地与远端差异。
4. 从「视图 → 发送器面板」打开发送器（Windows 默认 `Ctrl+Alt+↓`），可保存常用命令和多行脚本。选「固定目标」可在发送或重复发送前核对当前连接。「全部会话」会在后续重复发送时包含新连接。隐藏面板后仍会继续重复发送，可在状态栏点击「停止重复发送」结束固定任务。

要同步按键，选「会话 → 同步输入到固定终端…」并勾选目标。新终端不会中途加入。切换输入来源、目标断开，或所选终端开始 ZMODEM 传输时，固定同步会停止。「会话 → 同步输入」保留动态模式，会包含新连接的终端。点击状态栏同步指示器可停止。已排队的输入仍可能送达，继续前请先核对每个终端的提示符。

状态栏的毫秒数是最近几次从输入到收到下一段输出的时间中位数。后台输出可能早于按键回显到达，读数不含屏幕绘制时间。

## 同时使用多个终端

- 按 `Ctrl+Shift+E` 跨窗格查找已打开的会话。连接同一台机器时，可以一起输入主机名和目录，也能搜索已识别的 Pi、OpenCode 等工具。留空直接回车可切回上一个会话。「待查看」可以筛出后台任务结束、响铃和连接出错的标签。
- 按 `Ctrl+Shift+U` 临时收起侧栏和底部面板，再按一次恢复。按 `Ctrl+Shift+Z` 放大当前窗格或恢复分屏。在 macOS 上，这三个快捷键中的 Ctrl 换成 Command。
- 在「视图 → 设置」中输入设置名称或选项文字即可筛选。按 `↓` 或回车将焦点移到第一项，不会改动设置。在搜索框中按 Esc 清空关键词，再按一次关闭设置。

## 常用操作

| 任务 | 操作 |
| --- | --- |
| 并行传输多个文件 | 在设置中搜索「SFTP 通道数」。默认使用一个通道，最多可设为四个。多个文件可以共用一条 SSH 连接并行传输，单文件仍使用一个通道。 |
| 恢复文件传输 | 从状态栏打开传输中心。暂停会保留临时文件。重启应用后，先连接同一台服务器，再恢复未完成的任务。清除恢复记录会留下临时文件。tar 上传首次需要新建或空的目标目录。同一任务重试时若发现已解包的文件，会改为逐文件传输。 |
| 编辑和提交 | 从文件面板用内置编辑器打开文本文件。在本地或 SSH 工作区使用「视图 → 源代码管理」，可审阅差异、按文件或文本块暂存，再核对暂存内容并提交。工作区所在主机的 `PATH` 需包含 Git。获取、拉取和推送在终端执行。 |
| 管理 SSH 连接 | 可从 `~/.ssh/config` 导入主机，也可为会话配置跳板机。状态栏可查看当前主机的资源，或打开隧道面板设置本地、远端端口转发。关闭所属标签会停止对应隧道。 |
| 保留远程终端 | 在已连接的 SSH 标签页右键选择「可恢复终端…」，新建后再运行 Pi、OpenCode 等程序。断线后重连原标签页，或从同一账号的菜单选回会话。关闭标签页会保留远端进程，要结束它请退出程序后在 Shell 中输入 `exit`。需要远端安装 tmux，使用独立的 `tmux -L edgeterm` 服务，跳过配置中的登录命令。服务器重启或清理进程后无法恢复。 |
| 备份配置 | 「会话 → 导出数据…」可保存会话、分组、Sender 命令和偏好。导出文件包含主机名和密钥路径。迁移到新机器后需重新提供凭据。 |

完整的面板操作和快捷键对照见[双语教程](docs/tutorial.html)。下载仓库后可直接用浏览器打开该文件。

## 开发

在 Windows 上从仓库根目录运行 `./dev.ps1 doctor` 检查环境，运行 `npm ci` 安装锁定依赖，再用 `./dev.ps1 tauri:dev` 启动桌面端。构建、测试、诊断和发布记录均可从[项目文档索引](docs/README.md)进入。

## 许可证

EdgeTerm 采用 [GNU General Public License v3.0](LICENSE) 授权。

界面图标来自 Microsoft 的 [Codicons](https://github.com/microsoft/vscode-codicons)，依据 Creative Commons Attribution 4.0 许可使用。

应用名称“EdgeTerm”及其图标不在上述开源许可范围内，版权 © 2026 miskin，保留所有权利。
