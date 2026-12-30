---
module: mobile.contracts
verify:
  - pnpm gen:contracts:check
---

## 职责

KMP `:contracts`：服务端协议在 Kotlin 侧的数据结构、JSON 配置与客户端预算常量，供 `:client`、各平台界面和 iOS 共用。

## 入口

- 新增线上数据结构 → 按领域放进 `src/commonMain/kotlin/riffet/contracts/` 下对应文件，如 `src/commonMain/kotlin/riffet/contracts/Sync.kt`、`src/commonMain/kotlin/riffet/contracts/Settings.kt`；与 `packages/contracts` 同步。
- 新增序列化选项 → `src/commonMain/kotlin/riffet/contracts/Json.kt#RiffetJson`，不在调用处另建 `Json` 实例。
- 新增客户端容量上限 → `src/commonMain/kotlin/riffet/contracts/Budgets.kt`，与 `packages/contracts/src/budgets.ts` 一致。

## 不变量

- 字段只增不改：新字段必须有默认值，旧客户端遇到未知字段与枚举值要能解码。
- 结构与服务端 `packages/contracts` 一一对应，不放 UI 状态、平台类型与只在客户端使用的派生模型。
- `fixtures/swift` 下的样本由生成脚本产出，用于校验 Swift 侧解码，不手改。

## 外部行为

- `app.open` 进入 T1，旧 `app.launch` 不承接定向链接。与服务端经 JSON 交换；兼容性以 `pnpm gen:contracts:compat` 对旧版本样本的检查为准。

## 排障

- 客户端解码失败：先对照 `fixtures/swift` 的 `min`、`max`、`future` 三份样本，看是缺默认值还是未知枚举。
- 工作流的输入版本见 `inputDeliveries`，实际读取还要核对同一步骤尝试的 `reviewedVersionIds`。
- 服务端新增字段后客户端不显示：确认 Kotlin 结构已同步，再运行 `pnpm gen:contracts:check`。
