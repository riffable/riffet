#if DEBUG || RIFFET_BENCHMARK
import Darwin
import Foundation
import os
import QuartzCore
import RiffetKit
import SwiftUI
import UIKit

/// Kernel-anchored cold-start and real-device 120 Hz benchmark suite (zero XCTest attached).
/// Compiled only in Debug and Release-Benchmark (`-DRIFFET_BENCHMARK`) builds; stripped from App Store Release.
@MainActor
enum LaunchClock {
    struct Snapshot: Encodable {
        let buildConfig: String
        let deviceModel: String
        let osVersion: String
        let maxFps: Int
        let proseNative: Bool
        let didFinishLaunchingMs: Double
        let restoreStartMs: Double
        let restoreEndMs: Double
        let ttidMs: Double
        let ttfdMs: Double
        let sessionCount: Int
        let listFromCache: Bool
        let footprintBytes: Int64
        let kotlinHeapBytes: Int64
    }

    private static let processStartEpochSec: Double = readProcessStartEpochSec()
    private static var didFinishLaunchingMs: Double = 0
    private static var restoreStartMs: Double = 0
    private static var restoreEndMs: Double = 0
    private static var ttidMs: Double = 0
    private static var ttfdMs: Double = 0
    private static var sessionCount: Int = 0
    private static var listFromCache: Bool = false
    private static var reportedLaunch = false

    static func msSinceProcessStart() -> Double {
        var now = timeval()
        gettimeofday(&now, nil)
        let nowSec = Double(now.tv_sec) + Double(now.tv_usec) / 1_000_000.0
        guard processStartEpochSec > 0 else { return 0 }
        return max(0, ((nowSec - processStartEpochSec) * 1000.0 * 100).rounded() / 100)
    }

    static func markDidFinishLaunching() {
        if didFinishLaunchingMs == 0 { didFinishLaunchingMs = msSinceProcessStart() }
    }

    static func markRestoreStart() {
        if restoreStartMs == 0 { restoreStartMs = msSinceProcessStart() }
    }

    static func markRestoreEnd() {
        if restoreEndMs == 0 { restoreEndMs = msSinceProcessStart() }
    }

    static func markFirstFrame() {
        guard ttidMs == 0 else { return }
        CATransaction.begin()
        CATransaction.setCompletionBlock {
            Task { @MainActor in
                if ttidMs == 0 { ttidMs = msSinceProcessStart() }
            }
        }
        CATransaction.commit()
    }

    static func markContentReady(workbench: Workbench) {
        guard ttfdMs == 0 else { return }
        let list = workbench.list
        guard list.loaded || !list.sessions.isEmpty else { return }
        sessionCount = list.sessions.count
        listFromCache = list.cachedAt != nil
        CATransaction.begin()
        CATransaction.setCompletionBlock {
            Task { @MainActor in
                if ttfdMs == 0 {
                    ttfdMs = msSinceProcessStart()
                    if ttidMs == 0 { ttidMs = ttfdMs }
                    PerfSuite.onContentReady(workbench: workbench)
                }
            }
        }
        CATransaction.commit()
    }

    static func snapshot() -> Snapshot {
        #if RIFFET_BENCHMARK
        let config = "benchmark-release"
        #else
        let config = "debug"
        #endif
        return Snapshot(
            buildConfig: config,
            deviceModel: hardwareModel(),
            osVersion: UIDevice.current.systemVersion,
            maxFps: max(1, UIScreen.main.maximumFramesPerSecond),
            proseNative: ProseEngine.shared.isNativeAvailable,
            didFinishLaunchingMs: didFinishLaunchingMs,
            restoreStartMs: restoreStartMs,
            restoreEndMs: restoreEndMs,
            ttidMs: ttidMs,
            ttfdMs: ttfdMs,
            sessionCount: sessionCount,
            listFromCache: listFromCache,
            footprintBytes: MetricsReporter.footprint(),
            kotlinHeapBytes: KotlinHeapKt.kotlinHeapBytes()?.int64Value ?? 0
        )
    }

    static func consumeLaunchReportFlag() -> Bool {
        guard !reportedLaunch else { return false }
        reportedLaunch = true
        return true
    }

    private static func readProcessStartEpochSec() -> Double {
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        let ok = mib.withUnsafeMutableBufferPointer { buf in
            sysctl(buf.baseAddress, 4, &info, &size, nil, 0)
        }
        guard ok == 0 else { return 0 }
        let t = info.kp_proc.p_starttime
        return Double(t.tv_sec) + Double(t.tv_usec) / 1_000_000.0
    }

