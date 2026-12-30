/**
 * Resource budgets every client and the server are held to (docs/guide/performance.md §2). One
 * definition: the web and the server import this file, and `pnpm gen:budgets` writes the same values
 * into `apps/mobile/contracts/.../Budgets.kt` for the Kotlin client, Android, iOS and the Mac app.
 *
 * A budget is a ceiling, not a target: a cache that needs less keeps less. Form factors: `mac` is the
 * Mac app, `web` a browser tab, `phone` Android and iOS.
 */

const KIB = 1024;
const MIB = 1024 * KIB;

/** Mobile client work retained while consumers are busy. Counts also bound tiny or empty items. */
export const CLIENT_WORK_BUDGET = {
  recentSessions: 8,
  notificationRows: 200,
  launcherShortcuts: 3,
  fileCacheBytes: 8 * MIB,
  fileCacheEntries: 96,
  /** Per request, in UTF-16 units, matching the terminal service MAX_INPUT_CHARS. */
  terminalInputChars: 128 * KIB,
  terminalInputBytes: 256 * KIB,
  terminalInputEntries: 512,
  logQueueBytes: 512 * KIB,
  logLineBytes: 16 * KIB,
  concurrentDownloads: 3,
  queuedDownloads: 12,
} as const;

/** Transcript rows one lane keeps in memory (docs/SYNC-V3.md 预算); past either cap the rows farthest from the reader go. */
export const LANE_WINDOW = {
  mac: {
    rows: 1_500,
    bytes: 6 * MIB,
    /** Byte cap of the initial snapshot request the Mac asks for; omitted on other form factors, which take the server default. */
    snapshotBytes: 1 * MIB,
  },
  web: { rows: 2_000, bytes: 8 * MIB },
  phone: { rows: 800, bytes: 4 * MIB },
} as const;

/**
 * Device-call capture ceilings on a phone (docs/DEVICES.md): a photo at or under `photoMaxBytes`
 * and the edge limit is uploaded as captured; past it the device re-encodes a smaller JPEG.
 */
export const DEVICE_BUDGET = {
  screenStepTimeoutMs: 10_000,
  /** Local read-only hints for previously observed canvas regions. */
  screenRegionHints: 64,
  screenTargetChars: 300,
  /** Separate a changed reading from the independent observation after a guarded tap. */
  screenRecheckMs: 120,
  photoMaxBytes: 12 * MIB,
} as const;

/** Session alerts announced to a linked server (docs/DEVICES.md). */
export const LINK_PUSH_BUDGET = {
  pendingAlerts: 256,
  claimMaxAgeMs: 30_000,
  addressesPerClaim: 32,
  addressesPerAlert: 256,
  eventLineBytes: 256,
} as const;

/** Android virtual-screen / T2 bridge: loopback frame framing and captured-image decode ceilings. */
export const VIRTUAL_SCREEN_BUDGET = {
  /** Wait for a video frame before returning to JPEG on this screen. */
  firstFrameTimeoutMs: 10_000,
  /** Read-only status probes do not start the wireless daemon. */
  statusTimeoutMs: 4_000,
  /** Largest declared VS2 frame the incremental framer accepts before it resyncs (64 MiB). */
  maxFrameBytes: 64 * MIB,
  /** Sharp `limitInputPixels` for a captured frame before grid/SOM overlay (64 Mi pixels). */
  maxInputPixels: 64 * MIB,
  /** WebSocket ceiling for H.264 IDR frames, shared by the server upgrade and the Mac/phone client (8 MiB). */
  wsMaxMessageBytes: 8 * MIB,
} as const;

/** Realtime canvas mode (`:plugins:realtime-canvas` & `riffet-mcp/realtime-canvas.ts`): L0 frame, touch and L1 intent ceilings. */
export const REALTIME_CANVAS_BUDGET = {
  /** Default RFR1 frame dimensions for on-device L0 perception. */
  defaultFrameWidth: 480,
  defaultFrameHeight: 270,
  /** Maximum frame dimensions accepted on `device_realtime_start`. */
  maxFrameWidth: 1_280,
  maxFrameHeight: 720,
  /** Maximum L0 frame / tick rate (Hz). */
  maxFps: 60,
  /** Default and ceiling multi-touch watchdog lease (ms). */
  defaultLeaseMs: 500,
  maxLeaseMs: 2_000,
  /** Default and bounds for L0↔L1 heartbeat interval (ms). */
  defaultHeartbeatMs: 2_000,
  minHeartbeatMs: 500,
  maxHeartbeatMs: 15_000,
  /** Maximum concurrent multi-touch pointer slots. */
  maxSlots: 10,
  /** Maximum serialized byte size of one `L0StateSummary v1` JSON payload (never carries raw frames). */
  maxSummaryBytes: 8 * KIB,
  /** Maximum serialized byte size of one `L1TacticalIntent v1` JSON payload. */
  maxIntentBytes: 4 * KIB,
  /** Minimum and maximum TTL (ms) for an L1 tactical intent before safe fallback. */
  minIntentTtlMs: 1_500,
  maxIntentTtlMs: 15_000,
  /** Maximum acceptable `currentSeq - basedOnSeq` lag before rejecting a stale intent. */
  maxIntentSeqLag: 3,
} as const;

/** Web in-memory hot session runtime pool: keeps recent conversations warm across switches without starving HTTP/1.1 connection slots. */
export const SESSION_RUNTIME_POOL = {
  maxEntries: 6,
  maxLiveStreams: 3,
  idleSuspendMs: 30_000,
  maxBytes: 24 * MIB,
} as const;

/**
 * Decoded images kept for drawing, and the encoded bytes kept for a viewer or a save. `diskBytes`:
 * immutable attachment bytes on iPhone and scoped immutable previews and originals on Android; a response
 * over 5% of it is not kept.
 */
export const IMAGE_CACHE = {
  mac: { decodedBytes: 64 * MIB, encodedBytes: 32 * MIB },
  web: { decodedBytes: 64 * MIB, encodedBytes: 32 * MIB },
  phone: { decodedBytes: 32 * MIB, encodedBytes: 16 * MIB, diskBytes: 256 * MIB },
} as const;

/** Long edge, in pixels, of the copy an inline image is decoded to; the viewer decodes the original. */
export const IMAGE_DISPLAY_EDGE_PX = { mac: 1_600, web: 1_600, phone: 1_080 } as const;

/** Reads and writes of project files (`apps/server/src/workspace`). */
export const FILE_BUDGET = {
  /** Ordinary attachments are uploaded in bounded binary requests and delivered by path. */
  attachmentBytes: 1024 * MIB,
  attachmentChunkBytes: 4 * MIB,
  /** Simultaneous unfinished files per server, and how long the next chunk can take. */
  attachmentUploads: 16,
  attachmentIdleMs: 10 * 60_000,
  /** Images, legacy JSON uploads and consumers that require an in-memory buffer. */
  inlineAttachmentBytes: 24 * MIB,
  /** Largest image inlined into a rendered preview page. */
  previewEmbeddedImageBytes: 16 * MIB,
  /** Per-page admission and total cap of the rendered preview page cache. */
  previewCacheBytes: 24 * MIB,
  /** Source characters the sandboxed content-preview runtime renders. */
  contentPreviewChars: 2 * MIB,
  /** Most bytes a preview reads; larger text is refused, a larger binary is named and downloaded. */
  previewReadBytes: 32 * MIB,
  /** Text a preview carries; past it the preview is cut short and the file cannot be edited from it. */
  previewTextBytes: 512 * KIB,
  /** Largest text one save writes. */
  saveBytes: 2 * MIB,
  /** Total uncompressed bytes of one folder download archive; the error quotes it in GiB. */
  archiveBytes: 2 * 1024 * MIB,
  /** MaxBuffer for the `git ls-files` listing that collects an archive's entries. */
  gitListBufferBytes: 64 * MIB,
  /** A deletion larger than this is not kept for undo; the client asks before deleting it for good. */
  trashItemBytes: 256 * MIB,
  /** Deleted files kept for undo, all together, and for how long. */
  trashBytes: 1024 * MIB,
  trashRetentionMs: 24 * 60 * 60_000,
  /** Files a client holds unsaved edits of at once; a further one is refused rather than another dropped. */
  draftsKept: 20,
  /** A hex view reads a file in pages of this size, and keeps this many pages of one file. */
  hexPageBytes: 64 * KIB,
  hexPagesKept: 16,
  /** The end of a file a tail view reads and keeps; growth past it pushes out the oldest lines. */
  tailBytes: 256 * KIB,
  /** How often a followed file is asked whether it has grown, while the view shows it. */
  followMs: 2_000,
  /** Most pixels one PDF page a client draws natively may hold (about 12 MB as ARGB); a larger page is drawn smaller. */
  pdfPageMaxPixels: 3_000_000,
} as const;

/** Raster text recognition on demand. One server job owns its input and decoder; macOS reuses a single idle-reaped Vision worker. */
export const IMAGE_OCR_BUDGET = {
  inputBytes: 16 * MIB,
  maxPixels: 32_000_000,
  timeoutMs: 30_000,
  compileMs: 120_000,
  workerIdleMs: 30_000,
  concurrent: 1,
  waiting: 4,
  outputBytes: 2 * MIB,
  cacheEntries: 64,
  cacheBytes: 8 * MIB,
} as const;

/** Parsed and laid-out text kept for reuse: markdown, highlighted code, measured rows; all such caches together. */
export const TEXT_CACHE_BYTES = { mac: 32 * MIB, web: 32 * MIB, phone: 16 * MIB } as const;

/**
 * Scrollback rows a client emulator keeps. The server's seed carries `TERMINAL_SCROLLBACK_ROWS`
 * (terminal.ts); a phone keeps the newest of them.
 */
export const TERMINAL_KEPT_ROWS = { mac: 10_000, web: 10_000, phone: 3_000 } as const;

/**
 * Operational ceilings for terminal connections, idle resource reclamation and protocol 4 framing
 * (docs/TERMINAL-SOTA.md).
 */
