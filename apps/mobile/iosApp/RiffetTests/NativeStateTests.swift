import XCTest
import RiffetKit
@testable import Riffet

@MainActor
final class ScrollRefreshGateTests: XCTestCase {
    func testCriticalSnapshotSupersedesPendingAndReleaseAppliesOnlyTheLatest() async {
        let gate = ScrollRefreshGate()
        var applied: [Int] = []
        gate.setScrolling(true)
        gate.submit(immediate: false) { applied.append(1) }
        gate.submit(immediate: true) { applied.append(2) }
        XCTAssertEqual(applied, [2])

        gate.submit(immediate: false) { applied.append(3) }
        gate.finish()
        let released = expectation(description: "latest snapshot after release")
        gate.submit(immediate: false) { applied.append(4); released.fulfill() }
        XCTAssertEqual(applied, [2])
        await fulfillment(of: [released], timeout: 2)
        XCTAssertEqual(applied, [2, 4])
    }

    func testContinuousDragPublishesTheLatestSnapshotWithoutARelease() async {
        let gate = ScrollRefreshGate()
        let deadline = expectation(description: "continuous scroll deadline")
        gate.setScrolling(true)
        gate.submit(immediate: false) { XCTFail("superseded snapshot") }
        gate.submit(immediate: false) { deadline.fulfill() }
        await fulfillment(of: [deadline], timeout: 2)
        withExtendedLifetime(gate) {}
    }

    func testRequestedPagePublishesDuringDrag() {
        let gate = ScrollRefreshGate()
        var applied: [String] = []
        gate.submit(immediate: false, requestedRevision: 0) { applied.append("initial") }
        gate.setScrolling(true)
        gate.submit(immediate: false, requestedRevision: 0) { applied.append("streamed") }
        XCTAssertEqual(applied, ["initial"])

        gate.submit(immediate: false, requestedRevision: 1) { applied.append("older") }
        gate.submit(immediate: false, requestedRevision: 1) { applied.append("streamed") }
        XCTAssertEqual(applied, ["initial", "older"])
    }
}

final class TranscriptHistoryPrefetchTests: XCTestCase {
    func testNextRequestWaitsForNewPageToSettle() {
        var prefetch = TranscriptHistoryPrefetch()
        prefetch.settledFirstKey = "first"
        XCTAssertEqual(prefetch.next(firstKey: "first", canLoad: true), "first")
        prefetch.didRequest("first")

        XCTAssertNil(prefetch.next(firstKey: "first", canLoad: false))
        XCTAssertNil(prefetch.next(firstKey: "first", canLoad: true))
        XCTAssertNil(prefetch.next(firstKey: "older", canLoad: true))

        prefetch.settledFirstKey = "older"
        XCTAssertEqual(prefetch.next(firstKey: "older", canLoad: true), "older")
    }
}

final class ServerAddressTests: XCTestCase {
    func testNormalizesOnlyAPlainServerOrigin() throws {
        XCTAssertEqual(try ServerAddress.normalized("  Mac.local:4141/ \n").absoluteString, "http://Mac.local:4141")
        XCTAssertEqual(try ServerAddress.normalized("HTTPS://mac.local/").scheme, "https")
        XCTAssertEqual(try ServerAddress.normalized("http://[::1]:19471/").port, 19471)
        for invalid in ["", "ftp://mac.local", "http://user:secret@mac.local", "http://mac.local/api", "http://mac.local?code=secret", "http://mac.local#token", "http://mac.local:0", "http://mac.local:65536"] {
            XCTAssertThrowsError(try ServerAddress.normalized(invalid), invalid)
        }
    }
    func testOriginIncludesSchemeHostAndEffectivePort() {
        func origin(_ a: String, _ b: String) -> Bool { ServerAddress.sameOrigin(URL(string: a)!, URL(string: b)!) }
        XCTAssertTrue(origin("http://MAC.local/a", "http://mac.local:80/b"))
        XCTAssertTrue(origin("https://mac.local", "https://mac.local:443/a"))
        XCTAssertFalse(origin("https://mac.local", "http://mac.local"))
        XCTAssertFalse(origin("http://mac.local:4141", "http://mac.local:4142"))
        XCTAssertFalse(origin("https://mac.local", "https://mac.local.evil.example"))
        XCTAssertFalse(origin("http://127.0.0.1:4141", "http://localhost:4141"))
    }
}

