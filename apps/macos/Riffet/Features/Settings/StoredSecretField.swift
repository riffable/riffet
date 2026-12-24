import SwiftUI
import AppKit
import RiffetKit

/// A retrieved value never enters the settings draft unless the user edits it.
struct StoredSecretField: View {
    let placeholder: String
    @Binding var draft: String
    let api: RiffetApi?
    let saved: Bool
    let read: (RiffetApi) async throws -> String
    @State private var visible: String?
    @State private var action: Action?
    @State private var copied = false
    @State private var toast: RiffetToast?
    @Environment(\.scenePhase) private var phase
    private enum Action: Equatable { case show, copy }

    var body: some View {
        HStack(spacing: Space.xs) {
            Group {
                if visible != nil {
                    TextField(placeholder, text: Binding(get: { visible ?? "" }, set: {
                        draft = $0
                        visible = $0.isEmpty ? nil : $0
                    }))
                } else {
                    SecureField(placeholder, text: $draft)
                }
            }
            .font(RiffetFont.code)
            .formField()
            .disabled(action != nil)
            if saved || !draft.isEmpty {
                let title = visible == nil ? String(localized: "显示") : String(localized: "隐藏")
                Button {
                    if visible != nil { visible = nil } else { action = .show }
                } label: {
                    if action == .show { Spinner(size: .mini) }
                    else { Image(icon: visible == nil ? "eye" : "eye.slash") }
                }
                .buttonStyle(IconButtonStyle(active: visible != nil))
                .accessibilityLabel(title)
                .tip(title)
                .disabled(action != nil)
                Button { action = .copy } label: {
                    if action == .copy { Spinner(size: .mini) }
                    else { Image(icon: copied ? "checkmark" : "doc.on.doc") }
                }
                .buttonStyle(IconButtonStyle())
                .tip("复制")
                .accessibilityLabel("复制")
                .disabled(action != nil)
            }
        }
        .riffetToast($toast)
        .task(id: action) {
            guard let action else { return }
            defer { if !Task.isCancelled { self.action = nil } }
            do {
                let value: String
                if let visible { value = visible }
                else if !draft.isEmpty { value = draft }
                else if saved, let api {
                    value = try await read(api)
                    guard !Task.isCancelled, AppModel.shared.host.api === api else { return }
                } else { return }
                guard !Task.isCancelled, phase == .active else { return }
                if action == .show { visible = value }
                else {
                    let board = NSPasteboard.general
                    board.clearContents()
                    board.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
                    copied = board.setString(value, forType: .string)
                    if !copied { toast = .error(String(localized: "复制失败")) }
                }
            } catch {
                if !Task.isCancelled { toast = .error(error.riffetMessage) }
            }
        }
        .task(id: visible != nil) {
            guard visible != nil else { return }
            do { try await Task.sleep(for: .seconds(30)); visible = nil } catch {}
        }
        .task(id: copied) {
            guard copied else { return }
            do { try await Task.sleep(for: .milliseconds(feedbackMinimumVisibleMillis())); copied = false } catch {}
        }
        .onChange(of: phase) { _, phase in if phase != .active { hide() } }
        .onChange(of: saved) { hide() }
        .onChange(of: api.map(ObjectIdentifier.init)) { hide() }
        .onChange(of: placeholder) { hide() }
        .onDisappear { hide() }
    }

    private func hide() {
        visible = nil
        action = nil
        copied = false
    }
}