export const TERMINAL_BUDGET = {
  /** Maximum wait for a pasted Claude prompt to become submittable under one interaction. */
  composerSubmitMs: 5_000,
  /** Host backstop for abandoned interaction connections, including initial routing. */
  muxInputLeaseMs: 15_000,
  /** Minimum interval between persistent shell title updates. Native CLI titles only reach viewers. */
  shellTitleWriteMs: 1_000,
  portProbeDebounceMs: 600,
  longCommandNoticeMs: 15_000,
  noticeCooldownMs: 10_000,
  snapshotMaxCount: 32,
  snapshotMaxTotalBytes: 64 * MIB,
  recordingMaxBytes: 16 * MIB,
  recordingMaxFiles: 24,
  mcpReadMaxChars: 16_000,
  mcpWaitMaxSeconds: 120,
  processDetailMaxRows: 32,
  processCommandMaxChars: 512,
  listeningPortMaxCount: 32,
  snapshotShutdownMs: 750,
  /** Detach the control client of an ordinary shell with no viewer or observer after this idle spell. */
  idleDetachMs: 60_000,
  /** Protocol 4 application-level WebSocket ping interval and pong timeout. */
  heartbeatMs: 15_000,
  heartbeatTimeoutMs: 10_000,
  /** Maximum inactive terminal instances kept alive across tab switches on desktop clients. */
  keepAliveLimit: 6,
  /** Minimum snapshot byte size before protocol 4 applies raw deflate compression. */
  compressMinBytes: 4 * KIB,
  /** Maximum uncompressed snapshot size accepted when inflating a protocol 4 deflate frame. */
  snapshotInflateMaxBytes: 32 * MIB,
  /** Protocol 3 socket unsent-data ceiling before the connection is closed with 1013. */
  socketBufferBytes: 32 * MIB,
  /** Maximum unterminated escape sequence buffered by `OuterTerminalState` before resetting. */
  protocolStatePendingBytes: 4 * KIB,
  /** Maximum byte size retained from one terminal surface frame capture. */
  surfaceCaptureBytes: 2 * MIB,
  /** Maximum estimated byte size of short-lived cached surface frames. */
  surfaceCacheBytes: 8 * MIB,
  /** Maximum cached surface frames kept across terminals. */
  surfaceCachedFrames: 8,
  /** Maximum terminal surface captures in flight simultaneously. */
  surfaceConcurrentCaptures: 4,
  /** Maximum queued or active terminal panes accepted for surface capture. */
  surfaceMaxPendingPanes: 68,
  /** Web UTF-16 characters written to xterm but not yet parsed before a lagging viewer is reseeded; above the server's 2 MiB allowance. */
  webPendingWriteChars: 4 * MIB,
  /** Maximum scrollback bytes kept in `riffet-mux` for agent terminals. */
  muxScrollbackBytesAgent: 8 * MIB,
  /** Maximum scrollback bytes kept in `riffet-mux` for interactive shell terminals. */
  muxScrollbackBytesShell: 16 * MIB,
  /** Maximum scrollback lines kept in `riffet-mux` for agent terminals. */
  muxScrollbackLinesAgent: 10_000,
  /** Maximum scrollback lines kept in `riffet-mux` for interactive shell terminals. */
  muxScrollbackLinesShell: 10_000,
  /** Maximum bytes buffered by `riffet-mux` for an incomplete escape/continuation sequence. */
  muxContinuationMaxBytes: 4 * KIB,
  /** Maximum raw output tail bytes retained per `riffet-mux` terminal for observer backfill. */
  muxOutputTailBytes: 512 * KIB,
  /** How long a `riffet-mux` daemon stays alive after child exit awaiting `ackDestroy` (ms). */
  muxDeadRetentionMs: 5 * 60_000,
  /** Single `riffet-mux` daemon RSS warning threshold. */
  muxRssWarnBytes: 256 * MIB,
  /** Hard runaway-leak RSS threshold for a single `riffet-mux` daemon. */
  muxRssCriticalBytes: 1024 * MIB,
  /** Minimum additional RSS growth before re-logging an ongoing warning for the same PID. */
  muxRssLogStepBytes: 128 * MIB,
} as const;

/**
 * Frames a client queues between the stream and the code that applies them. Past it the client drops
 * the queue and resumes from its last applied seq, which costs one delta or snapshot instead of memory.
 */
export const STREAM_QUEUE_FRAMES = 256;
/** The same queue's ceiling in bytes of frame text: a frame may carry up to 256 KB, so the count alone allows 64 MB. */
export const STREAM_QUEUE_BYTES = 8 * MIB;

/** Limits for a workbench connection and the expiring, single-use document proofs used to establish it. */
export const WORKBENCH_APPEARANCE_BUDGET = {
  connections: 32,
  bindingsPerConnection: 100,
  receiptsPerConnection: 32,
  documentProofs: 256,
  documentProofMs: 24 * 60 * 60_000,
  proofMs: 5_000,
  callMs: 5_000,
  pingMs: 30_000,
  receiptBytes: 64 * KIB,
  themes: 200,
} as const;

/**
 * Appearance pack assets (`packages/contracts/src/appearance.ts`): the largest font and image the server
 * serves per kind. The values keep the exported `APPEARANCE_MAX_*` names as aliases.
 */
export const APPEARANCE_ASSET_BUDGET = {
  fontBytes: 2 * MIB,
  imageBytes: 4 * MIB,
} as const;

/** UTF-16 bytes (keys and values). Rebuildable lists yield space to preferences and drafts. */
export const WEB_STORAGE_BUDGET = {
  originBytes: 4 * MIB,
  listBytes: MIB,
  listWriteMs: 1_000,
} as const;

/** Session-list polling, milliseconds: while the lists stream is live, while it is down, and in the background. */
export const LIST_POLL_MS = { pushed: 30_000, fallback: 5_000, background: 30_000 } as const;

/** Oldest a noncritical iOS list snapshot may wait during a continuous user scroll. */
export const IOS_SCROLL_REFRESH_MAX_MS = 750;

/**
 * Oldest the session list may be on an Android page that is off screen (a tab beside the shown one, the tabs under an
 * open conversation). Running conversations update the list several times a second; each covered reader recomposed
 * for every one. Back on screen the page takes the latest list at once.
 */
export const ANDROID_HIDDEN_LIST_REFRESH_MS = 2_000;

/** Space out workbench tab precomposition while the pager is visible and idle. */
export const ANDROID_TAB_WARM_INTERVAL_MS = 600;

/** Tempo admission policy. Elapsed run time per task or cooperative slice, excluding queue time. */
export const ANDROID_TEMPO = {
  lowMemoryBytes: 4096 * MIB,
  workers: 2,
  constrainedWorkers: 1,
  missedFrames: 2,
  recoveryMs: 250,
  constrainedRecoveryMs: 500,
  scrollQuietMs: 120,
  /** Prepare whole documents from the tail until either limit is reached. */
  markdownTailDocs: 24,
  markdownTailChars: 2_400,
  /** Maximum prose blocks or table cells to measure together in one transcript item. */
  prosePageBlocks: 8,
  prosePageCells: 24,
  /** Cold-path operations and recurring work have different units of completion. */
  runMs: {
    RESTORE: 300,
    THEME_CACHE: 80,
    THEME_SYNC: 2000,
    SHORTCUTS: 16,
    INDEX_REPAIR: 100,
    PREFETCH_PLAN: 50,
    PREFETCH_READ: 100,
    PREFETCH_BUILD: 80,
    PREFETCH_SAVE: 100,
    INDEX_WRITE: 150,
    SHORTCUT_UPDATE: 80,
    SESSION_OPEN: 1000,
    SYNC_BUILD: 50,
    CACHE_LOAD: 100,
    CACHE_SAVE: 100,
    PRESENT: 50,
    MARKDOWN: 50,
    TIMELINE_LAYOUT: 16,
  },
} as const;

/** Limit waiting for a diagram picture before showing the live document already loaded in the row. */
export const ANDROID_DIAGRAM_PICTURE_TIMEOUT_MS = 4_000;

/**
 * Shortest step of an Android running indicator (a status ring or avatar arc that turns while a conversation works).
 * Each step redraws the whole window, glass included; turning every vsync kept a 120 Hz screen redrawing for as long
 * as anything ran. Every indicator steps on the same boundaries, so several running rows share one frame.
 */
export const ANDROID_INDICATOR_STEP_MS = 33;

/**
 * Phone clients' server reachability (docs/MOBILE.md「连接状态」), milliseconds: how long after a start, a return to
 * the front, a new network or a first failure a client keeps trying before it says offline; the wait between
 * probes inside that window; how long a fresh proof makes a stream's failure that stream's own; and, once offline,
 * the least time between two probes that the streams' failing redials ask for.
 */
export const REACHABILITY_MS = { settle: 6_000, settleRetry: 1_500, provenHold: 10_000, offlineRetry: 5_000 } as const;

/**
 * The storage page's scan, milliseconds: how often the page reads while a scan runs, how old a finished
 * scan gets before opening the page starts another, and how long a failed scan waits before the page
 * starts one on its own again (rescanning by hand always starts one).
 */
export const STORAGE_SCAN_MS = { poll: 2_000, stale: 24 * 60 * 60_000, retry: 60 * 60_000 } as const;

/**
 * Footprint after a day of ordinary use, in bytes: Activity Monitor's figure on a Mac, the JS heap in a
 * tab, phys_footprint on iOS, total PSS on Android, RSS for the server. Peak stays under 1.5×.
 */
export const STEADY_FOOTPRINT_BYTES = {
  mac: 400 * MIB,
  windows: 400 * MIB,
  web: 200 * MIB,
  ios: 200 * MIB,
  android: 250 * MIB,
  server: 512 * MIB,
} as const;

/** The 助理's background runs (docs/ASSISTANT.md §7). */
export const ASSISTANT_BUDGET = {
  /** Background runs going at once; the rest wait their turn. */
  concurrentRuns: 2,
  /** Background runs started in any 24 hours unless the owner set their own (`AssistantSettings.dailyRuns`). */
  dailyRuns: 30,
  /** The most the owner may set it to. */
  dailyRunsMax: 200,
  /** Finished run records kept; older ones and their archived conversations are dropped. */
  keptRuns: 200,
  /** Notes waiting for the main conversation; past it the oldest is dropped. */
  pendingNotices: 20,
  /** Characters of source material per memory consolidation run. */
  consolidationChars: 40_000,
  consolidationFragmentChars: 2_000,
  consolidationTitleChars: 180,
  consolidationIdleChars: 2_000,
  consolidationIdleMs: 30 * 60_000,
  consolidationRetries: 3,
  consolidationRetryMs: 60 * 60_000,
  consolidationHistoryPage: 50,
  /** Delegations open at once. */
  delegations: 50,
  /** The shortest gap between two checks of a watched source. */
  watchMinMinutes: 15,
  /** Bytes read from a watched page or feed. */
  watchFetchBytes: 512 * KIB,
  /** Task status events consumed in one pass of a delegation. */
  taskStatusEvents: 64,
  /** Bytes of a plugin event's payload (serialized JSON); a larger one is refused, not cut. */
  pluginEventBytes: 16 * KIB,
  /** Characters of an event's key, which names it for deduplication. */
  pluginEventKeyChars: 128,
  /** Queued or running runs of one delegation past which a plugin event is dropped (events are not kept for later). */
  pluginEventBacklog: 20,
  /** Files and bytes of a plugin's capability pack. */
  packFiles: 200,
  packBytes: 2 * MIB,
  /** Largest file of its `files/` folder handed out; a bigger one is listed but not served. */
  servedFileBytes: 50 * MIB,
} as const;

/** Inbound webhooks (docs/WEBHOOKS.md). */
export const WEBHOOK_BUDGET = {
  /** Endpoints on one server. */
  endpoints: 20,
  /** Largest request body accepted; a larger one is refused with 413 before it is read. */
  bodyBytes: 1 * MIB,
  /** Deliveries one endpoint takes in a minute; more get 429. */
  deliveriesPerMinute: 60,
  /** Deliveries remembered per endpoint for its log and for dropping repeats. */
  keptDeliveries: 50,
  /** Characters of a delivery's payload a run is shown; the rest is cut. */
  payloadChars: 12_000,
} as const;

/** What session references (`@` another conversation) capture from their sources (docs/guide/performance.md §2). */
export const SESSION_REFERENCE_BUDGET = {
  /** References one message may carry. */
  references: 5,
  /** Messages one reference captures, and the largest single one. */
  messages: 20_000,
  messageBytes: 1 * MIB,
  /** Captured text of one reference, its serialized snapshot, and all references of one send together. */
  bytes: 8 * MIB,
  snapshotBytes: 12 * MIB,
  totalBytes: 16 * MIB,
  /** Bytes of native fields retained after projection during a context read. */
  scanBytes: 64 * MIB,
  /** Maximum retained native records, journal message rows or confirmed runs scanned per capture. */
  scanRows: 100_000,
  /** Tool-call events: the largest one summarized, and the total scanned per capture. */
  toolEventBytes: 256 * KIB,
  toolScanBytes: 16 * MIB,
  timeoutMs: 10_000,
  excerptTokens: 600,
} as const;

/** Images a saved session mark carries inline (`apps/web/src/app/session/marks.tsx`, server `marks.ts`). */
export const SESSION_MARK_BUDGET = {
  imageBytes: 10 * MIB,
} as const;

