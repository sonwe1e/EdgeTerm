# 构建环境与资源预算

## 从仓库根目录开始

Windows 需要 Node.js 和 npm、rustup 的 x64 MSVC 工具链、含 C++ x64 工具与 Windows SDK 的 Visual Studio Build Tools。项目运行器接受 Node 20.19+（20.x）、22.12+（22.x）或 24 及以上版本。先运行 `./dev.ps1 doctor` 查看最终选用的路径、版本及 CPU 预算，再用 `npm ci` 按锁文件安装依赖。

| 任务 | 命令 |
| --- | --- |
| 前端开发 | `./dev.ps1 dev`（原生 IPC 需要桌面宿主） |
| 启动 Tauri 桌面程序 | `./dev.ps1 tauri:dev` |
| 类型、单元测试、生产前端构建 | `./dev.ps1 typecheck`、`./dev.ps1 test`、`./dev.ps1 build` |
| Rust 模块测试 | `./dev.ps1 test:rust`，可追加模块名 |
| 生成 Windows NSIS 安装包 | `./dev.ps1 tauri:build --bundles nsis` |
| 运行仓库诊断脚本 | `./dev.ps1 script scripts/check-review-ui.mjs` |

`package.json` 中的构建和检查命令同样经过项目运行器。若当前会话找不到 Node，`dev.ps1` 可从持久化 PATH 选取 Node。正式发布还要准备便携附件并验证版本、来源和校验和。[发布流程](releases.zh-CN.md)

## 工具选择与故障定位

- Node 按持久化机器、用户 PATH 选择；自定义安装可用 `EDGETERM_NODE` 指向含 npm 的 Node 绝对路径。CI 可继承已配置的 Node。
- Rust 通过 `CARGO_HOME` 或用户 `.cargo` 下的 rustup 解析。原生任务通过 vswhere 定位 MSVC，随后用 VsDevCmd 初始化工具和 SDK。若 linker、SDK 或 Rust 目标不匹配，核对 doctor 的实际路径。
- 首次构建 NSIS/MSI 可能要下载打包工具。网络受限时检查 Tauri bundler 的错误、对应 CLI 版本及缓存文件完整性，缓存工具的版本与校验值以该 CLI 为准。

## 为什么要串行运行

Windows 同一登录会话跨 worktree 共用一个受管任务名额，另一个任务在占用期间会报错。先停止长期运行的 dev 服务再验证。Tauri 前端钩子继承父任务预算。

默认最多使用 4 个逻辑 CPU（最多取机器的一半，至少 1 个），优先级 BelowNormal。Cargo jobs 和 Rust 测试线程为 2，Vitest 最多 2 个 worker，浏览器测试文件串行。Node 子进程的 V8 old-space 默认 3072 MiB。若主机拒绝设置亲和性或优先级，运行器会告警并继续，doctor 显示 `unbounded` 或 `unchanged`。这些限制不构成进程总内存或磁盘配额。

Linux/macOS 走 npm 的 Node 入口和并行预算，使用各自已配置的原生工具。性能对照让基线、候选使用相同预算并记录环境。[Windows 工具选择](../scripts/windows-tools.ps1) · [Windows 调度](../scripts/windows-task.ps1) · [任务定义](../scripts/run-task.mjs)
