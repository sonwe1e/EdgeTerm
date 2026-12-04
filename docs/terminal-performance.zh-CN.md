# 终端多标签性能测量

测标签切换时固定窗口、渲染器、CPU 预算和标签内容；将按键派发、标签选中、后续动画帧与实际输入到画面耗时分开。测滚轮时同时记录可见内容变化和长任务。涉及 ConPTY、WebView2 或终端程序本身时使用独立桌面实例。[原生 OpenCode 性能脚本](../scripts/check-native-opencode-perf.mjs) · [脚本运行条件](../scripts/README.md)

## OpenCode 长会话的历史对照

2026-10-28 在 Windows 11 26300、WebView2 156、OpenCode 2.2.0、本地 ConPTY 和默认 GPU 设置下对照。机器为 i7-13700KF / RTX 4090，测试进程限 4 个逻辑 CPU。窗口 1441×901 CSS px，8 个标签中 7 个运行 480 条消息的合成长会话。每轮切换 24 次，样本从派发快捷键持续至选中目标并等待两帧。

| 构建及运行次序 | 中位数 | P95 | 最大值 |
| --- | ---: | ---: | ---: |
| 基线第 1 次 | 160.1 ms | 459.3 ms | 568.0 ms |
| 基线第 2 次 | 58.2 ms | 66.4 ms | 66.6 ms |
| 候选第 1 次 | 41.7 ms | 73.6 ms | 78.1 ms |
| 候选第 2 次 | 41.8 ms | 79.4 ms | 83.2 ms |

两轮基线波动很大，24 个样本也使 P95 易受单次开销影响。以上结果只供重测此负载时参考。多终端内存、冷历史和文件传输需使用各自的测量方法。[历史与批量传输](roadmap-scrollback-and-bulk-transfer.zh-CN.md)

两组测量使用当时的工作区构建。基线程序的 SHA-256 为 `F598848C19213F096F693E5F69C65FC5CF6BACD22B6FEC1B31FCC78565D56EE7`，候选为 `B83CB6A89D65088DF3E49D9E2BB06B429A6272322C378852DAE8B408881E3162`。原始样本和 CPU profile 当时保存在本机 `.tmp/opencode-perf-20261028/` 下的 `baseline-metrics`、`baseline-repeat-metrics`、`final-metrics`、`final-repeat-metrics`。

## 长折行的语义着色成本

定位着色扫描时可用 `EDGETERM_AGENT_BASE` 选择 Git 基线，运行 `./dev.ps1 script scripts/measure-agent-scroll.mjs .tmp/records/semantic-cost-new.json`。脚本对同一批 xterm 输出计数行读取次数和视口刷新耗时。它覆盖特定着色路径，不含 PTY、绘制器与 SSH 耗时。[脚本](../scripts/measure-agent-scroll.mjs)
