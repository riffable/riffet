import Foundation
import Observation
import RiffetKit
import UIKit

/// Values the app rewrites while it is being used: drafts on every edit, reading positions, learned
/// image shapes. They live outside `UserDefaults.standard` because every write there makes each
/// `@AppStorage` in the app report a change, so the root view and every open page re-evaluated
/// on each keystroke (docs/guide/ios-performance.md §2.2).
enum AppStateDefaults {
    nonisolated(unsafe) static let store = UserDefaults(suiteName: "io.github.riffable.iphone.state") ?? .standard

    /// A value written by an earlier version to the standard store, moved here on first read.
    static func object(forKey key: String) -> Any? {
        if let value = store.object(forKey: key) { return value }
        guard let legacy = UserDefaults.standard.object(forKey: key) else { return nil }
        store.set(legacy, forKey: key)
        UserDefaults.standard.removeObject(forKey: key) // perf-rules: allow once per key, moving it out
        return legacy
    }
    static func data(forKey key: String) -> Data? { object(forKey: key) as? Data }
    static func string(forKey key: String) -> String? { object(forKey: key) as? String }
    static func remove(_ key: String) {
        store.removeObject(forKey: key)
        UserDefaults.standard.removeObject(forKey: key) // perf-rules: allow a value never moved, on deletion only
    }
}

@MainActor @Observable
final class DraftStore {
    private let prefix: String
    /// Not observed: `draft(_:)` runs inside `body`, and an observed insertion there invalidated every
    /// view that had asked for any draft, the open conversation included, for one more full pass
    /// (docs/guide/ios-performance.md §2.3). `loaded` tells the rows that read `hasContent` instead.
    @ObservationIgnored private var entries: [String: MessageDraft] = [:]
    @ObservationIgnored private var unloadedContent: [String: Bool] = [:]
    private var loaded = 0
    private(set) var newDraftKey: String
    init(server: String) {
        let namespace = "riffet.ios.\(server)."
        prefix = namespace
        newDraftKey = AppStateDefaults.store.string(forKey: namespace + "newDraftKey") ?? "new"
    }

    var newTask: MessageDraft { draft(newDraftKey) }
    var canSelectNewTarget: Bool {
        let draft = newTask
        return !draft.creating && draft.pendingCreationID == nil && !draft.uploading
    }

    /// Projectless drafts need their linked server even when the scene is recreated.
    var newTaskServer: String {
        for prefix in ["new.global.", "new.unselected."] where newDraftKey.hasPrefix(prefix) {
            return String(newDraftKey.dropFirst(prefix.count))
        }
        if newDraftKey == "new", newTask.pendingCreationID != nil {
            return newTask.legacyCreationServer ?? ""
        }
        return ""
    }

