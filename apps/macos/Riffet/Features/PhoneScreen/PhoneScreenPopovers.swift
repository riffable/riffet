import SwiftUI

/// Compact inline bar for sending Unicode text (including CJK IME input) to the paired Android phone.
struct PhoneTextInputBar: View {
    let onSend: (String) -> Void
    let onClose: () -> Void

    @State private var text = ""
    @FocusState private var focused: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: Space.xs) {
            TextField("输入文字，回车发送", text: $text)
                .textFieldStyle(RiffetFieldStyle())
                .font(RiffetFont.caption)
                .focused($focused)
                .onSubmit(submit)
                .onExitCommand(perform: onClose)
            Button(action: submit) {
                Image(icon: "arrow.up").font(RiffetFont.caption)
            }
            .buttonStyle(IconButtonStyle())
            .disabled(text.isEmpty)
            .tip("发送文字")
            .accessibilityLabel("发送文字")
            Button(action: onClose) {
                Image(icon: "xmark").font(RiffetFont.footnote)
            }
            .buttonStyle(IconButtonStyle())
            .tip("关闭")
            .accessibilityLabel("关闭")
        }
        .padding(.horizontal, Space.sm)
        .padding(.vertical, Space.sm)
        .background(palette.bg)
        .onAppear { focused = true }
    }

    private func submit() {
        guard !text.isEmpty else { return }
        onSend(text)
        text = ""
        onClose()
    }
}

/// Searchable Android app launcher shared by the standby virtual display state and the app popover.
struct PhoneAppLauncherView: View {
    let apps: [PhoneAppInfo]
    let loading: Bool
    var embedded = false
    let onLaunch: (String) -> Void
    let onSettings: () -> Void
    var onClose: (() -> Void)?

    @State private var query = ""
    @FocusState private var focused: Bool
    @Environment(\.palette) private var palette

    private var trimmed: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var filtered: [PhoneAppInfo] {
        let needle = trimmed.lowercased()
        guard !needle.isEmpty else { return apps }
        return apps.filter {
            $0.label.lowercased().contains(needle) || $0.packageName.lowercased().contains(needle)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            HStack(spacing: Space.xs) {
                HStack(spacing: Space.xs) {
                    Image(icon: "magnifyingglass")
                        .font(RiffetFont.footnote)
                        .foregroundStyle(palette.fg4)
                    TextField("搜索应用或输入包名", text: $query)
                        .textFieldStyle(.plain)
                        .font(RiffetFont.caption)
                        .focused($focused)
                        .onSubmit(submit)
                        .onExitCommand { onClose?() }
                }
                .padding(.horizontal, Space.sm)
                .padding(.vertical, Space.xs)
                .frame(minHeight: Space.xl + Space.xs)
                .fieldBezel(focused: focused)

                Button(action: submit) {
                    Image(icon: "play").font(RiffetFont.footnote)
                }
                .buttonStyle(IconButtonStyle())
                .disabled(trimmed.isEmpty)
                .tip("启动")
                .accessibilityLabel("启动")

                Button("设置", action: onSettings)
                    .buttonStyle(ChipButtonStyle())

                if let onClose, !embedded {
                    Button(action: onClose) {
                        Image(icon: "xmark").font(RiffetFont.footnote)
                    }
                    .buttonStyle(IconButtonStyle())
                    .tip("关闭")
                    .accessibilityLabel("关闭")
                }
            }

            if loading && apps.isEmpty {
                HStack {
                    Spacer(minLength: 0)
                    Spinner(size: .small)
                    Spacer(minLength: 0)
                }
                .padding(.vertical, Space.sm)
            } else if !trimmed.isEmpty && filtered.isEmpty {
                Text("没有匹配的应用")
                    .font(RiffetFont.footnote)
                    .foregroundStyle(palette.fg4)
                    .padding(.horizontal, Space.xs)
            } else if !filtered.isEmpty {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(filtered) { app in
                            Button { onLaunch(app.packageName) } label: {
                                VStack(alignment: .leading, spacing: Space.xxs) {
                                    Text(verbatim: app.label)
                                        .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                                        .foregroundStyle(palette.fg)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                    Text(verbatim: app.packageName)
                                        .font(RiffetFont.mono(RiffetTextSize.x2xs.size))
                                        .foregroundStyle(palette.fg4)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, Space.sm)
                                .padding(.vertical, Space.xs)
                            }
                            .buttonStyle(HoverRowStyle())
                        }
                    }
                    .padding(Space.xs)
                }
                .frame(maxHeight: 176)
                .background(palette.bg, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                        .strokeBorder(palette.line, lineWidth: 1)
                )
            }
        }
        .onAppear {
            if !embedded { focused = true }
        }
    }

    private func submit() {
        guard !trimmed.isEmpty else { return }
        if PhoneScreenProtocol.isValidPackageName(trimmed) {
            onLaunch(trimmed)
        } else if let first = filtered.first {
            onLaunch(first.packageName)
        } else {
            onLaunch(trimmed)
        }
    }
}