/** Workbench query pages and the owner's window to confirm an instance setting proposal. */
export const ASSISTANT_QUERY_BUDGET = { pageItems: 50, settingConfirmationMs: 5 * 60_000 } as const;

/** The server's own budgets. */
export const SERVER_BUDGET = {
  /** Concurrent per-instance argv and working directory reads. */
  processDetailConcurrency: 8,
  taskHostStartMs: 5_000,
  processExitPollMs: 50,
  /** Bounds for a single native process scan and its temporary control references. */
  processScanRows: 65_536,
  processControlRefs: 512,
  processControlMs: 60_000,
  processArgvBytes: 256 * KIB,
  /** Time to receive positive CLI stop evidence before retiring its runtime. */
  nativeSoftStopMs: 5_000,
  /** A CLI that acknowledged cancellation may finish within the shared runtime budget. */
  nativeSoftStopAcceptedMs: 13_000,
  /** Driver confirmation ceiling, also used by native child/activity cancellation outside a streamed stop. */
  nativeStopDriverConfirmMs: 15_000,
  /** Soft cancellation and runtime retirement share this bound. */
  nativeStopRuntimeMs: 23_000,
  /** Max time to bind a stop identified by the submitted command. */
  nativeStopBindMs: 15_000,
  /** Time an accepted stop can wait to enter the session lock. */
  nativeStopLockMs: 3_000,
  /** Time to discover whether the driver takes a named soft-stop command. */
  nativeStopTargetCheckMs: 1_000,
  /** Time to prove the owned CLI and its observation transport were retired. */
  nativeStopShutdownMs: 18_000,
  /** Time before a confirmed stop reports that its Journal write still needs reconciliation. */
  nativeStopJournalMs: 3_000,
  /** One OS lookup of an owned terminal process or its descendants. */
  nativeStopProcessLookupMs: 2_000,
  /** Allow the OS to report the demise of the hard-stopped terminal processes. */
  nativeStopProcessExitMs: 3_000,
  /** Candidates examined between event-loop yields during title backfill. */
  titleBackfillBatchSize: 32,
  /** Delay before another background batch while interactive work holds the event loop. */
  backgroundBusyRetryMs: 250,
  /** Timeline heads examined and derived rows deleted per maintenance step. */
  coldTimelineScanRows: 32,
  coldTimelineDeleteRows: 256,
  /** Only show a delivered answer waiting on its native turn end after this grace period. */
  turnEndHintDelayMs: 10_000,
  /** Timeline rows of a session idle this long, and not held open, are dropped; they refold from the journal on open. */
  coldTimelineDays: 7,
  /** Exited unreferenced terminal records older than this (days) are pruned during periodic maintenance. */
  exitedTerminalRetentionDays: 7,
  /** Folded lanes kept hot in memory by `TimelineService`; older idle lanes refold their open turn on demand. */
  timelineHotLanes: 16,
  /** Bounded LRU cap for subagent summaries and file-change digests cached in `TimelineService`. */
  timelineSummaryEntries: 256,
  /** Idle duration (ms) with no live streams, terminals or running turns before server caches & SQLite memory trim. */
  idleTrimMs: 5 * 60_000,
  /** Idle duration (ms) before the one-shot command worker (`exec.ts`) exits to free its V8 isolate. */
  execWorkerIdleMs: 120_000,
  /** Retained background usage projection or scanned window for a native transcript tail. */
  backgroundReadBytes: 32 * MIB,
  /** Retained native history records in one complete read or in each shared parsed-history cache. */
  parsedTranscriptBytes: 64 * MIB,
  /** Input block shared by the streaming reader and native JSONL projection. */
  transcriptChunkBytes: 64 * KIB,
  /** Largest native record decoded as a single JSON value. Larger records need a field projection. */
  transcriptLineBytes: 32 * MIB,
  /** Time available for a complete on-demand native history read (ms). */
  transcriptReadMs: 30_000,
  /** Maximum entries in a native history metadata index. */
  transcriptIndexEntries: 100_000,
  /** Maximum characters of an identifier kept in a native history metadata index. */
  transcriptIdChars: 512,
  /** Content retained while building a single conversation share. */
  shareTranscriptBytes: 64 * MIB,
  /** Rows decoded at once by the share journal fallback. */
  shareJournalPageRows: 8,
  /** Maximum payload retained in a Codex rollout plan. */
  rolloutPlanBytes: 1 * MIB,
  /** Maximum selected history a native fork copies to disk. */
  forkTranscriptBytes: 64 * MIB,
  /** An event-loop block this long is a defect: it is logged and profiled (`loop-health.ts`). */
  loopBlockMs: 200,
  /** Spacing and limit for automatic release retries while the dispatch evidence stays unchanged. */
  deliveryReleaseRetryMs: 2_000,
  deliveryReleaseMaxRetries: 2,
  /** A starting server that logs nothing new for this long is reported as stuck by the launching CLI, which leaves it running. */
  startupStallMs: 60_000,
  /** Time in the starting phase before the conversation reports a slow Agent launch. */
  agentStartupNoticeMs: 60_000,
  /** Server crash reports (`diagnostics/crash-*.json`) retained on disk. */
  crashReportsKept: 20,
  /** Unhandled-rejection records kept in `diagnostics/unhandled-rejections.jsonl`. */
  unhandledRejectionsKept: 20,
  /** How long a past server crash is surfaced by `riffet status` and `riffet doctor` (ms). */
  recentCrashWindowMs: 24 * 60 * 60_000,
  /** Days of Agent CLI compatibility signals kept in `diagnostics/compat-signals.json` and shown by `riffet doctor`. */
  compatSignalDays: 14,
  /** Rows (day × backend × CLI version × kind) kept for those signals. */
  compatSignalRows: 256,
  /** Delay (ms) before recorded signals are written to disk; one write covers every signal in the window. */
  compatSignalFlushMs: 30_000,
  /** Sliding window (ms) used to detect server crash loops and trigger automatic plugin protection. */
  crashLoopWindowMs: 2 * 60_000,
  /** Crashes attributed to the same plugin inside `crashLoopWindowMs` before that plugin is auto-disabled. */
  crashLoopPluginThreshold: 2,
  /** Total uncaught crashes inside `crashLoopWindowMs` before plugin recovery mode is auto-enabled. */
  crashLoopRecoveryThreshold: 3,
  /** Minimum restart delay (ms) for the `--supervise` watchdog. */
  superviseMinBackoffMs: 1_000,
  /** Maximum restart delay (ms) for the `--supervise` watchdog. */
  superviseMaxBackoffMs: 30_000,
  /** Uptime (ms) after which `--supervise` resets consecutive crash backoff and loop counters. */
  superviseStableMs: 60_000,
  /** Maximum crashes inside `crashLoopWindowMs` before `--supervise` stops respawning. */
  superviseMaxRestarts: 5,
  /** Fastify request body ceiling for every API route (`app.ts`). */
  httpBodyLimitBytes: 36 * MIB,
  /** Unsent bytes on a session/device SSE stream before the slow subscriber is ended. */
  eventStreamBackpressureBytes: 4 * MIB,
  /** Largest blob one native route serves whole in a response. */
  nativeBlobResponseBytes: 16 * MIB,
  /** Active `server.log` size before rotation to `server.log.1`. */
  serverLogBytes: 10 * MIB,
  /** Largest client-uploaded diagnostic log the server stores. */
  clientLogBytes: 6 * MIB,
  /** Total bytes of the in-memory web asset cache. */
  staticAssetCacheBytes: 32 * MIB,
  /** Largest gateway `/v1/models` catalog read into memory. */
  gatewayCatalogBytes: 16 * MIB,
  /** Largest tool image the session media route serves. */
  sessionMediaBytes: 15 * MIB,
  /** Output cap for the `ps -axo` fallback when the native process scan is unavailable. */
  processTableOutputBytes: 4 * MIB,
  /** Output cap for git/build commands run while updating from a source checkout. */
  updateCommandOutputBytes: 16 * MIB,
  /** MaxBuffer for the `WorkspaceObserver` `git diff-tree -p` patch scan. */
  observedPatchBufferBytes: 16 * MIB,
  /** Max JSON-RPC frame accepted by the DSH and Pi loopback transports. */
  nativeRpcFrameBytes: 64 * MIB,
  /** Largest request encoded by the local DSH driver. */
  dshRpcRequestBytes: 60 * MIB,
  /** One Pi session-file pull step, so a long import goes in steps. */
  piPullBytes: 4 * MIB,
  /** Codex rollout tail block read for compaction summaries. */
  codexSummaryScanBytes: 4 * MIB,
} as const;

/** Total host RAM ceiling (bytes) at or below which `--profile=auto` selects the low-footprint `lite` profile. */
export const SERVER_PROFILE_AUTO_RAM_BYTES = 4 * 1024 * MIB;

/**
 * Per-profile server memory & cache ceilings (`full` hub vs `lite` low-footprint peer node).
 * All values are integers so `pnpm gen:budgets` exports them cleanly across platforms.
 */
export const SERVER_PROFILE_BUDGET = {
  full: {
    controlCacheBytes: 16 * MIB,
    journalCacheBytes: 32 * MIB,
    derivedCacheBytes: 16 * MIB,
    controlMmapBytes: 32 * MIB,
    journalMmapBytes: 64 * MIB,
    derivedMmapBytes: 32 * MIB,
    timelineHotLanes: 16,
    timelineSummaryEntries: 256,
    expandedRowCacheEntries: 64,
    expandedRowCacheBytes: 16 * MIB,
    parsedTranscriptBytes: 64 * MIB,
    execWorkerIdleMs: 120_000,
    walWorkerIdleMs: 120_000,
    idleTrimMs: 5 * 60_000,
    managedSoftLimitBytes: 384 * MIB,
    steadyFootprintBytes: 512 * MIB,
    v8MaxOldSpaceMb: 0,
  },
  lite: {
    controlCacheBytes: 4 * MIB,
    journalCacheBytes: 6 * MIB,
    derivedCacheBytes: 2 * MIB,
    controlMmapBytes: 0,
    journalMmapBytes: 0,
    derivedMmapBytes: 0,
    timelineHotLanes: 4,
    timelineSummaryEntries: 32,
    expandedRowCacheEntries: 16,
    expandedRowCacheBytes: 4 * MIB,
    parsedTranscriptBytes: 16 * MIB,
    execWorkerIdleMs: 15_000,
    walWorkerIdleMs: 0,
    idleTrimMs: 2 * 60_000,
    managedSoftLimitBytes: 128 * MIB,
    steadyFootprintBytes: 160 * MIB,
    v8MaxOldSpaceMb: 192,
  },
} as const;