    /// Keep the pre-existing "new" draft in place, including pending sends. The first real
    /// project selection can take an untargeted prompt. Later switches restore a separate draft.
    @discardableResult
    func selectNewTarget(_ id: String?, server: String = "") -> Bool {
        guard canSelectNewTarget else { return false }
        let current = newTask
        let initial = draft("new")
        let next: String
        if let id, !id.isEmpty {
            next = initial.projectID == id || (newDraftKey == "new" && initial.projectID == nil && server.isEmpty) ? "new" : "new.project." + id
        } else if id == "" && server.isEmpty && initial.projectID == "" {
            next = "new"
        } else {
            next = (id == nil ? "new.unselected." : "new.global.") + server
        }
        let target = draft(next)
        if target.projectID != id { target.projectID = id }
        guard newDraftKey != next else { return true }
        // Invalidate any asynchronous import started before changing the target.
        current.cancelUploads()
        var movedText = false
        if let id, !id.isEmpty, current.projectID == nil, newTaskServer == server,
           current.hasNonBlankText, !target.hasContent, target.pendingCreationID == nil {
            target.text = current.text
            movedText = true
        }
        target.save()
        if movedText { current.text = "" }
        current.save()
        newDraftKey = next
        AppStateDefaults.store.set(next, forKey: prefix + "newDraftKey")
        return true
    }
    func draft(_ key: String) -> MessageDraft {
        if let entry = entries[key] { return entry }
        if entries.count >= Self.keptIdle { releaseIdle() }
        let entry = MessageDraft(key: prefix + "draft." + key)
        entries[key] = entry
        // After this update: a row that read the saved value starts observing the live draft.
        DispatchQueue.main.async { self.loaded += 1 }
        return entry
    }
    /// Avoid constructing and retaining a draft for every row in a large session list.
    /// Existing entries remain observable, so editing a loaded draft updates its row immediately.
    func hasContent(_ key: String) -> Bool {
        _ = loaded
        if let entry = entries[key] { return entry.hasContent }
        if let saved = unloadedContent[key] { return saved }
        let saved = MessageDraft.savedHasContent(key: prefix + "draft." + key)
        unloadedContent[key] = saved
        return saved
    }
    func readingAnchor(_ sessionID: String) -> String? { AppStateDefaults.string(forKey: prefix + "anchor." + sessionID) }
    func setReadingAnchor(_ anchor: String?, for sessionID: String) {
        if let anchor { AppStateDefaults.store.set(anchor, forKey: prefix + "anchor." + sessionID) } else { AppStateDefaults.remove(prefix + "anchor." + sessionID) }
    }
    func flush() { entries.values.forEach { $0.save() } }
    func cancelUploads(for key: String) { entries[key]?.cancelUploads() }
    func close() {
        entries.values.forEach { $0.cancelUploads() }
        flush()
    }
    /// Loaded drafts past this are released once nothing else holds them and their last edit is
    /// written; one opened later is read from the store again (docs/guide/performance.md §3.1).
    private static let keptIdle = 32
    private func releaseIdle() {
        for key in Array(entries.keys) {
            guard entries[key]!.settled, isKnownUniquelyReferenced(&entries[key]!) else { continue }
            unloadedContent[key] = entries[key]!.hasContent
            entries[key] = nil
        }
    }
    /// A deleted conversation's draft goes with it, unwritten.
    func discard(_ key: String) {
        let entry = entries[key] ?? MessageDraft(key: prefix + "draft." + key)
        entry.discard()
        entries[key] = nil
        loaded += 1
        unloadedContent[key] = nil
        AppStateDefaults.remove(prefix + "draft." + key)
    }
}

@MainActor @Observable
final class MessageDraft {
    private(set) var textRevision = 0
    /// Edge-triggered flags: observers like `ConversationComposer.body` read these instead of `text` so
    /// keystrokes 2..N never rebuild the outer composer chrome, menus, or KMP steer checks.
    private(set) var hasText = false
    private(set) var hasNonBlankText = false
    private(set) var needsExactSteerCheck = false
    var text: String {
        didSet {
            if text != oldValue {
                textRevision += 1
                syncTextFlags()
            }
            scheduleSave()
        }
    }
    private func syncTextFlags() {
        let nonEmpty = !text.isEmpty
        if hasText != nonEmpty { hasText = nonEmpty }
        let nonBlank = nonEmpty && text.contains(where: { !$0.isWhitespace && !$0.isNewline })
        if hasNonBlankText != nonBlank { hasNonBlankText = nonBlank }
        // Only pull full `text` into `canSteerDraft` when it could trigger slash/skill, maxChars, or steer-carrier rules.
        let exactSteer = nonBlank && (
            text.contains("/") ||
            text.utf16.count >= 4_000 ||
            text.contains("<riffet-steer") ||
            text.contains("</riffet-steer>")
        )
        if needsExactSteerCheck != exactSteer { needsExactSteerCheck = exactSteer }
    }
    var attachments: [Attachment] { didSet { scheduleSave() } }
    var pendingFiles: [ImportedAttachment] { didSet { scheduleSave() } }
    var references: [PromptContextReference] { didSet { scheduleSave() } }
    var projectID: String? { didSet { scheduleSave() } }
    var backendName: String? { didSet { scheduleSave() } }
    var profileID: String? { didSet { scheduleSave() } }
    var model: String? { didSet { scheduleSave() } }
    var mode: String? { didSet { scheduleSave() } }
    var approval: String? { didSet { scheduleSave() } }
    var pendingCreationID: String? {
        didSet {
            if pendingCreationID == nil { legacyCreationServer = nil }
            save()
        }
    }
    /// An older projectless send stored the server only in its prepared request.
    var legacyCreationServer: String?
    var creating = false
    private(set) var uploading = false
    private(set) var activeFile: UUID?
    private(set) var progress = AttachmentProgress()
    @ObservationIgnored private var activeTask: Task<Attachment, Error>?
    private var uploadRevision = 0
    var error: String? { didSet { rejectedCreation = nil } }
    private(set) var rejectedCreation: FailureDisplay?

