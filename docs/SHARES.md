# 会话分享

把会话冻结为只读静态包，交给发布插件放到可访问的地址。服务端负责历史读取、范围裁剪、主题冻结、资源打包和内容哈希；Web 与 macOS 共用同一份分享阅读页（`apps/web/src/share`）。

契约在 `packages/contracts/src/share.ts`，核心逻辑在 `apps/server/src/shares/`。

## 多服务器

分享是 A 类工作对象。Web 从会话打开分享时记住所属服务器。发布、核对、重试和撤销始终发给该服务器。连接中断后在原服务器核对结果。分享管理页只列入口本机的记录。

互联会话的预览和 PDF 使用入口服务器提供的阅读器，数据和附件从会话所在服务器的草稿读取。阅读器资源路由 `/api/shares/reader/*` 只允许入口客户端访问，经链接拒绝。对端 HTML 沿用互联的沙箱限制。

## 发布插件

没有发布插件时只能本地预览。发布插件通过 `@riffet/plugin-api` 的 `SharePublisher` 接入（见 [PLUGINS.md](PLUGINS.md)）：

| 方法 | 职责 |
|---|---|
| `capability(options?)` | 登录和平台是否可用；`fresh` 仅在用户主动刷新时传入 |
| `deploy(directory, alias, expiryDays, identity, override)` | 发布静态包，返回 `PublishedPreview` |
| `find(alias, identity)` | 按别名查找已发布的页面 |
| `remove(previewId, identity)` | 撤销 |
| `verify(alias, hash)` | 核对线上内容与本地包的哈希一致 |
| `publicUrl?(alias)` | 可选，同步纯函数，把已存回执投影为展示链接，不做 I/O |

包、别名与回执由核心持有，凭证留在发布插件内。`audience` 说明谁能打开页面，界面原样展示。

公开的参考实现是官方可选插件 `riffet.share-s3`（维护在 [riffable/riffet-plugins](https://github.com/riffable/riffet-plugins/tree/main/plugins/share-s3)），发布到 S3 兼容存储（S3、R2、MinIO），需要显式信任安装。核心只记录分享的到期时间，不主动删除到期的页面；删除到期内容由发布插件负责（`riffet.share-s3` 在查找和定时清理时删除，另建议在存储桶上设生命周期规则）。

别名规则、失败码（`SharePublisherErrorCode`）和幂等恢复由 `ShareService` 统一处理。发布、撤销中断后进入 `uncertain`，通过核对和重试收敛，不自动重复发布。

## 快照与主题

- 快照协议 `riffet-share-v1`，模型与外观字段均为可选；旧分享缺字段仍可阅读，已发布的包需要“更新分享”才会升级。
- 模型信息只取实际回答对应的响应模型与参数，不从当前会话配置回填历史。
- 主题在生成草稿时冻结，发布接口只接收已生成的 `draftId` 与有效期。读者可在分享页切换主题和明暗，选择只存在本机的分享专用偏好里。
- 生成快照时，消息正文按外发脱敏（[SECURITY.md](SECURITY.md)「现有防护」）替换凭据，命中时提醒里加一条「已脱敏 N 处凭据」，预览和分享页都看得到。附件、图片和资源不扫描。

## 历史读取

Codex 预览固定 rollout 的文件身份和已读取的字节边界，两次扫描分别生成回合目录和选中的内容。原始文件可以超过选中历史的字节上限。图片生成记录已有 `savedPath` 时沿用该路径。仅消息分享从超长媒体行保留正文，省略超限的内联附件时在预览里提示。

完整分享按选中的正文、工具记录和子代理历史累计计算内容预算。选中记录超出预算时返回 `SHARE_HISTORY_TOO_LARGE`，可以缩小范围重新生成。Codex 的原生文件已清理且 journal 已完整导入时，按固定 generation 和序号分页读最新修订。回合目录使用日志预览，仅消息分享按需从选中记录的 blob 中提取正文和附件信息。

DSH 分享沿用官方历史读取器，以保留 fork 继承、格式迁移和中断回合的结束记录。Riffet 限制投影后留存的事件，取消信号会传入 SDK。DSH 的 JSONL 存储实现在缓存未命中时会先解码整份日志，分页读取也经过这一步。会话引用直接使用 Riffet journal。

## 客户端状态

`GET /api/sessions/:id/share/status` 返回 `ShareStatus`：能力、已有分享、阻塞原因和可用动作（`preview`、`publish`、`remove`、`reconcile`、`retry`）。动作由服务端统一计算，客户端只叠加本地 busy 和预览是否就绪；写入接口仍会重新校验。

多个发布插件同时启用时，未分享或已取消分享的会话可在分享弹窗里按次选择发布目标：`GET /api/sessions/:id/share/status`、`POST /api/sessions/:id/share/draft` 和 `POST /api/sessions/:id/share` 都接受可选 `publisher`，只作用于本次分享而不改动全局默认发布插件；已有活跃分享（未撤销或仍有进行中操作）仍绑定原发布插件，撤销后再次发布才允许切换并生成新别名。