/** Database storage layout, compression, compaction and incremental reclaim budgets (docs/guide/performance.md §3.7). */
export const STORAGE_BUDGET = {
  /** Largest event payload kept inline in `journal_events` before spilling to CAS blobs (fits within one 4 KiB SQLite page). */
  journalInlineBytes: 2 * KIB,
  /** Maximum characters kept per preview field in an inline envelope of an oversized journal event. */
  journalPreviewChars: 512,
  /** Minimum blob payload size worth running Zstd on; smaller payloads stay raw. */
  blobCompressMinBytes: 512,
  /** Maximum JSON blob payload size compressed with the built-in static Zstd dictionary (`zstd-d1`); larger blobs use standard Zstd. */
  blobDictMaxBytes: 16 * KIB,
  /** Compressed blobs at or above this size live as immutable files under `blobs/aa/<hash>.<codec>` instead of SQLite pages. */
  blobExternalBytes: 128 * KIB,
  /**
   * Images a conversation's tools returned, kept as its own blobs so a row still shows one after the file moved
   * (`journal/tool-images.ts`). Past this total per conversation, further images keep only their path.
   */
  toolImageSessionBytes: 512 * MIB,
  /** Maximum characters indexed for a `tool` call row in `message_index` / FTS5. */
  toolIndexChars: 256,
  /** Ceiling on total folded row payload bytes kept in `derived.db` (`timeline_rows`); oldest idle sessions evict first past this cap. */
  timelineMaxBytes: 256 * MIB,
  /** Latest full `session` snapshot events retained per conversation in L0 `events`. */
  sessionSnapshotsKept: 5,
  /** SQLite per-role page cache size in bytes (L0 control, L1 journal, L2 derived). */
  controlCacheBytes: 16 * MIB,
  journalCacheBytes: 32 * MIB,
  derivedCacheBytes: 16 * MIB,
  /** SQLite per-role memory-mapped I/O ceiling in bytes on disk-backed databases. */
  controlMmapBytes: 32 * MIB,
  journalMmapBytes: 64 * MIB,
  derivedMmapBytes: 32 * MIB,
  /** Free pages threshold (per database) before background maintenance runs incremental vacuum. */
  vacuumMinFreePages: 256,
  /** Maximum pages reclaimed per incremental vacuum step, so maintenance never blocks the event loop. */
  vacuumStepPages: 2_000,
  /** Maximum on-demand expanded truncated row payloads cached in memory (LRU). */
  expandedRowCacheEntries: 64,
  /** Maximum total bytes of on-demand expanded truncated row payloads cached in memory. */
  expandedRowCacheBytes: 16 * MIB,
  /** Minimum age (ms) after supersession before non-draft journal revisions are stripped by background maintenance. */
  supersededLagMs: 60_000,
  /** Archived conversations older than this (days) have oversized tool text outputs eligible for head+tail cold trimming. */
  archivedTrimDays: 30,
  /** Unarchived inactive conversations older than this (days) also become eligible for cold tool text output trimming. */
  inactiveTrimDays: 90,
  /** Age limit (days) for cold tool output trimming in idle member conversations, also bounded by recorded consolidation coverage. */
  assistantTrimDays: 14,
  /** Bytes kept at the head and tail (combined) when trimming an oversized archived/inactive tool output blob. */
  archivedTrimKeepBytes: 32 * KIB,
} as const;

/**
 * A warm Agent resource held for a new session's first message (`WarmPool` in the plugin kit,
 * docs/PLUGIN_ARCHITECTURE.md「预热」). One per Agent; a page asks for it, renews it and releases it.
 */
export const PREWARM_BUDGET = {
  /** A page asks this long after it shows the choice, so a page passed through starts nothing. */
  startDelayMs: 700,
  /** How often an open page renews it. */
  renewMs: 30_000,
  /** Unrenewed this long, it ends: three renewals missed. */
  leaseMs: 90_000,
  /** A start not ready by then fails. */
  readyTimeoutMs: 60_000,
  /** After a failed start, the same configuration is not tried again for this long. */
  failureBackoffMs: 5_000,
  /** A session waits at most this long for one still starting, then starts its own. */
  takeWaitMs: 15_000,
  /** A pane that is starting is read at most this often, and only after it printed. */
  screenReadMs: 120,
} as const;

/**
 * The Cursor API front's answers to cursor-agent's startup queries (`plugins/riffet/cursor/backend/api-cache.ts`).
 * Memory only, dropped when the backend closes; past either cap the least recently used goes.
 */
export const CURSOR_API_CACHE_BUDGET = {
  maxEntries: 64,
  maxBytes: 4 * MIB,
  /** An answer older than this is not served; the start waits for a fresh one. */
  maxStaleMs: 24 * 60 * 60_000,
  /** An access token with more than this left is handed out again; above the CLI's own five-minute renewal. */
  tokenReuseMarginMs: 15 * 60_000,
} as const;

/** Shared decoded-message cache and idle SQLite handle lifetime across Cursor `ChatReader` instances. */
export const CURSOR_CHAT_CACHE_BUDGET = {
  maxEntries: 512,
  maxBytes: 16 * MIB,
  /** Close a shared read-only `store.db` handle after this long without reads even if a caller did not close it. */
  idleDbCloseMs: 60_000,
  /** Shared handles kept open with no reader attached, so the next poll reuses them; least recently used closes first. */
  maxIdleDbs: 16,
  /**
   * SQLite busy timeout for reads on the server's main thread; a read that times out is retried on the next poll.
   * Several chats are read in one tick, so this stays well under `loop-health`'s 250 ms stall threshold.
   */
  busyTimeoutMs: 50,
} as const;

/**
 * Cursor plugin read/process ceilings outside the shared chat cache: transcript step bytes, the in-memory
 * followed-store byte cap, cursor-agent CLI output and the `lsof`/`/proc` probe buffer.
 */
export const CURSOR_RUNTIME_BUDGET = {
  stepBytes: 4 * MIB,
  transcriptEventBytes: 4 * MIB,
  cliOutputBytes: 2 * MIB,
  openStoreProbeBytes: 4 * MIB,
} as const;

/** Antigravity plugin (`plugins/riffet/antigravity`): bridge/config file reads, loopback RPC frames and transcript records. */
export const ANTIGRAVITY_BUDGET = {
  bridgeJsonBytes: 4 * MIB,
  configFileBytes: 4 * MIB,
  rpcResponseBytes: 256 * MIB,
  rpcFrameBytes: 256 * MIB,
  rpcRequestBytes: 4 * MIB,
  transcriptRecordBytes: 256 * MIB,
  cursorBytes: 32 * MIB,
} as const;

/** Browser plugin (`plugins/riffet/browser`): live views and the shared start page. */
export const BROWSER_PLUGIN_BUDGET = {
  snapshotChars: 60_000,
  snapshotEntries: 6,
  snapshotRows: 500,
  screenshotMarks: 100,
  screenshotEdge: 1024,
  screenshotRegionEdge: 2048,
  screenshotBaselineBytes: 4 * MIB,
  diagnosticEntries: 200,
  diagnosticChars: 4000,
  bodyCaptureBytes: 64 * KIB,
  sourceMapBytes: 4 * MIB,
  traceDurationMs: 60_000,
  profilesPerSession: 8,
  flowsPerSession: 16,
  flowBytes: 32 * KIB,
  readChars: 4000,
  actionSteps: 30,
  bookmarks: 100,
  history: 500,
  closed: 20,
  urlChars: 2048,
  titleChars: 200,
  /** Maximum encoded PNG bytes per entry after normalization. */
  iconBytes: 4096,
  iconInputBytes: 512 * KIB,
  iconCacheBytes: 64 * MIB,
  recentSites: 5,
  suggestions: 5,
  historyPageSize: 50,
  viewerBufferBytes: 2 * MIB,
  /** Sharp `limitInputPixels` for one screenshot before it is resized. */
  screenshotInputPixels: 128 * MIB,
} as const;

/** Droid plugin (`plugins/riffet/droid`): JSON-RPC frame ceiling and transcript pull window sizes. */
export const DROID_BUDGET = {
  frameBytes: 64 * MIB,
  pullBytes: 4 * MIB,
  tailBytes: MIB,
} as const;

/** The Grok Build session store (`session.sqlite`): decoded-message cache, idle handle lifetime and the change poll. */
export const GROK_SESSION_BUDGET = {
  maxEntries: 512,
  maxBytes: 16 * MIB,
  /** Close a shared read-only handle after this long without reads; a fresh open recovers the WAL index again. */
  idleDbCloseMs: 60_000,
  /** Handles kept open with no reader attached; least recently used closes first. */
  maxIdleDbs: 16,
  /** SQLite busy timeout on the server's main thread; a read that times out is retried on the next poll. */
  busyTimeoutMs: 50,
  /** How often `watch` compares the size and mtime of `session.sqlite` and its `-wal` (the main file does not move mid-turn). */
  watchPollMs: 500,
  /** How long one read holds the event loop before it commits what it read and lets it turn. */
  sliceMs: 40,
} as const;

/** Extra scrollback rows read only when a visible Cursor approval needs its preview or batch header. */
export const CURSOR_APPROVAL_SCROLLBACK_ROWS = 128;

/**
 * Claude's answer read off its terminal while the CLI draws it (`apps/server/src/backends/claude/live/`). Only while a turn
 * this service watched open runs; nothing is kept past the last few turns.
 */
export const CLAUDE_LIVE_SCREEN_BUDGET = {
  /** Rows read back per look, scrollback included: an answer taller than this is not drafted. */
  tailRows: 2_000,
  /** A pane is looked at most this often, however much it prints. */
  readMs: 250,
  /** Turns whose committed text is remembered, to tell an answer already written from one in flight. */
  turns: 4,
  /** A draft less than this percent of which is in its transcript text is reported, at most once per `reportMs` per session. */
  driftPercent: 90,
  reportMs: 10 * 60_000,
} as const;

/** Checking for a newer Riffet release (docs/UPDATE.md「提示」). */
export const UPDATE_CHECK_BUDGET = {
  /** A check result is reused this long by the CLI, the server and every client; a check runs out of band once it is older. */
  cacheHours: 24,
  /** A failed check, or one already started by another reader, is not repeated sooner than this. */
  retryMinutes: 30,
  /** A client open this long asks the server again (the server answers from its cache). */
  clientRefreshHours: 6,
  /** Largest CHANGELOG read for release notes. */
  changelogBytes: 2 * MIB,
  /** How long reading the CHANGELOG may take. */
  changelogReadMs: 10_000,
} as const;

/** Processes the server starts for conversations, and how long they may stay (docs/guide/performance.md §3.10). */
export const AGENT_PROCESS_BUDGET = {
  /** A conversation's CLI unused this long, with nothing retaining it, is stopped; `AppSettings.idleReclaimMinutes` overrides it. */
  idleMinutes: 360,
  /** Under memory pressure the idle threshold is divided by this. */
  pressureIdleDivisor: 2,
  /** Resident memory of all conversation CLIs together; past it the least recently used are stopped. `AppSettings.maxAgentMemoryMb` overrides it. */
  memoryBytes: 4 * 1024 * MIB,
  /** The memory budget never takes a CLI used more recently than this. */
  memoryMinIdleMinutes: 30,
  /** A CLI launched this recently is left alone: Claude Code reads a quick exit as a crashed launch. */
  minLaunchAgeMinutes: 10,
  /** How often the reclaimer passes. */
  passMinutes: 5,
  /** Droid and Pi stop their own process after this long without work (their busy state lives in the runtime). */
  headlessIdleMinutes: 10,
  /** The DSH bridge, shared by every DSH conversation, stops after this long without one. */
  bridgeIdleSeconds: 30,
  /** A service whose state directory is in the system temp directory exits after this long without a request or a running turn. */
  tempInstanceIdleMinutes: 240,
  /** An unreachable `riffet-mux` host or session is at least this old before it is ended: creating one saves its record after. */
  orphanGraceMinutes: 10,
} as const;

/** The Grok Build plugin's runtime (`plugins/riffet/grok`): how often it reads a session's hook drops and pane, and how long a stop or a send waits for the CLI. */
export const GROK_RUNTIME_BUDGET = {
  /** While a turn runs or the CLI starts. */
  activePollMs: 500,
  /** An idle session: hook drops are still read, the pane only to notice a dialog. */
  idlePollMs: 3_000,
  /** Hook drops handled per read; the rest wait for the next one. */
  dropsPerRead: 200,
  /** A send waits this long for a starting CLI before it hands the message back to the queue. */
  readyWaitMs: 45_000,
  /** After Enter, how long a send counts as in flight while the CLI has not reported the prompt. */
  pendingInputMs: 20_000,
  /** A permission notification stands for the approval card this long after the card leaves the screen. */
  permissionHintMs: 3_000,
  /** After Ctrl+C, how long the turn's end hook is waited for. */
  interruptConfirmMs: 6_000,
  /** Two Ctrl+C within this quit the CLI, so a second stop waits it out. */
  interruptGapMs: 1_500,
  /** Turn outcomes kept per session, in memory and in its log file; older ones are dropped. */
  outcomesInMemory: 2_048,
} as const;

