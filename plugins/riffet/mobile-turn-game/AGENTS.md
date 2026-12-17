---
module: plugins.mobile-turn-game
verify:
  - pnpm check:plugins
  - npx vitest run plugins/riffet/mobile-turn-game
---

## 职责

服务端桥接插件 `riffet.mobile-turn-game`：把手机端回合制卡牌插件（包 id `riffet.mobile.turn-game`）的 `observe_board` / `wait_turn` / `play` / `profiles.*` / `status` 暴露成 `game_*` Agent 工具，并在服务端给棋盘截图叠加 0–999 坐标网格。包名白名单、安全门、视觉变化检测与手势执行都在手机端。

## 入口

- `index.ts#mobileTurnGame`：清单与 `agentTools` 声明（组 `riffet.mobile-turn-game/turn-game`，前缀 `game_`）。
- `tools.ts#toolGroup`：六个工具、参数校验、op/超时映射与图片结果装配（网格 + 裁剪块）。
- `grid-overlay.ts`：纯函数 `buildGridSvg` / `normToPixel`（可单测）与 sharp 合成 `overlayGridBuffer` / `overlayGridFile`；坐标映射对齐端侧 `n*(span-1)/999`。
- `crop-rois.ts`：纯函数 `parseCropRois` / `roiToPixelRect` / `resolveCropPlan` / `resolveAutoCrops`（可单测）与 sharp 裁剪 `cropRoiBuffer` / `cropRoisFromFile`；从已上传原图裁高清局部并可叠局部网格，内置几何表与 `apps/mobile/plugins/turn-game/src/commonMain/kotlin/riffet/mobile/plugin/turngame/GameProfile.kt` 默认值保持一致。
- `game-help.ts#buildGameHelp`：`game_help` 的纯文本开箱指南（坐标阅读 / 弧线拖牌 / select_and_play / wait_turn ROI 与 lumaCondition）。
- `bridge.ts`：经 `host.devices.invokePlugin` 调手机、失败转 `isError`、选棋盘帧并叠加网格。

## 不变量

- 只导入 `@riffet/plugin-api`、Node 内置、npm 依赖（含 sharp）与本包文件；不导入 `apps/` 或其他插件包。
- 网格坐标是归一化 0..999，必须与端侧 `PointNorm`/`Actuator` 的像素映射一致；改映射先改 `normToPixel` 并补测试。
- `drawGrid !== false` 且有截图才叠加；无图或解码失败时仍返回结构化 JSON，不编造图片。
- 裁剪直接读手机已上传的原图，不触发额外手机抓拍/通信；`cropRois` 最多 8 个，加上 `includeHandCrop` 的 hand/board 自动裁剪合计不超过 8。单块裁剪失败记入 `cropErrors`，不影响网格与其他裁剪块。
- `includeHandCrop` 的几何优先用设备结果回传的 `handRoi`/`boardRoi`（含机主校准），缺失时回退 `crop-rois.ts` 内置表；改端侧默认 ROI 必须同步内置表与 `game-help.ts` 文案。
- 不绕过机主包白名单：手机端拒绝时原样返回 `DEVICE_NOT_ALLOWED` 等码；本包不自行批准游戏包。
- sharp 动态导入，关闭插件/不画图/不裁剪时不加载原生依赖。

## 外部行为

- `game_observe_board` / `game_wait_turn` / `game_play` 默认返回叠加网格的 JPEG 图片块与结构化 JSON；`drawGrid:false` 只返回 JSON。三者均支持 `cropRois` / `includeHandCrop` / `cropGrid`，裁剪块作为额外 image 内容块附在网格之后，元数据写入 `crops`。
- `game_wait_turn` 透传 `lumaCondition`（`{roi,mode:"above"|"below",threshold:0..255}`）给端侧做确定性亮度判定，与 `rois` 变化检测共存。
- `game_help`（可选 `game`）纯本地返回三款游戏的坐标/拖牌/连选/ROI 指南，不调用设备。
- `wait_turn` 的 `timeoutSeconds` 同时映射为端侧 `timeoutMs`，服务端调用期限额外留 20s 抓帧上传余量（上限 120s）。
- 所有动作仅在前台包属于机主在手机端批准的允许列表时执行；`game_status` 可读允许列表但不能修改它。

## 排障

- `PROFILE_NOT_FOUND`：用 `game_profiles` 看可用 id，或传 `profileId`。
- `DEVICE_NOT_ALLOWED`：前台包未在手机端机主批准列表，需在 Riffet App 内批准。
- 网格与点击偏移：确认 `normToPixel` 与 `AndroidHostSubstrate` 的 999/(span-1) 映射一致。
