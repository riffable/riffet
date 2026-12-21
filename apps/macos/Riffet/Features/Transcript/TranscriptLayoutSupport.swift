import Foundation
import RiffetKit

/// Per-session memo of Kotlin `toolPresentation` keyed by `(ObjectIdentifier(item), stale, root)`.
/// Strongly retains each `TimelineItemTool` while cached so freed heap addresses cannot collide
/// (ABA), and prunes to live tool instances after each complete layout pass (aligned with iOS
/// `ConversationToolPresentationMemo`).
final class ToolPresentationMemo: @unchecked Sendable {
    private struct Key: Hashable {
        let item: ObjectIdentifier
        let stale: Bool
        let root: String?
    }

    private struct Entry {
        let item: TimelineItemTool
        let presentation: ToolPresentation
    }

    private let lock = NSLock()
    private var entries: [Key: Entry] = [:]
    private var touched: Set<Key> = []

    func presentation(for item: TimelineItemTool, root: String?, stale: Bool) -> ToolPresentation {
        let key = Key(item: ObjectIdentifier(item), stale: stale, root: root)
        lock.lock()
        if let hit = entries[key] {
            touched.insert(key)
            lock.unlock()
            return hit.presentation
        }
        lock.unlock()
        let computed = toolPresentation(item: item, root: root, stale: stale)
        lock.lock()
        entries[key] = Entry(item: item, presentation: computed)
        touched.insert(key)
        lock.unlock()
        return computed
    }

    func beginPass() {
        lock.lock()
        touched.removeAll(keepingCapacity: true)
        lock.unlock()
    }

    func finishPass(activeToolIds: Set<ObjectIdentifier>?) {
        lock.lock()
        if let activeToolIds {
            entries = entries.filter { activeToolIds.contains($0.key.item) || touched.contains($0.key) }
        } else if entries.count > 2048 {
            entries = entries.filter { touched.contains($0.key) }
        }
        lock.unlock()
    }
}

/// Single persistent 4 MiB-stack worker thread for transcript layout passes, avoiding pthread
/// creation/teardown on every streaming chunk while keeping the stack depth Debug layout needs.
final class TranscriptLayoutWorker: @unchecked Sendable {
    private let condition = NSCondition()
    private var pending: (@Sendable () -> Void)?
    private var stopped = false
    private var started = false

    func submit(_ work: @escaping @Sendable () -> Void) {
        condition.lock()
        guard !stopped else {
            condition.unlock()
            return
        }
        pending = work
        if !started {
            started = true
            let thread = Thread { [weak self] in self?.loop() }
            thread.name = "io.github.riffable.transcript.layout"
            // perf-rules: allow pthread stack size for Debug CoreText/Swift layout recursion
            thread.stackSize = 4 * 1024 * 1024
            thread.qualityOfService = .userInitiated
            thread.start()
        }
        condition.signal()
        condition.unlock()
    }

    func stop() {
        condition.lock()
        stopped = true
        pending = nil
        condition.signal()
        condition.unlock()
    }

    private func loop() {
        while true {
            condition.lock()
            while pending == nil && !stopped { condition.wait() }
            if stopped {
                condition.unlock()
                return
            }
            let work = pending
            pending = nil
            condition.unlock()
            autoreleasepool { work?() }
        }
    }
}
