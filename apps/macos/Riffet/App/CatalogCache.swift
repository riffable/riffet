import Foundation
import RiffetKit

/// The model catalogs and `/` menus a workbench has read, per backend, profile and project. A new
/// backend revision or a connection re-established after a failure marks them stale, as a restarted
/// server's model capabilities may have changed without an event. A stale answer stays readable
/// until the next read replaces it, so the controls built from it do not blink out.
@MainActor
@Observable
final class CatalogCache {
    /// A catalog answer older than this is refreshed on the next open, even if the connection is
    /// still live; model membership changes without an event.
    private static let catalogTTL: TimeInterval = 5 * 60
    private let host: MacHost
    private let store: SessionStore

    /// One directory per linked server. Removing the link also retires reads still in flight.
    private var peers: [String: (agents: [NativeBackendCatalogEntry], settings: AppSettings, savedAt: Date)] = [:]
    @ObservationIgnored private var peerReads: [String: UUID] = [:]

    func retainPeers(_ servers: [ServerInfo]) {
        let linked = Set(servers.filter { !$0.isSelf && $0.compatible && $0.outbound }.map(\.id))
        let online = Set(servers.filter { $0.online && linked.contains($0.id) }.map(\.id))
        peers = peers.filter { linked.contains($0.key) }
        for id in linked.subtracting(online) { peers[id]?.savedAt = .distantPast }
        peerReads = peerReads.filter { online.contains($0.key) }
    }

    private func invalidatePeers() {
        peerReads.removeAll()
        for id in peers.keys { peers[id]?.savedAt = .distantPast }
    }

    func agents(on server: String) -> [NativeBackendCatalogEntry] { peers[server]?.agents ?? [] }
    func settings(on server: String) -> AppSettings? { peers[server]?.settings }

    func loadPeer(_ server: String, reload: Bool = false) async throws {
        guard !server.isEmpty, let api = host.api else { return }
        if !reload {
            if let cached = peers[server], Date().timeIntervalSince(cached.savedAt) < Self.catalogTTL { return }
            if peerReads[server] != nil { return }
        }
        let id = UUID()
        peerReads[server] = id
        defer { if peerReads[server] == id { peerReads[server] = nil } }
        let target = api.forServer(serverId: server)
        let agents: [NativeBackendCatalogEntry]
        let settings: AppSettings
        do {
            agents = try await target.backends(recheckMissing: reload)
            settings = try await target.settings()
        } catch {
            guard !Task.isCancelled, host.api === api, peerReads[server] == id else { throw CancellationError() }
            if error.isTransientServerFailure, peers[server]?.agents.contains(where: \.isInstalledPickable) == true { return }
            throw error
        }
        guard !Task.isCancelled, host.api === api, peerReads[server] == id else { return }
        peers[server] = (agents, settings, Date())
    }

    /// One observable slot per key: loading one backend's catalog does not re-render the pages
    /// showing another's.
    @ObservationIgnored private var slots: [String: CatalogSlot] = [:]
    /// Bumped when the connection comes back; views key their catalog reads on it.
    private(set) var connectionRevision = 0
    @ObservationIgnored private var refreshOnLive = true
    @ObservationIgnored private var slashCatalogs: [String: (entry: NativeSlashCatalog, connectionRevision: Int, backendRevision: Int64)] = [:]
    @ObservationIgnored private var backendRevision: Int64 = 0

    init(host: MacHost, store: SessionStore) {
        self.host = host
        self.store = store
    }

    /// The list's backend revision moved on: every catalog read so far is out of date. The entries
    /// stay on screen; the next read of each key goes to the server.
    func backendsChanged(_ revision: Int64) {
        backendRevision = revision
        invalidatePeers()
    }

    /// Follows the open conversation's stream: the first Live after a reconnect or failure bumps
    /// [connectionRevision].
    func follow(_ connection: RiffetConnectionState) {
        if connection is RiffetConnectionStateReconnecting || connection is RiffetConnectionStateFailed {
            refreshOnLive = true
        }
        if connection is RiffetConnectionStateLive, refreshOnLive {
            connectionRevision += 1
            invalidatePeers()
            refreshOnLive = false
        }
    }

    private func projectSlot(_ agent: String, profileId: String?, projectId: String?) -> CatalogSlot {
        slot("\(agent)|\(profileId ?? "")|\(projectId ?? "")")
    }