@MainActor
final class AppearanceSettingsTests: XCTestCase {
    func testDeviceAppearanceRejectsUnsupportedValuesBeforeChangingAnything() {
        let defaults = UserDefaults.standard
        let themeKey = "riffet.ios.theme"
        let savedTheme = defaults.object(forKey: themeKey)
        let savedMode = defaults.object(forKey: ThemeStore.modeKey)
        let themes = ThemeStore()
        let originalTheme = themes.themeId
        defer {
            themes.themeId = originalTheme
            defaults.set(savedTheme, forKey: themeKey)
            defaults.set(savedMode, forKey: ThemeStore.modeKey)
        }

        XCTAssertNotNil(themes.applyAppearance(theme: "riffet", mode: "dark"))
        XCTAssertNil(themes.applyAppearance(theme: "unsupported", mode: "light"))
        XCTAssertNil(themes.applyAppearance(theme: "kiln", mode: "unsupported"))
        XCTAssertEqual(themes.themeId, "riffet")
        XCTAssertEqual(defaults.string(forKey: ThemeStore.modeKey), "dark")

        let changed = themes.applyAppearance(theme: "kiln", mode: nil)
        XCTAssertEqual(changed?.themeId, "kiln")
        XCTAssertEqual(changed?.mode, "dark")
        XCTAssertTrue(changed?.themes.contains(where: { $0.id == "kiln" }) ?? false)
        XCTAssertEqual(ThemeStore().themeId, "kiln")

        defaults.set("solarized", forKey: themeKey)
        XCTAssertEqual(ThemeStore().themeId, "riffet")
        XCTAssertEqual(defaults.string(forKey: themeKey), "riffet")
        XCTAssertEqual(defaults.string(forKey: ThemeStore.modeKey), "dark")
    }
}

@MainActor
final class DraftPersistenceTests: XCTestCase {
    private var server: String!
    override func setUp() { super.setUp(); server = "test-" + UUID().uuidString }
    override func tearDown() {
        for defaults in [AppStateDefaults.store, UserDefaults.standard] {
            for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("riffet.ios.\(server!).") { defaults.removeObject(forKey: key) }
        }
        super.tearDown()
    }
    private func attachment(_ id: String) -> Attachment {
        Attachment(id: id, name: "\(id).png", mimeType: "image/png", size: 1024, path: "attachments/\(id)", width: KotlinLong(value: 320), height: KotlinLong(value: 240))
    }
    func testRestoresEveryPartOfTheDraftAndKeepsServersAndSessionsIsolated() throws {
        let store = DraftStore(server: server)
        let draft = store.draft("one")
        let file = ImportedAttachment(id: UUID(), url: URL(fileURLWithPath: "/tmp/pending.png"), name: "pending.png", mimeType: "image/png", byteCount: 1024, width: 320, height: 240)
        draft.text = "保留中文草稿\nsecond line"
        draft.attachments = [attachment("uploaded")]
        draft.pendingFiles = [file]
        draft.references = [PromptContextReference(path: "src/login.swift", line: KotlinLong(value: 17), kind: nil, sessionId: nil, fromRunId: nil, title: nil)]
        draft.projectID = "project-one"; draft.backendName = "CODEX"; draft.profileID = "profile-one"
        draft.model = "model-one"; draft.mode = "agent"; draft.approval = "ask"
        store.setReadingAnchor("native-row-17", for: "one")
        store.flush()
        let restoredStore = DraftStore(server: server)
        let restored = restoredStore.draft("one")
        XCTAssertEqual(restored.text, draft.text)
        XCTAssertEqual(restored.attachments.first?.id, "uploaded")
        XCTAssertEqual(restored.attachments.first?.width?.int64Value, 320)
        XCTAssertEqual(restored.pendingFiles.first?.url, file.url)
        XCTAssertEqual(restored.pendingFiles.first?.id, file.id)
        XCTAssertEqual(restored.references.first?.path, "src/login.swift")
        XCTAssertEqual(restored.references.first?.line?.int64Value, 17)
        XCTAssertEqual(restored.projectID, "project-one"); XCTAssertEqual(restored.backendName, "CODEX")
        XCTAssertEqual(restored.profileID, "profile-one"); XCTAssertEqual(restored.model, "model-one")
        XCTAssertEqual(restored.mode, "agent"); XCTAssertEqual(restored.approval, "ask")
        XCTAssertEqual(restoredStore.readingAnchor("one"), "native-row-17")
        XCTAssertTrue(restoredStore.draft("two").text.isEmpty)
        XCTAssertTrue(DraftStore(server: server + "-other").draft("one").text.isEmpty)
        XCTAssertNil(restoredStore.readingAnchor("two"))
        XCTAssertFalse(restored.canSend, "a pending file must be uploaded before a send can begin")
    }
    func testSuccessfulSendClearsOnlyItsSubmittedSnapshot() {
        let draft = DraftStore(server: server).draft("one")
        let sentAttachment = attachment("sent"), newAttachment = attachment("new")
        let sentReference = PromptContextReference(path: "sent.swift", line: nil, kind: nil, sessionId: nil, fromRunId: nil, title: nil)
        let newReference = PromptContextReference(path: "new.swift", line: nil, kind: nil, sessionId: nil, fromRunId: nil, title: nil)
        draft.text = "submitted text"; draft.attachments = [sentAttachment]; draft.references = [sentReference]
        draft.text = "edited while request was in flight"
        draft.attachments.append(newAttachment); draft.references.append(newReference)
        draft.clear(sentText: "submitted text", sentAttachments: [sentAttachment], sentReferences: [sentReference])
        let restored = DraftStore(server: server).draft("one")
        XCTAssertEqual(restored.text, "edited while request was in flight")
        XCTAssertEqual(restored.attachments.map(\.id), ["new"])
        XCTAssertEqual(restored.references.map(\.path), ["new.swift"])
        restored.clear(sentText: restored.text, sentAttachments: restored.attachments, sentReferences: restored.references)
        XCTAssertFalse(DraftStore(server: server).draft("one").canSend)
    }
}

