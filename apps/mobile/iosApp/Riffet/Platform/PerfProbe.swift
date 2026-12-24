import SwiftUI
#if DEBUG || RIFFET_BENCHMARK
import Darwin
import os
import QuartzCore
import UIKit

/// Debug and Release-benchmark builds only: drives a scenario without XCTest attached, so accessibility
/// automation does not add its own per-frame cost to what is measured (docs/guide/ios-performance.md §3).
///
/// - `-riffet.perf.open riffet://session?id=…` opens that link once the app has started, and again on
///   `notifyutil -p io.github.riffable.iphone.perf.open` (after `defaults write … riffet.perf.open <link>`).
/// - `xcrun simctl spawn booted notifyutil -p io.github.riffable.iphone.perf.scroll` scrolls the tallest
///   scroll view on screen as `riffet.perf.scroll` describes — `speed,distance,cycles` in points per
///   second (default `1500,3000,2`), first towards the top, then back — and logs the frame pacing under
///   the `perf` category, next to `StallMonitor`'s stalls.
/// - `notifyutil -p io.github.riffable.iphone.perf.type` types into the composer as `riffet.perf.type`
///   describes (`count,interval-ms`).
/// - `notifyutil -p io.github.riffable.iphone.perf.history` reads the open conversation's older history
///   page by page until it stops growing, so a scroll then crosses rows that were never on screen.
/// - `notifyutil -p io.github.riffable.iphone.perf.idle` waits for initial motion to settle, then measures
///   process CPU usage (`getrusage`) over an idle window (`seconds,settle-ms`, default `5,3500`).
/// - `notifyutil -p io.github.riffable.iphone.perf.tabs` warms and cycles through the 4 root tabs
///   (`count,interval-ms`, default `12,350`).
/// - `notifyutil -p io.github.riffable.iphone.perf.panel` switches to the new-session tab and opens/closes
///   the model panel (`cycles,open-ms,close-ms`, default `3,500,350`).
@MainActor
enum PerfProbe {
    static let selectTabNotification = Notification.Name("io.github.riffable.iphone.perf.selectTab")
    static let panelActionNotification = Notification.Name("io.github.riffable.iphone.perf.panelAction")
    static let popToRootNotification = Notification.Name("io.github.riffable.iphone.perf.popToRoot")
    private static let log = Logger(subsystem: "io.github.riffable.iphone", category: "perf")
    private static var scroller: Scroller?

    static weak var model: AppModel?

