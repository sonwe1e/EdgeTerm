# EdgeTerm 1.9.0

从 [1.8.1](https://github.com/sonwe1e/EdgeTerm/releases/tag/v1.8.1) 升级后，可以按连接保存 SSH 目录书签和隧道，在连接时填写用户名，并在文件面板查看属性、调整 SFTP 权限。

## 连接与工作区

- SSH、SFTP、FTP 和 Telnet 支持无需认证的 HTTP CONNECT 和 SOCKS5 出站代理。多跳连接请在第一跳配置代理。代理失败会停止连接，FTP 和 Telnet 的内容仍为明文。
- SSH 和 SFTP 可以使用 `HostKeyAlias` 核对主机密钥。选择连接时填写用户名后，恢复会话时不会沿用旧账号的密码和工作目录。
- 恢复临时会话时保留代理、跳板顺序和主机密钥别名。无法读取或备份旧布局时，应用会提示并保留原始数据。
- 支持管理远端服务、保存 SSH 隧道。修复动态转发的 SOCKS5 认证方式协商和不支持命令的错误应答。
- 可在本机设置默认 Shell。便携版启动本地终端时会移除应用自己注入的 WebView2 数据目录变量。

## 文件与终端

- 目录超过 2,000 项时，可以选择继续加载或取消。完整读取仍有缺项时可重试，部分结果不会参与文件选择和覆盖判断。
- 文件侧栏支持拖入文件夹，移动目录或混合选择时先确认。右键打开“属性”可为单个 SFTP 普通文件或目录设置三位或四位八进制权限。本地、FTP、符号链接和权限未知的条目保持只读。
- 传输失败详情的点击区域会占满整行高度，避免某些系统字体下难以点中。
- 优化大列表反复多选、会话树键入定位和终端搜索。修复命令模板参数名与内置属性重名时的输入框崩溃。

## Windows x64 下载

- 安装版使用 `EdgeTerm_1.9.0_x64-setup.exe`。
- 便携版使用 `EdgeTerm_1.9.0_x64-portable.zip`。升级前退出程序，保留现有的 `data` 目录。
- 诊断工具单独提供。可用 PowerShell 的 `Get-FileHash <文件名> -Algorithm SHA256` 与 `SHA256SUMS.txt` 比对。

主程序和安装包均未签名。本次在独立目录验证，未覆盖升级现有安装。

## 验证范围

[标签源码 98fe4b1](https://github.com/sonwe1e/EdgeTerm/commit/98fe4b1f65b6c7f74b45dc14ca421e3241fc03ca) · [GitHub Actions](https://github.com/sonwe1e/EdgeTerm/actions/runs/48950306996)

- Windows 上通过 2,211 项单元测试、374 项 Chromium 浏览器测试。浏览器使用模拟原生接口，覆盖代理表单、权限编辑和读取失败后的交互。更新浏览器测试依赖 `ws` 到 8.23.2 后，按锁文件重装并执行 npm 审计，结果为零项。
- Windows 上通过 587 项常规 Rust 测试，32 项默认跳过的测试和基准也已分组运行通过。回环 OpenSSH 和 FTP 服务使用临时目录与测试凭据，覆盖跳板连接、目录恢复、传输续传、断线清理及隧道。隔离的 SFTP 小文件上传检查了 512 个文件的 SHA-256。
- 在隔离的 Windows 桌面启动便携版，实测深目录导航、本地属性、文件拖动、2,001 项目录取消与重新加载、两个 ConPTY 会话的广播开关、Sender 多目标发送和 8 个 1 MiB 文件的二进制读写。解包核对安装版和便携版主程序，差异仅为打包类型标记。
- 出站代理和 SFTP 权限变更使用受控服务验证。未连接外部生产主机，也未使用实体串口设备。

## 发行附件

| 文件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `EdgeTerm_1.9.0_windows-diagnostics.zip` | 5470 | `5b9294106033d8a99d5d04ac049d8dc8758401da9de237ed1902312e87cb0eb5` |
| `EdgeTerm_1.9.0_x64-portable.zip` | 5360523 | `255d8f66bb837d255e3cf05255451ac264faaee6d3fc26e54e378cec6fc83110` |
| `EdgeTerm_1.9.0_x64-setup.exe` | 4310678 | `b52194ac46cff27c5f16a4a309a91ddb101db1319c7183f1cffeec8f8bf7898b` |
| `SHA256SUMS.txt` | 298 | `ee96368bebc465aab8bf5180729c2f40a2ee1d091ccf9749139d98898da4b990` |
