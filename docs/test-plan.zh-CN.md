# 测试与验收方案

每项记录基线与候选提交、环境、命令、预期、实际和证据位置。结果填“通过”“失败”或“未运行”。确认缺陷时先在旧实现上观察同一断言失败。提交与变异抽查规则见[工程规范](engineering-standards.zh-CN.md)。

## 选择检查入口

从仓库根目录运行，Windows 上各项受管任务串行。日常快速检查用 `./dev.ps1 verify --changed`。完整前端门禁用 `./dev.ps1 verify`，依次执行格式、类型、lint、单元和浏览器测试。按改动另外运行构建、Rust 或契约检查。[构建环境](build-environment.zh-CN.md)

| 目标 | 命令 | 覆盖范围 |
| --- | --- | --- |
| 单个逻辑回归 | `./dev.ps1 test src/fileSort.test.ts` | 状态、组件接线、错误及兼容分支 |
| 浏览器 | `./dev.ps1 test:browser` | 生产组件、CSS、焦点、真实 xterm，原生 IPC 使用夹具 |
| 后端 | `./dev.ps1 test:rust` | Rust 模块、协议及临时文件系统夹具。ignored 用例需单独运行 |
| IPC 契约 | `./dev.ps1 check:bindings` | 从 Rust 导出绑定，校验注册及手写例外 |
| 格式与构建 | `./dev.ps1 cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`、`./dev.ps1 build`、`git diff --check` | Rust 格式、前端生产构建和差异空白 |
| 桌面与真实服务 | WebView2/ConPTY、专用 SSH、SFTP、FTP 或串口 | 窗口事件、原生输入、真实认证、传输结果与断线恢复 |

## 高风险行为回归

| 改动 | 至少核对 |
| --- | --- |
| 文件列表与设置 | 新装自然排序、旧偏好保序、未知时间、路径身份、多面板同步、导入与恢复。检查窄面板列头/内容对齐、万行虚拟列表首尾可达，以及 Filer 与 FTP 各自的键盘导航与过滤 |
| 文件拖放 | FTP 双栏同侧放下无动作，跨栏放到背景和目录的目标正确。Filer 移动文件到目录另测重名、取消。自动滚动、pointercancel、隐藏和卸载后释放捕获 |
| 终端布局与历史 | 横向、纵向、对角线拖动分别验证行列变化、隐藏后取消列调整。在正常屏、备用屏、全折行和显隐切换时继续处理新输出。冷历史清除后拒绝迟到页 |
| 输出、重连和协议传输 | 慢消费者及 EOF、越界/重复 ACK、取消和新连接代次。X/ZMODEM 原始字节、非零数组偏移、跨块多字节字符。host-key 提示或连接进行中不重复重连 |
| 后台传输与恢复 | 乱序应答与短读、零/非零偏移旧 partial、源/目标变化、暂停重试、断线或 rename 应答丢失。对照目标字节和原件，记录备份所有权、失败项及进度。tar、Durable 与普通模式分别验收 |
| 远程服务与认证 | 隔离账号上验证公钥安装去重、权限、独立的仅公钥验证、保存后重连、口令/MFA、跳板链和拒绝路径。转发与共享连接核对双向数据、owner 关闭、兄弟连接和监听释放 |
| 内置编辑器 | 本地 UTF-8/BOM/CRLF 往返、二进制/超限拒绝。SFTP 哈希冲突、同路径并发、断线、替换应答不确定。读写期间编辑或切换文件后，草稿和会话身份仍对应正确文件 |
| 前端可用性 | Windows 最小窗口 900×560、明暗主题、中英文、面板字号、键盘焦点与 Escape，以及减少动态效果偏好。涉及原生菜单、DPI、系统文件选择器时增加桌面复验 |

浏览器用例见 [src/test](../src/test)，后端传输用例见 [file_transfer](../src-tauri/src/file_transfer)，编辑器远端替换用例见 [sftp_replace_tests.rs](../src-tauri/src/project/sftp_replace_tests.rs)。

## 真实主机和基准

SSH 专用环境提供 `EDGETERM_REAL_SSH_ADDR`、`_USER`、`_KEY` 和 `_ROOT`（均使用同一前缀）。检查认证次数的用例还会读取服务端测试目录里的 `sshd.log`。FTP 使用 `EDGETERM_REAL_FTP_ADDR`、`_USER`、`_PASS` 和 jail 内的 `_ROOT`。GPU、MFA、跳板及系统凭据库按具体用例准备环境，记录所用服务端和平台。

配置好专用环境后按需运行目标用例。用 `./dev.ps1 test:rust -- --list` 查找测试名。单独验证本机 PTY 背压可执行以下命令。

```powershell
./dev.ps1 test:rust native_pty_output_survives_a_stalled_consumer -- --ignored --nocapture
```

性能基准与功能验收分别运行。SFTP 的 `benchmark_real_server_transfer_matrix` 要求独立的 `EDGETERM_BENCH_*` 配置，每次创建新的远端目录，需要在检查结果后清理。报告文件集、RTT、构建模式、并发、持久性、运行次数与结果。夹具中的请求数只能说明协议开销。[基准与桌面诊断脚本](../scripts/README.md)
