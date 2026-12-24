import Foundation
import RiffetKit

/// The control supplies the operation name. Only a known error code can replace it
/// with a more specific localized explanation. Diagnostics are opt-in.
struct OperationFailure: Equatable {
    let message: String
    let detail: String?

    init(_ message: String, diagnostic: String? = nil) {
        self.message = message
        let safe = diagnostic.map { ErrorsKt.safeErrorDiagnostic(text: $0) } ?? ""
        detail = safe.isEmpty || safe == message ? nil : safe
    }

    init(_ error: Error, fallback: String) {
        if let local = error as? LocalPairing.Failure {
            self.init(local.message)
            return
        }
        if let local = error as? SettingsFailure {
            self.init(local.message)
            return
        }
        let exception = (error as NSError).userInfo["KotlinException"]
        let http = exception as? RiffetHttpException
        let raw = http?.serverMessage ?? error.riffetMessage
        let code = error.riffetCode
        let params = http?.params.mapValues { ErrorsKt.safeErrorDiagnostic(text: $0) } ?? [:]
        let title: String
        // A template that interpolates the original diagnostic belongs in details.
        if let code, let summary = L10n.shared.errorText(code: code, params: params, message: ""),
           !summary.isEmpty, summary == L10n.shared.errorText(code: code, params: params, message: raw) {
            title = summary
        } else if error.isTransientServerFailure {
            title = String(localized: "服务器未连接，请稍后重试")
        } else {
            title = fallback
        }
        self.init(title, diagnostic: [code, raw].compactMap { $0 }.joined(separator: "\n"))
    }

    static func catalog(_ error: Error) -> Self {
        Self(error, fallback: String(localized: "无法读取模型列表"))
    }

    var toast: RiffetToast { RiffetToast(message: message, tone: .error, detail: detail) }
}
