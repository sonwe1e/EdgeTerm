# 界面与桌面端调试

局部排版可用 `./dev.ps1 dev` 调试。涉及系统文件、原生终端、SSH 或 WebView2 时用 `./dev.ps1 tauri:dev`。从应用菜单打开日志目录或导出诊断，用 request id 关联前后端的同一次操作。

- 控件在大字号下消失时，缩到最窄侧栏，核对虚拟行实际高度和滚动位置。长文件名与元数据应同时可辨。[文件列表布局回归](../src/test/filerListLayout.browser.test.ts)
- 菜单能聚焦却点不到时，把窗口缩到 900×560，展开靠右的子菜单，滚到底后用指针点击末项，再用 Escape 检查焦点返回位置。[菜单布局回归](../src/test/contextMenu.browser.test.ts)

可对单文件运行 `./dev.ps1 format src/components/FileEditorDialog.tsx`。[Biome 配置](../biome.json) · [生成绑定](ipc-contracts.zh-CN.md) · [原生验收环境](test-plan.zh-CN.md)
