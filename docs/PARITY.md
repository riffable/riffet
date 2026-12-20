# 多端功能待同步表

记录已经在一端或几端落地、但其他端还没跟进的功能差异。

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
| 按文件路径查历史、选择部分文件或一段修改撤销、从产出列表按回合筛选 | done | todo | todo | todo | `docs/RIFFET-CHANGES.md` | 2026-12-21 |
| 按版本新建项目、回合与交付的多文件撤销和中断恢复 | done | todo | todo | todo | `docs/RIFFET-CHANGES.md` | 2026-12-21 |
| Agent 协作的工作树版本审阅、返工比较和合并前核对 | done | todo | todo | todo | `docs/WORKFLOW-EXECUTION.md` | 2026-12-21 |
| Agent 协作的会话入口、进度、参与者会话和人工决定 | done | todo | todo | todo | `docs/AGENT-WORKFLOW.md` | 2026-12-18 |
| 多参与者聊天室与 `<room_*>` 上下文折叠 | done | done | todo | todo | `apps/web/src/app/session/roomTimeline.ts` | 2026-12-18 |
| 已有会话跨提供商切换模型家族与跨提供商搜索 | done | done | todo | todo | `apps/web/src/app/session/ModelPicker.tsx` | 2026-12-18 |
| 成员记忆、职责、能力收进成员设置（会话详情去掉这三行） | done | todo | todo | todo | `docs/design/DECISIONS.md` | 2026-12-18 |
| 手机会话列表改名「会话」、任务标志角标与「最近 + 全部」项目筛选 | n/a | n/a | todo | done | `apps/mobile/shared/src/commonMain/kotlin/riffet/ui/sessionlist/SessionList.kt` | 2026-12-18 |
| 手机设置首页封面与设置子页拆分（一页一件事） | n/a | n/a | todo | done | `docs/design/DECISIONS.md` | 2026-12-18 |
| 手机阅读时上滑自动收起底栏与输入框 | n/a | n/a | todo | done | `docs/design/DECISIONS.md` | 2026-12-18 |
| 侧栏任务看板入口与自定义侧栏统一排序 | done | todo | done | done | `docs/guide/mac-scope.md` | 2026-12-18 |
| 经互联服务器直达对端 Web 配置页 | done | todo | n/a | n/a | `apps/macos/Riffet/Services/WebHandoff.swift` | 2026-12-18 |
| 工作室（Code Studio）原生界面 | done | todo | n/a | n/a | `docs/CODE-STUDIO.md` | 2026-12-18 |
| 分享会话弹窗内按次选择发布插件 | done | done | todo | todo | `apps/web/src/app/shares/ShareDialog.tsx` | 2026-12-19 |
| 统一邮箱工作台与 `mailProviders` 插件原生页面 | done | web | todo | done | `apps/mobile/shared/src/commonMain/kotlin/riffet/ui/mail/MailScreen.kt` | 2026-12-19 |
| 统一代码托管工作台（`/code`）与 `codeHostingProviders` 扩展点 | done | web | todo | todo | `apps/web/src/app/code/CodePage.tsx` | 2026-12-20 |