    static func hardwareModel() -> String {
        var size = 0
        sysctlbyname("hw.machine", nil, &size, nil, 0)
        guard size > 0 else { return UIDevice.current.model }
        var buf = [CChar](repeating: 0, count: size)
        sysctlbyname("hw.machine", &buf, &size, nil, 0)
        return String(cString: buf)
    }
}

@MainActor
enum PerfSuite {
    private static let log = Logger(subsystem: "io.github.riffable.iphone", category: "perf")
    private static var running = false
    private static var contentWatcher: Task<Void, Never>?
    private static var executedRunIDs: Set<String> = []
    private static let collectorPort = 18097

    struct FrameMetrics: Encodable {
        let maxFps: Int
        let expectedFrameMs: Double
        let frames: Int
        let missedCount: Int
        let lateCount: Int
        let missedPct: Double
        let latePct: Double
        let droppedFrames: Int
        let p50Ms: Double
        let p95Ms: Double
        let p99Ms: Double
        let maxMs: Double
    }

    struct IdleResult: Encodable {
        let seconds: Double
        let cpuMs: Double
        let cpuPct: Double
        let stalls: StallMonitor.StallSummary
        let footprintBytes: Int64
        let kotlinHeapBytes: Int64
    }

    struct ActionResult: Encodable {
        let count: Int
        let wallMs: Double
        let frames: FrameMetrics
        let stalls: StallMonitor.StallSummary
        let footprintBytes: Int64
        let kotlinHeapBytes: Int64
    }

    struct ScrollResult: Encodable {
        let scrollViewClass: String
        let contentHeight: Double
        let speedPtPerSec: Double
        let distancePt: Double
        let cycles: Int
        let frames: FrameMetrics
        let stalls: StallMonitor.StallSummary
    }

    struct HistoryResult: Encodable {
        let pages: Int
        let rows: Int
        let wallMs: Double
        let stalls: StallMonitor.StallSummary
        let footprintBytes: Int64
    }

    struct MemoryCycleResult: Encodable {
        let rounds: Int
        let footprintSamplesBytes: [Int64]
        let kotlinHeapSamplesBytes: [Int64]
        let first3MedianMiB: Double
        let last3MedianMiB: Double
        let medianMiB: Double
        let maxMiB: Double
    }

    struct FullReport: Encodable {
        let runId: String
        let label: String
        let launch: LaunchClock.Snapshot
        let idle: IdleResult
        let tabs12x: ActionResult
        let modelPanel3x: ActionResult
        let listScrollSlow: ScrollResult?
        let listScrollFast: ScrollResult?
        let openLong260: ActionResult?
        let loadHistory: HistoryResult?
        let transcriptScrollFirst3000: ScrollResult?
        let transcriptScrollFirst9000: ScrollResult?
        let transcriptScrollReuse3000: ScrollResult?
        let transcriptScrollReuse9000: ScrollResult?
        let typingEmpty: ActionResult?
        let typing1000Chars: ActionResult?
        let streamingLongTurn: ActionResult?
        let memoryCycle: MemoryCycleResult?
    }

    private struct PlanResponse: Decodable {
        let mode: String
        let runId: String
        let label: String?
        let longSessionTitle: String?
        let longTurnTitle: String?
    }

    static func attachWorkbench(_ workbench: Workbench?) {
        contentWatcher?.cancel()
        guard let workbench else { return }
        contentWatcher = Task { @MainActor in
            for _ in 0..<200 {
                if workbench.list.loaded || !workbench.list.sessions.isEmpty {
                    LaunchClock.markContentReady(workbench: workbench)
                    return
                }
                try? await Task.sleep(for: .milliseconds(25))
            }
            LaunchClock.markContentReady(workbench: workbench)
        }
    }

    static func onContentReady(workbench: Workbench) {
        #if RIFFET_BENCHMARK
        guard let collectorBase = collectorBaseURL(for: workbench.baseURL) else { return }
        Task { @MainActor in
            let snap = LaunchClock.snapshot()
            saveJSON(snap, name: "perf-launch-latest.json")
            if LaunchClock.consumeLaunchReportFlag() {
                await postJSON(snap, to: collectorBase.appendingPathComponent("bench/launch"))
            }
            guard !running else { return }
            guard let plan: PlanResponse = await getJSON(from: collectorBase.appendingPathComponent("bench/plan")) else { return }
            guard plan.mode == "suite", !executedRunIDs.contains(plan.runId) else { return }
            executedRunIDs.insert(plan.runId)
            await runSuite(plan: plan, workbench: workbench, collectorBase: collectorBase)
        }
        #endif
    }

