# 外部依赖规范

返回 [中文 README](../../README.zh-CN.md)。

本规范适用于服务端、Web、插件和原生客户端。增加一个包时，先确认哪个产物需要它。根清单同时服务于多个产物，服务端的直接安装清单以构建生成的 `dist/runtime-package.json` 为准。

## 1. 准入

- 优先用目标运行时的内置能力，再查已有依赖的官方文档与类型定义。同一端的同一能力保留一种实现。替换解码器、解析器时，用现有输入验证格式覆盖、输出和资源上限。
- 评估新增的下载体积、传递依赖、安装脚本和各支持平台的预编译包。体积大、依赖树重或需要用户本机编译的可选能力放进可选插件，避免每台服务器都为它安装。
- 默认在本地运行。字体、语法、渲染引擎等资源随产物交付。需要访问外部服务的功能在启用前说明目的和访问地点，由用户开启。
- 从项目官方发布渠道取得可复现的版本。核对源码、许可证、维护记录和安全问题的修复情况。原生二进制还需核对上游来源及目标架构。

## 2. 分层与归属

| 使用方 | 声明与边界 |
| --- | --- |
| 核心服务端 | 运行时直接导入的包进根 `dependencies`。构建从 esbuild 产物的外部导入推导安装清单。构建看不到的动态加载或资源路径登记在 [runtime-package.ts](../../scripts/runtime-package.ts) 的 `RESOLVED`，注明用途。 |
| Web | 页面运行时使用的包进 `dependencies`，由前端构建打包。服务端导入跨端代码时，核对该模块引入的浏览器依赖是否进入服务端清单。 |
| 插件 | 内置插件只在自己的实现中导入专用库。体积大的可选能力和内部专用能力放在外部插件，由插件提供依赖，核心只提供通用接口。 |
| 开发工具 | 构建器、资产生成器、录制工具、类型包和测试库仅在开发阶段使用时进 `devDependencies`。生成物带入的字体、图形和代码仍按 §4 致谢。 |
| 原生端 | 跨端能力在 KMP 模块封装。仅 Android 使用的库放在 Android 源集或应用模块。仅 Apple 平台使用的库由对应 SwiftPM 工程引入，平台类型留在适配层。 |

## 3. 版本与供应链

- npm 生产依赖使用精确稳定版本。修改清单后运行 `pnpm install`，一起提交 [pnpm-lock.yaml](../../pnpm-lock.yaml)，CI 按冻结的锁文件安装。现有的 URL 特例见 §6。
- 传递版本覆盖只写在 [pnpm-workspace.yaml](../../pnpm-workspace.yaml) 的 `overrides`，用注释写明原因。同一文件的 `allowBuilds` 逐包声明安装脚本是否可执行。
- Gradle 坐标和版本集中在 [libs.versions.toml](../../apps/mobile/gradle/libs.versions.toml)，模块使用目录里的别名。SwiftPM 在 XcodeGen 清单里使用 `exactVersion`，将 `Package.resolved` 纳入版本管理以固定传递依赖。

## 4. 许可证与致谢

| 类别 | 引入时的处理 |
| --- | --- |
| MIT、ISC、BSD-2-Clause、BSD-3-Clause、Apache-2.0、Zlib、0BSD | 免逐项审批。保留上游版权、许可文本和随附的 NOTICE。 |
| MPL、EPL、LGPL | 在根 [NOTICE](../../NOTICE) 登记组件、版本或来源、是否修改和源码获取方式。按许可证落实源码、修改说明或替换动态库等要求。 |
| GPL、AGPL、SSPL | 禁止引入。门禁检查本机已安装的生产依赖树，构建时也检查实际打包的 npm 依赖。 |
| 其他、混合或缺少许可证 | 引入前核对对应文件的再分发条件。字体、图标以及 WASM 或原生二进制内嵌的代码分别核对。 |

[third-party-notices.ts](../../scripts/third-party-notices.ts) 为发布的 npm 包生成 `dist/THIRD_PARTY_NOTICES.md`。Mac 原生库和随包静态资产另列在 [Acknowledgements.md](../../apps/macos/Riffet/Resources/Acknowledgements.md)。生成器只在开发机运行时，仍要检查生成物包含谁的资产。

## 5. 退场与验证

- 删除最后一个使用点时，同步清理根清单、锁文件、运行时显式加载项、构建配置和功能文档。确认所有分发资产的来源，再删除失去用途的致谢和许可文本。
- 运行 `pnpm check:deps` 检查生产引用、版本、覆盖配置与许可证，再运行 `pnpm build` 核对产物清单。更换解析器或原生库时，复跑受影响的格式和边界用例。改 Mac 依赖或致谢后运行 `node apps/macos/scripts/check-acknowledgements.mjs`。

## 6. 现状

| 当前情况 | 后续处理 |
| --- | --- |
| 服务端、Web 和内置插件共用根 `package.json`。飞书插件的 `@larksuiteoapi/node-sdk` 和浏览器插件的 `playwright-core` 仍随服务端安装。DiceBear 已由外部插件 `riffet.avatars-dicebear` 提供。 | 按实际独立安装和发布的边界拆分 workspace，把可选插件的依赖随插件交付。 |
| 插件 CLI 打包和开发态预览、图表资源的按需构建会加载 `esbuild`，所以服务端安装清单包含它。 | 将插件打包移入工具链，并在开发入口加载资源构建器，再移出运行时清单。 |
| Web 同时使用 refractor 和 Shiki。 | 对照两条路径的语法覆盖和大文件耗时，再统一高亮实现。 |
| 图表引擎在 `dist/diagram-assets` 合计约 27 MB（未压缩）。 | 按图表格式拆分可选分发，保留离线渲染。 |
| `xlsx` 固定到 SheetJS CDN 的 0.20.3 tarball，锁文件记录完整性，服务端构建内联该包。 | 有等价的官方 registry 发行或替代实现后迁移，删除门禁中的 URL 特例。 |
| macOS 和 iOS 的 XcodeGen 清单已用 `exactVersion`。仓库尚未跟踪 `Package.resolved`。 | 为生成的 Xcode 工程提供可跟踪的锁文件，并在 CI 校验解析结果。 |
| Android 的 WOFF2 解码器固定在 0.0.3，仅用于外观字体。 | 升级前核对维护状态、ABI 和字体样本，平台解码覆盖现有设备后再移除。 |
| TIFF 预览保留 UTIF。sharp 0.35.5 能逐页解码多页 TIFF，但其 libvips 8.18.7 无法读取 LibTIFF 的 10、12 和 24 位 RGB 样本。 | 升级解码器后重跑多页、像素预算和 [LibTIFF 位深样本](https://gitlab.com/libtiff/libtiff-pics/-/tree/master/depth)，再移除 UTIF。 |