    static func install(model: AppModel) {
        self.model = model
        openLink()
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterAddObserver(center, nil, { _, _, _, _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { PerfProbe.scroll() } }
        }, "io.github.riffable.iphone.perf.scroll" as CFString, nil, .deliverImmediately)
        CFNotificationCenterAddObserver(center, nil, { _, _, _, _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { PerfProbe.typeText() } }
        }, "io.github.riffable.iphone.perf.type" as CFString, nil, .deliverImmediately)
        CFNotificationCenterAddObserver(center, nil, { _, _, _, _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { PerfProbe.loadHistory() } }
        }, "io.github.riffable.iphone.perf.history" as CFString, nil, .deliverImmediately)
        // Opening a link from outside asks for confirmation on the simulator; this opens it in place.
        CFNotificationCenterAddObserver(center, nil, { _, _, _, _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { PerfProbe.openLink() } }
        }, "io.github.riffable.iphone.perf.open" as CFString, nil, .deliverImmediately)
        CFNotificationCenterAddObserver(center, nil, { _, _, _, _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { PerfProbe.measureIdle() } }
        }, "io.github.riffable.iphone.perf.idle" as CFString, nil, .deliverImmediately)
        CFNotificationCenterAddObserver(center, nil, { _, _, _, _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { PerfProbe.cycleTabs() } }
        }, "io.github.riffable.iphone.perf.tabs" as CFString, nil, .deliverImmediately)
        CFNotificationCenterAddObserver(center, nil, { _, _, _, _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { PerfProbe.toggleModelPanel() } }
        }, "io.github.riffable.iphone.perf.panel" as CFString, nil, .deliverImmediately)
    }

    private static var idleTask: Task<Void, Never>?
    private static func measureIdle() {
        guard idleTask == nil else { return }
        let spec = (UserDefaults.standard.string(forKey: "riffet.perf.idle") ?? "").split(separator: ",").compactMap { Double($0) }
        let seconds = max(1, spec.count > 0 ? spec[0] : 5)
        let settleMs = max(0, spec.count > 1 ? spec[1] : 3500)
        idleTask = Task { @MainActor in
            defer { idleTask = nil }
            if settleMs > 0 { try? await Task.sleep(for: .milliseconds(Int(settleMs))) }
            log.info("idle start seconds=\(String(format: "%.1f", seconds), privacy: .public)")
            let startCpu = processCpuMs()
            let startWall = CACurrentMediaTime()
            try? await Task.sleep(for: .milliseconds(Int(seconds * 1000)))
            let elapsed = max(0.001, CACurrentMediaTime() - startWall)
            let cpuMs = max(0, processCpuMs() - startCpu)
            let cpuPct = (cpuMs / (elapsed * 1000)) * 100
            log.info("idle seconds=\(String(format: "%.1f", elapsed), privacy: .public) cpuMs=\(Int(cpuMs.rounded())) cpuPct=\(String(format: "%.2f", cpuPct), privacy: .public)")
        }
    }

    static func processCpuMs() -> Double {
        var usage = rusage()
        guard getrusage(RUSAGE_SELF, &usage) == 0 else { return 0 }
        let user = Double(usage.ru_utime.tv_sec) * 1000 + Double(usage.ru_utime.tv_usec) / 1000
        let sys = Double(usage.ru_stime.tv_sec) * 1000 + Double(usage.ru_stime.tv_usec) / 1000
        return user + sys
    }

    private static var tabsTask: Task<Void, Never>?
    private static func cycleTabs() {
        guard tabsTask == nil else { return }
        let spec = (UserDefaults.standard.string(forKey: "riffet.perf.tabs") ?? "").split(separator: ",").compactMap { Int($0) }
        let count = max(1, spec.first ?? 12)
        let intervalMs = max(100, spec.count > 1 ? spec[1] : 350)
        let order = [RootTab.assistant, .tasks, .settings, .newTask]
        tabsTask = Task { @MainActor in
            defer { tabsTask = nil }
            for tab in order {
                NotificationCenter.default.post(name: selectTabNotification, object: tab.rawValue)
                try? await Task.sleep(for: .milliseconds(250))
            }
            try? await Task.sleep(for: .milliseconds(450))
            log.info("tabs start count=\(count)")
            var durations: [Double] = []
            for step in 0..<count {
                let target = order[step % order.count]
                let t0 = CACurrentMediaTime()
                NotificationCenter.default.post(name: selectTabNotification, object: target.rawValue)
                await Task.yield()
                durations.append((CACurrentMediaTime() - t0) * 1000)
                try? await Task.sleep(for: .milliseconds(intervalMs))
            }
            let sorted = durations.sorted()
            let p95 = sorted.isEmpty ? 0 : sorted[Int(Double(sorted.count - 1) * 0.95)]
            let maxMs = sorted.last ?? 0
            log.info("tabs done count=\(count) p95Ms=\(Int(p95.rounded())) maxMs=\(Int(maxMs.rounded()))")
        }
    }

    private static var panelTask: Task<Void, Never>?
    private static func toggleModelPanel() {
        guard panelTask == nil else { return }
        let spec = (UserDefaults.standard.string(forKey: "riffet.perf.panel") ?? "").split(separator: ",").compactMap { Int($0) }
        let cycles = max(1, spec.first ?? 3)
        let openMs = max(200, spec.count > 1 ? spec[1] : 500)
        let closeMs = max(150, spec.count > 2 ? spec[2] : 350)
        panelTask = Task { @MainActor in
            defer { panelTask = nil }
            NotificationCenter.default.post(name: selectTabNotification, object: RootTab.newTask.rawValue)
            try? await Task.sleep(for: .milliseconds(500))
            // Warm up sheet presentation once so steady-state open/close is measured without first-sheet UIKit init noise.
            NotificationCenter.default.post(name: panelActionNotification, object: "open")
            try? await Task.sleep(for: .milliseconds(openMs))
            NotificationCenter.default.post(name: panelActionNotification, object: "close")
            try? await Task.sleep(for: .milliseconds(closeMs + 150))
            log.info("panel start cycles=\(cycles)")
            var openDurations: [Double] = []
            for _ in 0..<cycles {
                let t0 = CACurrentMediaTime()
                NotificationCenter.default.post(name: panelActionNotification, object: "open")
                await Task.yield()
                openDurations.append((CACurrentMediaTime() - t0) * 1000)
                try? await Task.sleep(for: .milliseconds(openMs))
                NotificationCenter.default.post(name: panelActionNotification, object: "close")
                try? await Task.sleep(for: .milliseconds(closeMs))
            }
            let sorted = openDurations.sorted()
            let p95 = sorted.isEmpty ? 0 : sorted[Int(Double(sorted.count - 1) * 0.95)]
            let maxMs = sorted.last ?? 0
            log.info("panel done cycles=\(cycles) p95Ms=\(Int(p95.rounded())) maxMs=\(Int(maxMs.rounded()))")
        }
    }

    private static func openLink() {
        guard let link = UserDefaults.standard.string(forKey: "riffet.perf.open"), let url = URL(string: link) else { return }
        opening?.isEnabled = false
        opening = nil
        model?.open(url)
        openingSessionID = url.host == "session" ? model?.pendingSessionID : nil
        if openingSessionID != nil { log.info("opening start") }
    }

    private static var openingSessionID: String?
    private static var opening: UIUpdateLink?

    /// Observe only the main list opened by the command. UIKit delivers committed updates without
    /// requesting frames. Finish separately so a perfectly still screen also produces a result.
    static func observeOpening(_ list: ConversationTranscriptList.Controller) {
        guard let id = openingSessionID, model?.workbench?.presentation?.sessionId == id,
              list.configuration.rowsToken != nil else { return }
        openingSessionID = nil
        let measurement = OpeningMeasurement()
        let link = UIUpdateLink(view: list.collection)
        opening = link
        link.addAction(to: .afterCATransactionCommit) { [weak list] link, _ in
            guard let list, list.active, list.shouldFollow, scroller == nil else {
                link.isEnabled = false
                return
            }
            measurement.sample(list)
        }
        link.isEnabled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak link, weak list] in
            guard let link, opening === link else { return }
            let interrupted = !link.isEnabled || list?.active != true || list?.viewIfLoaded?.window == nil
            link.isEnabled = false
            opening = nil
            let shifts = String(format: "maxGapPt=%.2f maxShiftPt=%.2f maxChangedShiftPt=%.2f",
                                Double(measurement.gap), Double(measurement.shift), Double(measurement.changedShift))
            log.info("opening samples=\(measurement.samples) comparisons=\(measurement.comparisons) \(shifts, privacy: .public) interrupted=\(interrupted)")
        }
    }

    @MainActor private final class OpeningMeasurement {
        private var previous: (id: String, y: CGFloat, token: Int?)?
        var samples = 0
        var comparisons = 0
        var gap: CGFloat = 0
        var shift: CGFloat = 0
        var changedShift: CGFloat = 0

        func sample(_ list: ConversationTranscriptList.Controller) {
            let viewport = list.viewport
            guard !viewport.isEmpty else { return }
            samples += 1
            let bottom = max(0, list.collection.contentSize.height - viewport.height)
            gap = max(gap, abs(bottom - viewport.minY))
            let token = list.configuration.rowsToken
            // The last frame's top row may now be off screen. Locate it by id even in that case.
            if let previous, let path = list.dataSource.indexPath(for: previous.id),
               let frame = list.layout.layoutAttributesForItem(at: path)?.frame {
                comparisons += 1
                let delta = abs(frame.minY - list.collection.contentOffset.y - previous.y)
                if previous.token == token { shift = max(shift, delta) }
                else { changedShift = max(changedShift, delta) }
            }
            previous = nil
            if let first = list.layout.layoutAttributesForElements(in: viewport)?.first,
               let id = list.dataSource.itemIdentifier(for: first.indexPath) {
                previous = (id, first.frame.minY - list.collection.contentOffset.y, token)
            }
        }
    }

    private static var history: Task<Void, Never>?
    private static func loadHistory() {
        guard history == nil, let workbench = model?.workbench else { log.info("history: no conversation"); return }
        history = Task { @MainActor in
            defer { history = nil }
            let rows: @MainActor () -> Int = { workbench.presentation?.grouping.rows.count ?? 0 }
            var pages = 0, stale = 0
            // A page that adds nothing twice in a row is the start of the transcript (or a failure).
            while stale < 2 && pages < 200 {
                let before = rows()
                workbench.loadOlder()
                try? await Task.sleep(for: .milliseconds(300))
                while workbench.loadingHistory { try? await Task.sleep(for: .milliseconds(100)) }
                try? await Task.sleep(for: .milliseconds(400))
                if rows() > before { pages += 1; stale = 0 } else { stale += 1 }
            }
            log.info("history pages=\(pages) rows=\(rows())")
        }
    }

    private static func scroll() {
        guard scroller == nil, let view = tallestScrollView() else { log.info("scroll: no scroll view"); return }
        let spec = (UserDefaults.standard.string(forKey: "riffet.perf.scroll") ?? "").split(separator: ",").compactMap { Double($0) }
        let speed = spec.count > 0 ? spec[0] : 1500, distance = spec.count > 1 ? spec[1] : 3000, cycles = spec.count > 2 ? Int(spec[2]) : 2
        scroller = Scroller(view: view, speed: speed, distance: distance, cycles: cycles) { summary in
            log.info("scroll \(String(describing: Swift.type(of: view)), privacy: .public) \(summary, privacy: .public)")
            scroller = nil
        }
    }

    /// Types `riffet.perf.type` (`count,interval-ms`, default `150,60`) into the editable text view on
    /// screen, one character per interval, the way the keyboard inserts it, then logs how long it took.
    private static var typing: Timer?
    private static func typeText() {
        guard typing == nil else { return }
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        guard let field = windows.lazy.compactMap({ editable(in: $0) }).first else { log.info("type: no text view"); return }
        let spec = (UserDefaults.standard.string(forKey: "riffet.perf.type") ?? "").split(separator: ",").compactMap { Int($0) }
        let count = spec.first ?? 150, interval = Double(spec.count > 1 ? spec[1] : 60) / 1000
        let sample = Array("流畅输入测试 typing ")
        field.becomeFirstResponder()
        field.selectedRange = NSRange(location: (field.text as NSString).length, length: 0)
        var typed = 0
        let started = CACurrentMediaTime()
        typing = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { timer in
            MainActor.assumeIsolated {
                field.insertText(String(sample[typed % sample.count]))
                typed += 1
                guard typed >= count else { return }
                timer.invalidate(); typing = nil
                log.info("typed \(count) characters in \(Int((CACurrentMediaTime() - started) * 1000)) ms")
            }
        }
    }
    static func editable(in view: UIView) -> UITextView? {
        if let text = view as? UITextView, text.isEditable, !text.isHidden, text.window != nil { return text }
        for child in view.subviews { if let found = editable(in: child) { return found } }
        return nil
    }

    /// The scroll view a finger at the middle of the screen would move: the nearest vertically scrollable
    /// ancestor of what is hit there.
    static func tallestScrollView() -> UIScrollView? {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        guard let window = windows.first(where: \.isKeyWindow) else { return nil }
        var view = window.hitTest(CGPoint(x: window.bounds.midX, y: window.bounds.midY), with: nil)
        while let current = view {
            if let scroll = current as? UIScrollView, scroll.contentSize.height > scroll.bounds.height { return scroll }
            view = current.superview
        }
        return nil
    }

    /// Moves the offset at a constant speed on every display frame, the way a steady drag does, and
    /// records how late each frame was.
    private final class Scroller: NSObject {
        let view: UIScrollView
        let speed: Double
        let distance: Double
        var remainingLegs: Int
        var direction = -1.0
        var travelled = 0.0
        var last: CFTimeInterval = 0
        var intervals: [Double] = []
        let done: (String) -> Void
        var link: CADisplayLink?

        init(view: UIScrollView, speed: Double, distance: Double, cycles: Int, done: @escaping (String) -> Void) {
            self.view = view; self.speed = speed; self.distance = distance; self.remainingLegs = max(1, cycles) * 2; self.done = done
            super.init()
            let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
            link.add(to: .main, forMode: .common)
            self.link = link
        }

        @objc func tick(_ link: CADisplayLink) {
            let now = link.timestamp
            defer { last = now }
            guard last > 0 else { return }
            let dt = now - last
            intervals.append(dt * 1000)
            let step = min(speed * dt, distance - travelled)
            let top = -view.adjustedContentInset.top
            let bottom = max(top, view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom)
            let next = min(bottom, max(top, view.contentOffset.y + direction * step))
            view.contentOffset.y = next
            travelled += step
            if travelled >= distance || next == top || next == bottom {
                remainingLegs -= 1; travelled = 0; direction = -direction
                if remainingLegs == 0 { finish() }
            }
        }

        func finish() {
            link?.invalidate(); link = nil
            let expected = 1000 / Double(max(1, UIScreen.main.maximumFramesPerSecond))
            let sorted = intervals.sorted()
            let late = intervals.filter { $0 > expected * 1.5 }
            let dropped = intervals.reduce(0) { $0 + max(0, Int(($1 / expected).rounded()) - 1) }
            let p95 = sorted.isEmpty ? 0 : sorted[Int(Double(sorted.count - 1) * 0.95)]
            done("frames=\(intervals.count) late=\(late.count) dropped=\(dropped) p95=\(Int(p95))ms max=\(Int(sorted.last ?? 0))ms speed=\(Int(speed))")
        }
    }
}
#endif

extension View {
    @ViewBuilder func perfTabProbe(_ tabRaw: Binding<String>, onPop: (() -> Void)? = nil) -> some View {
        #if DEBUG || RIFFET_BENCHMARK
        self.onReceive(NotificationCenter.default.publisher(for: PerfProbe.selectTabNotification)) { note in
            if let raw = note.object as? String { tabRaw.wrappedValue = raw }
        }
        .onReceive(NotificationCenter.default.publisher(for: PerfProbe.popToRootNotification)) { _ in
            onPop?()
        }
        #else
        self
        #endif
    }

    @ViewBuilder func perfModelPanelProbe(open: @escaping () -> Void, close: @escaping () -> Void) -> some View {
        #if DEBUG || RIFFET_BENCHMARK
        self.onReceive(NotificationCenter.default.publisher(for: PerfProbe.panelActionNotification)) { note in
            switch note.object as? String {
            case "open": open()
            case "close": close()
            default: break
            }
        }
        #else
        self
        #endif
    }
}