    static func handleURL(_ url: URL) {
        #if RIFFET_BENCHMARK
        guard url.host == "perf", let workbench = PerfProbe.model?.workbench else { return }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let collectorStr = items.first { $0.name == "collector" }?.value
        let explicitCollector: URL? = collectorStr.flatMap(URL.init(string:)).flatMap {
            ($0.scheme == "http" || $0.scheme == "https") ? $0 : nil
        }
        let collectorBase = explicitCollector ?? collectorBaseURL(for: workbench.baseURL)
        let runId = items.first { $0.name == "runId" }?.value ?? UUID().uuidString
        let label = items.first { $0.name == "label" }?.value ?? "manual"
        let plan = PlanResponse(mode: "suite", runId: runId, label: label, longSessionTitle: nil, longTurnTitle: nil)
        guard !running else { return }
        Task { @MainActor in
            await runSuite(plan: plan, workbench: workbench, collectorBase: collectorBase)
        }
        #endif
    }

    private static func collectorBaseURL(for serverURL: URL) -> URL? {
        guard let host = serverURL.host else { return nil }
        let formatted = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        return URL(string: "http://\(formatted):\(collectorPort)")
    }

    private static func runSuite(plan: PlanResponse, workbench: Workbench, collectorBase: URL?) async {
        running = true
        defer { running = false }
        let label = plan.label ?? "benchmark"
        log.info("suite start runId=\(plan.runId, privacy: .public) label=\(label, privacy: .public)")

        // S1: Idle 0 Hz on New Session tab (no CADisplayLink attached!)
        NotificationCenter.default.post(name: PerfProbe.popToRootNotification, object: nil)
        NotificationCenter.default.post(name: PerfProbe.selectTabNotification, object: RootTab.newTask.rawValue)
        try? await Task.sleep(for: .milliseconds(3500))
        let idle = await measureIdle(seconds: 5.0)
        await postProgress("idle", collectorBase: collectorBase)

        // S2: Steady 12x 4-Tab Switch
        let tabs12x = await measureTabs(count: 12, intervalMs: 350)
        await postProgress("tabs12x", collectorBase: collectorBase)

        // S3: Model Panel Open/Close 3x
        let modelPanel3x = await measureModelPanel(cycles: 3, openMs: 500, closeMs: 350)
        await postProgress("modelPanel3x", collectorBase: collectorBase)

        // S4: Session List Scroll (1505 sessions, slow 1500 pt/s + fast 9000 pt/s)
        NotificationCenter.default.post(name: PerfProbe.popToRootNotification, object: nil)
        NotificationCenter.default.post(name: PerfProbe.selectTabNotification, object: RootTab.tasks.rawValue)
        try? await Task.sleep(for: .milliseconds(900))
        let listScrollSlow = await measureScroll(accessibilityID: nil, speed: 1500, distance: 3000, cycles: 2)
        try? await Task.sleep(for: .milliseconds(400))
        let listScrollFast = await measureScroll(accessibilityID: nil, speed: 9000, distance: 12000, cycles: 1)
        await postProgress("listScroll", collectorBase: collectorBase)

        // Locate seeded 260-turn long transcript & 160-call streaming turn
        let longSession = workbench.list.sessions.first { $0.title.contains(plan.longSessionTitle ?? "转录渲染") }
            ?? workbench.list.sessions.first
        let longTurn = workbench.list.sessions.first { $0.title.contains(plan.longTurnTitle ?? "长回合") }

        var openLong260: ActionResult?
        var loadHistory: HistoryResult?
        var transcriptScrollFirst3000: ScrollResult?
        var transcriptScrollFirst9000: ScrollResult?
        var transcriptScrollReuse3000: ScrollResult?
        var transcriptScrollReuse9000: ScrollResult?
        var typingEmpty: ActionResult?
        var typing1000Chars: ActionResult?

        if let longSession {
            // S5: Open 260-turn long conversation from Tasks list
            openLong260 = await measureOpenSession(id: longSession.id)
            await postProgress("openLong260", collectorBase: collectorBase)

            // S6: Load all older history pages
            loadHistory = await measureHistory(workbench: workbench)
            await postProgress("loadHistory", collectorBase: collectorBase)

            // S7: First pass transcript scroll (never-on-screen rows)
            try? await Task.sleep(for: .milliseconds(500))
            transcriptScrollFirst3000 = await measureScroll(accessibilityID: "conversationScroll", speed: 3000, distance: 9000, cycles: 1)
            try? await Task.sleep(for: .milliseconds(400))
            transcriptScrollFirst9000 = await measureScroll(accessibilityID: "conversationScroll", speed: 9000, distance: 12000, cycles: 1)
            await postProgress("transcriptScrollFirst", collectorBase: collectorBase)

            // S8: Reuse pass transcript scroll
            try? await Task.sleep(for: .milliseconds(400))
            transcriptScrollReuse3000 = await measureScroll(accessibilityID: "conversationScroll", speed: 3000, distance: 9000, cycles: 1)
            try? await Task.sleep(for: .milliseconds(400))
            transcriptScrollReuse9000 = await measureScroll(accessibilityID: "conversationScroll", speed: 9000, distance: 12000, cycles: 1)
            await postProgress("transcriptScrollReuse", collectorBase: collectorBase)

            // S9: Composer typing (empty + 1000-char prefilled draft)
            typingEmpty = await measureTyping(prefillChars: 0, count: 150, intervalMs: 60)
            try? await Task.sleep(for: .milliseconds(300))
            typing1000Chars = await measureTyping(prefillChars: 1000, count: 150, intervalMs: 60)
            dismissKeyboard()
            await postProgress("typing", collectorBase: collectorBase)
        }

        // S10: Streaming long turn (160 open calls + 40 live appended calls @ 500ms)
        var streamingLongTurn: ActionResult?
        if let longTurn {
            NotificationCenter.default.post(name: PerfProbe.popToRootNotification, object: nil)
            try? await Task.sleep(for: .milliseconds(500))
            _ = await measureOpenSession(id: longTurn.id)
            try? await Task.sleep(for: .milliseconds(600))
            streamingLongTurn = await measureStreaming(durationSeconds: 18.0, collectorBase: collectorBase)
            await postProgress("streaming", collectorBase: collectorBase)
        }

        // S11: Memory cycling (10x enter/exit 260-turn conversation)
        var memoryCycle: MemoryCycleResult?
        if let longSession {
            memoryCycle = await measureMemoryCycle(sessionID: longSession.id, rounds: 10)
            await postProgress("memoryCycle", collectorBase: collectorBase)
        }

        NotificationCenter.default.post(name: PerfProbe.popToRootNotification, object: nil)

        let report = FullReport(
            runId: plan.runId,
            label: label,
            launch: LaunchClock.snapshot(),
            idle: idle,
            tabs12x: tabs12x,
            modelPanel3x: modelPanel3x,
            listScrollSlow: listScrollSlow,
            listScrollFast: listScrollFast,
            openLong260: openLong260,
            loadHistory: loadHistory,
            transcriptScrollFirst3000: transcriptScrollFirst3000,
            transcriptScrollFirst9000: transcriptScrollFirst9000,
            transcriptScrollReuse3000: transcriptScrollReuse3000,
            transcriptScrollReuse9000: transcriptScrollReuse9000,
            typingEmpty: typingEmpty,
            typing1000Chars: typing1000Chars,
            streamingLongTurn: streamingLongTurn,
            memoryCycle: memoryCycle
        )
        saveJSON(report, name: "perf-report.json")
        if let collectorBase {
            await postJSON(report, to: collectorBase.appendingPathComponent("bench/report"))
        }
        log.info("suite done runId=\(plan.runId, privacy: .public)")
    }

