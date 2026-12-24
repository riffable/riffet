# Android 界面问题复核

2026-12-23，基于 `6ac668357`。范围是会话列表截图和首轮列出的 19 项。下表保留首轮编号，按用户遇到的问题合并。本文记录复核结论和建议，设计规则仍以[设计体系](system/README.md)和[设计决定](DECISIONS.md)为准。

## 1. 复核结果

2026-12-24 在 Android 13 模拟器运行独立调试包，连接本地测试服务。用截图和无障碍树核对 411dp 浅色与 360dp 深色的会话列表。其他页面用 411dp 浅色核对。未使用实体手机或生产数据。

| 原编号 | 问题和处理 | 验证结果 |
|---|---|---|
| 截图、12 | 长服务器名挤掉标题。[会话与审批](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/sessionlist/SessionList.kt#L1405)将来源移到第二行。单台对端只留图标，多台时保留别名。 | 同一条标题从 391px 增至 752px。连续十条离线会话没有重复的红字。另用两台对端和本机混排同名会话，核对同名审批、长按面板及审批详情的来源。窄屏仍会省略过长标题。 |
| 19 | [远端无项目任务](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/home/ProjectHome.kt#L878)原来误提示先选目录。 | 选远端项目，再切到无项目任务，保留服务器名，目录提示消失。未实际提交任务。 |
| 8、11 | [团队面板](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/team/TeamPanel.kt#L241)排除顶部已列出的全部待确认会话。只有明确的批准和拒绝提供快捷按钮。 | 同一成员两条待确认、另一条运行中，成员摘要保留运行项。普通审批有两个按钮，自定义长选项进入会话作答。 |
| 1 | [服务器选择](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/home/ServerPickerSheet.kt#L43)原来在行尾和副标题写了同一原因。 | 离线原因只出现一次。不兼容和未授权共用同一路径，未单独模拟。 |
| 2、3 | [选项行](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/pickers/PickerUi.kt#L814)将整页禁用和单项原因分开，适用于模型、模式和审批。 | 模型面板打开后从服务端归档，四个模型共用一条说明，点选无效。工作模式下同样操作，两项原有说明保留。权限模式仅代码复核。 |
| 5、10 | [已配对服务器](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/settings/PairedServersSection.kt#L123)的标题和地址相同时只写一次。[设置分组](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/design/Groups.kt#L66)限制长服务器名占用的宽度。 | 长服务器名下分组标题仍完整。未命名且带端口的已配对记录仅代码复核。 |
| 9、13 | [项目面板](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/home/ProjectPickerSheet.kt#L126)只在重名或路径匹配时显示目录，长路径保留末尾。 | 五个项目只有两个同名项目显示路径，滚动和筛选后仍需留意同名工作树。 |
| 15、16 | [设置加载失败](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/settings/SettingsScreen.kt#L554)合并错误和重试。[服务器与设备](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/settings/PairedServersSection.kt#L275)各自保留恢复操作。 | 「输入」首次读取失败只显示一条原因和重试。两个独立请求都失败时各组各有一行可展开原因和自己的重试入口。 |
| 14 | [邮件](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/mail/MailScreen.kt#L272)搜索进顶栏，筛选和错误随内容滚动。 | 双账号滚动后仅账号栏固定，输入搜索词并提交，本地服务收到带关键词的请求。 |
| 17 | [会话提示](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/session/SessionScreen.kt#L782)统一排序，其余问题在详情查看。 | 同时模拟连接失败和历史同步失败。正文只显示一条，详情保留两个重试入口。发送阻塞和分页错误的组合仅代码复核。 |
| 18 | [进度摘要](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/session/SessionOverlays.kt#L148)合并超过两张的停靠卡，排队消息单独操作。 | 同时提供目标、两项待办和一条排队消息，显示两行。打开摘要可查看目标和待办。未叠加协作任务。 |

## 2. 三项保留为设计讨论

- **4，设置首页的服务器名。** [设计决定](DECISIONS.md#L1600)明确要求组标题和「服务器与设备」行尾都写服务器名。[后续调整](DECISIONS.md#L1867)只取消了 iOS 的分组标注。Android 按现有决定实现。若要改，先确认封面滚走后如何辨认配置归属。
- **6，单项目筛选后的项目名。** [筛选范围](../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/sessionlist/SessionListModel.kt#L60)包含工作树，[会话行](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/sessionlist/SessionList.kt#L479)写的是实际项目名。可讨论页标题和筛选项是否都要展示范围，行内仍要能区分工作树。
- **7，收件箱的远端来源。** [来源写在第二行](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/inbox/InboxScreen.kt#L541)，[标题独占第一行的正文区域](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/inbox/InboxScreen.kt#L945)。混排时来源有用。需要观察的是长来源是否掩盖待办状态，截图中的标题挤压结论不能直接套用。

## 3. 怎样约束后续改动

建议先试用现有组件和评审流程。评判依据是用户能否选对对象、判断操作后果、完成操作，以及出现问题后能否恢复。

1. **让组件表达不同的情况。** [OptionRow](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/pickers/PickerUi.kt#L853)用 `enabled` 表示选项能否操作，`disabledReason` 只用于单项原因。页面统一决定整组提示和停靠卡的展示顺序。
2. **给设计判断找一个反例。** 使用[现有 PR 截图要求](../../.github/pull_request_template.md#L13)，在涉及的页面记录正常场景和最可能推翻方案的场景。处理列表重复时，对照连续同源与多台同名混排。处理错误时，对照同一故障重复上报与两件可分别恢复的故障。只检查与改动有关的组合。
3. **按证据选择检查手段。** 能稳定从接口或源码判断、反复出现且有反例验证的错误，才考虑编译约束或静态检查。文字重复次数、字符数、颜色和单独出现的 `weight` 都不足以判定违规。涉及取舍的结论写明核对条件、观察结果和未验证项，沿用[仓库测试边界](../../AGENTS.md#L106)。
4. **用后续独立改动检验规则。** 记录规则实际拦住了什么、误伤了什么、还有哪些问题只能在整屏发现。若只对当前例子有效，保留局部修复。能由组件消除的错误，删掉相应的人工检查，遵循 [AIF](../guide/aif.md#L91)。