/** Per installed plugin process, including its optional Linux user scope. */
export const PLUGIN_SANDBOX_BUDGET = {
  heapMb: 256,
  probeTimeoutMs: 10_000,
  linuxMemoryMaxBytes: 512 * 1024 * 1024,
  linuxCpuQuotaPercent: 100,
} as const;

/** Per-plugin outbound proxy, including clients that have yet to send a complete request. */
export const PLUGIN_EGRESS_BUDGET = {
  connections: 32,
  headerBytes: 16 * 1024,
  tunnels: 8,
  idleMs: 30_000,
  headerMs: 10_000,
  connectMs: 10_000,
  connectAttemptMs: 1_000,
  /** Shared by all plugins in the host. Leave room in the default libuv thread pool for other work. */
  dnsLookups: 2,
  dnsQueue: 32,
  textDefaultBytes: 1024 * 1024,
  textMaxBytes: 4 * 1024 * 1024,
  textDefaultTimeoutMs: 15_000,
  textMaxTimeoutMs: 30_000,
} as const;

/** Approvals plugins put in the inbox (`host.approvals`, docs/TASK-BOARD.md §7). */
export const PLUGIN_APPROVAL_BUDGET = {
  /** Open at once per plugin; a further request throws until one is decided, withdrawn or expires. */
  openPerPlugin: 20,
  /** Buttons on one approval. */
  actions: 4,
  idChars: 128,
  titleChars: 200,
  bodyChars: 4_000,
  labelChars: 40,
} as const;

/** Plugin commands run from a message's menu (docs/PLUGIN_ARCHITECTURE.md「消息菜单」). */
export const PLUGIN_COMMAND_BUDGET = {
  /** Longest message a client sends with a command; a longer message lists no plugin items. */
  messageChars: 48_000,
  /** Longest `text` a command answers; a longer one is refused as an invalid result. */
  resultChars: 96_000,
  /** What `riffet.translate` keeps of its translations for reuse, counted in characters of source and result; the oldest go first. */
  translationCacheChars: 2_000_000,
  /** `text` results a client keeps shown under their messages, in memory and across conversations; the oldest go first. */
  keptResults: 64,
} as const;

/** Structured data queries from an isolated plugin view (docs/PLUGINS.md). */
export const PLUGIN_QUERY_BUDGET = {
  requestBytes: 64 * KIB,
  resultBytes: MIB,
  timeoutMs: 30_000,
} as const;

/** The largest web entry script an isolated plugin view fetches and verifies (`apps/web/src/plugins/isolated/entry.ts`). */
export const PLUGIN_ENTRY_BUDGET = {
  webEntryBytes: 8 * MIB,
} as const;

/** Plugin package archives (`packages/plugin-api/src/package-files.ts`): the tar.gz input and its total unpacked size. */
export const PLUGIN_PACKAGE_BUDGET = {
  /** A package, Agent or view icon, whether served from disk or included in a plugin index. */
  iconBytes: 64 * 1024,
  archiveBytes: 32 * MIB,
  unpackedBytes: 96 * MIB,
} as const;

/** Default retained stdout/stderr for `runProcess` when a caller sets no `maxOutputBytes`, and the cap the direct Claude extension/slash probes use. */
export const PROCESS_KIT_BUDGET = {
  defaultOutputBytes: 8 * MIB,
} as const;

/** Host-to-plugin-child line protocol (`plugins-host/process.ts`): one JSON message may not grow past this. */
export const PLUGIN_HOST_BUDGET = {
  maxMessageChars: 8 * MIB,
} as const;

/** Plugin indexes the server reads (docs/PLUGINS.md「插件市场」). */
export const PLUGIN_MARKET_BUDGET = {
  /** Sources a user may add; the built-in one is not counted. */
  maxSources: 16,
  /** Largest index document read; a bigger one makes its source fail, not the others. */
  indexBytes: 16 * MIB,
  /** How long a read index, or a failed read, is reused; installs check content against the index either way. */
  cacheMs: 60_000,
  /** Automatic attempts per source are spaced a day apart, including after a failed read. */
  updateCheckMs: 24 * 60 * 60 * 1000,
  /** Only installed package versions and check times are retained between restarts. */
  updateCheckBytes: 256 * 1024,
  /** Indexes read at the same time. */
  concurrentReads: 4,
  /** How long one index read may take. */
  readMs: 10_000,
  /** How long listing every source may take; a source not read by then is reported as not read, the others are listed. Below the clients' market timeout. */
  listMs: 15_000,
} as const;

/** Dictation (docs/VOICE.md §8): one recording, the server's hold on it, and the local recognizer's worker. */
export const DICTATION_BUDGET = {
  /** Longest recording; at it the server finishes as if asked. Also what a client keeps of a recording for a retry. */
  maxDurationMs: 5 * 60_000,
  /** Largest audio frame, 100 ms of 16 kHz PCM16; a larger one closes the connection. */
  frameBytes: 3_200,
  /** Dictation connections one user holds at once. */
  maxConnectionsPerUser: 2,
  /** A dictation with no audio for this long is finished. */
  idleTimeoutMs: 30_000,
  /** A local recognizer's worker process exits after this long without a dictation. */
  workerIdleMs: 10 * 60_000,
  /** One request to a remote transcription service. */
  remoteTimeoutMs: 60_000,
  /** From the end of a recording to its text; past it the dictation fails and can be retried. */
  finishTimeoutMs: 2 * 60_000,
} as const;

/** The model picker's memory: the provider→model record in settings and what a client keeps to paint at once. */
export const MODEL_PICKER_BUDGET = {
  /** Supplemental figures on one line, and per-label length in each language. */
  summaryItems: 2,
  summaryLabelChars: 48,
  /** Maximum detail rows per collection in a cached account reading. */
  accountRows: 100,
  /** Providers per agent whose last model the server remembers (`NativeBackendDefaults.profileModels`); the oldest goes first. */
  rememberedProviders: 32,
  /** Model lists and quota readings a client keeps across restarts, each; the least recently read goes first. */
  storedScopes: 32,
  /** A kept model list or quota reading older than this is not shown; a newer one shows while the fresh read runs. */
  storedMaxAgeMs: 24 * 60 * 60_000,
} as const;

/** Projects whose last linked-server pick a client remembers for its next conversation there; the oldest goes first. */
export const TOOL_PICKER_BUDGET = { rememberedProjects: 32 } as const;

/** The side panel's tabs, kept per project in this browser: how many projects, and how many tabs each. */
export const PANEL_TABS_BUDGET = { rememberedProjects: 32, tabsPerProject: 24 } as const;

/** One conversation's Agent messaging another that is already running (docs/SESSION-MESSAGES.md). */
export const SESSION_MESSAGE_BUDGET = {
  /** Longest message. */
  messageChars: 20_000,
  /** Messages one conversation may send between two messages of the owner's: two Agents replying to each other stop there. */
  autonomous: 12,
} as const;

/** IM messages read back from a chat (docs/design/channels.md「读取聊天」): quotes, forwarded bundles, thread catch-up, im_history. */
export const CHANNEL_READ_BUDGET = {
  /** Forwarded bundles inside forwarded bundles expanded; deeper ones stay a mark. */
  forwardDepth: 4,
  /** Messages one expanded message keeps, nested bundles included; the rest is counted as left out. */
  forwardMessages: 200,
  /** Messages of the thread or shared chat caught up with one inbound message, and pages read to find them. */
  catchUpMessages: 50,
  catchUpPages: 4,
  /** Messages im_history returns per call: by default and at most. */
  pageDefault: 20,
  pageMax: 50,
  /** Characters of read material that go in the prompt; longer material goes in a Markdown attachment. */
  inlineChars: 6_000,
  /** Characters of read material kept for one inbound message or tool call; the rest is cut with a mark. */
  materialChars: 200_000,
  /** Images and files of quoted, forwarded or caught-up messages attached to one inbound message. */
  materialFiles: 8,
  /** Images im_message returns inline, and files (images included) it saves for the Agent to open. */
  toolImages: 4,
  toolFiles: 8,
  /** Largest file fetched from the platform, matching the inline attachment limit; a bigger one is not downloaded. */
  fileBytes: 24 * 1024 * 1024,
  /** People whose display names are kept, and how long a chat's member list stays fresh. */
  names: 2_000,
  nameWaitMs: 1_200,
  memberListTtlMs: 60 * 60_000,
} as const;

/** Local files an IM bot's answer names and sends with it (docs/design/channels.md「出站」的「图片与文件」). */
export const CHANNEL_SEND_BUDGET = {
  /** Finished cards awaiting a confirmed outcome. Active turns are never evicted. */
  correctionCards: 64,
  correctionTtlMs: 24 * 60 * 60_000,
  /** Images shown in one answer, and files sent after it; the rest stay as written. */
  images: 10,
  files: 5,
  /** The platform's upload limits (Feishu: 10 MB per image, 30 MB per file). */
  imageBytes: 10 * 1024 * 1024,
  fileBytes: 30 * 1024 * 1024,
  /** Longest edge of an image sent; a larger one is shrunk first, as the Web shows it. */
  imageEdgePx: 1_600,
  /** How long the final answer waits for its images; the ones not uploaded by then stay out. Files go after the answer. */
  imageWaitMs: 30_000,
} as const;

/** IM bot access requests of people who are not bound yet (docs/design/channels.md「承接与规则」); kept in memory only. */
export const CHANNEL_ACCESS_BUDGET = {
  /** How long a request waits, and how long the same person is not asked again. */
  requestTtlMs: 24 * 60 * 60_000,
  /** Requests waiting at once and people remembered as asked; the oldest goes first. */
  requests: 100,
} as const;

/** Multi-model discussions: stored list cap, input text caps, and per-speech turn limits. */
/** One conversation's Agent calling another (docs/AGENT-CALLS.md). */
export const AGENT_CALL_BUDGET = {
  /** Agents one message may @-mention. */
  mentions: 3,
  /** Default and maximum foreground waits for agent_call and agent_wait. */
  waitDefaultSeconds: 45,
  waitMaxSeconds: 300,
  /** Time left for reading, serializing and returning the answer before the caller times out. */
  waitClientMarginSeconds: 15,
  /** MCP SDK request timeout assumed for backends without an explicit tool timeout. */
  mcpToolTimeoutDefaultSeconds: 60,
  /** Single tool request on the shim and configurable backends, including 300 s device calls. */
  mcpToolTimeoutSeconds: 330,
  /** Longest request a caller may send. */
  promptChars: 100_000,
  /** Longest answer handed back; the rest stays in the called conversation. */
  answerChars: 24_000,
  /** Longest answer injected inline when steering a busy caller; longer answers point to `agent_read`. */
  steerAnswerChars: 4_000,
  /** Default and maximum characters returned by one `agent_read` page. */
  readDefaultChars: 24_000,
  readMaxChars: 48_000,
  /** How long `agent_list` waits on one provider's model list or quota before leaving it out. */
  readMs: 5_000,
  /** The line a call card shows of the work in progress. */
  latestChars: 240,
  /** How often a client asks for its calls while one of them is running and shown. */
  cardPollMs: 2_000,
  /** Initial and maximum backoff between retries of a background result delivery. */
  deliveryRetryBaseMs: 2_000,
  deliveryRetryMaxMs: 60_000,
  /** Maximum wait for timeline folding to catch up after a called run completes before delivering an empty answer. */
  answerSettleMs: 2_000,
  /** Tail rows scanned backward when falling back from turnText to the last assistant message of a turn. */
  answerFallbackRows: 100,
  /** Grace window after an MCP disconnect to recognize a concurrent caller-turn stop. */
  abortGraceMs: 100,
} as const;

