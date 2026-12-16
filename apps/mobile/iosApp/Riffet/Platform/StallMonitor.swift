import Foundation
import os

/// Main-thread stalls, measured from the main run loop itself: the time between two consecutive
/// run-loop activities is one piece of uninterrupted work (a source, a timer, a queue drain, a
/// Core Animation commit); the gap from going to sleep until waking is idle and is not counted.
/// A piece longer than `hitchMs` is a hitch for the service monitor (docs/guide/performance.md §4).
///
/// Every stall over `logMs` goes to the unified log under category `perf`, so a person or a script
/// can watch a scenario with
/// `xcrun simctl spawn booted log stream --predicate 'subsystem == "io.github.riffable.iphone" AND category == "perf"'`.
/// The default is the hitch threshold; `-riffet.perf.stallMs 34` lowers it for one launch.
@MainActor
final class StallMonitor {
    static let shared = StallMonitor()
    static let hitchMs = 100.0

    private let log = Logger(subsystem: "io.github.riffable.iphone", category: "perf")
    private let logMs: Double
    private var observer: CFRunLoopObserver?
    private var last: CFAbsoluteTime = 0
    private var asleep = false
    private var hitches = 0
    #if DEBUG || RIFFET_BENCHMARK
    private var activeCapture: StallCapture?
    #endif

    private init() {
        let configured = UserDefaults.standard.double(forKey: "riffet.perf.stallMs")
        logMs = configured > 0 ? configured : Self.hitchMs
    }

    /// Installed once while the app is in the foreground; costs one clock read per run-loop activity.
    func running(_ active: Bool) {
        if active, observer == nil {
            last = CFAbsoluteTimeGetCurrent()
            asleep = false
            let activities = CFRunLoopActivity.allActivities.rawValue
            // Last in order, so the Core Animation commit before sleeping is inside the measured piece.
            let observer = CFRunLoopObserverCreateWithHandler(nil, activities, true, CFIndex.max) { _, activity in
                MainActor.assumeIsolated { StallMonitor.shared.observe(activity) }
            }
            CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
            self.observer = observer
        } else if !active, let observer {
            CFRunLoopObserverInvalidate(observer)
            self.observer = nil
        }
    }

    /// Hitches since the previous call.
    func takeHitches() -> Int {
        defer { hitches = 0 }
        return hitches
    }

    #if DEBUG || RIFFET_BENCHMARK
    final class StallCapture {
        var wakeups = 0
        var workSlicesMs: [Double] = []
    }

    struct StallSummary: Encodable {
        let wakeups: Int
        let slicesOver4ms: Int
        let over8ms: Int
        let over16ms: Int
        let over32ms: Int
        let over50ms: Int
        let over100ms: Int
        let sumOver8ms: Double
        let sumOver16ms: Double
        let p50Ms: Double
        let p95Ms: Double
        let p99Ms: Double
        let maxMs: Double
    }

    func beginCapture() -> StallCapture {
        running(true)
        let cap = StallCapture()
        activeCapture = cap
        return cap
    }

    func endCapture(_ capture: StallCapture) -> StallSummary {
        if activeCapture === capture { activeCapture = nil }
        let sorted = capture.workSlicesMs.sorted()
        func pct(_ p: Double) -> Double {
            guard !sorted.isEmpty else { return 0 }
            let idx = min(sorted.count - 1, max(0, Int((Double(sorted.count - 1) * p).rounded())))
            return (sorted[idx] * 100).rounded() / 100
        }
        let over8 = sorted.filter { $0 > 8.33 }
        let over16 = sorted.filter { $0 > 16.67 }
        return StallSummary(
            wakeups: capture.wakeups,
            slicesOver4ms: sorted.count,
            over8ms: over8.count,
            over16ms: over16.count,
            over32ms: sorted.filter { $0 > 32.0 }.count,
            over50ms: sorted.filter { $0 > 50.0 }.count,
            over100ms: sorted.filter { $0 >= 100.0 }.count,
            sumOver8ms: (over8.reduce(0, +) * 100).rounded() / 100,
            sumOver16ms: (over16.reduce(0, +) * 100).rounded() / 100,
            p50Ms: pct(0.50),
            p95Ms: pct(0.95),
            p99Ms: pct(0.99),
            maxMs: ((sorted.last ?? 0) * 100).rounded() / 100
        )
    }
    #endif

    private func observe(_ activity: CFRunLoopActivity) {
        let now = CFAbsoluteTimeGetCurrent()
        defer { last = now; asleep = activity == .beforeWaiting }
        #if DEBUG || RIFFET_BENCHMARK
        if activity == .afterWaiting { activeCapture?.wakeups += 1 }
        #endif
        guard !asleep else { return }
        let ms = (now - last) * 1000
        #if DEBUG || RIFFET_BENCHMARK
        if ms >= 4.0 { activeCapture?.workSlicesMs.append(ms) }
        #endif
        guard ms >= logMs else { return }
        if ms >= Self.hitchMs { hitches += 1 }
        log.info("stall \(Int(ms), privacy: .public) ms")
    }
}
