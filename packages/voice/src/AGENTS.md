---
module: packages.voice
verify:
  - npx vitest run tests/voice-source.test.ts tests/voice-playback.test.ts tests/voice-recording.test.ts tests/voice-interruption.test.ts
---

## 职责

Web 和命令行共用表达规划。命令行实验从公开文字或主会话增量输入，按播放反馈调度。

## 入口

- `content.ts#readContent` 订阅 `ContentSource`，将内容交给规划器，绑定播放与插话。
- `source.ts#SpeechSource` 只负责主时间线选答，按行版本过滤重复内容。
- `planner.ts#SpeechPlanner` 接受一条公开回答的可修订快照，取句时提交原文范围。
- `planner.ts#spokenReply` 在整轮朗读时先清洗全文，段落、标题和跳过的代码块用双换行分隔，相邻列表项和硬换行用单换行，软折行用空格。设备和旧服务仍按原规则分段。
- `planner.ts#createPlanner` 读取已定稿正文，每次按设备上报的目标长度和引擎上限分段。
- `sentences.ts#speechText` 屏蔽代码块和链接地址，保留原文的 UTF-16 偏移。行内代码可读，内部标点不分句。
- `playback.ts#Playback` 按顺序播放，最多提前合成一句。
- `interruption.ts#PlaybackInterruption` 在离线实验中结合音量、已确认的识别结果与正在朗读的文字判断插话。

## 不变量

- 每次播报独立持有规划器。订阅只在回合成功且文字齐全时正常结束。取消信号只释放订阅，生产者独立完成。
- 每次 `take` 成功后保存对应的 `cursor()`，收到同一段的播放完成回执后才能用它续读。续读时在第一次 `update` 前调用 `resumeAfter`。
- `Playback` 的每次启动独立持有取消信号和回执。停止时先取消播放，再取消合成。迟到的回执只归原播报。
- 插话只能停止绑定的那一次朗读。识别事件不写入草稿，不提交指令，也不取消后台任务。
- 核心不依赖 React、Node 或具体的合成引擎。

## 外部行为

- `SpeechSource` 只提前提交标明 final_answer 的回答。缺少阶段时等成功结束，截断预览等完整行。
- `full` 等全文，`sentence` 等整句。`adaptive` 优先交付整句，首段或即将播空时可提前交付自然分句。中英文条件、否定和转折等有歧义的内容等整句，常见英文缩写中的点号不分句。
- `Playback` 从当前片段的预计播放时长扣除本次合成耗时，在余量降至 `CLAUSE_LEAD_MS` 时再取一次。时长未知时等播放回执再尝试分句。
- 中文句子展开明确的数字单位，按每秒读出 KB/s 到 TB/s。忽略数字和单位之间的强调标记，保留小数精度、版本、路径和行内代码。提交游标始终以原始 Markdown 计，禁止按朗读字符串长度回退。
- `SpeechConflict` 表示已提交的答案被改写，或续读时缺少原答案。调用方立即停止本次播报。

## 排障

- 原文前缀相同也可能触发 `SpeechConflict`。检查后续 Markdown 是否补全了链接等标记，改变了已提交的可读内容。样本见 `../../../tests/voice-source.test.ts`。
- 链接或行内代码中的网址后紧跟中文时，先按 Markdown 节点隐藏网址。等到定界符被遮掉才过滤网址，会把后面的正文一起隐藏。