final class KmpBridgeScalingTests: XCTestCase {
    func testLargeObjectServersUsesO1KotlinLookupWithoutFullTableBridging() {
        var objectServers: [String: String] = [:]
        objectServers.reserveCapacity(5000)
        for index in 0..<5000 {
            objectServers["session-\(index)"] = index % 3 == 0 ? "peer-a" : "peer-b"
        }
        let list = SessionListState(
            projects: [],
            sessions: [],
            settings: nil,
            backendRevision: 0,
            loading: false,
            loaded: true,
            error: nil,
            unreachable: false,
            cachedAt: nil,
            canDeleteSessions: false,
            workItems: nil,
            teamMembers: nil,
            selfServerId: "self-1",
            servers: [],
            linkedStatus: ["peer-a": .fresh, "peer-b": .offline],
            objectServers: objectServers,
            localListRevision: 0, linkedTeam: [:]
        )

        XCTAssertTrue(list.hasObjectServers())
        XCTAssertEqual(list.serverOf(objectId: "session-0"), "peer-a")
        XCTAssertEqual(list.serverOf(objectId: "session-1"), "peer-b")
        XCTAssertEqual(list.serverOf(objectId: "local-only"), "")
        XCTAssertEqual(list.linkedStatusOf(serverId: "peer-a"), .fresh)
        XCTAssertEqual(list.linkedStatusOf(serverId: "peer-b"), .offline)

        // 2,000 O(1) Kotlin lookups against 5,000 entries finish in a few milliseconds;
        // full-table Dictionary._unconditionallyBridgeFromObjectiveC takes seconds.
        let started = CFAbsoluteTimeGetCurrent()
        var peerHits = 0
        for index in 0..<2000 {
            if !list.serverOf(objectId: "session-\(index)").isEmpty { peerHits += 1 }
        }
        let elapsedMs = (CFAbsoluteTimeGetCurrent() - started) * 1000
        XCTAssertEqual(peerHits, 2000)
        XCTAssertLessThan(elapsedMs, 250, "serverOf regressed to full-table bridging: \(Int(elapsedMs)) ms for 2000 lookups")
    }

    func testIosAppPreferencesRuntimeStringsStayOffStandardUserDefaults() {
        let key = "test.isolation.\(UUID().uuidString)"
        let fullKey = "riffet.pref.\(key)"
        let prefs = createAppPreferences()
        defer {
            prefs.setString(key: key, value: nil)
            UserDefaults.standard.removeObject(forKey: fullKey)
        }

        prefs.setString(key: key, value: "cached-catalog-payload")
        XCTAssertEqual(prefs.string(key: key), "cached-catalog-payload")
        XCTAssertNil(UserDefaults.standard.string(forKey: fullKey),
                     "runtime AppPreferences writes must not touch UserDefaults.standard")

        // Verify legacy value migration moves the key off standardUserDefaults.
        let legacyKey = "test.legacy.\(UUID().uuidString)"
        let legacyFullKey = "riffet.pref.\(legacyKey)"
        defer {
            prefs.setString(key: legacyKey, value: nil)
            UserDefaults.standard.removeObject(forKey: legacyFullKey)
        }
        UserDefaults.standard.set("legacy-payload", forKey: legacyFullKey)
        XCTAssertEqual(prefs.string(key: legacyKey), "legacy-payload")
        XCTAssertNil(UserDefaults.standard.string(forKey: legacyFullKey))
    }

