# Webhook

日期：2026-12-03。状态：服务端、Web 设置页、成员的委托触发已实现；GitHub 专用的过滤与裁剪插件未做。

外部服务（GitHub、CI、监控、表单）向本服务器的地址发 HTTP 请求，团队成员据此开始一次后台运行。核心只提供一个带校验的入口，接到后进入委托已有的分发路径（[ASSISTANT.md](ASSISTANT.md) §7.3）；平台专有的解析和过滤放在插件里。

## 1. 模型

- **地址（endpoint）**：服务器的配置。名称、校验方式、三个请求头的名字、接收的事件。每个地址一份密钥，存在 `<数据目录>/webhooks/<id>.secret`（0600），不进数据库。上限 `WEBHOOK_BUDGET.endpoints`。
- **委托**：成员用 `delegation_create` 建一项触发为 `{ "kind": "webhook", "endpointId": "…" }` 的委托。一个地址可以被多项委托接收，各自开始运行。成员用能力 `workbench.webhooks` 读到地址列表（不含密钥）。
- **期限**：Webhook 委托不给 `until` 时一直有效，直到被结束；成本由成员每天的后台运行次数（`dailyRuns`）限制。其他触发仍然默认三个月、最长一年。`until: null` 只对 Webhook 委托有效。

## 2. 入口

`POST /api/hooks/:id`，不经会话登录，校验由地址自己做：

| 校验 | 发送方怎么带 |
| --- | --- |
| `hmac-sha256`（默认） | 用密钥对原始请求体做 HMAC-SHA256，放在签名头里，值为 `sha256=<hex>` 或裸 hex。默认头名 `x-hub-signature-256`，GitHub、Gitea 直接可用 |
| `token` | `Authorization: Bearer <密钥>` |

依次处理，每一步的结果都记进该地址的投递记录（最近 `WEBHOOK_BUDGET.keptDeliveries` 条）：

1. 未知地址：404，不记录。
2. 每个地址每分钟最多 `WEBHOOK_BUDGET.deliveriesPerMinute` 次，超出返回 429；一分钟里只记第一次超出，洪水挤不掉真实的记录。
3. 请求体超过 `WEBHOOK_BUDGET.bodyBytes`：413，在读完之前拒绝，不记录。
4. 校验不通过：401，记 `unauthorized`。
5. 事件名（默认头 `x-github-event`）是 `ping`，或不在地址的 `events` 里（`events` 为空时全收）：202，记 `filtered`。GitHub 建好 Webhook 后的 `ping` 因此只证明连通，不会开始运行。
6. 不是 JSON 对象：400，记 `invalid`。只收 `application/json`；GitHub 的内容类型要选 `application/json`。
7. 去重键取投递头（默认 `x-github-delivery`），没有时取请求体的 SHA-256。同一个键已经成功投递过：202，记 `duplicate`。运行队列按 `delegation-webhook:<委托 id>:<键>` 再去重一次，记录被挤出后重发也不会重复运行。
8. 交给委托：202，记 `accepted` 和开始运行的委托数。运行收到的简报里有事件名、去重键和 JSON，超过 `WEBHOOK_BUDGET.payloadChars` 截断。

处理是同步的，但只到入队为止，发送方马上拿到回答。服务器在 NAT 后面时收不到投递，要有发送方能访问的入口（反向代理、隧道），核心不内置中转。入口的 Host 也要在允许的主机名里。

## 3. 管理

Web「设置 › Webhook」（`admin`）：新建时显示一次完整的地址和密钥，之后可以在地址行里读出密钥（经 `POST /api/settings/secrets/reveal`，`{ kind: 'webhook', endpointId }`，记入安全记录）、更换密钥（旧的立即失效）、看投递记录、删除。新建、删除、更换密钥记入安全记录（`webhook-changed`）。

| 路由 | 能力 | 经链接 |
| --- | --- | --- |
| `GET/POST /api/webhooks`，`PATCH/DELETE /api/webhooks/:id`，`POST /api/webhooks/:id/secret`，`GET /api/webhooks/:id/deliveries` | `admin` | `deny` |
| `POST /api/hooks/:id` | `public`（地址自己校验） | `deny` |

## 4. 多服务器

按 [多服务器适配规范](guide/multi-server.md) §2：

1. B 类（服务器的环境和配置）。每台服务器自己的地址只能在它自己的网页里配置。
2. 不适用（不是 A 类）。
3. 已登记：管理路由和入口都是 `deny`。入口给外部发送方直接访问，不经链接转发。
4. Web 只经 `api.ts` 的请求层，不拼路径。
5. 地址 id 是 UUID。
6. 不适用：没有新扩展点。
7. `workbench.webhooks` 只查本机；委托也只能指向本机的地址。
8. 不适用：入口不缓存地址。
9. 不适用：投递本身不发提醒，开始的运行按委托原有规则告知用户。
10. 旧客户端：`AssistantDelegation.until` 改为可选，旧版的手机和 Mac 读到不到期的 Webhook 委托时委托列表会读失败；不建这类委托就不受影响。新版显示为「Webhook」，不显示期限。
11. 不削弱：经链接既不能配置也不能投递。

Mac：M 类，入口打开 Web 对应页。手机不做配置页，只在委托列表里显示「Webhook」。

## 5. 未做

- GitHub 插件：按事件类型裁剪 payload（只留 PR 标题、作者、评审状态、CI 结论等），以插件事件转给委托，替代截断后的原始 JSON。核心的入口和投递记录不变。
- 其他签名格式（Stripe 的 `t=…,v1=…`、Slack 的时间戳签名）：等有真实需求再加校验方式，不做通用的签名模板。
