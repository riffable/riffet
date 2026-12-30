# Riffet 全双工语音架构（V2）

2026-12-30 · 面向全双工实时对话（页内语音问答 + 显式通话态）重构语音底座；端侧先在 Android 完整落地，旧通道保留兼容 Web / iOS / macOS / Windows。Member 专属音色与前台快模型（L3）暂不开启，仅在底座保留零侵入扩展位。

参考：[语音输入](../VOICE.md)、[语音输出与实时实验](realtime-voice.md)。

## 1. 设计目标与原则

| 目标 | 决定 |
|---|---|
| 统一总线 | 新增全双工二进制 WebSocket `GET /api/voice/ws`，同时承载 `dictation`、`read_aloud`、`turn`（页内语音问→语音答）、`call`（显式免提通话态） |
| 兼容边界 | 保留 `/api/dictation/ws` 与 `riffet.speech-output/synthesize` HTTP Query 给未迁移客户端，底层共享加固后的 STT/TTS 引擎 |
| 单一规划真相 | 选答、Markdown 清洗、中英分句、流控与打断仲裁全部收口到入口服务端（复用 `packages/voice`），Android 端不再维护正则清洗与重复分句 |
| 播放时钟权威 | 已播位置（`spokenCursor`）以端侧 `AudioTrack.getPlaybackHeadPosition()` 实测 `playedMs` 为准，绝不以服务端已发字节数推断 |
| 任务隔离 | 语音打断只停声与截断语音上下文，绝不取消后台正在运行的 Agent / CLI 工具任务 |
| 扩展预留 | 服务端通过 `VoiceProfile` 解析音色（当前取全局默认，后续按 Member 解析）；通过 `VoiceContentPipeline` 生成可播分句（当前接 `packages/voice`，后续可挂 L3 快模型） |

## 2. 全双工协议（`GET /api/voice/ws`）

沿用现有登录鉴权与 `auth.onRevoke` 断开语义，属入口服务（D 类，互联策略 `deny`）。

### 2.1 握手与模式

连接建立后客户端先发 `hello`，服务端回 `ready`：

- `hello`：`{ type: 'hello', version: 1, audio: { uplink: { codec: 'pcm16', sampleRate: 16000, frameMs: 20|32 }, downlink: { codecs: ['pcm16'], sampleRate: 24000 } }, features: { hwAec, localVad, deviceTts } }`
  - 预留 `codec: 'opus'` 协商位；v1 使用 `pcm16` 零编解码延迟跑通闭环。
- `ready`：`{ type: 'ready', version: 1, streamingStt: boolean, ttsEngine: 'server' | 'device', downlink: { codec: 'pcm16', sampleRate: 24000 } }`
- `session.bind`：`{ type: 'session.bind', mode: 'dictation' | 'read_aloud' | 'turn' | 'call', sessionId?: string, language?: string, voice?: string }`

### 2.2 二进制帧格式（定长 12 字节小端头 + Payload）

```text
Offset  Size  Field
0       1     version (1)
1       1     kind    (1 = mic_pcm_up, 2 = tts_pcm_down)
2       2     flags   (bit0 = vad_speech; bit1 = end_of_segment)
4       4     playbackGen (u32, 单调递增；上行可为当前观测到的 activeGen)
8       4     seqOrTsMs   (u32, 上行为采集时间戳 ms，下行为单调包序号)
12      N     PCM16LE mono payload
```

- **上行**：16 kHz mono PCM16LE，推荐 20 ms（640 B）或 32 ms（1024 B，对齐 Silero VAD 512 采样点），单帧硬上限 `3200 B`。
- **下行**：24 kHz mono PCM16LE，按 20–40 ms 切片（960–1920 B），服务端按 ~1.05x 实时速率 + 100–160 ms 起播预充发送。
- **防串音硬规则**：WS 接收边界直接丢弃 `playbackGen !== activeGen` 的下行音频帧；所有客户端打断/停止信令必须携带目标 `playbackGen`，服务端只对匹配当前 `playbackGen` 的播放生效，消除迟到 `abort` 误杀下一轮的竞态。