    func showRejectedCreation(_ failure: FailureDisplay) {
        error = failure.message
        rejectedCreation = failure
    }
    /// The Agents and members `@`-named in the text; kept for this run of the app, not saved.
    var mentions: [AgentMention] = []
    private let key: String
    @ObservationIgnored private var scheduledSave: Task<Void, Never>?
    // @Observable optional properties already have an implicit nil backing value, so
    // assigning them in init can run didSet. Restoring a draft must remain read-only.
    @ObservationIgnored private var restoring = true
    // A single queue orders writes across draft instances as well as individual fields.
    // Explicit save() drains earlier writes before persisting the current snapshot.
    private static let persistence = DispatchQueue(label: "io.github.riffable.iphone.drafts", qos: .userInitiated)
    @ObservationIgnored private(set) var persistenceWriteCount = 0
    private struct SavedAttachment: Codable, Sendable {
        let id: String, name: String, mimeType: String, path: String
        let size: Int64
        let width: Int64?, height: Int64?
        init(_ value: Attachment) {
            id = value.id; name = value.name; mimeType = value.mimeType; path = value.path
            size = value.size; width = value.width?.int64Value; height = value.height?.int64Value
        }
        var value: Attachment { Attachment(id: id, name: name, mimeType: mimeType, size: size, path: path,
            width: width.map(KotlinLong.init(value:)), height: height.map(KotlinLong.init(value:))) }
    }
    private struct SavedReference: Codable, Sendable {
        let path: String
        let line: Int64?
        let kind: String?, sessionId: String?, fromRunId: String?, title: String?
        init(_ value: PromptContextReference) {
            path = value.path; line = value.line?.int64Value; kind = value.kind
            sessionId = value.sessionId; fromRunId = value.fromRunId; title = value.title
        }
        var value: PromptContextReference { PromptContextReference(path: path, line: line.map(KotlinLong.init(value:)), kind: kind, sessionId: sessionId, fromRunId: fromRunId, title: title) }
    }
    private struct SavedFile: Codable, Sendable {
        let id: UUID, url: URL, name: String, mimeType: String, byteCount: Int, width: Int?, height: Int?
        init(_ file: ImportedAttachment) {
            id = file.id; url = file.url; name = file.name; mimeType = file.mimeType; byteCount = file.byteCount; width = file.width; height = file.height
        }
        var value: ImportedAttachment { ImportedAttachment(id: id, url: url, name: name, mimeType: mimeType, byteCount: byteCount, width: width, height: height) }
    }
    private struct Snapshot: Codable, Sendable {
        let text: String
        let attachments: [SavedAttachment]
        let pendingFiles: [SavedFile]?
        let references: [SavedReference]?
        let pendingCreationID: String?
        let projectID: String?, backendName: String?, profileID: String?, model: String?, mode: String?, approval: String?
    }
    init(key: String) {
        self.key = key
        let saved = AppStateDefaults.data(forKey: key).flatMap { try? JSONDecoder().decode(Snapshot.self, from: $0) }
        text = saved?.text ?? ""; attachments = saved?.attachments.map(\.value) ?? []
        pendingFiles = saved?.pendingFiles?.map(\.value) ?? []
        references = saved?.references?.map(\.value) ?? []
        projectID = saved?.projectID; backendName = saved?.backendName; profileID = saved?.profileID
        model = saved?.model; mode = saved?.mode; approval = saved?.approval
        pendingCreationID = saved?.pendingCreationID
        syncTextFlags()
        restoring = false
    }
    var canSend: Bool { hasNonBlankText && !uploading && pendingFiles.isEmpty }
    /// Nothing waits to be written or uploaded.
    var settled: Bool { scheduledSave == nil && !uploading }
    /// A text field hands the draft pinyin still being composed, syllables split by U+2006. When the keyboard
    /// goes away or the page closes mid-composition, the field drops it but the draft keeps its last value:
    /// a blank the reader cannot see or delete, which kept the composer open and hid its placeholder.
    /// Called when a field loses focus and when it appears.
    func dropBlankText() {
        if hasText && !hasNonBlankText { text = "" }
    }
    var hasContent: Bool { hasText || !attachments.isEmpty || !pendingFiles.isEmpty || !references.isEmpty }
    static func savedHasContent(key: String) -> Bool {
        guard let data = AppStateDefaults.data(forKey: key),
              let saved = try? JSONDecoder().decode(Snapshot.self, from: data) else { return false }
        return !saved.text.isEmpty || !saved.attachments.isEmpty || !(saved.pendingFiles?.isEmpty ?? true) || !(saved.references?.isEmpty ?? true)
    }
    private func snapshot() -> Snapshot {
        Snapshot(text: text, attachments: attachments.map(SavedAttachment.init), pendingFiles: pendingFiles.map(SavedFile.init),
            references: references.map(SavedReference.init), pendingCreationID: pendingCreationID, projectID: projectID, backendName: backendName, profileID: profileID, model: model, mode: mode, approval: approval)
    }
    private func scheduleSave() {
        guard !restoring, scheduledSave == nil else { return }
        // Coalesce synchronous edits within this actor turn, not across a wall-clock
        // debounce window. The next actor job submits the latest snapshot immediately,
        // including when automation or the user terminates just after finishing input.
        scheduledSave = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            self.scheduledSave = nil
            let snapshot = self.snapshot(), key = self.key
            self.persistenceWriteCount += 1
            Self.persistence.async {
                if let data = try? JSONEncoder().encode(snapshot) { AppStateDefaults.store.set(data, forKey: key) }
            }
        }
    }
    /// Sending, backgrounding and closing use an immediate durability boundary. A queued
    /// edit never captures old state, and all earlier writes finish before this one returns.
    func save() {
        guard !restoring else { return }
        scheduledSave?.cancel(); scheduledSave = nil
        let snapshot = snapshot(), key = key
        persistenceWriteCount += 1
        Self.persistence.sync {
            if let data = try? JSONEncoder().encode(snapshot) { AppStateDefaults.store.set(data, forKey: key) }
        }
    }
    func clear(sentText: String, sentAttachments: [Attachment], sentReferences: [PromptContextReference] = [], sentRevision: Int? = nil) {
        if (sentRevision == nil || textRevision == sentRevision) && text == sentText { text = "" }
        let ids = Set(sentAttachments.map(\.id))
        attachments.removeAll { ids.contains($0.id) }
        references.removeAll { sentReferences.contains($0) }
        if text.isEmpty { mentions = [] }
        save()
    }
    /// The picker or drop may finish importing after navigation.
    func attachmentReceiver(workbench: Workbench, projectID: String?, projectless: Bool = false) -> (Result<[ImportedAttachment], Error>) -> Void {
        let revision = uploadRevision
        return { result in
            switch result {
            case .success(let files):
                guard projectID != nil || projectless else { Self.release(files); return }
                Task { await self.add(files: files, workbench: workbench, projectID: projectID, revision: revision) }
            case .failure(let error):
                if revision == self.uploadRevision { self.error = error.riffetMessage }
            }
        }
    }

    private func add(files: [ImportedAttachment], workbench: Workbench, projectID: String?, revision: Int) async {
        guard revision == uploadRevision, !uploading, !creating, pendingCreationID == nil, !files.isEmpty else {
            Self.release(files)
            return
        }
        guard attachments.count + pendingFiles.count + files.count <= 20 else {
            Self.release(files)
            error = String(localized: "每条消息最多添加 20 个附件", bundle: .riffet)
            return
        }
        uploading = true
        error = nil
        defer { if revision == uploadRevision { uploading = false } }
        var staged: [ImportedAttachment] = []
        do {
            for file in files {
                let durable = try await Task.detached(priority: .userInitiated) { try file.durableCopy() }.value
                staged.append(durable)
                guard revision == uploadRevision else { Self.release(staged + files); return }
            }
        } catch {
            Self.release(staged + files)
            if revision == uploadRevision { self.error = error.riffetMessage }
            return
        }
        pendingFiles.append(contentsOf: staged)
        save()
        for file in staged {
            guard revision == uploadRevision else { return }
            await upload(file, workbench: workbench, projectID: projectID)
        }
    }

    func retry(_ file: ImportedAttachment, workbench: Workbench, projectID: String?) async {
        guard !uploading, !creating, pendingCreationID == nil else { return }
        let revision = uploadRevision
        uploading = true
        error = nil
        await upload(file, workbench: workbench, projectID: projectID)
        if revision == uploadRevision { uploading = false }
    }

    private func upload(_ file: ImportedAttachment, workbench: Workbench, projectID: String?) async {
        guard pendingFiles.contains(where: { $0.id == file.id }) else { return }
        let revision = uploadRevision
        activeFile = file.id
        let attempt = AttachmentProgress()
        progress = attempt
        let task = Task {
            try Task.checkCancellation()
            if file.mimeType.hasPrefix("image/") {
                let picked = try await Task.detached(priority: .userInitiated) { try NativeUpload(file) }.value
                try Task.checkCancellation()
                let uploaded = try await workbench.store.uploadAttachment(picked: picked, projectId: projectID)
                try Task.checkCancellation()
                let isVector = uploaded.mimeType.lowercased() == "image/svg+xml"
                let decoded = await Task.detached(priority: .utility, operation: { () -> (thumbnail: UIImage?, display: UIImage?) in
                    guard let data = try? file.data() else { return (nil, nil) }
                    let display = isVector ? nil : ConversationImageDecoder.decode(data, maximumPixelSize: ConversationImageDecoder.displayEdge)
                    let thumbnail = ConversationImageDecoder.decode(data, maximumPixelSize: 192)
                    return (thumbnail, display)
                }).value
                if let thumbnail = decoded.thumbnail {
                    ConversationLayoutMemo.shared.store(thumbnail, for: "thumbnail:" + uploaded.id)
                }
                workbench.resources.transcriptImages.seedUploadedAttachment(uploaded, image: decoded.display, resources: workbench.resources)
                return uploaded
            }
            let source = AttachmentFile(url: file.url, size: Int64(file.byteCount), modified: nil)
            let uploaded = try await source.upload(to: workbench.store, projectID: projectID, name: file.name, mimeType: file.mimeType, progress: attempt)
            workbench.resources.transcriptImages.seedUploadedAttachment(uploaded, image: nil, resources: workbench.resources)
            return uploaded
        }
        activeTask = task
        let result = await task.result
        guard revision == uploadRevision else { return }
        activeFile = nil
        activeTask = nil
        guard !task.isCancelled, pendingFiles.contains(where: { $0.id == file.id }) else { return }
        switch result {
        case .success(let uploaded):
            attachments.append(uploaded)
            removePending(file.id)
        case .failure(let failure):
            error = "\(file.name)：\(failure.riffetMessage)"
        }
    }

    func cancelUploads() {
        uploadRevision += 1
        activeTask?.cancel()
        activeTask = nil
        activeFile = nil
        uploading = false
    }

    func removePending(_ id: UUID) {
        if activeFile == id { activeTask?.cancel() }
        guard let index = pendingFiles.firstIndex(where: { $0.id == id }) else { return }
        let file = pendingFiles.remove(at: index)
        if pendingFiles.isEmpty { error = nil }
        save()
        Self.release([file])
    }

    fileprivate func discard() {
        cancelUploads()
        scheduledSave?.cancel()
        Self.release(pendingFiles)
    }

    private static func release(_ files: [ImportedAttachment]) {
        Task.detached(priority: .utility) { files.forEach { $0.removeLocalCopy() } }
    }
}

// Kotlin/Native's shared heap permits crossing threads. Only construction mutates the
// byte array; the published upload is immutable and consumed by the shared upload API.
final class NativeUpload: NSObject, UploadableAttachment, @unchecked Sendable {
    let name: String, mimeType: String
    let bytes: KotlinByteArray
    let width: KotlinInt?, height: KotlinInt?
    init(_ file: ImportedAttachment) throws {
        name = file.name; mimeType = file.mimeType
        bytes = byteArrayFromData(data: try file.data())
        width = file.width.map { KotlinInt(int: Int32($0)) }; height = file.height.map { KotlinInt(int: Int32($0)) }
    }
}