export const COUNCIL_BUDGET = {
  /** Discussions kept in the store; older ones are pruned on create. */
  keptDiscussions: 100,
  /** Longest topic / proposition text accepted on create. */
  topicChars: 4_000,
  /** Longest document text accepted for review. */
  documentChars: 64_000,
  /** Paragraphs a review document is split into at most. */
  documentParagraphs: 40,
  /** Longest reader supplement. */
  supplementChars: 4_000,
  /** Supplements one discussion keeps. */
  supplements: 20,
  /** Seats per discussion, judge or moderator included. */
  seats: 7,
  /** Rounds a debate may run. */
  minRounds: 2,
  maxRounds: 6,
  /** A speech is a turn of its seat's Agent, tools included; it is stopped after this long. */
  speechTimeoutMs: 15 * 60_000,
  /** The follow-up turn in which a seat records its notes as JSON. */
  recordTimeoutMs: 3 * 60_000,
  /** Rows of one speech's turn sent to a reader who opens it. */
  speechRows: 400,
  /** Deleting a discussion waits this long for a seat's turn to stop before giving up on its conversation. */
  removeWaitMs: 30_000,
} as const;

/** Integrity checks of the databases that cannot be rebuilt (`storage/integrity.ts`). */
export const INTEGRITY_BUDGET = {
  /** The background `quick_check` of `workbench.db` and `journal.db` starts this long after the server has started. */
  startDelayMs: 60_000,
  /** Most distinct `journal_events.blob_ref` hashes looked up in `blobs` by one run. */
  maxBlobRefs: 500_000,
  /** Most `blobs` rows tested for being referenced by one run. */
  maxBlobRows: 500_000,
  /** Most conversation ids compared across databases by one run. */
  maxSessionIds: 200_000,
  /** The worker is stopped after this long; `journal.db` of several gigabytes takes about 7 s. */
  timeoutMs: 10 * 60_000,
} as const;

/** Message search over `derived.db` (`store.ts#searchIndexedMessages`). */
export const MESSAGE_SEARCH_BUDGET = {
  /**
   * A query the trigram index cannot answer (under three characters, or holding a wildcard) reads at
   * most this many of the newest indexed messages across all conversations. It runs synchronously on
   * the main thread: measured at about 100 ms for 316,000 rows read through the time index, so this
   * bounds the stall near 150 ms and leaves an index of ordinary size searched in full.
   */
  scanRows: 500_000,
} as const;

/** Plugin detail page sections and subpages (docs/design/system/plugins.md §6.3, §6.5). */
export const PLUGIN_PAGE_BUDGET = {
  /** UTF-16 code units returned for a text field and accepted when saving a multiline field. */
  textChars: 4_096,
  /** Extension-point rows shown inline before linking to a full-list subpage. */
  summaryRows: 5,
  /** List → object → object-specific settings, below the root page. */
  subpageDepth: 3,
  /** Row count above which a subpage adds a local filter input. */
  filterThreshold: 12,
  /** Characters of a subpage path (`PluginPageContext.path`). */
  pathChars: 256,
} as const;

/** Outlines plugin views declare as their icon (`VIEW_ICON_ROUTE`), as the web client keeps them. */
export const PLUGIN_VIEW_ICON_BUDGET = {
  /** Views whose outline is kept, in memory and in local storage. */
  entries: 64,
  /** Shapes taken from one outline; a file with more is drawn with the fallback glyph. */
  shapes: 64,
  /** Outlines the server keeps as path data (`?format=paths`), by content digest; the oldest is dropped beyond this. */
  serverCacheEntries: 256,
} as const;

/** Server links (docs/SERVER-LINKS.md §6). */
export const LINK_BUDGET = {
  /** A link string is accepted this long after it was made, once. */
  inviteTtlMs: 5 * 60_000,
  /** Single-use browser sign-ins per peer, held in memory only. */
  webLoginTtlMs: 60_000,
  pendingWebLogins: 8,
  /** Link strings waiting to be used at once; the oldest is dropped beyond this. */
  pendingInvites: 8,
  /** A tunnel's TLS handshake and its first control exchange must finish within this. */
  handshakeMs: 10_000,
  /** Tunnels not yet tied to a link (a handshake, or a join in progress) open at once; more are closed at once. */
  pendingTunnels: 16,
  /** HTTP/2 ping on each live tunnel; this many unanswered in a row drop it. */
  pingMs: 15_000,
  missedPings: 3,
  /** The dialing side retries a dropped tunnel with exponential backoff between these. */
  reconnectMinMs: 1_000,
  reconnectMaxMs: 60_000,
  /**
   * HTTP/2 session memory per tunnel, in megabytes. Node's default of 10 resets a stream while a large upload is in
   * flight (measured in `scripts/probe-link-tunnel.ts`); this covers the 36 MB request body limit with room.
   */
  sessionMemoryMb: 64,
  /** A forwarded WebSocket message, either way; a session stream frame stays far below it. */
  relayMessageBytes: 64 * 1024 * 1024,
  /** Messages a browser sends before the peer has answered the upgrade. */
  relayPendingBytes: 4 * 1024 * 1024,
  /** One tunnel WebSocket frame; each write is split below the receiving server's 256 KB payload limit. */
  tunnelFrameBytes: 128 * 1024,
  /** What the dialing side accepts from the tunnel WebSocket in one message. */
  tunnelMessageBytes: 4 * 1024 * 1024,
  /** Bytes a relayed WebSocket may have waiting for a slow receiver; past it the relay closes with 1013, as the terminal socket does. */
  relayBufferBytes: 8 * 1024 * 1024,
  /** A control request inside the tunnel (hello, join, state, remove). */
  controlBytes: 64 * 1024,
  /** Maximum JSON response body accepted by `requestJsonOver` across a link tunnel. */
  controlResponseBytes: 2 * 1024 * 1024,
  /** Forwarded connections open on one tunnel at once; more are refused with 503. */
  maxStreams: 256,
  /** A control request inside the tunnel (hello, state, remove) gives up after this. */
  controlMs: 10_000,
  /** Entries of the record of what a peer did here, per link; the oldest is dropped beyond this. */
  auditEntries: 200,
  /** A peer's name, as it reports it. */
  nameChars: 64,
  /** A server's short local alias (`^[a-z0-9][a-z0-9._-]{0,31}$`) for CLI and multi-server labels. */
  aliasChars: 32,
  /** A one-line local note describing what a linked server is for. */
  noteChars: 120,
  /** Maximum characters of one command sent to `POST /api/remote/exec` or `POST /api/remote/jobs`. */
  execCommandChars: 16_384,
  /** Default and maximum wall-clock timeout for legacy synchronous `POST /api/remote/exec`. */
  execTimeoutDefaultMs: 60_000,
  execLegacyTimeoutMaxMs: 10 * 60_000,
  /** Default and maximum foreground wait for `remote_exec` / `remote_wait` (strictly below the 330 s MCP shim cap). */
  execWaitDefaultMs: 45_000,
  execWaitMaxMs: 270_000,
  /** Default and maximum remote job lifetime (`POST /api/remote/jobs`, docs/REMOTE-EXEC.md). */
  execJobTimeoutDefaultMs: 10 * 60_000,
  execTimeoutMaxMs: 60 * 60_000,
  /** Combined stdout + stderr byte cap returned by legacy `POST /api/remote/exec`; output past it is truncated. */
  execOutputBytes: 256 * 1024,
  /** Inline preview byte budget (head + tail) returned by `POST /api/remote/jobs` and `wait`. */
  execInlinePreviewBytes: 16 * 1024,
  /** Tail preview character budget included in an idle remote-job completion message. */
  execDeliveryPreviewChars: 4_000,
  /** Tail preview character budget injected inline when steering a running conversation; longer output points to `remote_read`. */
  execSteerPreviewChars: 2_000,
  /** Default and maximum bytes returned by one `GET /api/remote/jobs/:id/log` call. */
  execReadDefaultBytes: 32 * 1024,
  execReadMaxBytes: 128 * 1024,
  /** Maximum on-disk framed spool bytes kept for one remote job before rolling/truncating. */
  execJobMaxLogBytes: 64 * 1024 * 1024,
  /** Total on-disk spool bytes across all remote jobs on one server; oldest finished jobs are evicted first. */
  execJobTotalSpoolBytes: 512 * 1024 * 1024,
  /** How long finished remote job metadata and logs stay readable after exit. */
  execJobRetentionMs: 30 * 60_000,
  /** Concurrent remote commands / interactive shells allowed on one server at once. */
  execConcurrent: 16,
  /** Concurrent active remote jobs allowed from one linked peer at once. */
  execConcurrentPerLink: 6,
  /** Maximum active + recently finished remote jobs tracked in memory on one server. */
  execMaxJobsTracked: 64,
  /** Bounds for optional environment overrides and one-shot stdin on `POST /api/remote/jobs`. */
  execEnvMaxEntries: 64,
  execEnvMaxBytes: 32 * 1024,
  execStdinMaxBytes: 256 * 1024,
  /** Maximum bytes transferred in one `remote_transfer` file push/pull over the link tunnel. */
  fileTransferMaxBytes: 512 * 1024 * 1024,
  /** Bounds for one `remote_sync` 2-RTT directory delta sync over the link tunnel. */
  syncMaxFiles: 50_000,
  syncHashConcurrency: 8,
  syncMaxTransferBytes: 1024 * 1024 * 1024,
  /** How long `GET /api/remote/info` caches discovered developer toolchains on the target server. */
  infoCacheTtlMs: 5 * 60_000,
  /** 设置 › 多机互联 rereads the links this often while it is open, to show a tunnel coming up or dropping. */
  settingsPollMs: 5_000,
  /**
   * On opening the workbench, how long the lists wait for a linked server of which nothing is kept yet, so a link to
   * one of its conversations can open; a slower server's lists arrive later.
   */
  firstListWaitMs: 3_000,
  /** A search across linked servers stops waiting for one that has not answered by then; the others' results stand. */
  searchWaitMs: 8_000,
} as const;

/** TLS on the server's own port (docs/TRANSPORT-SECURITY.md §3). */
export const TRANSPORT_BUDGET = {
  /** A new connection must send its first byte, and a TLS one finish its handshake, within this. */
  handshakeMs: 10_000,
} as const;

/** A browser's sign-in (docs/TRANSPORT-SECURITY.md §4). */
export const SESSION_COOKIE_BUDGET = {
  /** Over an encrypted connection. */
  secureMaxAgeSeconds: 30 * 24 * 60 * 60,
  /** Over plain HTTP from another machine, where the cookie can be copied off the network: it stops working sooner. */
  insecureMaxAgeSeconds: 24 * 60 * 60,
} as const;

/** The security record (docs/TRANSPORT-SECURITY.md §7), kept in `security-audit.jsonl` in the state directory. */
export const SECURITY_AUDIT_BUDGET = {
  /** Entries kept; past it the oldest drop when the file is next compacted. */
  entries: 2_000,
  /** The file is rewritten down to `entries` once it holds this many lines. */
  compactAt: 2_500,
  /** Entries one read returns. */
  pageEntries: 200,
  /** The same refusal (address, capability, route) is recorded once in this window. */
  repeatWindowMs: 60_000,
  /** Refusals remembered for `repeatWindowMs`; the oldest is forgotten beyond this. */
  repeatKeys: 512,
  /** A recorded command or value is cut to this many characters. */
  detailChars: 300,
} as const;