    // MARK: - Scenarios

    private static func measureIdle(seconds: Double) async -> IdleResult {
        let cap = StallMonitor.shared.beginCapture()
        let startCpu = PerfProbe.processCpuMs()
        let t0 = CACurrentMediaTime()
        try? await Task.sleep(for: .milliseconds(Int(seconds * 1000)))
        let elapsed = max(0.001, CACurrentMediaTime() - t0)
        let cpuMs = max(0, PerfProbe.processCpuMs() - startCpu)
        let stalls = StallMonitor.shared.endCapture(cap)
        let cpuPct = ((cpuMs / (elapsed * 1000.0)) * 100.0 * 100).rounded() / 100
        return IdleResult(
            seconds: (elapsed * 100).rounded() / 100,
            cpuMs: (cpuMs * 100).rounded() / 100,
            cpuPct: cpuPct,
            stalls: stalls,
            footprintBytes: MetricsReporter.footprint(),
            kotlinHeapBytes: KotlinHeapKt.kotlinHeapBytes()?.int64Value ?? 0
        )
    }

    private static func measureTabs(count: Int, intervalMs: Int) async -> ActionResult {
        let order: [RootTab] = [.assistant, .tasks, .settings, .newTask]
        for tab in order {
            NotificationCenter.default.post(name: PerfProbe.selectTabNotification, object: tab.rawValue)
            try? await Task.sleep(for: .milliseconds(250))
        }
        try? await Task.sleep(for: .milliseconds(450))
        let cap = StallMonitor.shared.beginCapture()
        let pacer = DisplayPacer()
        pacer.start()
        let t0 = CACurrentMediaTime()
        for step in 0..<count {
            NotificationCenter.default.post(name: PerfProbe.selectTabNotification, object: order[step % order.count].rawValue)
            try? await Task.sleep(for: .milliseconds(intervalMs))
        }
        let wallMs = (CACurrentMediaTime() - t0) * 1000
        let frames = pacer.stop()
        let stalls = StallMonitor.shared.endCapture(cap)
        return ActionResult(
            count: count,
            wallMs: (wallMs * 100).rounded() / 100,
            frames: frames,
            stalls: stalls,
            footprintBytes: MetricsReporter.footprint(),
            kotlinHeapBytes: KotlinHeapKt.kotlinHeapBytes()?.int64Value ?? 0
        )
    }

