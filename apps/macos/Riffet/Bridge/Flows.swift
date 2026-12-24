import Foundation
import RiffetKit

/// The subscriptions one Swift model holds on Kotlin flows, cancelled together.
@MainActor
final class FlowSubscriptions {
    private var tasks: [Task<Void, Never>] = []

    /// Applies the current value of [flow] now and again whenever it moves on. An element only says
    /// that something changed: the value applied is always `flow.value`, so a delivery that waited
    /// in the async sequence can never put back an older value, and the first element (the value
    /// already applied) is not applied twice.
    func observe<T>(_ flow: SkieSwiftStateFlow<T>, _ apply: @escaping @MainActor (T) -> Void) {
        let initial = flow.value
        apply(initial)
        tasks.append(Task { @MainActor in
            var last = initial
            for await _ in flow {
                if Task.isCancelled { return }
                let value = flow.value
                if Self.identical(value, last) { continue }
                last = value
                apply(value)
            }
        })
    }

    func observe<T>(_ flow: SkieSwiftOptionalStateFlow<T>, _ apply: @escaping @MainActor (T?) -> Void) {
        let initial = flow.value
        apply(initial)
        tasks.append(Task { @MainActor in
            var last = initial
            for await _ in flow {
                if Task.isCancelled { return }
                let value = flow.value
                if Self.identical(value, last) { continue }
                last = value
                apply(value)
            }
        })
    }

    /// Calls [changed] on the main actor after [flow] emits; the caller reads `flow.value` itself,
    /// usually together with other flows, so they are seen as one snapshot.
    func onChange<T>(_ flow: SkieSwiftStateFlow<T>, _ changed: @escaping @MainActor () -> Void) {
        tasks.append(Task { @MainActor in
            for await _ in flow {
                if Task.isCancelled { return }
                changed()
            }
        })
    }

    func onChange<T>(_ flow: SkieSwiftOptionalStateFlow<T>, _ changed: @escaping @MainActor () -> Void) {
        tasks.append(Task { @MainActor in
            for await _ in flow {
                if Task.isCancelled { return }
                changed()
            }
        })
    }

    /// The same Kotlin instance: values are immutable, so it cannot have changed. Anything else
    /// (a bridged list, a new instance) counts as a change and is applied.
    private static func identical<T>(_ a: T?, _ b: T?) -> Bool {
        switch (a, b) {
        case (nil, nil): return true
        case let (a?, b?):
            guard type(of: a as Any) is AnyClass, type(of: b as Any) is AnyClass else { return false }
            return (a as AnyObject) === (b as AnyObject)
        default: return false
        }
    }

    func observe<T>(_ flow: SkieSwiftSharedFlow<T>, _ apply: @escaping @MainActor (T) -> Void) {
        tasks.append(Task { @MainActor in
            for await value in flow {
                if Task.isCancelled { return }
                apply(value)
            }
        })
    }

    func cancelAll() {
        tasks.forEach { $0.cancel() }
        tasks.removeAll()
    }

    deinit {
        tasks.forEach { $0.cancel() }
    }
}

extension Error {
    /// RiffetKit translates the error code and parameters; the raw server message is diagnostic only.
    var riffetMessage: String {
        let nsError = self as NSError
        if let exception = nsError.userInfo["KotlinException"] as? KotlinThrowable, let message = exception.message, !message.isEmpty {
            return message
        }
        #if os(macOS)
        if nsError.domain == NSURLErrorDomain {
            switch URLError.Code(rawValue: nsError.code) {
            case .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost, .notConnectedToInternet, .dnsLookupFailed:
                return String(localized: "服务器未连接，请稍后重试")
            default: break
            }
        }
        #endif
        return localizedDescription
    }

    /// The HTTP status of a failed server call: 0 when the request never got an answer, nil when the
    /// error did not come from the server client at all.
    var riffetStatus: Int? {
        #if os(macOS)
        if let failure = self as? ServerJSON.Failure { return failure.status }
        #endif
        let exception = (self as NSError).userInfo["KotlinException"] as? KotlinThrowable
        if let http = exception as? RiffetHttpException { return Int(http.status) }
        return exception == nil ? nil : 0
    }

    /// The server's error code (`PATH_OUTSIDE_PROJECT`, …) when it sent one.
    var riffetCode: String? {
        #if os(macOS)
        if let failure = self as? ServerJSON.Failure { return failure.code }
        #endif
        let exception = (self as NSError).userInfo["KotlinException"]
        return (exception as? RiffetHttpException)?.code ?? (exception as? RiffetUnauthenticatedException)?.code
    }

    /// A string field of the server error's `details` (`use` on `PLUGIN_MODEL_NOT_CHOSEN`).
    func riffetDetail(_ key: String) -> String? {
        ((self as NSError).userInfo["KotlinException"] as? RiffetHttpException)?.detail(key: key)
    }

    /// Only model operations with a separate, sanitized provider diagnostic expose details.
    var modelDiagnostic: String? {
        guard let http = (self as NSError).userInfo["KotlinException"] as? RiffetHttpException,
              let code = http.code, ["TITLE_MODEL_FAILED", "AUXILIARY_MODEL_FAILED", "NATIVE_MODEL_PROBE_FAILED"].contains(code) else { return nil }
        let raw = ErrorsKt.safeErrorDiagnostic(text: http.params["message"] ?? http.serverMessage)
        return raw.isEmpty || raw == riffetMessage ? nil : raw
    }

    /// The plugin that owns the Agent behind this call is off (HTTP 503 `NATIVE_BACKEND_UNAVAILABLE`).
    var riffetBackendUnavailable: Bool { riffetCode == "NATIVE_BACKEND_UNAVAILABLE" }

    /// The server refused this device's credentials (HTTP 401), as opposed to not answering.
    var riffetUnauthenticated: Bool {
        if (self as NSError).userInfo["KotlinException"] is RiffetUnauthenticatedException { return true }
        return riffetStatus == 401 || riffetCode == "UNAUTHENTICATED"
    }
}

/// ISO-8601 stamps from the server, with or without fractional seconds.
enum ServerTime {
    private nonisolated(unsafe) static let fractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private nonisolated(unsafe) static let plain = ISO8601DateFormatter()

    /// Rows re-render with the same timestamps (a list row's time, a step's start); parsing ISO 8601 costs
    /// more than drawing the row, so parsed values are kept. Entries are a few dozen bytes.
    private nonisolated(unsafe) static let parsed: NSCache<NSString, NSDate> = {
        let cache = NSCache<NSString, NSDate>()
        cache.countLimit = 4096
        CacheRegistry.shared.register("serverTime.dates", limit: 0) { cache.removeAllObjects() }
        return cache
    }()

    static func date(_ value: String?) -> Date? {
        guard let value else { return nil }
        if let known = parsed.object(forKey: value as NSString) { return known as Date }
        guard let date = fractional.date(from: value) ?? plain.date(from: value) else { return nil }
        parsed.setObject(date as NSDate, forKey: value as NSString)
        return date
    }
}
