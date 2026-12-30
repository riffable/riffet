import AppKit
import Observation
import RiffetKit

/// The rows a feed hands the layout queue, read there (Kotlin objects are safe to read off the
/// main thread; converting them is what costs).
struct TranscriptRows {
    var rows: [any TimelineRow] = []
    var compact: [Bool] = []
    var speeds: [String: SpeedTag] = [:]
    var tokens: [String: TokenTag] = [:]
    var turns: [TurnTick] = []
    /// Facts about the rows the view around the transcript needs, found while reading them.
    var flags: Set<String> = []
    /// The row holding the running turn's footer (`TimelinePresentation.heldFooter`): the working
    /// line goes in its place there, and is a row of its own below the rest only when this is nil.
    var heldFooter: String?
}

/// What the transcript shows, read on the main thread from observable state. `rows` runs on the
/// layout queue; `identity` changes whenever it would return something else.
struct TranscriptFeed {
    enum Older: Equatable { case idle, loading, failed }

    var sessionId: String?
    var identity: AnyObject?
    var rows: @Sendable () -> TranscriptRows
    var older: Older?
    var working: WorkingSpec?
    /// A visible compaction activity owns the progress line; its turn needs no empty footer slot.
    var suppressesHeldFooter = false
    var sessionWorking: Bool
    var root: String?
    var projectId: String?
    /// Show "还没有消息" when there are no rows.
    var emptyText: Bool
    /// Show "正在启动…" when there are no rows (the session is working and has produced nothing yet).
    var startingText = false
    /// The origin line, shown as the first row once the start of the history is reached.
    var lineage: LineageSpec?
    /// The successor line, shown as the last row when this conversation was handed off.
    var handedOff: HandedOffSpec?
    var supportsRecovery = false
    var failureActions: Set<String> = []
    var blockageNoticeRunId: String?
    var messageCheckRunId: String?
    var messageCheckLabel: String?
    var unconfirmedStopTarget: SessionBlockageTarget?
    /// `AppSettings.sessionView`: the footer elements are dropped at layout, the working line's in the feed.
    var hidden: Set<String> = []
    /// Resolved model display labels keyed by runId, plus the conversation fallback, when `footerModel` is shown.
    var footerModels: [String: String] = [:]
    var fallbackFooterModel: String? = nil
    /// What plugin commands run on this conversation's answers have answered, drawn under those answers.
    var commandResults: [CommandResultSpec] = []
    /// Live Agent calls initiated by this session (`GET /api/sessions/:id/calls`), plus the call currently open in `CallSplitPane`.
    var callContext = CallRowContext()
    /// Transient inline `/` query cards rendered at the tail of the transcript.
    var slashCards: [SlashCardSpec] = []

    func same(as other: TranscriptFeed) -> Bool {
        unconfirmedStopTarget == other.unconfirmedStopTarget && messageCheckLabel == other.messageCheckLabel && messageCheckRunId == other.messageCheckRunId && blockageNoticeRunId == other.blockageNoticeRunId && hidden == other.hidden && footerModels == other.footerModels && fallbackFooterModel == other.fallbackFooterModel && commandResults == other.commandResults && callContext == other.callContext && slashCards == other.slashCards && supportsRecovery == other.supportsRecovery && identity === other.identity && older == other.older && sessionWorking == other.sessionWorking && root == other.root
            && failureActions == other.failureActions && suppressesHeldFooter == other.suppressesHeldFooter
            && emptyText == other.emptyText && startingText == other.startingText && working?.step == other.working?.step && working?.since == other.working?.since
            && working?.speed?.label == other.working?.speed?.label && working?.tokens?.label == other.working?.tokens?.label && working?.tokens?.estimated == other.working?.tokens?.estimated && working?.stopping == other.working?.stopping && working?.progressLabel == other.working?.progressLabel
            && working?.background == other.working?.background && (working == nil) == (other.working == nil) && lineage == other.lineage && handedOff == other.handedOff
    }
}

/// What a finished turn can be taken back to: a new conversation from it, or its code before it ran.
enum TurnAction {
    case fork
    case rewind
}

