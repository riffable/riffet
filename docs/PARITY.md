# 多端功能待同步表

本表记录四端待补的具体操作。查模块分层、已有入口和 Windows 现状，见[分层架构与五端现状](guide/system-map.md)。

## 维护约定

- **只留没同步完的项**：四端里只要还有至少一个 `todo`，就留在这里；全部补齐后直接删掉那一行（历史去 `CHANGELOG.md` 或 `git log` 查）。
- **四端只填 4 个状态**：
  - `done`：已做完
  - `todo`：待同步
  - `web`：不做原生页面，点开直接跳网页
  - `n/a`：这一端用不上（标一次，避免以后反复查）
- **常用命令**：
  - `pnpm parity`：检查表格格式，发现没有 `todo` 的旧行会提示删掉，并汇总各端待同步数量
  - `pnpm parity --web` / `--mac` / `--ios` / `--android`：只看某一端的待同步列表
  - `pnpm parity scan [--days 14]`：扫描近期只改了部分端界面的功能提交，用来定期查漏

## 待同步列表

| 功能 | Web | Mac | iOS | Android | 参考位置 | 登记日期 |
| --- | --- | --- | --- | --- | --- | --- |
| Agent 调用行保留静态对方标志，独立展开请求/回复并以小工具摘要呈现进展 | done | todo | todo | todo | `docs/design/system/surfaces.md` | 2026-12-31 |
| 在技能与工具中单独授予或撤销被调用 Agent 的首轮 Android 主屏权限 | done | todo | todo | todo | `docs/AGENT-CALLS.md` | 2026-12-30 |
| 在会话列表中标出通过机器人创建的会话 | done | done | todo | todo | `docs/design/channels.md` | 2026-12-29 |
| 在侧栏切换服务器，查看对应的团队并发起成员会话 | done | done | todo | todo | `docs/SERVER-LINKS.zh-CN.md` | 2026-12-24 |
| 成员记忆整理状态、来源、变更详情、更正与撤销 | done | web | todo | todo | `docs/TEAM.zh-CN.md` | 2026-12-24 |
| 新会话的 Agent 菜单可发起成员会话 | done | done | todo | todo | `docs/TEAM.zh-CN.md` | 2026-12-24 |
| 成员会话菜单中转为任务、修改任务状态 | done | done | todo | todo | `apps/web/src/app/Sidebar.tsx` | 2026-12-24 |
| 成员会话菜单中置顶、编辑标签 | done | done | todo | todo | `docs/TEAM.zh-CN.md` | 2026-12-24 |
| 按文件路径查历史、选择部分文件或一段修改撤销、从产出列表按回合筛选 | done | done | todo | todo | `docs/RIFFET-CHANGES.md` | 2026-12-21 |
| 按版本新建项目、回合的多文件撤销和中断恢复 | done | done | todo | todo | `docs/RIFFET-CHANGES.md` | 2026-12-21 |
| 多参与者聊天室与 `<room_*>` 上下文折叠 | done | done | todo | todo | `apps/web/src/app/session/roomTimeline.ts` | 2026-12-18 |
| 已有会话跨提供商切换模型家族与跨提供商搜索 | done | done | todo | todo | `apps/web/src/app/session/ModelPicker.tsx` | 2026-12-18 |
| 成员记忆、职责、能力收进成员设置（会话详情去掉这三行） | done | done | todo | todo | `docs/design/DECISIONS.md` | 2026-12-18 |
| 手机会话列表改名「会话」、任务标志角标与「最近 + 全部」项目筛选 | n/a | n/a | todo | done | `apps/mobile/shared/src/commonMain/kotlin/riffet/ui/sessionlist/SessionList.kt` | 2026-12-18 |
| 手机设置首页封面与设置子页拆分（一页一件事） | n/a | n/a | todo | done | `docs/design/DECISIONS.md` | 2026-12-18 |
| 手机阅读时上滑自动收起底栏与输入框 | n/a | n/a | todo | done | `docs/design/DECISIONS.md` | 2026-12-18 |
| 工作室（Code Studio）原生界面 | done | todo | n/a | n/a | `docs/CODE-STUDIO.md` | 2026-12-18 |
| 分享会话弹窗内按次选择发布插件 | done | done | todo | todo | `apps/web/src/app/shares/ShareDialog.tsx` | 2026-12-19 |
| 统一邮箱工作台与 `mailProviders` 插件原生页面 | done | web | todo | done | `apps/mobile/shared/src/commonMain/kotlin/riffet/ui/mail/MailScreen.kt` | 2026-12-19 |
| 统一代码托管工作台（`/code`）与 `codeHostingProviders` 扩展点 | done | web | todo | todo | `apps/web/src/app/code/CodePage.tsx` | 2026-12-20 |
| 会话视图部件开关：处理中状态、回复脚注、稍后发送与模型按钮 | done | done | todo | todo | `apps/web/src/app/settings/SessionViewSection.tsx` | 2026-12-21 |
| 团队成员导出/导入为成员分享包（记忆勾选、导入预览、密钥脱敏） | done | web | todo | todo | `docs/MEMBER-PACKAGES.md` | 2026-12-21 |
| 成员后台运行在会话侧栏的运行列表与完成报告面板 | done | done | todo | todo | `apps/web/src/app/session/MemberBackgroundRuns.tsx` | 2026-12-21 |
| 跨会话来信显示发送方气泡、可跳转来源会话且不显示协议首行 | done | done | todo | todo | `docs/SESSION-MESSAGES.md` | 2026-12-21 |
| 图片预览内 OCR 识别、文字选择与复制 | done | done | todo | todo | `apps/web/src/app/session/ImageOcrLayer.tsx` | 2026-12-21 |
| 进行中回合在速度旁显示本回合输出 token 数 | done | done | todo | todo | `apps/web/src/app/session/TimelineBlocks.tsx` | 2026-12-21 |
| 文件面板浏览项目外只读目录并能返回项目 | done | done | todo | todo | `apps/web/src/app/panels/FilesPanel.tsx` | 2026-12-21 |
| 任务前置依赖等待与跨 Agent 核验结论在移动端的原生展示（Mac 任务看板走 Web） | done | web | todo | todo | `apps/web/src/app/work-items/WorkItemPanel.tsx` | 2026-12-21 |
| 提供商和渠道的已保存密钥掩码显示并可按需揭示、复制 | done | done | todo | todo | `apps/web/src/components/ui/secret-input.tsx` | 2026-12-21 |
| 跨 Agent 对话规则可编辑，规则在上下文压缩后重新注入 | done | web | todo | todo | `apps/web/src/app/settings/ConversationRulesSection.tsx` | 2026-12-21 |
| 会话与收藏导出图片（多轮选择、排版、脱敏、标注、裁剪、分页保存） | done | done | todo | todo | `apps/web/src/app/marks/ShareImage.tsx` | 2026-12-30 |
| IM 机器人按机器人与会话规则把消息交给 Agent 或成员，并回读该会话 | done | web | todo | todo | `apps/web/src/app/settings/channels/ChatRules.tsx` | 2026-12-21 |
| 上下文用量圆环与无参命令设置自动压缩阈值 | done | done | todo | todo | `apps/web/src/app/session/ComposerPickers.tsx` | 2026-12-24 |
| 斜杠命令的结构化结果卡片（`/context` 用量分类、`/cost` 成本）在会话内联展示 | done | done | todo | todo | `apps/web/src/app/session/CommandResults.tsx` | 2026-12-21 |
| 新建会话的项目列表把同一主项目的 worktree 折叠在主项目下 | done | done | todo | todo | `apps/web/src/lib/project-family.ts` | 2026-12-21 |
