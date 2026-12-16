import Foundation
import MetricKit
import os
import RiffetKit
import UIKit

/// iOS startup & runtime load orchestrator (counterpart to Android `Tempo` / `TempoLoad` / `TempoMonitor`).
///
/// - Installs an `OSSignposter` bridge for Kotlin/Native `AppleTraceBridge` so shared KMP spans
///   (`riffet.list.read`, `riffet.list.decode`, `riffet.sync.build`, `riffet.open`) show up natively
///   in Xcode Instruments Points of Interest with zero overhead when not tracing.
/// - Defers non-critical startup work (`RiffetPush`, `refreshPairedServers`, `MetricKit`, plugin refresh)
///   behind the first content frame and pauses deferrable work during active scroll or tab switches.
/// - Adapts background layout concurrency to thermal state (`ProcessInfo.thermalState`) and Low Power Mode.
@MainActor
final class IOSTempo: NSObject {
    static let shared = IOSTempo()

    private let signposter = OSSignposter(subsystem: "io.github.riffable.iphone", category: "PointsOfInterest")
    private let lifecycleLog = Logger(subsystem: "io.github.riffable.iphone", category: "lifecycle")
    private var installed = false
    private var contentDrawn = false
    private var scrollingCount = 0
    private var tabQuietUntil: CFTimeInterval = 0
    private var deferredQueue: [(name: String, work: @MainActor () -> Void)] = []
    private var drainScheduled = false
    private var metricObserverInstalled = false

    private static let tabQuietSeconds: CFTimeInterval = 0.40

    private override init() {
        super.init()
    }

    func install() {
        guard !installed else { return }
        installed = true
        AppleTraceBridge.shared.sink = SignpostTraceSink(signposter: signposter, lifecycleLog: lifecycleLog)
        NotificationCenter.default.addObserver(forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main) { _ in }
    }

    /// Bounded concurrent worker count for off-main transcript prose layout, matching Apple Silicon
    /// core headroom while yielding immediately under thermal pressure or Low Power Mode.
    nonisolated var recommendedLayoutConcurrency: Int {
        let info = ProcessInfo.processInfo
        if info.isLowPowerModeEnabled { return 1 }
        switch info.thermalState {
        case .nominal: return info.activeProcessorCount >= 6 ? 3 : 2
        case .fair: return 2
        case .serious, .critical: return 1
        @unknown default: return 2
        }
    }

    var isQuietForBackgroundWork: Bool {
        guard contentDrawn, scrollingCount == 0 else { return false }
        let now = CACurrentMediaTime()
        if now < tabQuietUntil { return false }
        let thermal = ProcessInfo.processInfo.thermalState
        return thermal != .serious && thermal != .critical
    }

    func markContentDrawn() {
        guard !contentDrawn else { return }
        contentDrawn = true
        signposter.emitEvent("tempo.CONTENT")
        scheduleDrain()
        afterContentDrawn("metrickit") { [weak self] in
            self?.installMetricKit()
        }
    }

    func beginScroll() {
        scrollingCount += 1
    }

    func endScroll() {
        scrollingCount = max(0, scrollingCount - 1)
        if scrollingCount == 0 { scheduleDrain() }
    }

    func noteTabSwitch() {
        tabQuietUntil = CACurrentMediaTime() + Self.tabQuietSeconds
        scheduleDrain(delay: Self.tabQuietSeconds + 0.02)
    }

    func afterContentDrawn(_ name: String, _ work: @escaping @MainActor () -> Void) {
        if contentDrawn && isQuietForBackgroundWork && deferredQueue.isEmpty {
            DispatchQueue.main.async { work() }
            return
        }
        deferredQueue.append((name, work))
        scheduleDrain()
    }