    private static func measureModelPanel(cycles: Int, openMs: Int, closeMs: Int) async -> ActionResult {
        NotificationCenter.default.post(name: PerfProbe.selectTabNotification, object: RootTab.newTask.rawValue)
        try? await Task.sleep(for: .milliseconds(500))
        // Warm sheet once to exclude first-time UIKit sheet init
        NotificationCenter.default.post(name: PerfProbe.panelActionNotification, object: "open")
        try? await Task.sleep(for: .milliseconds(openMs))
        NotificationCenter.default.post(name: PerfProbe.panelActionNotification, object: "close")
        try? await Task.sleep(for: .milliseconds(closeMs + 150))

        let cap = StallMonitor.shared.beginCapture()
        let pacer = DisplayPacer()
        pacer.start()
        let t0 = CACurrentMediaTime()
        for _ in 0..<cycles {
            NotificationCenter.default.post(name: PerfProbe.panelActionNotification, object: "open")
            try? await Task.sleep(for: .milliseconds(openMs))
            NotificationCenter.default.post(name: PerfProbe.panelActionNotification, object: "close")
            try? await Task.sleep(for: .milliseconds(closeMs))
        }
        let wallMs = (CACurrentMediaTime() - t0) * 1000
        let frames = pacer.stop()
        let stalls = StallMonitor.shared.endCapture(cap)
        return ActionResult(
            count: cycles,
            wallMs: (wallMs * 100).rounded() / 100,
            frames: frames,
            stalls: stalls,
            footprintBytes: MetricsReporter.footprint(),
            kotlinHeapBytes: KotlinHeapKt.kotlinHeapBytes()?.int64Value ?? 0
        )
    }

    private static func measureOpenSession(id: String) async -> ActionResult {
        let cap = StallMonitor.shared.beginCapture()
        let pacer = DisplayPacer()
        pacer.start()
        let t0 = CACurrentMediaTime()
        if let url = URL(string: "riffet://session?id=\(id)") {
            PerfProbe.model?.open(url)
        }
        // Wait until conversationScroll UICollectionView is mounted, populated, and revealed (alpha == 1)
        var readyMs: Double = 0
        for _ in 0..<240 {
            if let cv = findScrollView(accessibilityID: "conversationScroll") as? UICollectionView,
               cv.alpha >= 0.99,
               cv.numberOfSections > 0,
               cv.numberOfItems(inSection: 0) > 0 {
                readyMs = (CACurrentMediaTime() - t0) * 1000
                break
            }
            try? await Task.sleep(for: .milliseconds(25))
        }
        if readyMs == 0 { readyMs = (CACurrentMediaTime() - t0) * 1000 }
        try? await Task.sleep(for: .milliseconds(400))
        let frames = pacer.stop()
        let stalls = StallMonitor.shared.endCapture(cap)
        return ActionResult(
            count: 1,
            wallMs: (readyMs * 100).rounded() / 100,
            frames: frames,
            stalls: stalls,
            footprintBytes: MetricsReporter.footprint(),
            kotlinHeapBytes: KotlinHeapKt.kotlinHeapBytes()?.int64Value ?? 0
        )
    }

