# EdgeTerm 1.8.0

本版面向 Windows x64。相对上一个公开版本 1.7.7，主要变化集中在终端会话、命令发送、文件导航与 Git 工作区。

- **多会话操作**。在「会话 → 广播输入」打开同步输入，可以把按键同时发给多个已连接的终端。底部状态栏可查看广播范围，结束后可随时关闭。Sender 适合先写好命令，再一次发送给当前或多个会话。Windows 本地 cmd 的新命令默认使用 CRLF，已保存命令沿用各自的行尾。
- **深目录导航**。文件面板优先显示路径末尾，进入深层文件夹或把面板拖窄后，仍能看到当前目录。向左滚动可点击前面的上级目录，点铅笔可查看和编辑完整路径。
- **终端回看与分屏**。可以从「视图」跳到上一条命令、shell 报告失败的命令，或带错误和警告关键词的输出行。分屏时可临时放大当前窗格，再次切换即可恢复。
- **会话查找与连接**。会话列表支持按主机、用户、端口和分组筛选。命令面板可直接连接输入的主机，快速连接支持 SSH 链接和带方括号的 IPv6 地址。
- **Git 工作区**。支持在本地和 SSH 工作区查看变更与差异、暂存文件和提交。菜单、命令面板、日志查看器和 Sender 已保存命令列表的键盘操作也有改进。

## 下载与升级

常规安装选择 `EdgeTerm_1.8.0_x64-setup.exe`。便携用户选择 `EdgeTerm_1.8.0_x64-portable.zip`，升级时保留原有的 `data` 目录。下载后可运行 `Get-FileHash <文件名> -Algorithm SHA256`，与同页的 `SHA256SUMS.txt` 比对。诊断工具另附在 `EdgeTerm_1.8.0_windows-diagnostics.zip` 中。

本版采用手动下载，程序和安装包均未做 Windows 代码签名。

## Windows x64 发行附件

Windows 二进制由 `3bd3ca4` 构建，后续三次提交仅涉及浏览器测试与发布说明，标签指向 `dcb1470`。Windows 上通过 2,028 项单元、358 项浏览器及 549 项常规 Rust 测试，另行通过 9 项 FTP、SFTP 和 SSH Git 回环测试。便携版在隔离桌面验证了双 cmd 广播、Sender、深路径导航和二进制文件读写。安装器完成解包核验，覆盖升级和实体串口未验收。[当次构建与验收记录](https://github.com/sonwe1e/EdgeTerm/blob/9818d81bcc0fba81c2b6e613f9778fd69e67dbb0/docs/releases.zh-CN.md#180-构建与发布记录)

| 附件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `EdgeTerm_1.8.0_x64-setup.exe` | 4265964 | `f767540219b07d5346c09bcfc90bb7afc512cdd1b848420b5c8c7a1a4c66f016` |
| `EdgeTerm_1.8.0_x64-portable.zip` | 5308843 | `56b14eef7540c44fbbc6c9dff86780e8fa00c67b14fe58fdf0e542c846dfba56` |
| `EdgeTerm_1.8.0_windows-diagnostics.zip` | 5470 | `ebfd46be4e174b3135d7a06d986f23206d3a91dadc20085001333f7b00a0938c` |
| `SHA256SUMS.txt` | 298 | `bdbd9037442a1653aaf83feedef9688819a8aeaffd572224629913512d9c2765` |