    private func scheduleDrain(delay: TimeInterval = 0) {
        guard contentDrawn, !deferredQueue.isEmpty, !drainScheduled else { return }
        drainScheduled = true
        let run: @Sendable () -> Void = {
            DispatchQueue.main.async { [weak self] in
                self?.drainOne()
            }
        }
        if delay > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: run)
        } else {
            DispatchQueue.main.async(execute: run)
        }
    }

    private func drainOne() {
        drainScheduled = false
        guard contentDrawn, !deferredQueue.isEmpty else { return }
        let now = CACurrentMediaTime()
        if scrollingCount > 0 { return }
        if now < tabQuietUntil {
            scheduleDrain(delay: tabQuietUntil - now + 0.02)
            return
        }
        let next = deferredQueue.removeFirst()
        let state = signposter.beginInterval("tempo.task", "\(next.name, privacy: .public)")
        next.work()
        signposter.endInterval("tempo.task", state)
        if !deferredQueue.isEmpty {
            scheduleDrain(delay: 0.016)
        }
    }

    private func installMetricKit() {
        guard !metricObserverInstalled else { return }
        metricObserverInstalled = true
        MXMetricManager.shared.add(self)
    }
}

extension IOSTempo: MXMetricManagerSubscriber {
    nonisolated func didReceive(_ payloads: [MXMetricPayload]) {
        for payload in payloads {
            let launch = payload.applicationLaunchMetrics?.histogrammedTimeToFirstDraw.bucketEnumerator.allObjects.count ?? 0
            let peakMem = payload.memoryMetrics?.peakMemoryUsage.converted(to: .megabytes).value ?? 0
            let log = Logger(subsystem: "io.github.riffable.iphone", category: "perf")
            log.info("metrickit peakMiB=\(Int(peakMem)) launchBuckets=\(launch)")
        }
    }
}

/// Thread-safe bridge from Kotlin/Native `AppleTraceBridge` to Apple's `OSSignposter`.
/// Keeps an independent signpost stack per OS thread (`pthread_self`) so concurrent spans on Main,
/// IO, and QoS `.background` threads never pop each other's interval state.
private final class SignpostTraceSink: NSObject, AppleTraceSink, @unchecked Sendable {
    private let signposter: OSSignposter
    private let lifecycleLog: Logger
    private let lock = NSLock()
    private struct AsyncKey: Hashable {
        let name: String
        let cookie: Int32
    }
    private var syncStacks: [UInt: [OSSignpostIntervalState]] = [:]
    private var asyncSpans: [AsyncKey: OSSignpostIntervalState] = [:]

    init(signposter: OSSignposter, lifecycleLog: Logger) {
        self.signposter = signposter
        self.lifecycleLog = lifecycleLog
    }

    func begin(name: String) {
        let tid = UInt(bitPattern: pthread_self())
        let id = signposter.makeSignpostID()
        let state = signposter.beginInterval("kmp.span", id: id, "\(name, privacy: .public)")
        lock.lock()
        syncStacks[tid, default: []].append(state)
        lock.unlock()
    }

    func end() {
        let tid = UInt(bitPattern: pthread_self())
        lock.lock()
        var stack = syncStacks[tid] ?? []
        let state = stack.popLast()
        if stack.isEmpty { syncStacks.removeValue(forKey: tid) } else { syncStacks[tid] = stack }
        lock.unlock()
        if let state { signposter.endInterval("kmp.span", state) }
    }

    func asyncBegin(name: String, cookie: Int32) {
        let id = signposter.makeSignpostID()
        let state = signposter.beginInterval("kmp.async", id: id, "\(name, privacy: .public)")
        lock.lock()
        asyncSpans[AsyncKey(name: name, cookie: cookie)] = state
        lock.unlock()
    }

    func asyncEnd(name: String, cookie: Int32) {
        lock.lock()
        let state = asyncSpans.removeValue(forKey: AsyncKey(name: name, cookie: cookie))
        lock.unlock()
        if let state { signposter.endInterval("kmp.async", state) }
    }

    func lifecycle(message: String) {
        lifecycleLog.debug("\(message, privacy: .public)")
    }
}