    private static func measureHistory(workbench: Workbench) async -> HistoryResult {
        let cap = StallMonitor.shared.beginCapture()
        let t0 = CACurrentMediaTime()
        let rowCount: () -> Int = { workbench.presentation?.grouping.rows.count ?? 0 }
        var pages = 0
        var stale = 0
        while stale < 2 && pages < 60 {
            let before = rowCount()
            workbench.loadOlder()
            try? await Task.sleep(for: .milliseconds(250))
            var waited = 0
            while workbench.loadingHistory && waited < 60 {
                try? await Task.sleep(for: .milliseconds(100))
                waited += 1
            }
            try? await Task.sleep(for: .milliseconds(350))
            if rowCount() > before { pages += 1; stale = 0 } else { stale += 1 }
        }
        let wallMs = (CACurrentMediaTime() - t0) * 1000
        let stalls = StallMonitor.shared.endCapture(cap)
        return HistoryResult(
            pages: pages,
            rows: rowCount(),
            wallMs: (wallMs * 100).rounded() / 100,
            stalls: stalls,
            footprintBytes: MetricsReporter.footprint()
        )
    }

    private static func measureScroll(accessibilityID: String?, speed: Double, distance: Double, cycles: Int) async -> ScrollResult? {
        guard let scrollView = (accessibilityID.flatMap { findScrollView(accessibilityID: $0) }) ?? PerfProbe.tallestScrollView() else {
            return nil
        }
        let cap = StallMonitor.shared.beginCapture()
        let frames: FrameMetrics = await withCheckedContinuation { continuation in
            let driver = ScrollDriver(view: scrollView, speed: speed, distance: distance, cycles: cycles) { metrics in
                continuation.resume(returning: metrics)
            }
            driver.start()
        }
        let stalls = StallMonitor.shared.endCapture(cap)
        return ScrollResult(
            scrollViewClass: String(describing: Swift.type(of: scrollView)),
            contentHeight: (Double(scrollView.contentSize.height) * 10).rounded() / 10,
            speedPtPerSec: speed,
            distancePt: distance,
            cycles: cycles,
            frames: frames,
            stalls: stalls
        )
    }

    private static func measureTyping(prefillChars: Int, count: Int, intervalMs: Int) async -> ActionResult? {
        guard let field = findEditableTextView() else { return nil }
        field.becomeFirstResponder()
        field.text = prefillChars > 0 ? String(repeating: "性能基线测试文字 typing ", count: max(1, prefillChars / 15)).prefix(prefillChars).description : ""
        field.selectedRange = NSRange(location: (field.text as NSString).length, length: 0)
        try? await Task.sleep(for: .milliseconds(350))

        let sample = Array("流畅输入测试 typing ")
        let cap = StallMonitor.shared.beginCapture()
        let pacer = DisplayPacer()
        pacer.start()
        let t0 = CACurrentMediaTime()
        for i in 0..<count {
            field.insertText(String(sample[i % sample.count]))
            try? await Task.sleep(for: .milliseconds(intervalMs))
        }
        let wallMs = (CACurrentMediaTime() - t0) * 1000
        let frames = pacer.stop()
        let stalls = StallMonitor.shared.endCapture(cap)
        field.text = ""
        return ActionResult(
            count: count,
            wallMs: (wallMs * 100).rounded() / 100,
            frames: frames,
            stalls: stalls,
            footprintBytes: MetricsReporter.footprint(),
            kotlinHeapBytes: KotlinHeapKt.kotlinHeapBytes()?.int64Value ?? 0
        )
    }

    private static func measureStreaming(durationSeconds: Double, collectorBase: URL?) async -> ActionResult {
        if let collectorBase {
            await postJSON(["calls": 30, "everyMs": 500], to: collectorBase.appendingPathComponent("bench/trigger-stream"))
        }
        let cap = StallMonitor.shared.beginCapture()
        let pacer = DisplayPacer()
        pacer.start()
        let t0 = CACurrentMediaTime()
        try? await Task.sleep(for: .milliseconds(Int(durationSeconds * 1000)))
        let wallMs = (CACurrentMediaTime() - t0) * 1000
        let frames = pacer.stop()
        let stalls = StallMonitor.shared.endCapture(cap)
        return ActionResult(
            count: 30,
            wallMs: (wallMs * 100).rounded() / 100,
            frames: frames,
            stalls: stalls,
            footprintBytes: MetricsReporter.footprint(),
            kotlinHeapBytes: KotlinHeapKt.kotlinHeapBytes()?.int64Value ?? 0
        )
    }