    func profileMissing(for session: Session) -> Bool {
        slot(sessionKey(session)).profileMissing
    }

    /// The backend's models and capabilities; throws so a picker can offer a retry.
    func loadCatalog(_ agent: String, profileId: String?, projectId: String?, reload: Bool = false) async throws -> NativeBackendCatalogEntry? {
        let slot = projectSlot(agent, profileId: profileId, projectId: projectId)
        if !reload, let entry = slot.entry, slot.connectionRevision == connectionRevision, slot.backendRevision == backendRevision,
           let savedAt = slot.savedAt, Date().timeIntervalSince(savedAt) < Self.catalogTTL { return entry }
        guard let api = host.api else { return nil }
        return try await read(slot, cached: slot.entry) {
            try await api.agentCatalog(agentId: agent, profileId: profileId, projectId: projectId, allModels: false, global: projectId == nil)
        }
    }

    /// The catalog already loaded for [session], without a request. Prefers the session's own
    /// catalog once read (carrying refreshed model lists and compatible continuations), falling back
    /// to the shared backend/profile/project slot until it lands.
    func cached(for session: Session) -> NativeBackendCatalogEntry? {
        slot(sessionKey(session)).entry ?? cached(session.agentID, profileId: session.backendProfileId, projectId: session.projectId)
    }

    /// The catalog already loaded for a backend, profile and project, without a request; a page
    /// shows it on its first frame while [loadCatalog] checks it.
    func cached(_ agent: String, profileId: String?, projectId: String?) -> NativeBackendCatalogEntry? {
        projectSlot(agent, profileId: profileId, projectId: projectId).entry
    }

    /// Providers [session] can continue on in place, from its own catalog; empty until read, and
    /// from a server that predates them. A view reading it follows only this conversation's slot.
    func continuations(for session: Session) -> [NativeProfileContinuation] {
        slot(sessionKey(session)).entry?.continuations ?? []
    }

    /// Like Web, an open conversation reads its own catalog, including compatible continuations.
    func loadSessionCatalog(for session: Session) async throws {
        guard let api = host.api else { return }
        _ = try await read(slot(sessionKey(session)), cached: cached(for: session)) {
            try await api.sessionCatalog(id: session.id)
        }
    }

    private func sessionKey(_ session: Session) -> String {
        "session|\(session.id)|\(session.agentID)|\(session.backendProfileId ?? "")|\(session.projectId)"
    }

    /// A failed background refresh must not displace usable models or renew their freshness.
    private func read(_ slot: CatalogSlot, cached: NativeBackendCatalogEntry?,
                      fetch: () async throws -> NativeBackendCatalogEntry) async throws -> NativeBackendCatalogEntry {
        let request = staleness()
        let entry: NativeBackendCatalogEntry
        do {
            entry = try await fetch()
        } catch {
            guard request.isCurrent else { throw CancellationError() }
            if error.riffetCode == "NATIVE_PROFILE_NOT_FOUND" {
                slot.profileMissing = true
                slot.savedAt = nil
            }
            if error.isTransientServerFailure, let last = slot.entry ?? cached, last.available,
               !last.models.isEmpty || !last.capabilities.supportsModelSelection {
                return last
            }
            throw error
        }
        guard request.isCurrent else { throw CancellationError() }
        slot.profileMissing = false
        if slot.entry !== entry { slot.entry = entry }
        slot.connectionRevision = connectionRevision
        slot.backendRevision = backendRevision
        slot.savedAt = Date()
        return entry
    }

    private func slot(_ key: String) -> CatalogSlot {
        if let slot = slots[key] { return slot }
        let slot = CatalogSlot()
        slots[key] = slot
        return slot
    }

    /// A catalog answer is stale once the backends change or the connection was re-established.
    private func staleness() -> RequestContext {
        RequestContext { [self.backendRevision, Int64(self.connectionRevision)] }
    }

    /// The `/` menu already read for [session], without a request; a switch shows it at once.
    func cachedSlashCatalog(for session: Session) -> NativeSlashCatalog? {
        slashCatalogs[slashKey(session)]?.entry
    }

    private func slashKey(_ session: Session) -> String {
        "session|\(session.id)|\(session.agentID)|\(session.backendProfileId ?? "")|\(session.projectId)"
    }

