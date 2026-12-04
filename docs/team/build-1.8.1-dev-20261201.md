# Windows x64 开发包 1.8.1 + 312cde7

2026-12-02 在 `312cde7` 完成门禁后，用 `npm run tauri:build` 重建。公开的 1.8.1 安装包及校验和见[发布记录](../releases.zh-CN.md)。下面的 SHA-256 仅用于识别这次本地开发构建。

| 产物 | 字节 | SHA-256 |
| --- | ---: | --- |
| `EdgeTerm_1.8.1_x64-setup.exe` | 4,278,348 | `26D1B98A352707939BBDD4125BF892BC2525AD777C1ADCA6F739E8F6145C983D` |
| `EdgeTerm_1.8.1_x64_en-US.msi` | 5,554,176 | `913E4C21FF3C018679D0016F1B7418D7B16F573E4E5190B32982E51EAC729557` |
| 安装目录中的 `edgeterm.exe` | 10,462,208 | `DB84F5D874DBBE6D4CC479BE4930E9E78723F7812C960362D9707FDC0CE841D5` |

`npm run verify` 通过，覆盖格式、类型、lint、2145 个单测及 358 个浏览器用例。`npm run test:rust` 通过 566 项、忽略 32 项。`check:commits -- c1310bd..312cde7 --typecheck` 检查的 5 个提交均通过。安装后的程序在本机启动成功。

早期 `4e952b2` 构建的 NSIS SHA-256 为 `17A42B45CAA517B0A96A141A70BD017E4E8398400C4957283040FC8BF6C05452`，已因[启动栈溢出](startup-stack-overflow-20261202.md)作废。该问题修复后的首次重建也已被上表产物替代。此轮未执行真实 SSH/FTP/串口端到端、干净系统升级与卸载或代码签名。
