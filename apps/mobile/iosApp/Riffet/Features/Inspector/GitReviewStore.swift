import Foundation
import Observation
import RiffetKit

/// One unsent line remark. The Git panel owns the store and keeps it across files.
struct GitReviewDraft: Identifiable, Equatable {
    let id: UUID
    let path: String
    let line: Int
    var body: String
    var quote: String
}

/// The line an editor is open on; [draftID] is set when editing an existing remark.
struct GitReviewTarget: Identifiable, Equatable {
    let id: UUID
    let path: String
    let line: Int
    let quote: String
    let draftID: UUID?
    let initialBody: String

    init(path: String, line: Int, quote: String, draftID: UUID? = nil, initialBody: String = "", id: UUID = UUID()) {
        self.id = id
        self.path = path
        self.line = line
        self.quote = quote
        self.draftID = draftID
        self.initialBody = initialBody
    }

    init(draft: GitReviewDraft) {
        self.init(path: draft.path, line: draft.line, quote: draft.quote, draftID: draft.id, initialBody: draft.body, id: draft.id)
    }
}

/// The remarks waiting to be sent for one Git panel/server/project. Held by `GitPanelModel` so
/// remarks survive navigating between files; dropped with the panel. Sending clears only after the
/// server accepts; the command id is reused for an unchanged retry and rotated after every edit.
@MainActor
@Observable
final class GitReviewStore {
    private(set) var drafts: [GitReviewDraft] = []
    private(set) var sending = false
    var error: String?
    private var commandID: String?

    func draft(at path: String, line: Int, quote: String) -> GitReviewDraft? {
        drafts.first { $0.path == path && $0.line == line && $0.quote == quote }
    }

    func upsert(path: String, line: Int, quote: String, draftID: UUID?, body: String) {
        guard !sending else { return }
        let text = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        if let draftID, let index = drafts.firstIndex(where: { $0.id == draftID }) {
            drafts[index].body = text
            if !quote.isEmpty { drafts[index].quote = quote }
        } else if let index = drafts.firstIndex(where: { $0.path == path && $0.line == line && $0.quote == quote }) {
            drafts[index].body = text
            if !quote.isEmpty { drafts[index].quote = quote }
        } else {
            drafts.append(GitReviewDraft(id: UUID(), path: path, line: line, body: text, quote: quote))
        }
        // The batch changed: a retry must not replay the previous command id.
        commandID = nil
        error = nil
    }

    func remove(_ id: UUID) {
        guard !sending else { return }
        drafts.removeAll { $0.id == id }
        commandID = nil
    }

    func clear() {
        guard !sending else { return }
        drafts.removeAll()
        commandID = nil
        error = nil
    }

    /// Sends every remark (all files) to the source session. Returns true only after acceptance.
    func send(api: RiffetApi, sessionID: String) async -> Bool {
        guard !drafts.isEmpty, !sending, !sessionID.isEmpty else { return false }
        sending = true
        error = nil
        let id = commandID ?? UUID().uuidString
        commandID = id
        do {
            let comments = drafts.map { draft in
                ReviewComment(
                    path: draft.path,
                    line: KotlinLong(value: Int64(draft.line)),
                    endLine: nil,
                    body: draft.body,
                    quote: draft.quote.isEmpty ? nil : draft.quote
                )
            }
            _ = try await api.sendReview(sessionId: sessionID, commandId: id, comments: comments, note: nil)
            drafts.removeAll()
            commandID = nil
            sending = false
            return true
        } catch {
            sending = false
            self.error = error.riffetMessage
            return false
        }
    }
}
