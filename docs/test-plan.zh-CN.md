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

## 性能对照

SFTP 的 `benchmark_real_server_transfer_matrix` 使用独立的 `EDGETERM_BENCH_*` 配置，每次创建新的远端目录，检查结果后清理。基线与候选保持相同文件集、RTT、构建模式、并发和持久性设置，保留各次运行样本。夹具的请求计数用于核对协议开销。[SFTP 基准入口](../src-tauri/src/file_transfer/sftp_tests.rs)
