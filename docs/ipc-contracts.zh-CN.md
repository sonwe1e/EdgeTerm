# IPC 契约与诊断

命令注册或参数变更后，用 `./dev.ps1 bindings` 从 Rust 导出绑定，检查 `src/bindings.ts` 的差异。若导出缺少命令，对照 [Tauri 注册表](../src-tauri/src/lib.rs)、[specta 导出表](../src-tauri/src/bindings.rs)与[手写例外](../scripts/bindings.mjs)。

- 二进制流回归要经实际桥接路径核对字节偏移、已消费字节数和后续输出。原生 postMessage 回退可能送来数组，普通 Channel 夹具只传 ArrayBuffer 时会漏掉此路径。[二进制回归](../src/apiBinary.test.ts)
- 设计可能超过 JavaScript 安全整数范围的计数器时，在定下 wire 格式前验证两端可无损往返。收窄不透明 JSON 类型时，核对旧配置里缺失字段、显式 null 与默认值的实际序列化结果。
