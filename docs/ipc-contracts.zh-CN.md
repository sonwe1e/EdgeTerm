# IPC 契约生成与边界

Rust 注册命令时同步更新 specta 导出表。运行 `./dev.ps1 bindings` 更新 `src/bindings.ts`，评审 wire 形状，再运行 `./dev.ps1 check:bindings`。检查器以临时文件重新导出、统一行尾后比较，并核对注册表中每个命令是否已导出或列为手写例外。导出由启用 `bindings` feature 的 Rust 测试完成，默认发布构建使用正常 feature 集。[Tauri 注册表](../src-tauri/src/lib.rs) · [导出表](../src-tauri/src/bindings.rs) · [检查器](../scripts/bindings.mjs)

## 何时保留前端适配层

- 终端输出使用原始 Channel，终端和 ZMODEM 写入使用带 headers 的字节 Request，ZMODEM 读取与图片预览返回原始 Response。保留 ArrayBuffer、流控及字节偏移语义。测试应分别覆盖前端调用和 Rust 实际解码。
- `open_local_path` 保留 wire 参数名 `with`，当前生成器会将其直接用作 TypeScript 参数。例外清单由检查器维护。
- 配置中不透明的 JSON 映射为 `unknown`。区分 serde 的默认字段、条件省略、null 和 tagged enum。需要的前端身份字段及实际输出必带的默认值可在适配层收窄。
- Rust 的 u64/i64/usize 在现有 JSON 中作为 number 传输。超过 JavaScript 安全整数范围的数据需显式设计表示方式。业务 Result 错误通过 rejected Promise 传递。
- 结构化事件使用生成定义并与生产者事件名对应。无载荷或简单字符串事件按既有监听契约处理。

修改生成器、依赖或参数后复核两端、同步生成文件，并运行涉及的实际调用测试。普通 TypeScript 类型检查只消费已提交的绑定。
