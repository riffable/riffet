import Foundation
import RiffetKit

/// The reader's disclosures: which process blocks, thoughts, tool calls and shells are open, which
/// code blocks are wrapped or rendered. Written on the main thread, read by layout on the
/// layout queue; each row carries a version so a toggle re-lays out only that row.
final class TranscriptUIStore: @unchecked Sendable {
    private let lock = NSLock()
    private let folds: ProcessFolds
    private var opened: Set<String> = []
    /// Open item disclosures (`thought:…`, `tool:…`, `job:…`, `status:…`, `notice:…`) per row key.
    private var openedInRow: [String: Set<String>] = [:]
    /// A tool run's fold as the reader set it; absent, the run follows `RowBuilder.toolRunOpen`.
    private var toolRunChoices: [String: Bool] = [:]
    /// Tool runs explicitly opened by the reader per row key.
    private var toolRunsInRow: [String: Set<String>] = [:]
    /// The run each folded-able tool call belongs to, so a search hit inside a folded run can open it.
    private var toolRunOfItem: [String: String] = [:]
    /// The run each item disclosure id (`thought:…`, `tool:…`, `job:…`) belongs to.
    private var toolRunOfDisclosure: [String: String] = [:]
    private var wrapped: Set<String> = []
    private var rendered: Set<String> = []
    private var versions: [String: Int] = [:]
    /// Activities with a stop request out, and when; read as stopping for a while, then the server's word stands.
    private var stopping: [String: Date] = [:]
    private var activityTexts: [String: String] = [:]
    private var referencePages: [String: [String]] = [:]
    private var referencePositions: [String: Int] = [:]
    private var textsLoading: Set<String> = []
    private var textsFailed: Set<String> = []

    init(completedProcessesOpen: Bool) {
        folds = ProcessFolds(completedProcessesOpen: completedProcessesOpen)
    }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    func processOpen(_ row: TimelineRowProcess, key: String) -> Bool {
        locked { folds.isOpen(key: key, held: !row.canAutoFold) }
    }

    /// Applies a grouping's run states; the rows whose block opened or closed get a new version.
    func sync(_ states: [ProcessFolds.State], reading: (String) -> Bool) {
        locked {
            for key in folds.sync(states, reading: reading) { versions[key, default: 0] += 1 }
        }
    }

    func toggleProcess(_ row: TimelineRowProcess, key: String) {
        locked {
            folds.toggle(key: key, held: !row.canAutoFold)
            versions[key, default: 0] += 1
        }
    }

    static let stopGrace: TimeInterval = 20

    func isStopping(_ id: String) -> Bool { locked { stopping[id].map { Date().timeIntervalSince($0) < Self.stopGrace } ?? false } }

    func setStopping(_ id: String, _ on: Bool, row: String) {
        locked {
            if on { stopping[id] = Date() } else { stopping[id] = nil }
            versions[row, default: 0] += 1
        }
    }

    func activityText(_ blobRef: String) -> String? { locked { activityTexts[blobRef] } }
    func referencePage(_ blobRef: String) -> (text: String, page: Int, count: Int)? { locked {
        guard let pages = referencePages[blobRef], !pages.isEmpty else { return nil }
        let page = referencePositions[blobRef, default: 0]
        return (pages[page], page, pages.count)
    } }
    func finishReference(_ blobRef: String, pages: [String]?, row: String) { locked {
        textsLoading.remove(blobRef)
        if let pages { referencePages[blobRef] = pages; referencePositions[blobRef] = 0 } else { textsFailed.insert(blobRef) }
        versions[row, default: 0] += 1
    } }
    func moveReference(_ blobRef: String, page: Int, row: String) { locked {
        guard let pages = referencePages[blobRef], pages.indices.contains(page) else { return }
        referencePositions[blobRef] = page
        versions[row, default: 0] += 1
    } }
    func activityTextState(_ blobRef: String) -> (loading: Bool, failed: Bool) { locked { (textsLoading.contains(blobRef), textsFailed.contains(blobRef)) } }

    func beginActivityText(_ blobRef: String, row: String) {
        locked { textsLoading.insert(blobRef); textsFailed.remove(blobRef); versions[row, default: 0] += 1 }
    }

    func finishActivityText(_ blobRef: String, text: String?, row: String) {
        locked {
            textsLoading.remove(blobRef)
            if let text { activityTexts[blobRef] = text } else { textsFailed.insert(blobRef) }
            versions[row, default: 0] += 1
        }
    }

    func toolRunChoice(_ id: String) -> Bool? { locked { toolRunChoices[id] } }

    func setToolRunChoice(_ id: String, open: Bool, row: String) {
        locked {
            toolRunChoices[id] = open
            if open { toolRunsInRow[row, default: []].insert(id) }
            else { toolRunsInRow[row]?.remove(id) }
            versions[row, default: 0] += 1
        }
    }