### 2.3 控制帧（JSON，服务端高优快车道）

- **Client → Server**：
  - `input.start { language? }` / `input.finish` / `input.cancel`
  - `output.read { sessionId, turnId?, rowKey?, text?, voice? }`
  - `output.pause_candidate { playbackGen, playedSeq, playedMs }`（端侧 VAD 命中并已本地 Ducking/暂停）
  - `output.stop { playbackGen, reason: 'user' | 'barge_in' | 'route_change' | 'focus_loss', playedSeq, playedMs }`
  - `output.ack { playbackGen, playedSeq, playedMs, bufferedMs }`（背压与播放头同步）
- **Server → Client**：
  - `state { phase: 'idle' | 'listening' | 'thinking' | 'speaking' | 'paused', playbackGen }`
  - `input.partial { segments }` / `input.final { text, submitted? }`
  - `output.start { playbackGen, turnId?, rowKey?, engine: 'server' | 'device', sampleRate }`
  - `output.segment { playbackGen, seq, text, textStart, textEnd, durationMs? }`（遵循 `held_frames` 原则：仅在音频实际开始下发或设备 TTS 起播时释放）
  - `output.resume { playbackGen }`（假打断超时或判定为附和/回声，端侧恢复播放）
  - `output.end { playbackGen, reason: 'done' | 'stopped' | 'conflict' | 'error', spokenChars? }`
  - `error { code, message, retryable }`

## 3. 服务端编排架构（`apps/server/src/voice/`）

1. **引擎加固（Phase 1）**
   - 隔离插件 `speech.cancel` 非致命化（`child.mjs` 立即触发 abort + 异步 `iterator.return()`，不阻塞挂死进程）；
   - `speech-output/synthesis.ts` 并发槽 `entry.busy--` 延后至 `session.close()` 完成后释放；
   - 听写并发按用户隔离，合成流池按 `origin`（本机 / 对端）配额隔离；
   - `riffet.speech-output` 暴露进程内直连流服务（支持显式 `voice` 参数、原始 `AsyncIterable<Uint8Array>`），绕过 HTTP Query 与 base64。
2. **双层下行流控（`VoicePacingOutput`）**
   - 合成层（`SentenceStreamPacer`）：首段按子句 quick-yield 立刻送合成；后续段仅在客户端未播缓冲 `< 3500 ms` 时按整句合批（上限 240 字）提交，兼顾韵律并减少打断浪费。
   - 传输层（`AudioRateController`）：~1.05x 实时 pacing + 100–160 ms 起播 burst，把 TCP 在途音频控制在 ~150 ms 内；支持 `pause` 暂挂与 `resume` 零重算续发。
   - 中英分句（升级 `packages/voice`）：CJK 终结符（`。！？`）吸收右引号后立刻提交；英文 `.` 使用 1 字符前瞻消歧；代码块、表格与 URL 双轨过滤。
3. **两阶段打断与两级判停（`BargeInArbiter`）**
   - 播音前 250 ms `aec_warmup` 窗口内忽略纯声学候选（仍响应用户显式点停）。
   - 收到 `output.pause_candidate` → 暂停下行发包；用户停声后启动 `1500 ms` `false_interruption_timeout`。
   - 期间 STT 产出有效词且 `PlaybackInterruption` 判定为真实打断 → 硬停止，基于客户端 `playedMs` 与段内去静音能量权重算出 `spokenCursor`；超时无有效词或判定为 `echo` / `backchannel` → 发送 `output.resume` 平滑续播。
   - 用户说完判停（两级 EOU）：默认静音 `450 ms` 收尾；若当前流式转写结尾明显未完（悬空连词、逗号、冒号、未闭合括号/引号），动态延长至 `2200 ms`。

## 4. Android 全双工音频引擎

端侧由 KMP `:client` 的 `VoiceSessionController` 管理协议、状态机、generation 过滤与背压，平台实现极薄 `VoiceAudioEngine` 接口；首期聚焦 Android（`AndroidVoiceAudioEngine` + `AndroidAudioRouter`）：