    private static func measureMemoryCycle(sessionID: String, rounds: Int) async -> MemoryCycleResult {
        var footprints: [Int64] = []
        var heaps: [Int64] = []
        for _ in 0..<rounds {
            NotificationCenter.default.post(name: PerfProbe.popToRootNotification, object: nil)
            try? await Task.sleep(for: .milliseconds(900))
            footprints.append(MetricsReporter.footprint())
            heaps.append(KotlinHeapKt.kotlinHeapBytes()?.int64Value ?? 0)
            if let url = URL(string: "riffet://session?id=\(sessionID)") {
                PerfProbe.model?.open(url)
            }
            try? await Task.sleep(for: .milliseconds(1500))
            footprints.append(MetricsReporter.footprint())
            heaps.append(KotlinHeapKt.kotlinHeapBytes()?.int64Value ?? 0)
        }
        func medianMiB(_ values: [Int64]) -> Double {
            guard !values.isEmpty else { return 0 }
            let s = values.sorted()
            let mid = s.count / 2
            let bytes = s.count % 2 == 1 ? Double(s[mid]) : Double(s[mid - 1] + s[mid]) / 2.0
            return ((bytes / (1024.0 * 1024.0)) * 100).rounded() / 100
        }
        let maxBytes = footprints.max() ?? 0
        return MemoryCycleResult(
            rounds: rounds,
            footprintSamplesBytes: footprints,
            kotlinHeapSamplesBytes: heaps,
            first3MedianMiB: medianMiB(Array(footprints.prefix(6))),
            last3MedianMiB: medianMiB(Array(footprints.suffix(6))),
            medianMiB: medianMiB(footprints),
            maxMiB: ((Double(maxBytes) / (1024.0 * 1024.0)) * 100).rounded() / 100
        )
    }

    // MARK: - View Discovery & Display Pacing

    private static func findScrollView(accessibilityID: String) -> UIScrollView? {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        for window in windows {
            if let found = searchScrollView(in: window, accessibilityID: accessibilityID) { return found }
        }
        return nil
    }

    private static func searchScrollView(in view: UIView, accessibilityID: String) -> UIScrollView? {
        if let sv = view as? UIScrollView, sv.accessibilityIdentifier == accessibilityID, !sv.isHidden, sv.window != nil {
            return sv
        }
        for child in view.subviews {
            if let found = searchScrollView(in: child, accessibilityID: accessibilityID) { return found }
        }
        return nil
    }

    private static func findEditableTextView() -> UITextView? {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        return windows.lazy.compactMap { PerfProbe.editable(in: $0) }.first
    }

    private static func dismissKeyboard() {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        windows.forEach { $0.endEditing(true) }
    }

    @MainActor
    private final class DisplayPacer: NSObject {
        private var link: CADisplayLink?
        private var lastTimestamp: CFTimeInterval = 0
        private var intervalsMs: [Double] = []

        func start() {
            let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
            let maxFps = Float(max(60, UIScreen.main.maximumFramesPerSecond))
            link.preferredFrameRateRange = CAFrameRateRange(minimum: min(80, maxFps), maximum: maxFps, preferred: maxFps)
            link.add(to: .main, forMode: .common)
            self.link = link
        }

        @objc private func tick(_ link: CADisplayLink) {
            let now = link.timestamp
            defer { lastTimestamp = now }
            guard lastTimestamp > 0 else { return }
            intervalsMs.append((now - lastTimestamp) * 1000.0)
        }

        func stop() -> FrameMetrics {
            link?.invalidate()
            link = nil
            return Self.summarize(intervalsMs)
        }

