import SwiftUI

/// Pairs with a server on any reachable machine: its address and the five-minute code `riffet pair`
/// prints there. The payload that command (and its QR code) encodes can be pasted into the address.
struct RemotePairingSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var address = ""
    @State private var code = ""
    /// The name the payload carried and the address it filled in; a name of another address is not kept.
    @State private var payloadName: String?
    @State private var payloadAddress: String?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        SheetScaffold(
            "连接服务器",
            detail: "在服务器上执行 riffet pair 获取配对码。",
            surface: .grouped,
            primary: SheetAction("配对", isEnabled: !busy && !address.isEmpty && !code.isEmpty, perform: pair)
        ) {
            VStack(spacing: 0) {
                Form {
                    SettingsRow("地址") {
                        TextField("", text: $address, prompt: Text(verbatim: "192.168.1.10:4337"))
                            .formField()
                            .onChange(of: address) { _, value in applyPayload(value) }
                    }
                    SettingsRow("配对码") {
                        TextField("", text: $code)
                            .formField()
                    }
                }
                .riffetForm()
                if let error {
                    Text(error).font(RiffetFont.caption).foregroundStyle(palette.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, Space.xl)
                }
            }
        }
    }

    private func pair() {
        busy = true
        error = nil
        Task {
            do {
                try await model.pairRemote(
                    address: address,
                    code: code.trimmingCharacters(in: .whitespaces),
                    name: address == payloadAddress ? payloadName : nil
                )
                dismiss()
            } catch {
                self.error = error.riffetMessage
            }
            busy = false
        }
    }

    private func applyPayload(_ raw: String) {
        guard let payload = PairingPayload(parsing: raw) else { return }
        address = payload.address
        code = payload.code
        payloadAddress = payload.address
        payloadName = payload.name
    }
}
