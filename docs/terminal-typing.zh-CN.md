# 终端输入与后台输出基准

## 复测方法

在 Windows 项目根目录运行以下命令。每次换一个结果名，已有结果不会被覆盖。

```powershell
./dev.ps1 script scripts/check-multiterminal-output.mjs typing-local --typing
./dev.ps1 script scripts/check-multiterminal-output.mjs scrolling-local
```

第一条用普通命令行回显测量输入，结果保存在 `.tmp/records/terminal-typing/typing-local/results.json`。第二条单独检查滚动、全屏重绘及空闲期间的历史着色，结果保存在 `.tmp/records/multiterminal-output/scrolling-local/results.json`。

也可以传入本地采集的可信终端输出。以下命令会在普通回显基础上增加两组回放。

```powershell
./dev.ps1 script scripts/check-multiterminal-output.mjs typing-agent --typing .tmp/round5/opencode.json .tmp/round5/pi.json
```

采集时用 120 列、34 行的空白工作目录启动 CLI。首屏稳定后，逐字符输入 `scripts/terminal-typing.mjs` 中的 `keys`，每次等回显完成，不按回车。保存为 UTF-8 JSON 字符串数组，第一个元素为启动到首屏的全部输出，随后 76 个元素各为一个字符对应的完整响应，保留 ANSI 转义序列。文件名 `opencode.json` 和 `pi.json` 会启用对应的 Agent 会话标记。原始输出可能带有本地路径、对话或配置，仅放在被忽略的临时目录。结果 JSON 不含终端文本。

## 如何解读

脚本在无头 Edge 中加载项目的 TerminalController 和 xterm，模拟 Tauri IPC。每个场景重复三次。通过 xterm 的 `input` 发送字符，检查它到达控制器回调后立即回放响应。每轮还检查前台最终草稿、所有后台末批文本、后台着色次数。草稿比较会忽略空白和编辑框竖线，以容纳 OpenCode 的折行。

前台固定为一个终端。分别测试无后台和五个隐藏终端。后者每次在按键任务之前向每个后台写入 512 行日志，每轮共 194,560 行、13,009,920 字节。等每批后台数据消费完成、前台响应已确认并渲染后才开始下一批。这个负载用于比较突发输出下的响应，不能据此推算持续传输吞吐量。

| 字段 | 计时范围 |
| --- | --- |
| `dispatchMs` | 从发起本批后台写入到模拟输入任务获得执行，包含零延迟定时器调度 |
| `parseMs` | 从分发按键到前台首次触发 xterm 的 onWriteParsed |
| `ackMs` | 从分发按键到控制器确认消费该段原始输出，未计原生 IPC 往返 |
| `queuedToRenderMs` | 从发起本批写入到前台首次解析后的 onRender，独立于确认时机 |
| `maxFrameGap` | 本轮相邻动画帧回调的最大间隔 |

各阶段的 P95 单独计算，不能相加。onRender 只表明渲染器已处理该帧，无法测到显示器实际呈现时间。真实键盘、输入法、Agent 思考、网络和 WebView2 宿主调度均在计时范围之外。请在同一机器和相同浏览器版本下交替运行两个版本，并核对结果中的渲染器。