        static func summarize(_ intervalsMs: [Double]) -> FrameMetrics {
            let maxFps = max(1, UIScreen.main.maximumFramesPerSecond)
            let expected = 1000.0 / Double(maxFps)
            let sorted = intervalsMs.sorted()
            func pct(_ p: Double) -> Double {
                guard !sorted.isEmpty else { return 0 }
                let idx = min(sorted.count - 1, max(0, Int((Double(sorted.count - 1) * p).rounded())))
                return (sorted[idx] * 100).rounded() / 100
            }
            let missed = intervalsMs.filter { $0 > expected * 1.25 }.count
            let late = intervalsMs.filter { $0 > expected * 1.5 }.count
            let dropped = intervalsMs.reduce(0) { $0 + max(0, Int(($1 / expected).rounded()) - 1) }
            let n = Double(max(1, intervalsMs.count))
            return FrameMetrics(
                maxFps: maxFps,
                expectedFrameMs: (expected * 100).rounded() / 100,
                frames: intervalsMs.count,
                missedCount: missed,
                lateCount: late,
                missedPct: ((Double(missed) / n) * 10000).rounded() / 100,
                latePct: ((Double(late) / n) * 10000).rounded() / 100,
                droppedFrames: dropped,
                p50Ms: pct(0.50),
                p95Ms: pct(0.95),
                p99Ms: pct(0.99),
                maxMs: ((sorted.last ?? 0) * 100).rounded() / 100
            )
        }
    }

    @MainActor
    private final class ScrollDriver: NSObject {
        private let view: UIScrollView
        private let speed: Double
        private let distance: Double
        private var remainingLegs: Int
        private var direction: Double
        private var travelled: Double = 0
        private var lastTimestamp: CFTimeInterval = 0
        private var intervalsMs: [Double] = []
        private let done: (FrameMetrics) -> Void
        private var link: CADisplayLink?
        private var retainedSelf: ScrollDriver?

        init(view: UIScrollView, speed: Double, distance: Double, cycles: Int, done: @escaping (FrameMetrics) -> Void) {
            self.view = view
            self.speed = speed
            self.distance = distance
            self.remainingLegs = max(1, cycles) * 2
            let top = -view.adjustedContentInset.top
            let bottom = max(top, view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom)
            // Start towards whichever end has more room (bottom for top-anchored session list, top for bottom-anchored transcript).
            self.direction = (view.contentOffset.y - top) > (bottom - view.contentOffset.y) ? -1.0 : 1.0
            self.done = done
            super.init()
        }

        func start() {
            retainedSelf = self
            let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
            let maxFps = Float(max(60, UIScreen.main.maximumFramesPerSecond))
            link.preferredFrameRateRange = CAFrameRateRange(minimum: min(80, maxFps), maximum: maxFps, preferred: maxFps)
            link.add(to: .main, forMode: .common)
            self.link = link
        }

        @objc private func tick(_ link: CADisplayLink) {
            let now = link.timestamp
            defer { lastTimestamp = now }
            guard lastTimestamp > 0 else { return }
            let dt = now - lastTimestamp
            intervalsMs.append(dt * 1000.0)
            let step = min(speed * dt, distance - travelled)
            let top = -view.adjustedContentInset.top
            let bottom = max(top, view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom)
            let next = min(bottom, max(top, view.contentOffset.y + direction * step))
            view.contentOffset.y = next
            travelled += step
            if travelled >= distance || next <= top + 0.5 || next >= bottom - 0.5 {
                remainingLegs -= 1
                travelled = 0
                direction = -direction
                if remainingLegs == 0 {
                    link.invalidate()
                    self.link = nil
                    let summary = DisplayPacer.summarize(intervalsMs)
                    done(summary)
                    retainedSelf = nil
                }
            }
        }
    }

    // MARK: - Persistence & Collector HTTP

    private static let session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 3
        cfg.timeoutIntervalForResource = 5
        return URLSession(configuration: cfg)
    }()

    private static func saveJSON<T: Encodable>(_ value: T, name: String) {
        guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first,
              let data = try? JSONEncoder().encode(value) else { return }
        try? data.write(to: docs.appendingPathComponent(name), options: .atomic)
    }

    private static func getJSON<T: Decodable>(from url: URL) async -> T? {
        var req = URLRequest(url: url)
        req.timeoutInterval = 2
        guard let (data, resp) = try? await session.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    private static func postJSON<T: Encodable>(_ value: T, to url: URL) async {
        guard let data = try? JSONEncoder().encode(value) else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = data
        req.timeoutInterval = 3
        _ = try? await session.data(for: req)
    }

    private static func postProgress(_ stage: String, collectorBase: URL?) async {
        guard let collectorBase else { return }
        await postJSON(["stage": stage], to: collectorBase.appendingPathComponent("bench/progress"))
    }
}
#endif
