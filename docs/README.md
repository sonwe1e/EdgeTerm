# EdgeTerm 文档

安装、首次连接、文件传输和 Git 操作见[中文使用说明](../README.zh-CN.md)或 [English README](../README.md)。

## 开发与验收

| 要做的事 | 从哪里开始 |
| --- | --- |
| 配置环境，启动或构建桌面端 | [Windows 构建环境与资源限制](build-environment.zh-CN.md) |
| 排查桌面界面或命令调用 | [界面与桌面端调试](code-style.zh-CN.md) · [前后端 IPC 契约](ipc-contracts.zh-CN.md) |
| 复现缺陷、选择测试、准备提交 | [实机验收](test-plan.zh-CN.md) · [诊断脚本与运行条件](../scripts/README.md) · [提交检查](../scripts/check-commits.mjs) |
| 接手维护 | [当前状态与待验证项](team/STATE.md) |

## 专题排查

| 遇到的问题 | 相关文档 |
| --- | --- |
| Windows 窗口卡住、拖动侧栏无响应 | [现场采集与复现](sidebar-freeze-diagnostics.zh-CN.md) |
| Windows 内存、CPU、启动与回显 | [原生多终端资源基准](native-resources.zh-CN.md) |
| 多标签终端输出或滚动变慢 | [终端性能](terminal-performance.zh-CN.md) · [长历史和批量传输的测量与后续工作](roadmap-scrollback-and-bulk-transfer.zh-CN.md) |
| 比较文件传输速度和共享连接的响应时间 | [SFTP 与 rclone 对照记录](sftp-performance.zh-CN.md) |
| 复现并发覆盖和中断恢复 | [文件发布与中断恢复实验](transfer-publication.zh-CN.md) |
| Pi、OpenCode 等终端程序的按键、滚轮或选区异常 | [终端输入](terminal-input-fixes.zh-CN.md) · [Coding Agent 交互](coding-agents.zh-CN.md) |
| 评估 React Compiler | [实验开关与对照方法](compiler-experiment.zh-CN.md) |

## 发布与历史

从[发布台账](releases.zh-CN.md)查找各版本说明、构建提交和下载校验依据。同步上游前查[上游移植记录](upstream-ports.zh-CN.md)，维护分支、标签或归档前查[分支与历史维护](history-and-branches.zh-CN.md)。

已结束的逐轮审计和构建记录可用 `git log --all -- docs/team/` 查找，或用 `git show <提交>:<仓库相对路径>` 阅读对应版本。用户站点的入口是[首页](index.html)和[双语教程](tutorial.html)。