/** The session trace view (docs/TRACE.md): journal rows read as an index, and one row's whole payload on demand. */
export const TRACE_BUDGET = {
  /** Index rows one request answers by default, and at most. */
  pageRows: 2_000,
  maxPageRows: 5_000,
  /** Characters of the one-line text an index row carries; the rest is read with the row. */
  previewChars: 160,
  /** Largest payload one row read answers parsed; past it the payload is the head of its text, marked truncated. */
  detailBytes: 4 * MIB,
  /** Model requests the summary lists, newest first past this. */
  usageSteps: 5_000,
  /** Index rows a web view keeps for one lane; it stops reading at this and says so. */
  webRows: 120_000,
  /** Whole payloads a web view keeps for reopening, by count and by their JSON size. */
  webDetailEntries: 64,
  webDetailBytes: 24 * MIB,
  /** How often a view of a running conversation reads the rows written since its last read. */
  livePollMs: 2_000,
  /** Model requests one requests read lists for a lane, the newest kept past it. */
  requestRecords: 20_000,
  /** Distinct prompts (system and tools) one requests read keeps, the newest past it. */
  requestPrompts: 64,
  /** Characters of one injected message or system block; the rest is cut and marked. */
  requestTextChars: 256 * 1024,
  /** Characters of injected messages one requests read carries in all, the newest first; older ones keep their label only. */
  requestContextChars: 4 * 1024 * 1024,
  /** Candidate request-record bytes one trace scan parses. */
  requestFileBytes: 1024 * MIB,
  /** Retained request and prompt material for one trace response. */
  requestRetainedBytes: 12 * MIB,
} as const;

/** The code index of a project's declarations (`apps/server/src/workspace/symbols/`). */
export const CODE_INDEX_BUDGET = {
  /** Child processes that parse and write files while an index is built; each holds the grammars and one file's tree. */
  workers: 4,
  /** Files handed to a worker at once: it compares them with the index, parses what changed and writes it in one transaction. */
  batchFiles: 200,
  /** Files larger than this are listed but not parsed: generated code, not something to navigate. */
  fileBytes: 1 * MIB,
  /** Most source files one project's index covers; past it the rest are left out and the status says so. */
  maxFiles: 600_000,
  /** Indexes kept open at once; the least recently used one is closed past it. */
  openIndexes: 3,
  /** An open index nobody asked anything of for this long is closed, and its workers stopped. */
  idleCloseMs: 10 * 60_000,
  /** A watched index compares the project's files with itself again after this long: a pass stats every source file. */
  recheckMs: 5 * 60_000,
  /** A build or check runs only while a page watches the index: one watch keeps it going this long, and a build nobody renews is stopped. */
  watchMs: 15_000,
  /** Results of one symbol search, by default and at most. */
  searchResults: 50,
  maxSearchResults: 200,
  /** Declarations one outline returns. */
  outlineItems: 2_000,
  /** The worker that parses single files for outlines is stopped after this long without one. */
  outlineIdleMs: 60_000,
  /** Rows one search tier (exact, prefix, initials, contains) reads before ranking; the rest of a very common name is not considered. */
  candidateRows: 5_000,
  /** Declarations of one name that definition lookup considers. */
  definitionRows: 200,
  /** Files a member reference search reads at most when the word index names its candidates; a word in more files than this is searched with ripgrep instead. */
  referenceFiles: 20_000,
  /** Files changed since the last check that an index answer may add to its candidates (git diff against the checked commit, files dirty then, untracked files); more than this and the index is not trusted for that answer. */
  changedFiles: 2_000,
  /** `git diff` of the working tree against the index is given this long; on a timeout the answer is not narrowed by the index. */
  changedGitMs: 1_500,
  /** Comparing git's index with the checked commit walks every tracked file (a second on a monorepo) and only changes when the index does: it is redone, with this long, when the index file changed. */
  changedIndexMs: 15_000,
  /** Most output read from a `git diff` listing changed files; past it the list is not available. */
  changedListBytes: 16 * MIB,
  /** The changed-file list of a project is reused for this long. */
  changedTtlMs: 2_000,
  /** Files a worker parses before it is replaced, so its WebAssembly heap does not keep what a large index once needed. */
  workerRecycleFiles: 10_000,
} as const;

/** Native workspace path, full-text search and trigram index (`crates/riffet-index` & `apps/server/src/workspace/`). */
export const WORKSPACE_INDEX_BUDGET = {
  /** Maximum project path listings retained concurrently in memory (LRU). */
  maxCachedProjects: 4,
  /** Maximum active workspaces kept warm inside one `riffet-index` daemon (LRU). */
  maxWorkspaces: 4,
  /** Idle time (ms) before a workspace's in-memory path and delta overlay are evicted. */
  workspaceIdleMs: 10 * 60_000,
  /** Idle time (ms) with no active requests before the `riffet-index` daemon exits gracefully. */
  daemonIdleExitMs: 15 * 60_000,
  /** Maximum Linux inotify directory watches registered per workspace before gracefully degrading. */
  maxWatchesPerWorkspace: 65_536,
  /** Linux settle time for a single closed file, separate from multi-file bursts. */
  singleSaveMs: 4,
  /** Maximum file size (bytes) read by full-text search and trigram indexing. */
  maxFileBytes: 2 * MIB,
  /** MaxBuffer for one git/ripgrep file listing (`workspace/file-index.ts`). */
  listBufferBytes: 512 * MIB,
  /** Total file bytes one fallback content-search walk scans before reporting `budget`. */
  searchTotalBytes: 64 * MIB,
  /** Default full-text search timeout (ms). */
  searchTimeoutMs: 20_000,
  /** Maximum bytes per IPC frame on the `riffet-index` Unix socket. */
  maxFrameBytes: 32 * MIB,
  /** Delta + tombstone file count before background trigram segment compaction triggers. */
  compactDeltaFiles: 2_000,
} as const;

/** Read-only Git lookups for the code viewer (`apps/server/src/git/read.ts`): HEAD, a file at a commit, blame. */
export const GIT_READ_BUDGET = {
  /** `git rev-parse` and `symbolic-ref` for the head. */
  headMs: 10_000,
  /** One `cat-file` of a file at a commit; text past `FILE_BUDGET.previewTextBytes` is cut. */
  fileMs: 20_000,
  /** One `git blame` is killed past this; the request fails with `GIT_TIMEOUT` (a window of lines takes seconds on a monorepo, a whole file over a minute). */
  blameMs: 30_000,
  /** Lines one blame covers; a longer range is cut to this many from its start. */
  blameMaxLines: 400,
  /** Most output one blame is read for. */
  blameOutputBytes: 8 * MIB,
  /** Blames of one repository run one at a time; this many may wait behind the running one, a further request is refused. */
  blameWaiting: 8,
  /** Blame answers kept for scrolling back, by count and by size; the least recently used goes first, and an entry unused for `blameCacheTtlMs` is dropped. */
  blameCacheEntries: 64,
  blameCacheBytes: 2 * MIB,
  blameCacheTtlMs: 10 * 60_000,
} as const;

/** Team members and shared owner profile limits (docs/TEAM.md §8.2). */
export const TEAM_BUDGET = {
  memoryChanges: 100,
  memoryEditChars: 20_000,
  memoryChangeBatch: 12,
  memorySources: 20,
  memoryTopics: 200,
  memoryIndexLines: 150,
  memorySearchResults: 8,
  /** Maximum active (non-archived) members per server. */
  maxMembers: 24,
  /** Soft/enforced character cap on the cross-member global USER.md profile. */
  globalUserProfileChars: 1_000,
  /** Maximum background runs active across all members at once. */
  concurrentRuns: 3,
  /** Maximum concurrent background runs for a single member. */
  memberConcurrentRuns: 1,
  /** Open sub-tasks a member leading a task may have planned under it at once (docs/TEAM.md §4.3). */
  leaderOpenTasks: 8,
  /** Default 24-hour background run cap per member. */
  defaultDailyRuns: 30,
  /** Highest 24-hour background run cap a member may be configured to. */
  maxDailyRuns: 200,
  /** Maximum bytes of a member package file (`.riffet-member`), compressed and unpacked (docs/MEMBER-PACKAGES.md). */
  packageBytes: 8 * MIB,
  /** Maximum files in a member package. */
  packageFiles: 400,
} as const;

/** Model Chat (direct LLM workbench) limits (docs/QUICK-CHAT.md). */
export const MODEL_CHAT_BUDGET = {
  /** Maximum models dispatched in parallel for a single compare turn. */
  maxCompareModels: 3,
  /** Maximum serialized bytes for one redacted Wire request snapshot stored in session blobs. */
  maxWireBytes: 512 * KIB,
  /** Maximum pinned read-only context documents per Model Chat session. */
  maxPinnedDocs: 16,
  /** Maximum characters kept per pinned read-only context document. */
  maxPinnedDocChars: 200_000,
  /** Maximum characters kept in a manually edited or generated conversation summary. */
  maxSummaryChars: 16_000,
  /** Maximum buffered bytes on a Model Chat SSE response before dropping slow subscribers. */
  streamBackpressureBytes: 4 * MIB,
  /** Heartbeat interval for a Model Chat SSE stream. */
  streamHeartbeatMs: 15_000,
} as const;

/** Native revision history, capture and local IPC (docs/RIFFET-CHANGES.md). */
export const CHANGES_BUDGET = {
  maxFiles: 1_000_000, fileBytes: 16 * MIB, captureBytes: 256 * MIB, diffTextBytes: MIB,
  pageSize: 100, maxPageSize: 256, retentionDays: 30, storageBytes: 1024 * MIB,
  objectSyncWorkers: 4,
  maxClients: 16, maxPending: 64, maxWatches: 16, replayEvents: 512, replayPaths: 8192, replayBytes: 4 * MIB,
  gcIntervalMs: 6 * 60 * 60_000,
  undoFiles: 100, undoBytes: 4 * MIB, undoReceipts: 64,
  backupHoldMs: 300_000, leaseMs: 120_000, requestMs: 120_000, maxFrameBytes: WORKSPACE_INDEX_BUDGET.maxFrameBytes,
} as const;

/** Server-wide retention choices for the shared revision store. */
export const FILE_HISTORY_OPTIONS = {
  retentionDays: [7, CHANGES_BUDGET.retentionDays, 90],
  storageBytes: [512 * MIB, CHANGES_BUDGET.storageBytes, 5 * 1024 * MIB],
} as const;

/** Session outputs aggregation and per-file snapshots. */
export const OUTPUT_BUDGET = {
  /** Largest single file body persisted into session_blobs for exact net-diff & snapshot viewing. */
  snapshotMaxFileBytes: 2 * MIB,
  /** Cumulative snapshot blob bytes per session (full profile) before falling back to stats-only. */
  sessionSnapshotTotalBytes: 32 * MIB,
  /** Cumulative snapshot blob bytes per session (lite profile). */
  liteSessionSnapshotTotalBytes: 8 * MIB,
  /** Maximum output file entries carried in Sync v3 `hello.outputs` and `outputs` frames. */
  maxOutputs: 500,
  /** Bounded LRU cache entries for `(preHash, postHash)` net line-diff stats (full profile). */
  diffCacheEntries: 256,
  /** Bounded LRU cache entries for `(preHash, postHash)` net line-diff stats (lite profile). */
  liteDiffCacheEntries: 64,
  /** Maximum changed files captured per shell command in `WorkspaceObserver`. */
  maxObservedFiles: 200,
} as const;

/** Conversation share packages and the images they embed (`apps/server/src/shares`). */
export const SHARE_BUDGET = {
  /** Total uncompressed bytes of one share package. */
  packageBytes: 50 * MIB,
  /** Sharp `limitInputPixels` for one share image before optimization. */
  imageInputPixels: 64 * MIB,
} as const;