    /// Notes which run [items] were laid out in; read by `revealToolRun` and `hasOpenDetail`.
    func noteToolRun(_ id: String, items: [String], disclosures: [String] = []) {
        locked {
            for item in items { toolRunOfItem[item] = id }
            for disclosure in disclosures { toolRunOfDisclosure[disclosure] = id }
        }
    }

    /// Opens the run holding [item]; false when it is in none.
    func revealToolRun(containing item: String, row: String) -> Bool {
        locked {
            guard let id = toolRunOfItem[item], toolRunChoices[id] != true else { return false }
            toolRunChoices[id] = true
            toolRunsInRow[row, default: []].insert(id)
            versions[row, default: 0] += 1
            return true
        }
    }

    func isOpen(_ id: String) -> Bool { locked { opened.contains(id) } }
    func isWrapped(_ id: String) -> Bool { locked { wrapped.contains(id) } }
    func isRendered(_ id: String, default defaultValue: Bool = false) -> Bool { locked { rendered.contains(id) ? !defaultValue : defaultValue } }

    func hasOpenDetail(inRow row: String) -> Bool {
        locked {
            if !(toolRunsInRow[row]?.isEmpty ?? true) { return true }
            guard let ids = openedInRow[row] else { return false }
            return ids.contains { id in
                guard let runId = toolRunOfDisclosure[id] else { return true }
                return toolRunChoices[runId] != false
            }
        }
    }

    func toggle(_ action: TranscriptAction, row: String) {
        locked {
            switch action {
            case let .toggle(id):
                flip(&opened, id)
                if opened.contains(id) { openedInRow[row, default: []].insert(id) }
                else { openedInRow[row]?.remove(id) }
            case let .toggleWrap(id): flip(&wrapped, id)
            case let .toggleRendered(id): flip(&rendered, id)
            default: return
            }
            versions[row, default: 0] += 1
        }
    }

    private func flip(_ set: inout Set<String>, _ id: String) {
        if set.remove(id) == nil { set.insert(id) }
    }

    func version(_ row: String) -> Int { locked { versions[row] ?? 0 } }
}

/// Where the conversation came from, as the transcript's first row (the web's `lead`): the title opens
/// the conversation it was forked or handed off from.
struct LineageSpec: Equatable {
    var forked: Bool
    /// The parent conversation's Agent label; nil when the parent is not in the list.
    var agent: String?
    var title: String
    var parentId: String
}

/// Where this conversation went, as the transcript's last row: it was handed to another Agent, whose
/// label opens the new conversation. The conversation itself stays usable, so this is a line in the
/// history rather than a bar by the composer.
struct HandedOffSpec: Equatable {
    /// The successor conversation's Agent label; nil when it is not in the list.
    var agent: String?
    var successorId: String
}

/// What a plugin command run on an answer's ⋯ menu answered, shown as a block under that answer. [text]
/// and [error] are nil while it runs. The runner (`PluginCommandRunner.results`) holds it; rows only draw it.
struct CommandResultSpec: Equatable, Sendable {
    let id: String
    let token: UUID
    let sessionId: String
    /// Names the answer it was run on (`match`), so the row of that answer finds it again.
    let match: String
    let commandId: String
    let answerText: String
    let runId: String?
    let settingsKey: String
    var title: String
    let symbol: String
    var text: String?
    var error: String?
    var chooseModel = false
    var chooseUse = false

    /// The answer's identity: conversation, run and a hash of its text (the same text of two runs is two answers).
    static func match(sessionId: String, runId: String?, text: String) -> String {
        var value: UInt32 = 0x811c9dc5
        for byte in text.utf8 { value = (value ^ UInt32(byte)) &* 0x01000193 }
        return "\(sessionId)\0\(runId ?? "")\0\(text.utf8.count):\(value)"
    }
}

/// What one transcript row is made from.
enum RowSource {
    /// A command's result under the answer row before it.
    case commandResult(CommandResultSpec)
    /// An inline structured `/` workbench query card (`/context`, `/usage`, `/status`, `/mcp`, `/skills`, `/help`, `/goal`).
    case slashCard(SlashCardSpec)
    case timeline(any TimelineRow, gap: RowGap, speed: SpeedTag?)
    case lineage(LineageSpec)
    case handedOff(HandedOffSpec)
    /// Shown only when an older page keeps failing; paging otherwise happens unseen.
    case olderFailed
    /// Shown above the oldest row while a page is being read, so reaching the top says why it is not the top yet.
    case olderLoading
    case working(WorkingSpec)
    /// A line of text on an otherwise empty transcript ("还没有消息", "正在启动…").
    case empty(String)
    /// Pending approval/question/plan review card hosted in the scrollable transcript tail.
    case interaction(height: CGFloat)
    case bottom
}

/// The existing turn identity can come from a Run or directly from the provider.
func turnMatchesStopTarget(_ turnKey: String, target: SessionBlockageTarget?) -> Bool {
    guard let target else { return false }
    if let runId = target.runId, !runId.isEmpty, runIdFromTurnKey(turnKey: turnKey) == runId { return true }
    return target.nativeTurnId.map { !$0.isEmpty && $0 == turnKey } ?? false
}