/// What the transcript's clicks reach outside it.
struct TranscriptActions {
    var loadOlder: () -> Void = {}
    var retryHistory: () -> Void = {}
    var openSubagent: ((String, String) -> Void)?
    var quote: ((String) -> Void)?
    /// Restores a rejected input from its own user row, rather than a persistent composer banner.
    var restoreInput: ((Run) -> Void)?
    var checkRun: ((Run) -> Void)?
    var retryRun: ((Run) -> Void)?
    var cancelSteer: ((Run) -> Void)?
    var openFailureRecovery: ((String, String) -> Void)?
    var openVisualization: (String, String, Bool) -> Void = { _, _, _ in }
    /// A click on a path or a file link (path, line): previews it in the window the transcript is in.
    var openFile: (String, Int?) -> Void = { _, _ in }
    /// File location and actions for a link's context menu, resolved in the owning server/project.
    var fileMenu: ((String) -> [NSMenuItem])?
    /// The file a link written in the conversation's text names (`resolveFileMention`): one its tools touched.
    var resolveFile: (String) -> String = { $0 }
    /// Asks the server to stop a background task; false when the request failed.
    var stopActivity: (String) async -> Bool = { _ in false }
    /// The full text behind an activity's preview; nil when it cannot be read.
    var activityText: (String) async -> String? = { _ in nil }
    var referencePages: (String) async -> [String]? = { _ in nil }
    /// Replaces a row sent as a preview (`truncated`) with all of it; false when it was whole or cannot be read.
    var expandRow: (String) async -> Bool = { _ in false }
    /// Fork or rewind from a finished answer's run; nil where the transcript offers neither (a subagent's).
    var turn: ((TurnAction, String) -> Void)?
    /// Saves, highlights and edits marks (收藏); nil where answers cannot be marked (a subagent's).
    var mark: ((MarkCommand) -> Void)?
    /// Opens 导出图片 for an answer or a passage; the conversation fills in where it was said.
    var exportImage: ((ShareSource) -> Void)?
    /// A focus that reads older pages (a saved reply) did not find its message.
    var focusMissed: () -> Void = {}
    /// Opens another conversation (the lineage row's parent).
    var openSession: (String) -> Void = { _ in }
    /// Opens the conversation's session info (the background line).
    var openSessionInfo: () -> Void = {}
    /// Resolved when opening the answer footer so the speaker and plugin state are current.
    var speechAction: ((TimelineItemAssistant) -> (playing: Bool, toggle: () -> Void)?)?
    /// The plugin commands an answer's menu offers, with the glyph of each; empty where answers take none.
    var messageCommands: [(title: String, symbol: String, id: String)] = []
    /// Runs a message command on an answer (command id, answer text, run id).
    var runMessageCommand: (String, String, String?) -> Void = { _, _, _ in }
    /// Closes the result of a message command, by its id.
    var dismissCommandResult: (String) -> Void = { _ in }
    /// Runs a failed message command again, by its result id.
    var retryCommandResult: (String) -> Void = { _ in }
    /// Opens model settings for a message command (`use`: Auxiliary models, otherwise Quick chat).
    var chooseCommandModel: (Bool) -> Void = { _ in }
    /// Opens an `agent_call` / `agent_wait` target in `CallSplitPane` (or full-page on narrow windows).
    var openCall: (String) -> Void = { _ in }
    /// Dismisses a transient inline `/` query card by id.
    var dismissSlashCard: (String) -> Void = { _ in }
    /// Retries a failed inline `/` query card by id.
    var retrySlashCard: (String) -> Void = { _ in }
    /// Runs a follow-up slash command from an inline `/` card (such as `/compact`).
    var runSlashCommand: (String) -> Void = { _ in }
}

/// Where the transcript scrolls next: a search hit's event, or a saved reply's message.
struct TranscriptFocus: Equatable {
    /// The conversation it is for; a transcript of another one (still on screen while the switch
    /// lands) leaves it alone. Nil for whichever is open.
    var sessionId: String?
    var sequence: Int64?
    /// Native ids of the message, matched before the sequence.
    var messageIds: [String] = []
    var runId: String?
    /// A highlight's words: the transcript scrolls to them rather than to the whole answer.
    var quote: MarkQuote?
    /// Read older pages until the message is loaded (up to `TranscriptController.focusPageLimit`);
    /// otherwise the nearest loaded row is taken.
    var exact = false
    /// Repeating the same focus scrolls again.
    var token = UUID()
}

/// Where a focus is in the loaded transcript.
enum TranscriptFocusMatch {
    /// The row, and the item inside it when the row is a process block (a picture, a tool call).
    case row(String, item: String?)
    /// Older than the loaded part: read another page.
    case older
}

/// The transcript's scroll state for the SwiftUI around it (turn rail, back-to-bottom button).
@MainActor
@Observable
final class TranscriptScrollState {
    var atBottom = true
    var activeTurn = 0
    var turns: [TurnTick] = []
    var hasRows = false
    /// The conversation whose list owns this state.
    var sessionId: String?
    /// The first rows are on screen.
    var loaded = false
    var flags: Set<String> = []
    @ObservationIgnored weak var controller: TranscriptController?
}

/// Holds the transcript and reports what the controller must react to.
final class TranscriptRootView: NSView {
    var onAppearanceChange: (() -> Void)?
    var onLayout: (() -> Void)?

    override var isFlipped: Bool { true }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        onAppearanceChange?()
    }

    override func layout() {
        super.layout()
        onLayout?()
    }
}

final class TranscriptScrollView: NSScrollView {
    var onWheel: ((NSEvent) -> Void)?

    override func scrollWheel(with event: NSEvent) {
        onWheel?(event)
        super.scrollWheel(with: event)
    }
}

final class TranscriptTable: NSTableView {
    override func validateProposedFirstResponder(_ responder: NSResponder, for event: NSEvent?) -> Bool { true }
}