/** Desktop multi-pane workspace limits (docs/WORKSPACE-PANES.md). */
export const WORKSPACE_PANE_BUDGET = {
  /** Maximum panes mounted at once on desktop (left/right in landscape, top/bottom in portrait). */
  maxPanes: 2,
  /** Minimum visible width (px) for each pane in horizontal split before collapsing to single-pane switching. */
  minPaneWidthPx: 360,
  /** Minimum visible height (px) for each pane in vertical split before collapsing to single-pane switching. */
  minPaneHeightPx: 260,
  /** Maximum open tabs kept inside one pane. */
  maxTabsPerPane: 100,
  /** Recently closed tabs retained for reopen across panes. */
  closedTabsKept: 30,
} as const;

/** Recoverable reading and view state in one browser tab. */
export const WEB_NAVIGATION_BUDGET = {
  maxVisitSnapshots: 100,
} as const;

/** Multi-participant room turns inside a conversation. */
export const ROOM_BUDGET = {
  /** Maximum guest participants hosted inside one conversation. */
  maxParticipants: 8,
  /** Maximum leading addressees dispatched from one message. */
  maxTargetsPerSend: 4,
  /** Total character budget for a late-joining participant's initial tiered history snapshot. */
  historyChars: 8_000,
  /** Character cap for the latest turn's answer in a tiered history snapshot (head+tail preserved). */
  latestAnswerChars: 4_000,
  /** Character cap for the second-to-latest turn when room budget still permits full text. */
  recentAnswerChars: 1_500,
  /** Maximum characters included in one incremental `<room_updates>` block. */
  updateChars: 8_000,
  /** Maximum characters retained from one answer when relayed in `<room_updates>`. */
  turnAnswerChars: 4_000,
  /** Default characters returned by one `room_read` page. */
  readDefaultChars: 8_000,
  /** Maximum characters returned by one `room_read` page. */
  readMaxChars: 24_000,
  /** Maximum characters held in a streaming draft preview for an active room turn. */
  draftChars: 16_000,
  /** Maximum changed file paths attached to one relayed room turn. */
  changedFilesPerTurn: 30,
  /** Throttle window (ms) for streaming draft broadcasts on the room SSE stream. */
  draftBroadcastMs: 180,
} as const;

/** Native Markdown, code highlighting, and offline math layout engine (`crates/riffet-prose`). */
export const PROSE_BUDGET = {
  /** Largest raw Markdown input (bytes) accepted for one parse pass. */
  maxInputBytes: 2 * MIB,
  /** Maximum characters of one code block highlighted by the native tokenizer. */
  highlightMaxChars: 200_000,
  /** Lines per incremental code highlight slice when streaming or virtualizing long blocks. */
  codeSliceLines: 24,
  /** Bounded LRU cache entries and total bytes for decoded prose blocks. */
  blockCacheEntries: 512,
  blockCacheBytes: 1 * MIB,
  /** Maximum concurrent incremental streaming parse handles kept alive per engine instance. */
  streamHandlesMax: 64,
  /** Visible and raw character ceilings for share-image prose excerpts. */
  excerptVisibleChars: 12_000,
  excerptRawChars: 48_000,
  /** Maximum height and total pixel area for rasterized share-image prose exports. */
  shareMaxPixelsTall: 16_384,
  shareMaxPixelsArea: 12_000_000,
  /** Undo history retained in one image export editor. */
  shareUndoSteps: 64,
  /** Target reading measure in characters for Latin and CJK prose columns. */
  proseMeasureLatinChars: 72,
  proseMeasureCjkChars: 38,
  /** Maximum nesting depth for custom container directives and math AST recursion. */
  maxDirectiveDepth: 2,
  maxMathDepth: 32,
  /** Minimum and maximum throttle intervals (ms) while reparsing streaming assistant prose. */
  streamingThrottleMinMs: 100,
  streamingThrottleMaxMs: 1_000,
} as const;


/** Per plan/run bounds and history retained per project. */
export const WORKFLOW_BUDGET = {
  /** Per open editor. Keep coordinates in a range with reliable CSS pixel precision. */
  editorHistory: 64, canvasExtent: 1_000_000,
  importBytes: 2 * MIB,
  steps: 24, attempts: 64, parallel: 5, rounds: 4, keptRuns: 50, keptVersions: 20,
  promptChars: 12_000, answerChars: 8_000, definitions: 64, messages: 100, messageChars: 2_000,
  active: 8, historyPreviewChars: 240, pollMs: 3_000,
  /** Per-step wall-clock execution bounds (ms). */
  stepTimeoutMinMs: 1_000,
  stepTimeoutDefaultMs: 30 * 60_000,
  stepTimeoutMaxMs: 2 * 60 * 60_000,
  /** Bounded wait for timeline folding to catch up after a run finishes (ms). */
  answerSettleMs: 2_000,
  answerSettleIntervalMs: 150,
} as const;

/**
 * Orthogonal host-capacity ceilings for server sidecars, worker pools, and default Agent CLI reclamation
 * (docs/guide/performance.md §3.9). Composed with `SERVER_PROFILE_BUDGET` (`full` vs `lite`) at boot.
 */
export const SERVER_RESOURCE_BUDGET = {
  /** Host tier classification cutoffs (`constrained`: `<=`, `standard`: `<=`, above: `ample`). */
  constrainedMaxCpus: 2,
  constrainedMaxRamBytes: 8 * 1024 * MIB,
  standardMaxCpus: 6,
  standardMaxRamBytes: 16 * 1024 * MIB,
  /** Background CPU concurrency caps (`riffet-index` Rayon/walk threads and legacy/changes worker pools). */
  indexThreadsMax: 8,
  /** Estimated working set per running Agent call for sizing dispatch parallelism. */
  callWorkingSetBytes: 512 * MIB,
  /** Dynamic default Agent CLI memory floor, lite cap, and per-tier percentage share of effective RAM. */
  agentMemoryMinBytes: 512 * MIB,
  agentMemoryLiteMaxBytes: 1024 * MIB,
  agentMemorySharePercent: { constrained: 35, standard: 40, ample: 50 },
  /** Reactive Linux PSI / macOS pressure polling interval, action cooldowns, and CPU stall thresholds (percent). */
  pressurePollMs: 10_000,
  pressureTrimCooldownMs: 30_000,
  pressureReclaimCooldownMs: 60_000,
  cpuPressureWarnPercent: 25,
  cpuPressureCriticalPercent: 50,
  /** Per-tier sidecar, worker-pool, cache, and terminal scrollback ceilings (`lite` further clamps these). */
  constrained: {
    indexMaxWorkspaces: 2, indexWorkspaceIdleMs: 3 * 60_000, indexDaemonIdleExitMs: 5 * 60_000,
    indexMaxWatches: 16_384, indexMaxCachedProjects: 2,
    legacySymbolsOpenIndexes: 1, legacySymbolsIdleCloseMs: 3 * 60_000,
    changesIdleExitMs: 5 * 60_000, changesMaxWatches: 4, changesMaxClients: 8, changesMaxPending: 16,
    changesCaptureBytes: 128 * MIB, changesReplayBytes: 2 * MIB,
    muxScrollbackBytesAgent: 4 * MIB, muxScrollbackBytesShell: 8 * MIB,
    muxScrollbackLinesAgent: 5_000, muxScrollbackLinesShell: 5_000, muxDeadRetentionMs: 2 * 60_000,
    previewMaxConcurrent: 1, previewWorkerHeapMb: 256, previewCacheEntries: 4, previewCacheBytes: 8 * MIB,
    agentIdleMinutes: 120,
  },
  standard: {
    indexMaxWorkspaces: 3, indexWorkspaceIdleMs: 5 * 60_000, indexDaemonIdleExitMs: 10 * 60_000,
    indexMaxWatches: 32_768, indexMaxCachedProjects: 3,
    legacySymbolsOpenIndexes: 2, legacySymbolsIdleCloseMs: 5 * 60_000,
    changesIdleExitMs: 10 * 60_000, changesMaxWatches: 8, changesMaxClients: 12, changesMaxPending: 32,
    changesCaptureBytes: 256 * MIB, changesReplayBytes: 4 * MIB,
    muxScrollbackBytesAgent: 6 * MIB, muxScrollbackBytesShell: 12 * MIB,
    muxScrollbackLinesAgent: 8_000, muxScrollbackLinesShell: 8_000, muxDeadRetentionMs: 3 * 60_000,
    previewMaxConcurrent: 2, previewWorkerHeapMb: 512, previewCacheEntries: 6, previewCacheBytes: 16 * MIB,
    agentIdleMinutes: 240,
  },
  ample: {
    indexMaxWorkspaces: 4, indexWorkspaceIdleMs: 10 * 60_000, indexDaemonIdleExitMs: 15 * 60_000,
    indexMaxWatches: 65_536, indexMaxCachedProjects: 4,
    legacySymbolsOpenIndexes: 3, legacySymbolsIdleCloseMs: 10 * 60_000,
    changesIdleExitMs: 15 * 60_000, changesMaxWatches: 16, changesMaxClients: 16, changesMaxPending: 64,
    changesCaptureBytes: 256 * MIB, changesReplayBytes: 4 * MIB,
    muxScrollbackBytesAgent: 8 * MIB, muxScrollbackBytesShell: 16 * MIB,
    muxScrollbackLinesAgent: 10_000, muxScrollbackLinesShell: 10_000, muxDeadRetentionMs: 5 * 60_000,
    previewMaxConcurrent: 2, previewWorkerHeapMb: 512, previewCacheEntries: 8, previewCacheBytes: 24 * MIB,
    agentIdleMinutes: 360,
  },
  lite: {
    indexMaxWorkspaces: 1, indexWorkspaceIdleMs: 2 * 60_000, indexDaemonIdleExitMs: 3 * 60_000,
    indexMaxWatches: 8_192, indexMaxCachedProjects: 1,
    legacySymbolsOpenIndexes: 1, legacySymbolsIdleCloseMs: 2 * 60_000,
    changesIdleExitMs: 3 * 60_000, changesMaxWatches: 2, changesMaxClients: 8, changesMaxPending: 16,
    changesCaptureBytes: 64 * MIB, changesReplayBytes: 1 * MIB,
    muxScrollbackBytesAgent: 2 * MIB, muxScrollbackBytesShell: 4 * MIB,
    muxScrollbackLinesAgent: 3_000, muxScrollbackLinesShell: 3_000, muxDeadRetentionMs: 60_000,
    previewMaxConcurrent: 1, previewWorkerHeapMb: 256, previewCacheEntries: 2, previewCacheBytes: 4 * MIB,
    agentIdleMinutes: 60,
  },
} as const;

/** Answer speech. Keep synchronous Markdown projection bounded on mobile browsers. */
export const SPEECH_OUTPUT_BUDGET = {
  maxReplyChars: 12_000,
  voiceDiscoveryMs: 1_000,
  /** Leave headroom for a cold, non-streaming Qwen request within workerTimeoutMs. */
  batchSegmentChars: 60,
  maxSegmentChars: 120,
  firstSegmentChars: 18,
  playbackLeadMs: 300,
  maxSpokenChars: 36_000,
  workerCancelMs: 1_000,
  maxProviders: 64,
  maxVoices: 128,
  statsWindow: 12,
  sampleRate: 24_000,
  maxChunkBytes: 48_000,
  playbackBufferMs: 3_000,
  workerIdleMs: 600_000,
  workerTimeoutMs: 120_000,
  /** A fresh PyTorch installation may need to build import caches before the first test utterance. */
  installProbeMs: 300_000,
  installTimeoutMs: 3_600_000,
  workerThreads: 4,
  maxFrameBytes: 65_536,
  streamIdleMs: 45_000,
  deploymentRefreshMs: 1_000,
  readTimeoutMs: 10_000,
  maxSegmentSeconds: 60,
  maxStreams: 8,
} as const;
