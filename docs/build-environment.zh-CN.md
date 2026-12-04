# Windows 构建与故障定位

安装 Node.js（含 npm）、rustup x64 MSVC 工具链，以及带 C++ x64 工具和 Windows SDK 的 Visual Studio Build Tools。从仓库根目录运行 `./dev.ps1 doctor` 核对工具路径，再用 `npm ci` 安装锁定依赖。`./dev.ps1 tauri:dev` 启动含原生 IPC 的桌面端。[任务入口](../package.json)

- 当前终端能运行 Node，doctor 却报告找不到时，检查持久化 PATH。可设置 `$env:EDGETERM_NODE = (Get-Command node.exe).Source` 选择当前安装。
- 出现 linker 或 SDK 错误时，核对 doctor 显示的 Rust 目标、MSVC 和 SDK 路径。[工具选择](../scripts/windows-tools.ps1)
- 提示任务被占用时，查看同一登录会话下其他 worktree，停止受管 dev 服务再运行检查。doctor 显示 `unbounded` 或 `unchanged` 表示主机未应用相应限制，性能对照需记录实际预算。
- 首次打包 NSIS/MSI 若下载失败，按 Tauri bundler 的错误检查对应 CLI 版本的缓存与校验值。Windows 附件、版本与来源核验见[发布台账](releases.zh-CN.md)。
