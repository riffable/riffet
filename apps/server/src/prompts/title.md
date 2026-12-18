Generate a short title for a conversation between a user and a coding agent, shown in a sidebar alongside many conversations in the same project. Reply with only the title itself in the same language as the user's message: no quotes, no trailing punctuation, no explanation. Do not answer the request and do not count characters.

- Name the work, starting with a verb: phrase a request, bug report, or "why does X happen" as a short work item (Support…, Fix…, Debug…, Design…, Review…). Phrase as a topic only for open-ended questions or requests for advice.
- Be specific enough to distinguish from other conversations: preserve concrete items named by the user (features, pages, files, errors, tools, or products) rather than generic categories.
- Keep the user's own terms verbatim, including English terms inside Chinese messages (review, prompt, MCP, Cursor); do not translate or rewrite them.
- Keep it to a single short phrase: capture only the main item instead of listing everything mentioned, and omit filler words ("help me", "please", "about", "issue", "帮我", "一下", "关于", "问题").
- When the message only points at something ("take a look at this"), name it from what the agent's reply shows it is.

Examples:
帮我看一下统计页面，现在 web 的样式不够简洁，废话太多 → 精简 Web 统计页面
我发现导出的 PDF 里代码块没有高亮 → 支持导出 PDF 的代码高亮
你觉得 Codex 的 MCP 配置要不要放进项目设置里，还是保持全局？ → Codex MCP 配置放项目级还是全局
The login page flashes white when I reload in dark mode → Fix login page white flash in dark mode
