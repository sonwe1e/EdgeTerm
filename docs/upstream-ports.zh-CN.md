# 上游移植记录

共同基线是上游 `v1.0.0`（`3e6e35738439a078de11abfd315c7160ca6b8ad4`）。2026-11-24 的首次核对覆盖 `v1.0.0..v1.0.8` 共 26 个提交。首次核对包括 18 项功能和修复、8 个版本提交。2026-12-25 继续核对到上游 1.1.2（`c672763`）。表中的源码和测试可在相应本地提交中查阅。

## 1.0.1–1.0.4

首批适配进入本分支 v1.2.8（`e3e920a`）。该版发布记录含前端、浏览器、Rust 与提交检查，真实 WebView2、真实 FTP/SFTP 批量传输留待手动验收。[1.2.8 发布记录](https://github.com/sonwe1e/EdgeTerm/releases/tag/v1.2.8)

| 上游提交 | 本分支处置 | 本地提交与证据 |
| --- | --- | --- |
| [6fc2231](https://github.com/miskin-lee/EdgeTerm/commit/6fc2231) · 1.0.1 · 整组传输 | 适配至统一传输队列 | `600a60c`，`fileBatch.test.ts`、`ftpKeyboard.browser.test.ts` |
| [ec9faa7](https://github.com/miskin-lee/EdgeTerm/commit/ec9faa7) · 1.0.1 · 选区及搜索选项 | 适配本地搜索引擎与全字边界 | `0aeb229`，`terminalFind.test.ts`、`terminalSearch.test.ts` |
| [126ae8c](https://github.com/miskin-lee/EdgeTerm/commit/126ae8c) · 1.0.1 · 波特率建议 | 适配应用内下拉框 | `bc4f930`，`comboBox.test.ts` |
| [65ceb9c](https://github.com/miskin-lee/EdgeTerm/commit/65ceb9c) · 1.0.1 · 标签栏溢出 | 适配为逐标签步进 | `1f85d69`，`TabBar.tsx` |
| [a5bb692](https://github.com/miskin-lee/EdgeTerm/commit/a5bb692) · 1.0.2 · Enter 重连 | 复用已有重连动作 | `e6df914`、`f375549`，`reconnect.test.ts` |
| [376df7d](https://github.com/miskin-lee/EdgeTerm/commit/376df7d) · 1.0.3 · Filer 文件大小 | 沿用已有大小、日期列 | `3ed5b96`、`922b2ab`、`6633288` |
| [92c87f6](https://github.com/miskin-lee/EdgeTerm/commit/92c87f6) · 1.0.3 · 键入名称定位 | 适配文件列表与双栏列表 | `62334d6`，`fileTypeSelect.test.ts` |
| [b731d45](https://github.com/miskin-lee/EdgeTerm/commit/b731d45) · 1.0.3 · Sender 颜色 | 适配八色标签、主题及导出 | `07f6026`，`senderColors.test.ts`、`themes.test.ts` |
| [866c3fb](https://github.com/miskin-lee/EdgeTerm/commit/866c3fb) · 1.0.4 · 移除状态栏 | 未采用，状态栏承载传输、资源与转发入口 | `src/components/StatusBar.tsx` |
| [4ed8be2](https://github.com/miskin-lee/EdgeTerm/commit/4ed8be2) · 1.0.4 · Sender 续行 | 适配设备提示符判定 | `544572f`，`terminalActivity.test.ts` |

## 1.0.5–1.0.8

2026-11-16 的首批改动进入本分支 v1.7.6。11 月 24 日的复核补上普通标签复制和传输条清理。1.7.6 的浏览器验证覆盖查找框和标签活动，真实桌面及服务器交互未验收。[1.7.6 发布说明](release-1.7.6.zh-CN.md)

| 上游提交 | 本分支处置 | 本地提交与证据 |
| --- | --- | --- |
| [870173a](https://github.com/miskin-lee/EdgeTerm/commit/870173a) · 1.0.5 · 分组内新建会话 | 适配分组、类型及端口预填 | `9ec6096`，`sessionGroupSession.test.ts` |
| [1d68458](https://github.com/miskin-lee/EdgeTerm/commit/1d68458) · 1.0.5 · 删除标签通道复用 | 未采用，SSH 标签保留同连接开新通道的入口 | `duplicateSshChannel`、`src-tauri/src/session/ssh/transport.rs` |
| [cd492da](https://github.com/miskin-lee/EdgeTerm/commit/cd492da) · 1.0.5 · 多行命令保留空行 | 直接移植，保留 here-document 空回答 | `15f693d`（cherry-pick -x），`senderUnits.test.ts` |
| [f8a2780](https://github.com/miskin-lee/EdgeTerm/commit/f8a2780) · 1.0.6 · 查找框随活动窗格 | 适配窗格定位、换行与窄宽度 | `0a0be5b`，`Workspace.test.ts`、`findBox.browser.test.ts` |
| [dbd39c2](https://github.com/miskin-lee/EdgeTerm/commit/dbd39c2) · 1.0.6 · 保存和复制标签 | 先移植保存，后为无法共享通道的标签补齐新连接复制 | `659cf0f`、`74776e6`，`tabSaveSession.test.ts`、`tabDuplicateSession.test.ts` |
| [a7d0923](https://github.com/miskin-lee/EdgeTerm/commit/a7d0923) · 1.0.6 · 按会话隔离传输 | 保留已有队列，适配取消即时反馈和切换会话或断线时的页脚清理 | `99c9a97`、`d60cf31`，`filerTransferCancel.test.ts` |
| [e0f4ec8](https://github.com/miskin-lee/EdgeTerm/commit/e0f4ec8) · 1.0.7 · 文件排序 | 沿用已有持久化排序，适配元数据相等时按名称排序 | `6f723c8`、`81202a2`，`fileSort.test.ts` |
| [ef45a21](https://github.com/miskin-lee/EdgeTerm/commit/ef45a21) · 1.0.8 · tmux 控制模式 | 按项目决定未采用 `tmux -CC` 子系统 | 该方案需要独立的 tmux 窗口、窗格与本地标签映射 |

**版本提交**。1.0.1 至 1.0.8 依次为 `7568e4e`、`28efdda`、`ece336b`、`051f94e`、`ced1b63`、`83fd059`、`694d26c`、`0015880`。均仅标记来源范围，本分支独立定版。

## 1.0.9–1.1.2

2026-12-25 对照 [0015880 到 c672763](https://github.com/miskin-lee/EdgeTerm/compare/0015880...c672763) 共 16 个提交。以下记录适配情况，已发布的本地 v1.9.9 保持原样。

| 上游提交 | 本分支处置与证据 |
| --- | --- |
| [020a298](https://github.com/miskin-lee/EdgeTerm/commit/020a298) · 窗口与面板大小 | 沿用 `window_state.rs` 和 `panelSizing.ts`，包含工作区边界和缩小窗口后的尺寸限制。 |
| [dc0b228](https://github.com/miskin-lee/EdgeTerm/commit/dc0b228) · 共用组件与传输重构 | 本地已有独立的对话框、传输和连接状态管理，未整批替换。 |
| [7583cdf](https://github.com/miskin-lee/EdgeTerm/commit/7583cdf) · Windows 便携目录、PTY 尺寸和清屏 | 将便携数据目录限定到主窗口，尊重外部配置。面板宽高任一为零时跳过测量和延时缩放。局部滚动区内的 ED 2 就地清除整个视口，保留历史和行号。见 `tests.rs`、`terminalResize.test.ts`、`terminalClear.test.ts`。行号栏切换的列数由 `terminalFit.browser.test.ts` 覆盖。保留本地连接时输入排队及连接后尺寸同步，未移植三种协议的初始尺寸和线程注册改造。 |
| [748dac6](https://github.com/miskin-lee/EdgeTerm/commit/748dac6) · 多文件上传 | 继续使用本地统一传输队列与逐项进度，保留目录和批处理功能。 |
| [cb8323e](https://github.com/miskin-lee/EdgeTerm/commit/cb8323e) · 登录后焦点 | 已有 `Workspace` 在焦点落回正文时交还键盘，`ModalDialog` 负责恢复打开者。新增 `WorkspaceTabFocus.test.ts` 覆盖登录后恢复和输入框保留焦点。 |
| [606f541](https://github.com/miskin-lee/EdgeTerm/commit/606f541) · 清空端口 | 已有 `SessionDialog.tsx` 独立维护 `portText`。 |
| [1f63a39](https://github.com/miskin-lee/EdgeTerm/commit/1f63a39)、[518dc94](https://github.com/miskin-lee/EdgeTerm/commit/518dc94)、[ca57b37](https://github.com/miskin-lee/EdgeTerm/commit/ca57b37) | 文件属性与权限、登录时询问账号、同主机多密钥均已有独立实现，见下文第一、二批。 |
| [26ab269](https://github.com/miskin-lee/EdgeTerm/commit/26ab269) · Windows 后台节流 | 未全局关闭渲染器后台调度和计时器节流。须先对照后台输出、恢复延迟和空闲 CPU，避免常驻开销增加。 |
| `fd2a099`、`fbc8af7` 及 4 个版本提交 | macOS 构建调整已被上游撤销。`b5c230a`、`7395f0d`、`ceb89d4`、`c672763` 为上游版本号，未采用。 |

### 2026-12-25 复核范围

- 已发布的 [v1.9.9](https://github.com/sonwe1e/EdgeTerm/releases/tag/v1.9.9) 指向 `339f1d0`。重新下载后，四个文件均与[发布记录](release-1.9.9.zh-CN.md)和本地归档一致。解包核对安装包与便携程序的差异仅为 Tauri 包类型标记。实际运行的是便携包，在 Windows x64、WebView2 159 上验证了双 ConPTY、会话切换、设置搜索、深目录导航、广播开关、Sender 和文件读写。未在用户系统安装或覆盖升级。
- 将回归用例跑在修复前的本分支代码上。xterm 局部滚动区清屏后出现 `ready9`，期望为 `ready`。模拟面板高度为零时产生了 105 列 1 行的错误尺寸。两处逻辑从 v1.9.9 到 `cab09f9` 未变化。修复后这两项通过。焦点恢复用例使用模拟的控制器，行号栏切换在 Chromium 中测量实际列数。
- `cab09f9` 加本地改动的独立标识 Windows 构建通过了上述便携流程、用户指定 WebView2 目录、子进程环境及固定广播检查。8 个真实本地终端和合成输出切换 3 轮共 24 次，末行标记可搜索，三次隐藏 DOM 变化计数均为 0。自动拖动侧栏 6 轮通过。另在本机 WSL 临时 OpenSSH 上通过同 ID 重连隔离检查。未覆盖公网服务器、真机 macOS 或 Linux 桌面。
- `./dev.ps1 verify` 通过 2,276 项单元测试与 391 项 Chromium 测试。Rust 默认 610 项通过、39 项跳过，另从跳过项中运行三路 ConPTY、SSH 重连、输出积压恢复，3 项通过。开发依赖更新后 `npm audit` 和 `npm audit --omit=dev` 均为零告警。以上候选结果不适用于旧附件。

## SSH 配置导入与后续同步

上游 PR #2 的 SSH 配置解析、批量选择和跳过重复项在本分支已有实现。多跳 ProxyJump 于 `dcefe9f` 在本地实现，每个会话按顺序保存 `jumpProfileIds`，旧单值字段在保存时迁移。导入与会话编辑分别见 `src-tauri/src/ssh_config.rs` 和 `src/test/sessionSetup.browser.test.ts`。本分支独立实现了 HostKeyAlias 的导入、编辑、查找与记录，未合入整个 PR。[上游 PR #2](https://github.com/miskin-lee/EdgeTerm/pull/2)

下次从 `c672763` 核对新增提交的语义和依赖，逐项登记处置及本地证据。直接移植用 `cherry-pick -x`，适配提交写明 `Upstream: <URL / 完整 SHA>`。单独评估上游删除的功能、签名密钥和下载入口。

## 第一、二批本地适配

以下功能按上游问题和提案在本地实现。当时的同步起点为 `0015880`。

| 批次 | 来源 | 本地行为 |
| --- | --- | --- |
| 一 | [同一主机多把密钥 #129](https://github.com/miskin-lee/EdgeTerm/issues/129) | 查完 `known_hosts` 的全部候选，任一密钥精确匹配即可连接。同算法有记录却全部不符时仍拦截，未见过的算法沿用原有首次信任策略。 |
| 一 | [便携版 WebView2 环境变量](https://github.com/miskin-lee/EdgeTerm/issues/134#issuecomment-7469380247) | Windows 本地终端仅移除 EdgeTerm 便携版注入的 `WEBVIEW2_USER_DATA_FOLDER`，保留外部提供的值。 |
| 一 | [默认本地 Shell #134](https://github.com/miskin-lee/EdgeTerm/issues/134) | 按会话命令、本机设置、系统默认的顺序选用。设置仅存本机，导入设置不会覆盖启动命令。 |
| 二 | [连接时填写用户名 #90](https://github.com/miskin-lee/EdgeTerm/issues/90) | SSH 与 SFTP 高级设置可开启。保存时清除固定账号和已存密码，新登录时询问。复制已认证通道沿用当前账号。交互账号不共享目录书签。 |
| 二 | [出站代理 #136](https://github.com/miskin-lee/EdgeTerm/issues/136) | SSH、SFTP、FTP 和 Telnet 支持免认证的 `http://host:port`（CONNECT）与 `socks5://host:port`。目标域名交给代理，失败不直连。多跳只在首跳配置，FTP 的控制和被动数据连接都走代理。代理不会为 FTP 或 Telnet 加密。 |
| 二 | [文件属性与权限 #109](https://github.com/miskin-lee/EdgeTerm/issues/109) | 文件侧栏与双栏文件管理器均可右键查看属性。SFTP 普通文件和目录可提交三或四位八进制权限，成功后刷新列表。仅修改所选条目，不递归。本地、FTP、符号链接以及缺少权限信息的条目只读。 |
| 二 | [HostKeyAlias PR #2](https://github.com/miskin-lee/EdgeTerm/pull/2) | 别名只用于主机密钥校验和保存，连接仍使用实际地址。非标准端口也使用别名原文。密钥变更时同时展示地址和别名。 |

启用交互账号、变更主机密钥别名或更换明文协议的代理时，旧密码不沿用。只修改 SSH 代理可保留主机校验下的原有密码。私钥口令留在本机。

### 验证范围

- `./dev.ps1 test:rust` 在 Windows ConPTY 中启动 cmd.exe 和 PowerShell，分别验证应用注入值被移除、外部值被保留。环境值由测试注入，未启动打包的便携版。
- SSH、FTP 与代理测试使用本机回环服务和临时密钥文件。SFTP 测试检查发出的 SETSTAT 请求，不修改外部服务器文件。
- `./dev.ps1 test:browser` 在 Chromium 中通过模拟 IPC 验证 SSH 高级设置与右键属性提交流程。`./dev.ps1 test` 覆盖表单验证、偏好设置以及权限对话框的成功与失败分支。
