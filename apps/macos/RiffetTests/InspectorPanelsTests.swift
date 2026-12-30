import Foundation
import XCTest
@testable import Riffet

@MainActor
final class InspectorPanelsTests: XCTestCase {
    private static let browserTab = InspectorTab(rawValue: "riffet.browser/panel")
    private static let phoneScreenTab = InspectorTab(rawValue: "riffet.mobile-virtual-screen/panel")

    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "io.github.riffable.tests.inspector.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
        defaults.removePersistentDomain(forName: suiteName)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    func testSameProjectConversationsIsolatePanelStateAndTabs() {
        let panels = InspectorPanels(defaults: defaults)
        panels.prunePerSessionTabs([Self.browserTab, Self.phoneScreenTab])

        let sessA = InspectorPanels.sessionKey("sess-a")
        let sessB = InspectorPanels.sessionKey("sess-b")
        let shell = InspectorTab.terminal("term-1")

        // User opens Files, Changes, Shell, and Browser in Session A.
        panels.openTab(.files, key: sessA, perSession: false, hasSession: true)
        panels.openTab(.changes, key: sessA, perSession: false, hasSession: true)
        panels.openTab(shell, key: sessA, perSession: false, hasSession: true)
        panels.openTab(Self.browserTab, key: sessA, perSession: true, hasSession: true)

        XCTAssertTrue(panels.state(sessA).open)
        XCTAssertEqual(panels.state(sessA).tabs, [.files, .changes, shell, Self.browserTab])
        XCTAssertEqual(panels.state(sessA).tab, Self.browserTab)

        // Switching to Session B in the same project sees a closed, empty panel.
        XCTAssertFalse(panels.state(sessB).open)
        XCTAssertEqual(panels.state(sessB).tabs, [])

        // Session B opens its own independent tab without affecting Session A.
        panels.openTab(.changes, key: sessB, perSession: false, hasSession: true)
        XCTAssertTrue(panels.state(sessB).open)
        XCTAssertEqual(panels.state(sessB).tabs, [.changes])
        XCTAssertEqual(panels.state(sessB).tab, .changes)

        // Session A still holds its exact state.
        XCTAssertTrue(panels.state(sessA).open)
        XCTAssertEqual(panels.state(sessA).tabs, [.files, .changes, shell, Self.browserTab])
        XCTAssertEqual(panels.state(sessA).tab, Self.browserTab)
    }

    func testHomeScopesStayIsolatedFromConversationsAndMembers() {
        let panels = InspectorPanels(defaults: defaults)

        let projectHome = InspectorPanels.homeKey(projectId: "proj-1")
        let memberHome = InspectorPanels.homeKey(projectId: "proj-1", memberId: "member-qa")
        let emptyHome = InspectorPanels.homeKey(projectId: nil)
        let session = InspectorPanels.sessionKey("sess-1")

        XCTAssertEqual(projectHome, "home:proj-1")
        XCTAssertEqual(memberHome, "home:member:member-qa:proj-1")
        XCTAssertEqual(emptyHome, "home")

        panels.openTab(.files, key: projectHome, perSession: false, hasSession: false)
        panels.openTab(.changes, key: memberHome, perSession: false, hasSession: false)

        XCTAssertFalse(panels.state(session).open)
        XCTAssertEqual(panels.state(projectHome).tabs, [.files])
        XCTAssertEqual(panels.state(memberHome).tabs, [.changes])
    }

    func testPersistenceOmitsPerSessionViewsAndClearsRetiredKeys() {
        for retired in InspectorPanels.retiredKeys {
            defaults.set(Data("legacy".utf8), forKey: retired)
        }

        let panels = InspectorPanels(defaults: defaults)
        for retired in InspectorPanels.retiredKeys {
            XCTAssertNil(defaults.object(forKey: retired))
        }

        panels.prunePerSessionTabs([Self.browserTab])
        let sessA = InspectorPanels.sessionKey("sess-a")
        let sessB = InspectorPanels.sessionKey("sess-b")

        panels.openTab(.files, key: sessA, perSession: false, hasSession: true)
        panels.openTab(Self.browserTab, key: sessA, perSession: true, hasSession: true)
        panels.openTab(Self.browserTab, key: sessB, perSession: true, hasSession: true)

        // Simulating relaunch: Session A retains Files without Browser; Session B had only Browser so it stays closed.
        let reloaded = InspectorPanels(defaults: defaults)
        XCTAssertEqual(reloaded.state(sessA).tabs, [.files])
        XCTAssertEqual(reloaded.state(sessA).tab, .files)
        XCTAssertFalse(reloaded.state(sessB).open)
        XCTAssertEqual(reloaded.state(sessB).tabs, [])
    }

    func testPerSessionViewsAreIgnoredWithoutActiveSession() {
        let panels = InspectorPanels(defaults: defaults)
        panels.prunePerSessionTabs([Self.browserTab])
        let home = InspectorPanels.homeKey(projectId: "proj-1")

        panels.openTab(Self.browserTab, key: home, perSession: true, hasSession: false)
        XCTAssertFalse(panels.state(home).open)
        XCTAssertEqual(panels.state(home).tabs, [])
    }

    func testCloseTabMovesToNeighbourAndClosesPanelOnLastTab() {
        let panels = InspectorPanels(defaults: defaults)
        let sess = InspectorPanels.sessionKey("sess-1")

        // Opening a view while showing Start replaces Start in-place.
        panels.setOpen(true, key: sess)
        XCTAssertEqual(panels.state(sess).tabs, [.start])
        panels.openTab(.files, key: sess, perSession: false, hasSession: true)
        XCTAssertEqual(panels.state(sess).tabs, [.files])

        panels.openTab(.changes, key: sess, perSession: false, hasSession: true)
        panels.setMaximized(true, key: sess)
        XCTAssertTrue(panels.state(sess).maximized)

        panels.closeTab(.changes, key: sess, among: [.files, .changes])
        XCTAssertTrue(panels.state(sess).open)
        XCTAssertEqual(panels.state(sess).tab, .files)

        // Closing the final tab closes the panel and exits maximization.
        panels.closeTab(.files, key: sess, among: [.files])
        XCTAssertFalse(panels.state(sess).open)
        XCTAssertFalse(panels.state(sess).maximized)
        XCTAssertEqual(panels.state(sess).tabs, [])
    }
}