    /// The `/` menu for [session]'s backend; [refresh] re-reads it as the menu opens, like the web.
    func slashCatalog(for session: Session, refresh: Bool = false) async -> NativeSlashCatalog? {
        let key = slashKey(session)
        let connectionRevision = self.connectionRevision
        let backendRevision = self.backendRevision
        if !refresh, let cached = slashCatalogs[key], cached.connectionRevision == connectionRevision,
           cached.backendRevision == backendRevision { return cached.entry }
        let request = staleness()
        let catalog = try? await store.slashCatalog(session: session)
        guard request.isCurrent else { return nil }
        guard let catalog else { return slashCatalogs[key]?.entry }
        slashCatalogs[key] = (catalog, connectionRevision, backendRevision)
        return catalog
    }

    /// The `/` menu for a conversation that does not exist yet.
    func slashCatalog(agent: String, profileId: String?, projectId: String?) async -> NativeSlashCatalog? {
        let key = "new|\(agent)|\(profileId ?? "")|\(projectId ?? "")"
        let connectionRevision = self.connectionRevision
        let backendRevision = self.backendRevision
        if let cached = slashCatalogs[key], cached.connectionRevision == connectionRevision,
           cached.backendRevision == backendRevision { return cached.entry }
        let request = staleness()
        let catalog = try? await host.api?.agentSlashCatalog(agentId: agent, projectId: projectId, profileId: profileId, sessionId: nil, global: projectId == nil)
        guard request.isCurrent else { return nil }
        guard let catalog else { return slashCatalogs[key]?.entry }
        slashCatalogs[key] = (catalog, connectionRevision, backendRevision)
        return catalog
    }
}

extension Error {
    var isTransientServerFailure: Bool {
        if (self as NSError).userInfo["KotlinException"] is RiffetNetworkException { return true }
        switch riffetCode {
        case "LINK_FAILED", "LINK_OFFLINE", "SERVICE_STARTING", "SERVICE_CLOSED": return true
        case nil: return riffetStatus == 502 || riffetStatus == 503 || riffetStatus == 504
        default: return false
        }
    }
}

/// One cached model catalog; views observe the slot of the key they show.
@MainActor
@Observable
final class CatalogSlot {
    var profileMissing = false
    var entry: NativeBackendCatalogEntry?
    @ObservationIgnored var connectionRevision = 0
    /// The backend revision [entry] was read under; a newer one makes it stale, not gone.
    @ObservationIgnored var backendRevision: Int64 = 0
    /// When [entry] was read; nil for an entry that came from an older cache.
    @ObservationIgnored var savedAt: Date?
}

extension Workbench {
    func agents(for projectId: String?) -> [NativeBackendCatalogEntry] {
        guard let projectId, let id = host.api?.serverOf(objectId: projectId) else { return backends }
        return catalogs.agents(on: id)
    }

    func loadAgents(for projectId: String?) async {
        if let projectId, let id = host.api?.serverOf(objectId: projectId) {
            try? await catalogs.loadPeer(id)
        } else if backends.isEmpty { await loadBackends() }
    }

    var mentionServerKey: String {
        let id = currentProjectId.map(serverOf) ?? ""
        return id.isEmpty ? baseURL.absoluteString : "\(baseURL.absoluteString)|\(id)"
    }

    /// What the sidebar warns about: the default agent is unavailable, or not signed in.
    var backendNotice: (label: String, detail: String?)? {
        guard let entry = defaultBackend else { return nil }
        if entry.needsLogin?.boolValue == true { return (String(localized: "\(entry.label) 未登录"), entry.reason) }
        return entry.available ? nil : (String(localized: "\(entry.label) 不可用"), entry.reason)
    }

    /// The Agent a session started without a choice runs on.
    var newSessionAgent: String? { defaultBackend?.agent }

    /// The catalog entry new sessions start on: the saved default, else the first Agent that is available.
    var defaultBackend: NativeBackendCatalogEntry? {
        let pickable = backends.filter(\.isPickable)
        return pickable.first { $0.agent == settings?.defaultAgent } ?? pickable.first { $0.available } ?? pickable.first
    }

    /// The entry server's profiles only describe its own sessions. A peer validates its
    /// profile when loading the project's catalog, even when the same Agent exists here.
    func providerMissing(for session: Session) -> Bool {
        guard let profileId = session.backendProfileId else { return false }
        if isRemoteSession(session) { return catalogs.profileMissing(for: session) }
        guard let entry = backends.first(where: { $0.agent == session.agentID }) else { return false }
        return !entry.profiles.contains { $0.id == profileId }
    }
}
