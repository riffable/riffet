import XCTest
@testable import Riffet

/// Swift-only boundaries: what leaves this app inside a URL, and what it believes about files another
/// process wrote. Session state, sync and networking are the Kotlin client's and are tested there.
final class LocalBoundaryTests: XCTestCase {
    /// The pairing code is a credential: it rides in the fragment, which a browser never sends, and
    /// a server behind a path prefix keeps that prefix.
    @MainActor
    func testWebHandoffKeepsCodeInFragmentAndServerPathPrefix() throws {
        let base = try XCTUnwrap(URL(string: "https://host.example/riffet/"))
        let url = try XCTUnwrap(WebHandoff.url(for: .plugins(id: "a b&c=d"), base: base, code: "ABCD2345"))
        XCTAssertEqual(url.fragment, "handoff=ABCD2345")
        XCTAssertNil(url.query?.range(of: "ABCD2345"))
        XCTAssertEqual(url.path, "/riffet/plugins")
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(items?.first(where: { $0.name == "id" })?.value, "a b&c=d")
        let anonymous = try XCTUnwrap(WebHandoff.url(for: .settings(section: "providers"), base: base, code: nil))
        XCTAssertNil(anonymous.fragment)
        XCTAssertEqual(anonymous.path, "/riffet/settings/providers")
        let task = try XCTUnwrap(WebHandoff.url(for: .task(id: "a/b?x#y"), base: base, code: nil))
        XCTAssertEqual(URLComponents(url: task, resolvingAgainstBaseURL: false)?.percentEncodedPath, "/riffet/tasks/a%2Fb%3Fx%23y")
    }

    @MainActor
    func testSidebarOrderPreservesUnavailablePages() {
        let layout = SidebarDestinations(saved: ["tasks", "unavailable", "plugins", "automations", "council"], web: true, board: true)
        XCTAssertEqual(layout.reordered(["plugins", "automations", "council", "tasks"]),
                       ["plugins", "unavailable", "automations", "council", "tasks"])
    }

    @MainActor
    func testLinkedReportOnlyReadsImagesUnderItsOwnRoot() throws {
        let root = try XCTUnwrap(URL(string: "riffet-report://preview/scope/"))
        func resolve(_ path: String, entry: String = "reports/index.html") -> String? {
            guard let target = URL(string: path, relativeTo: root)?.absoluteURL else { return nil }
            return LinkedReport.imagePath(target, root: root, entry: entry)
        }
        XCTAssertEqual(resolve("images/a%20b.png?size=2"), "reports/images/a b.png")
        XCTAssertNil(resolve("before.png", entry: "/tmp/index.html"))
        for path in ["../private.png", "/file.png", "https://example.org/a.png", "%2e%2e/a.png",
                     "a%2fb.png", "a%5cb.png", ".hidden/a.png", "notes.txt", "x.svg"] {
            XCTAssertNil(resolve(path), path)
        }
    }

    /// A project id or file path from the server must stay inside its own path segment / query value.
    @MainActor
    func testVisualizationURLConfinesIdAndPathAndRejectsUnknownSchemes() throws {
        let url = try XCTUnwrap(ProjectDownloads.visualizationURL(baseURL: "https://host.example/p/", projectId: "../x/y?z#w", path: "dir/a b.html", scheme: "dark"))
        let components = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
        XCTAssertEqual(components.percentEncodedPath, "/p/api/projects/..%2Fx%2Fy%3Fz%23w/file/raw")
        XCTAssertNil(components.fragment)
        XCTAssertEqual(components.queryItems?.first(where: { $0.name == "path" })?.value, "dir/a b.html")
        XCTAssertNil(ProjectDownloads.visualizationURL(baseURL: "https://host.example", projectId: "p", path: "a.html", scheme: "dark&x=1"))
    }

    /// Path segments for the routes RiffetKit lacks escape like the web client's encodeURIComponent.
    @MainActor
    func testServerJSONSegmentCannotLeaveItsPathSegment() {
        XCTAssertEqual(ServerJSON.segment("a/b?c#d%e f"), "a%2Fb%3Fc%23d%25e%20f")
        XCTAssertEqual(ServerJSON.segment("bot-1.x_y~z"), "bot-1.x_y~z")
    }

    /// maintenance.json outlives a crashed server: a record whose process is gone must not read as
    /// "still rebuilding the database", which would extend the start wait to its 30 minute ceiling.
    func testDatabaseCompactionIgnoresDeadOrUnreadableRecords() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("maintenance.json")

        let finished = Process()
        finished.executableURL = URL(fileURLWithPath: "/usr/bin/true")
        try finished.run()
        finished.waitUntilExit()

        try Data(#"{"pid":\#(getpid()),"bytes":42}"#.utf8).write(to: file)
        XCTAssertEqual(DatabaseCompaction.read(in: directory), DatabaseCompaction(pid: getpid(), bytes: 42))
        try Data(#"{"pid":\#(finished.processIdentifier),"bytes":42}"#.utf8).write(to: file)
        XCTAssertNil(DatabaseCompaction.read(in: directory))
        try Data(#"{"pid":0}"#.utf8).write(to: file)
        XCTAssertNil(DatabaseCompaction.read(in: directory))
        try Data("not json".utf8).write(to: file)
        XCTAssertNil(DatabaseCompaction.read(in: directory))
        try FileManager.default.removeItem(at: file)
        XCTAssertNil(DatabaseCompaction.read(in: directory))
    }

    /// The share extension and the app agree on this payload (`RiffetShare/ShareViewController.swift`):
    /// every shared link and file path, whatever characters it holds, reaches the prompt.
    @MainActor
    func testSharedPromptKeepsEveryLinkAndFilePath() throws {
        let files = ["/tmp/a b.txt", "/tmp/中文 \"q\".md", "/tmp/c&d=e#f"]
        let json = String(decoding: try JSONEncoder().encode(files), as: UTF8.self)
        var components = URLComponents()
        components.scheme = "riffet"
        components.host = "new"
        components.queryItems = [
            URLQueryItem(name: "prompt", value: "look at this"),
            URLQueryItem(name: "links", value: "https://a.example/?x=1&y=2\nhttps://b.example"),
            URLQueryItem(name: "files", value: json),
        ]
        let parsed = try XCTUnwrap(URLComponents(url: try XCTUnwrap(components.url), resolvingAgainstBaseURL: false)?.queryItems)
        let query = Dictionary(uniqueKeysWithValues: parsed.compactMap { item in item.value.map { (item.name, $0) } })
        let prompt = URLRouter.sharedPrompt(query)
        XCTAssertTrue(prompt.hasPrefix("look at this"))
        for expected in ["https://a.example/?x=1&y=2", "https://b.example"] + files.map { "- \($0)" } {
            XCTAssertTrue(prompt.contains(expected), expected)
        }
        XCTAssertEqual(URLRouter.sharedPrompt([:]), "")
    }

    /// A share whose attachments were partly unreadable is not complete: the count reaches the app,
    /// and an absent or malformed one means nothing was lost.
    @MainActor
    func testSharedSkippedCarriesTheUnreadCount() {
        XCTAssertEqual(URLRouter.sharedSkipped(["prompt": "x", "skipped": "2"]), 2)
        XCTAssertEqual(URLRouter.sharedSkipped(["prompt": "x"]), 0)
        XCTAssertEqual(URLRouter.sharedSkipped(["skipped": "-1"]), 0)
        XCTAssertEqual(URLRouter.sharedSkipped(["skipped": "many"]), 0)
    }
}
