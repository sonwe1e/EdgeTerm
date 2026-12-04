# React Compiler 对照实验

应用构建默认关闭 React Compiler。需要对照时设置 `EDGETERM_REACT_COMPILER=1`；固定的插件版本由锁文件决定。[Vite 配置](../vite.config.ts)

独立测量使用 `./dev.ps1 experiment:compiler <唯一名称>`（名称只用小写字母、数字和连字符）。脚本以同一份 FileBrowser、ModalDialog 夹具分别做 production build，交替测量挂载与滚动，并核对选择、滚动复位、虚拟行数、指针释放及对话框键盘行为。原始样本与编译事件写入新的 `.tmp/compiler-<名称>/`。[实验脚本](../scripts/compiler-experiment.mjs)

2026-10-16 的 Windows / Edge 155 对照每组 8 次。关闭与开启时，首次挂载至两帧的中位数分别为 29.3 / 30.5 ms，8 次滚动的中位数为 138.8 / 140.4 ms。这组夹具没有测出开启后的收益。改变默认值前，还需在完整桌面应用验证异步交互、真实渲染器和目标负载。