    @MainActor
    func testConnectionMessageDistinguishesLocalNetworkWifiCellularAndOffline() {
        let localDenied = "Exception in http request: Error Domain=NSURLErrorDomain Code=-1009 \"The Internet connection appears to be offline.\" UserInfo={_NSURLErrorNWPathKey=unsatisfied (Local network prohibited), interface: en0[802.11]}"
        XCTAssertTrue(AppModel.isNetworkSettingsError(localDenied))
        XCTAssertEqual(
            AppModel.connectionMessage(localDenied),
            String(localized: "未允许 Riffet 访问本地网络。请在系统设置中打开「本地网络」，再重试连接。", bundle: .riffet)
        )

        let wifiDenied = "Exception in http request: Error Domain=NSURLErrorDomain Code=-1009 UserInfo={_NSURLErrorNWPathKey=unsatisfied (Denied over Wi-Fi interface)}"
        XCTAssertTrue(AppModel.isNetworkSettingsError(wifiDenied))
        XCTAssertEqual(
            AppModel.connectionMessage(wifiDenied),
            String(localized: "无法通过无线局域网连接。请检查网络连接，或确认系统设置中已允许 Riffet 使用无线数据。", bundle: .riffet)
        )

        let cellularDenied = "Exception in http request: Error Domain=NSURLErrorDomain Code=-1009 UserInfo={_NSURLErrorNWPathKey=unsatisfied (Denied over cellular interface)}"
        XCTAssertTrue(AppModel.isNetworkSettingsError(cellularDenied))
        XCTAssertEqual(
            AppModel.connectionMessage(cellularDenied),
            String(localized: "无法连接网络。请连接无线局域网，或在系统设置中允许 Riffet 使用蜂窝数据后再试。", bundle: .riffet)
        )

        // Low Data Mode / expensive-interface restrictions must fall through to the offline/network message
        // rather than claiming the system blocked Riffet from using the network.
        let constrainedDenied = "Exception in http request: Error Domain=NSURLErrorDomain Code=-1009 UserInfo={_NSURLErrorNWPathKey=unsatisfied (Denied over constrained interface)}"
        XCTAssertFalse(AppModel.isNetworkSettingsError(constrainedDenied))
        XCTAssertEqual(
            AppModel.connectionMessage(constrainedDenied),
            String(localized: "iPhone 当前没有可用的网络。请检查网络连接，再重试。", bundle: .riffet)
        )

        let noRoute = "Exception in http request: Error Domain=NSURLErrorDomain Code=-1009 UserInfo={_NSURLErrorNWPathKey=unsatisfied (No network route)}"
        XCTAssertFalse(AppModel.isNetworkSettingsError(noRoute))
        XCTAssertEqual(
            AppModel.connectionMessage(noRoute),
            String(localized: "iPhone 当前没有可用的网络。请检查网络连接，再重试。", bundle: .riffet)
        )
    }

    func testPadLayoutKeepsPhoneLandscapeOutOfTabletMode() {
        XCTAssertFalse(PadLayout(width: 852, height: 393, isPad: false, connected: true, regular: false).isTablet)
        XCTAssertFalse(PadLayout(width: 932, height: 430, isPad: false, connected: true, regular: false).isTablet)
        XCTAssertFalse(PadLayout(width: 667, height: 375, isPad: true, connected: true).isTablet)
        XCTAssertTrue(PadLayout(width: 820, height: 1180, isPad: true, connected: true).isTablet)
        XCTAssertFalse(PadLayout(width: 390, height: 844, isPad: true, connected: true).isTablet)
    }

    func testPadLayoutWaitsForWorkbenchBeforeTabletMode() {
        XCTAssertFalse(PadLayout(width: 820, height: 1180, isPad: true, connected: false).isTablet)
    }

    @MainActor
    func testToastClearanceDoesNotLetOutgoingPageClobberActivePage() {
        let center = RiffetToastCenter.shared
        let first = UUID()
        let second = UUID()
        defer {
            center.removeClearance(owner: first)
            center.removeClearance(owner: second)
        }
        center.setClearance(88, owner: first)
        XCTAssertEqual(center.clearance, 88)
        center.setClearance(64, owner: second)
        XCTAssertEqual(center.clearance, 64)
        // Out-of-order disappear of the previous tab must leave the active tab's clearance intact.
        center.removeClearance(owner: first)
        XCTAssertEqual(center.clearance, 64)
        center.removeClearance(owner: second)
        XCTAssertEqual(center.clearance, 0)
    }
}
