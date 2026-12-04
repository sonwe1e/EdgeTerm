# 代码风格与调试入口

TypeScript/TSX 使用两空格、双引号、分号，Biome 参考行宽 100 列。函数和变量采用 camelCase，组件和类型采用 PascalCase。Rust 使用 snake_case、四空格和 rustfmt。编辑器遵守仓库的 [EditorConfig](../.editorconfig) 和 [Biome 配置](../biome.json)。

- 日常改动只格式化触及的文件，例如 `./dev.ps1 format src/components/FileEditorDialog.tsx`。用 `./dev.ps1 format:check` 检查受管文件，`./dev.ps1 lint` 与 `./dev.ps1 typecheck` 分别执行静态检查和类型检查。
- Rust 格式检查使用 `./dev.ps1 cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`。生成的 `src/bindings.ts` 保留生成器格式，修改方式见 [IPC 契约](ipc-contracts.zh-CN.md)。
- 保留 CSS 层叠和导入顺序，复用 Codicon 与主题变量。注释说明协议、生命周期或并发约束；格式整理与改变行为的重构分别评审。

## 界面样式约定

- 状态色与前景色沿用主题成对定义的变量。新增按钮、链接或自绘控件时，检查键盘 Tab 移入后的可见焦点环，并在明暗主题下验证。[基础样式](../src/styles/foundation.styles.css) · [焦点回归](../src/test/focusSweep.browser.test.ts)
- 面板字号基于 `--panel-font-size`。文件列表还需核对虚拟行距、最低侧栏宽度，以及大字号下长文件名是否挤出元数据。[Filer 样式](../src/styles/filer.styles.css) · [实际布局回归](../src/test/filerListLayout.browser.test.ts)
- 多级菜单在 900×560 窗口遇到右边界时可向左展开，高菜单可滚到最后一项。新增子菜单时同时验证指针命中、方向键进退和 Escape 返回焦点。[菜单布局](../src/styles/panels.styles.css) · [上下文菜单回归](../src/test/contextMenu.browser.test.ts)

## 从现象找到调用链

| 排查对象 | 入口 |
| --- | --- |
| 应用操作、状态和偏好 | [App](../src/App.tsx)、[actions](../src/actions.ts)、[store](../src/store.ts) |
| 终端输入、输出和渲染 | [终端控制器](../src/terminal.ts) → 同名前缀的子模块 → [后端会话](../src-tauri/src/session) |
| 命令参数与错误 | [前端 API](../src/api.ts) → [生成绑定](../src/bindings.ts) → [后端命令](../src-tauri/src/commands) |
| 文件传输 | [前端任务](../src/fileTransfers.ts) → [传输中心](../src/components/TransferCenter.tsx) → [传输引擎](../src-tauri/src/file_transfer) |
| 内置编辑器保存 | [编辑器](../src/editor/CodeEditor.tsx) → [文本 API](../src/editor/textFile.ts) → [读写实现](../src-tauri/src/project.rs) |
| 布局和日志 | [样式入口](../src/styles.css)、[前端诊断](../src/diagnostics.ts)、[后端诊断](../src-tauri/src/diagnostics.rs) |

浏览器布局可用 `./dev.ps1 dev` 调试。需要原生终端、系统文件或 SSH 时用 `./dev.ps1 tauri:dev`。应用菜单可打开日志目录、导出诊断，在日志中用 request id 关联同一操作。受管命令的资源边界见[构建环境](build-environment.zh-CN.md)，按改动选择回归的方式见[验收方案](test-plan.zh-CN.md)。
