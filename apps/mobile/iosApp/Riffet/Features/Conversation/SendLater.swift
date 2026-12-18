import SwiftUI
import RiffetKit

/// The composer's "send later": one-shot follow-ups created through `RiffetApi.createFollowUp`,
/// mirroring the web's SendLater presets and the Android `SendLater.kt`.
enum SendLater {
    enum Preset {
        case tenMinutes, oneHour, tomorrowNine

        func date(now: Date = Date()) -> Date {
            switch self {
            case .tenMinutes: return now.addingTimeInterval(10 * 60)
            case .oneHour: return now.addingTimeInterval(60 * 60)
            case .tomorrowNine:
                let calendar = Calendar.current
                let tomorrow = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: now)) ?? now
                return calendar.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) ?? tomorrow
            }
        }

        var label: String {
            switch self {
            case .tenMinutes: return String(localized: "10 分钟后", bundle: .riffet)
            case .oneHour: return String(localized: "1 小时后", bundle: .riffet)
            case .tomorrowNine: return String(localized: "明天 9:00", bundle: .riffet)
            }
        }
    }

    private static let isoFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private static let timeFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return formatter
    }()

    private static let dateFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        return formatter
    }()

    static func iso(_ date: Date) -> String { isoFormatter.string(from: date) }

    /// "今天 14:30" / "明天 09:00" / a locale date-and-time for older days.
    static func label(_ date: Date) -> String {
        let calendar = Calendar.current
        let time = timeFormatter.string(from: date)
        if calendar.isDateInToday(date) {
            return String(localized: "今天 \(time)", bundle: .riffet)
        }
        if calendar.isDateInTomorrow(date) {
            return String(localized: "明天 \(time)", bundle: .riffet)
        }
        return dateFormatter.string(from: date)
    }

    /// Creates the follow-up on the session's owning server. Throws so the composer can keep the draft.
    @MainActor
    static func schedule(attempt: SendLaterDraft, workbench: Workbench, sessionID: String, prompt: String,
                         attachments: [Attachment], references: [PromptContextReference], at: Date) async throws {
        let serverID = workbench.serverOf(sessionID)
        guard let api = workbench.apiForServer(serverID) else {
            throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet))
        }
        try await attempt.schedule(
            api: api,
            sessionId: sessionID,
            prompt: prompt,
            at: iso(at),
            timeZone: TimeZone.current.identifier,
            attachments: attachments,
            context: references
        )
    }
}

/// The clock entry in the composer footer: a quiet icon, or the armed time capsule with a clear button.
struct SendLaterControl: View {
    let at: Date?
    let enabled: Bool
    let busy: Bool
    let onPick: (Date) -> Void
    let onClear: () -> Void
    let onCustom: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 2) {
            Menu {
                Button(SendLater.Preset.tenMinutes.label) { onPick(SendLater.Preset.tenMinutes.date()) }
                Button(SendLater.Preset.oneHour.label) { onPick(SendLater.Preset.oneHour.date()) }
                Button(SendLater.Preset.tomorrowNine.label) { onPick(SendLater.Preset.tomorrowNine.date()) }
                Divider()
                Button(String(localized: "自定义时间…", bundle: .riffet)) { onCustom() }
                if at != nil {
                    Divider()
                    Button(String(localized: "取消定时", bundle: .riffet), role: .destructive) { onClear() }
                }
            } label: {
                if let at {
                    HStack(spacing: 4) {
                        Image(systemName: "clock").riffetFont(.caption)
                        Text(SendLater.label(at)).riffetFont(.caption).lineLimit(1)
                    }
                    .foregroundStyle(palette.accent)
                    .padding(.horizontal, RiffetMetrics.floatingGap)
                    .frame(height: 30)
                    .background(palette.accent.opacity(0.12), in: Capsule())
                } else {
                    Image(systemName: "clock")
                        .riffetFont(.barTitle)
                        .foregroundStyle(palette.fg)
                        .frame(width: 40, height: RiffetMetrics.hitTarget)
                        .contentShape(Rectangle())
                }
            }
            .disabled(!enabled || busy)
            .accessibilityLabel(at.map { SendLater.label($0) } ?? String(localized: "稍后发送", bundle: .riffet))

            if at != nil {
                Button { onClear() } label: {
                    Image(systemName: "xmark.circle.fill")
                        .riffetFont(.rowDetail)
                        .foregroundStyle(palette.accent.opacity(0.7))
                }
                .frame(width: 28, height: RiffetMetrics.hitTarget)
                .contentShape(Rectangle())
                .disabled(!enabled || busy)
                .accessibilityLabel(String(localized: "取消定时", bundle: .riffet))
            }
        }
    }
}

/// Native date-and-time picker for a custom send time.
struct SendLaterTimeSheet: View {
    let initial: Date
    let onCancel: () -> Void
    let onConfirm: (Date) -> Void
    @State private var value: Date
    @Environment(\.palette) private var palette

    init(initial: Date, onCancel: @escaping () -> Void, onConfirm: @escaping (Date) -> Void) {
        self.initial = initial
        self.onCancel = onCancel
        self.onConfirm = onConfirm
        _value = State(initialValue: initial)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    DatePicker(String(localized: "选择时间", bundle: .riffet),
                               selection: $value, in: Date()...,
                               displayedComponents: [.date, .hourAndMinute])
                        .tint(palette.accent)
                }
                Section {
                    Button(SendLater.Preset.tenMinutes.label) { value = SendLater.Preset.tenMinutes.date() }
                    Button(SendLater.Preset.oneHour.label) { value = SendLater.Preset.oneHour.date() }
                    Button(SendLater.Preset.tomorrowNine.label) { value = SendLater.Preset.tomorrowNine.date() }
                }
                if value <= Date() {
                    Text(String(localized: "请选择晚于当前的时间", bundle: .riffet))
                        .riffetFont(.caption)
                        .foregroundStyle(palette.danger)
                }
            }
            .navigationTitle(String(localized: "选择时间", bundle: .riffet))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "取消", bundle: .riffet)) { onCancel() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "设为发送时间", bundle: .riffet)) { onConfirm(value) }
                        .disabled(value <= Date())
                }
            }
        }
    }
}