| 模式 | AudioManager 模式 | 采集 / 播放配置 | AudioFocus |
|---|---|---|---|
| `MEDIA_PLAYBACK`（纯朗读） | `MODE_NORMAL` | `AudioTrack(USAGE_MEDIA, CONTENT_TYPE_SPEECH)` | `GAIN_TRANSIENT_MAY_DUCK` |
| `DICTATION_ONLY`（纯听写） | `MODE_NORMAL` | `AudioRecord(VOICE_RECOGNITION, 16 kHz)` | `GAIN_TRANSIENT_EXCLUSIVE` |
| `FULL_DUPLEX`（`turn` / `call`） | `MODE_IN_COMMUNICATION` | `VOICE_COMMUNICATION` 采集 + `USAGE_VOICE_COMMUNICATION` 播放（**`PERFORMANCE_MODE_NONE`**，确保不绕过 HAL AEC） | `GAIN_TRANSIENT_EXCLUSIVE` |

关键防坑约束：
- **Java `AudioRecord` + `AudioTrack`**：不使用 Oboe/AAudio 与 `PERFORMANCE_MODE_LOW_LATENCY`，避免绕过 HAL DSP Effects 与 OEM 静音录音缺陷；双 `THREAD_PRIORITY_URGENT_AUDIO` 线程，单线程串行释放。
- **硬件 AEC 真校验**：API ≥ 29 且通过 `AudioEffect.queryEffects()` 剔除 AOSP 软件 AEC UUID（`bb392ec0-8d4d-11e0-a896-0002a5d5c51b`），在 `startRecording()` 前校验 `create()` / `setEnabled(true)` / `getEnabled()`，结果写入 `hello.features.hwAec`。预留 WebRTC APM (AEC3) 兜底接口。
- **6 秒保活**：全双工模式无播音期间循环极小静音 `MODE_STATIC` `AudioTrack`，防止 Android 11+ 6 秒后静默退出 `MODE_IN_COMMUNICATION`。
- **API 31+ 路由**：`getAvailableCommunicationDevices()` + `setCommunicationDevice()`，优先级 `BLE Headset / Bluetooth SCO（排除 " Watch" 与 A2DP） > Wired/USB > Builtin Speaker > Earpiece`；监听 `OnCommunicationDeviceChangedListener` / `OnModeChangedListener` 防系统偷切听筒；退出串行 `clearCommunicationDevice()` 与恢复 `MODE_NORMAL`。
- **异常与静音感知**：监听 `AudioRecordingCallback.isClientSilenced`、`AudioFocus` 丢失、`ACTION_AUDIO_BECOMING_NOISY`；`AudioTrack` 结束显式 `finishStream()` 并以 `getPlaybackHeadPosition()` 上报精确 `playedMs`；设备原生 `TextToSpeech` 会话内复用（5 s 初始化超时）；显式通话态挂载 `ForegroundService(microphone)`。
- **端侧 VAD**：抽象 `LocalVad`（支持轻量特征 VAD 与 Silero VAD v5 可插拔），维护 250 ms 上行 pre-roll 环形缓冲；播音期抬高阈值，命中后 <50 ms 本地 `track.setVolume(0.15f)` Ducking 并上报 `output.pause_candidate`。

## 5. 分期落地与验收

1. **Phase 1**：服务端语音底座加固（隔离取消安全、并发槽、per-user/per-peer 限流、`start.language`、`retryable`、进程内直连流）+ Vitest 测试补全。
2. **Phase 2**：`contracts` 协议定义 + `apps/server/src/voice/` 全双工编排器 + `packages/voice` 分句/打断升级 + 集成测试。
3. **Phase 3**：KMP `VoiceSessionController` + Android `AndroidVoiceAudioEngine` / `AndroidAudioRouter` + 切换 Android 听写与按需朗读。
4. **Phase 4**：Android 会话页接入页内语音问答（`turn`）与显式通话态（`call` + `ForegroundService`）UI。
