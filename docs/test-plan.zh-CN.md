# 测试与验收环境

日常回归可运行 `./dev.ps1 verify --changed`，完整前端检查用 `./dev.ps1 verify`。浏览器夹具提供原生 IPC 的模拟结果。窗口事件、DPI、系统文件选择器及 ConPTY 输入需在桌面端复验。复现缺陷时记录旧提交上失败的断言、候选结果、运行环境和证据位置。[诊断脚本](../scripts/README.md)

## 专用主机

- SSH/SFTP 使用 `EDGETERM_REAL_SSH_ADDR`（host:port）、`_USER`、`_KEY`、`_ROOT`，变量名均以 `EDGETERM_REAL_SSH` 开头。根目录指向专用测试树。统计认证次数的用例还需要服务端测试目录的 `sshd.log`。
- FTP 使用 `EDGETERM_REAL_FTP_ADDR`、`_USER`、`_PASS` 和 jail 内的 `_ROOT`，同样补全前缀。断线或替换应答丢失时检查目标字节、原件与临时备份的归属。[真实服务用例](../src-tauri/src/file_transfer/real_tests.rs)
- MFA、跳板、GPU 及系统凭据库按用例准备，记录实际使用的平台和服务端。

用 `./dev.ps1 test:rust -- --list` 找出测试名。ignored 用例需显式运行，例如本机 PTY 背压检查。

```powershell
./dev.ps1 test:rust native_pty_output_survives_a_stalled_consumer -- --ignored --nocapture
```

## 固定目标与输入反馈

在 Windows 上分别运行以下命令。两个原生测试各自创建无窗口的 Tauri 运行时，不要合并到同一次测试进程。SSH 测试只接受回环地址，需要上文的专用 SSH 地址、账号与密钥，远端需支持交互式 POSIX Shell。

```powershell
./dev.ps1 test:rust fixed_input_three_conpty -- --ignored --nocapture
./dev.ps1 test:rust real_fixed_input_same_id_reconnect -- --ignored --nocapture
./dev.ps1 test:browser src/test/broadcast.browser.test.ts src/test/typingLatency.browser.test.ts
```

- ConPTY 用三个独立的 cmd.exe 进程核对变量值。原先选定的两个进程应收到输入，迟加入的进程应保持原值。模拟过期连接标识时，整批应在首次入队前被拒绝。
- SSH 使用两个共享连接的终端，把其中一个用原标签 ID 重新连接。用远端变量核对旧目标列表不能更新任何一个终端，重新选择后两个终端都能收到输入。
- 浏览器用真实 xterm 和模拟 IPC 检查会话菜单、排除项、终端协议回复、隐藏面板后的停止控件及输入计时。单独运行[带编号的截图测试](../scripts/README.md)可检查遗漏和延迟的回显。以上检查无法证明真实按键到物理屏幕的耗时，也无法保证远端命令执行成功。

桌面复验时让多个标签进入不同目录，核对目标列表、切换来源、停止后重新选择、粘贴确认和二进制传输接管。测试仅使用隔离会话。已进入队列的字符可能在停止后才送达。断线与文件中断测试见[文件发布与中断恢复实验](transfer-publication.zh-CN.md)。

## 性能对照

SFTP 的 `benchmark_real_server_transfer_matrix` 使用独立的 `EDGETERM_BENCH_*` 配置，每次创建新的远端目录，检查结果后清理。基线与候选保持相同文件集、RTT、构建模式、并发和持久性设置，保留各次运行样本。夹具的请求计数用于核对协议开销。[SFTP 基准入口](../src-tauri/src/file_transfer/sftp_tests.rs)
