import XCTest
import RiffetKit
@testable import Riffet

final class ConversationResourceIsolationTests: XCTestCase {
    @MainActor func testSessionTerminalRequiresBothItsBindingAndItsOwner() {
        func pane(_ id: String, _ owner: String?, _ state: TerminalState = .running) -> TerminalInfo {
            TerminalInfo(id: id, projectId: "project", sessionId: owner, title: "", kind: owner == nil ? .shell : .native,
                         state: state, persistent: true, ownerId: nil, epoch: 1, cols: 80, rows: 24, createdAt: "",
                         exitCode: nil, appearance: nil, cwd: nil, foregroundCommand: nil, paneTitle: nil,
                         host: nil, commandRunning: nil, progress: nil, passwordInput: nil, lastExitCode: nil,
                         customTitle: nil, listeningPorts: nil, cgroupOomKills: nil, agentWritable: nil, recording: nil)
        }
        let panes = [pane("shell", nil), pane("other-pane", "other"), pane("old", "mine", .exited), pane("new", "mine")]
        func select(_ session: String?, _ binding: String?) -> String? {
            TerminalPage.liveTerminals(panes, projectID: "project", sessionID: session, boundID: binding).first?.id
        }
        XCTAssertNil(select("mine", nil))
        XCTAssertNil(select("mine", "other-pane"))
        XCTAssertNil(select("mine", "old"))
        XCTAssertEqual(select("mine", "new"), "new")
        XCTAssertEqual(select(nil, nil), "shell")
    }

    @MainActor func testTranscriptPreviewPreservesPeerAndSourceAndSkipsExternalOrMutableCacheKeys() throws {
        let base = URL(string: "https://entry.example")!
        func route(_ path: String) -> (original: URL, preview: URL, immutable: Bool)? {
            ResourceClient.imageRoute(URL(string: path, relativeTo: base)!.absoluteURL, baseURL: base)
        }
        let snapshot = "blob:" + String(repeating: "a", count: 64)
        let photo = try XCTUnwrap(route("/api/servers/peer/sessions/s/media?snapshot=\(snapshot)&maxEdge=360"))
        XCTAssertTrue(photo.immutable)
        XCTAssertEqual(photo.preview.path, "/api/servers/peer/sessions/s/media")
        XCTAssertEqual(photo.original.query, "snapshot=\(snapshot)")
        XCTAssertEqual(photo.preview.query, "snapshot=\(snapshot)&maxEdge=\(ConversationImageDecoder.displayEdge)")
        let file = try XCTUnwrap(route("/api/projects/p/file/image?path=a%2Bb.png"))
        XCTAssertFalse(file.immutable)
        XCTAssertEqual(file.original.query, "path=a%2Bb.png")
        for source in ["path=shot.png", "snapshot=driver-id"] {
            let media = try XCTUnwrap(route("/api/sessions/s/media?\(source)&maxEdge=320"))
            XCTAssertFalse(media.immutable)
            XCTAssertEqual(media.original.query, source)
            XCTAssertEqual(media.preview.query, "\(source)&maxEdge=\(ConversationImageDecoder.displayEdge)")
        }
        XCTAssertNil(route("https://other.example/api/sessions/s/media?snapshot=\(snapshot)"))
        XCTAssertNil(route("/api/sessions/s/media?snapshot=\(snapshot)&path=b.png"))
    }

    func testMathNavigationCannotEscapeTheCredentialFreeEndpoint() {
        let origin = URL(string: "http://mac.local:4337/math#tex=x")!
        for allowed in ["http://mac.local:4337/math#tex=y", "http://MAC.local:4337/math"] {
            XCTAssertTrue(ConversationMathPolicy.allows(URL(string: allowed)!, expected: origin))
        }
        for denied in ["http://mac.local:4337/api/settings", "https://mac.local:4337/math", "http://mac.local:4338/math", "http://evil.example/math", "http://user:password@mac.local:4337/math", "javascript:alert(1)"] {
            XCTAssertFalse(ConversationMathPolicy.allows(URL(string: denied)!, expected: origin), denied)
        }
    }

    func testInlineMathRequestDoesNotLeakTexInQueryOrAllowCredentials() throws {
        let origin = URL(string: "http://mac.local:4337")!
        let request = ConversationInlineMathRequest(origin: origin, tex: #"x+y < z & \alpha = 2"#, fontSize: 17, dark: false)
        let url = try XCTUnwrap(request.url)
        XCTAssertEqual(url.path, "/math")
        XCTAssertNil(url.query)
        let fragment = try XCTUnwrap(url.fragment)
        XCTAssertTrue(fragment.contains("tex="))
        XCTAssertTrue(URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedFragment?.contains("%2B") == true, "URLSearchParams must not turn a literal plus into a space")
        let reloaded = ConversationMathPolicy.reloadURL(url, generation: 2)
        XCTAssertFalse(try XCTUnwrap(reloaded.query).contains("alpha"))
        XCTAssertEqual(reloaded.fragment, url.fragment)
        XCTAssertTrue(ConversationMathPolicy.hasGeneration(reloaded, generation: 2))
        XCTAssertFalse(ConversationMathPolicy.hasGeneration(reloaded, generation: 3))
        XCTAssertFalse(ConversationMathPolicy.hasGeneration(url, generation: 2))
        XCTAssertNotEqual(request.cacheKey, ConversationInlineMathRequest(origin: URL(string: "http://other.local:4337")!, tex: request.tex, fontSize: 17, dark: false).cacheKey)
        XCTAssertNil(ConversationInlineMathRequest(origin: URL(string: "http://user:secret@mac.local")!, tex: "x", fontSize: 17, dark: false).url)
    }
}
