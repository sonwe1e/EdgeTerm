# 构建记录：1.8.1 开发构建（2026-12-01，易用性修复后）

易用性审计修复（7 个修复提交 + 文档提交）之后的 Windows x64 开发构建。**不是已发布的 1.8.1**：版本号未升，安装包与已发布 1.8.1 同版本，未替换任何已发布二进制、未签名、未上传。

> **已被替代：本记录中的两份安装包在同一台机器上无法启动**（主线程栈溢出 `0xC00000FD`，首绘路径需要约 1.3 MB 栈而 PE 保留为 1 MB）。请勿分发；修复与重建后的产物见 [startup-stack-overflow-20261202.md](startup-stack-overflow-20261202.md) 与本文末尾「2026-12-02 修复后重建」。已发布 1.8.1（`d94a0231…`）不受影响。

| 项 | 值 |
| --- | --- |
| 提交 | `4e952b2`（`git status` 干净） |
| 版本 | 1.8.1（未升版；开发构建，按 base version + Git SHA 识别） |
| 构建命令 | `npm run tauri:build` |
| 构建时间 | 2026-12-01 22:52:19 → 22:58:19（Rust release 重新编译 4m58s） |
| 平台 | Windows x64（本机，Node v24.19.0） |

## 产物

| 产物 | 路径 | 大小 | SHA-256 |
| --- | --- | --- | --- |
| NSIS 安装包 | `src-tauri/target/release/bundle/nsis/EdgeTerm_1.8.1_x64-setup.exe` | 4,277,369 B（4.08 MiB） | `17A42B45CAA517B0A96A141A70BD017E4E8398400C4957283040FC8BF6C05452` |
| MSI 安装包 | `src-tauri/target/release/bundle/msi/EdgeTerm_1.8.1_x64_en-US.msi` | 5,550,080 B（5.29 MiB） | `F984BB9FC8CDB390183B219126016E27AE8AC2D6CD80F59CDDB813A9DF6821D7` |
| 主程序 | `src-tauri/target/release/edgeterm.exe` | 10,462,208 B | `8AC0D57DC858A9B494F557931CBE91DB13CBE3CD8069A5733CBE8B9F46C58A0D` |

主程序与安装包的 ProductVersion 均为 `1.8.1`。

## 构建前状态（同一提交）

- `npm run typecheck` 0；`npm run format:check` 0；`npm run lint` 0（仅 `src/bindings.ts` 2 条生成文件既有 warning）。
- `npm test`：241 文件 / 2145 用例通过；`npm run test:rust`：566 通过 / 0 失败 / 32 忽略。
- `npm run check:bindings` fresh；`npm run check:commits -- 21c159a..HEAD --typecheck`：7 commits，0 errors，0 warnings。
- Rust release 构建有 9 条既有 warning（`require_session`、`global_compressed_bytes`、`posix_candidates`、`settle` 等 `#[cfg(test)]`/未用辅助），不阻断构建。

## 未验证的边界

- 未做安装／升级／卸载自动化，也未在干净机器上安装验证；未做首次启动冒烟。
- 未代码签名：Windows SmartScreen 会提示未知发布者；未接自动更新 feed（本分发仍为手动下载）。
- 只在 Windows x64 构建；未做 macOS/Linux 产物。
- 未做真实 sshd／加密私钥端到端验收，未运行浏览器测试套件（`npm run test:browser`）。
- 若要把这批修复作为正式版本发布，需按 `docs/releases.zh-CN.md` 升 patch 版本（`npm run version:set`）、重新构建并记录新的校验和；本安装包不应被当作已发布 1.8.1 的替换。

## 2026-12-02 修复后重建（替代上面的产物）

`src-tauri/build.rs` 为 `edgeterm` 增加 `/STACK:8388608,65536`，修复启动首绘路径的主线程栈溢出（诊断见 [startup-stack-overflow-20261202.md](startup-stack-overflow-20261202.md)）。重建命令 `npm run tauri:build` 退出 0，产物同路径覆盖：

| 产物 | 大小 | SHA-256 |
| --- | --- | --- |
| `EdgeTerm_1.8.1_x64-setup.exe` | 4,277,423 B（4.08 MiB） | `A9BB235F698343FCF974DF62242CD6C78F835D7FD4772D7E17A7D3ECB2D3E68D` |
| `EdgeTerm_1.8.1_x64_en-US.msi` | 5,550,080 B（5.29 MiB） | `FED50E7790A6DEC83DF0E44D08F86FA7C1C2D010E13B8684E5D7C408998F2839` |

重建后的 `edgeterm.exe`（PE `SizeOfStackReserve=8 MB`、`SizeOfStackCommit=64 KB`）直接运行与静默安装后运行均正常启动（窗口标题 `shell (1) - EdgeTerm`）。上表（2026-12-01）两份产物作废。
