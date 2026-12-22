import SwiftUI
import RiffetKit

/// One provider (backend profile) and the models it offers, for a picker that lists providers
/// beside their models. `models == nil` while its catalog is still being read.
struct ProviderModels: Identifiable {
    let profile: NativeBackendProfile
    let models: [ModelInfo]?
    var issue: String? = nil
    var available: Bool = true
    var agentId: String? = nil
    var agentLabel: String? = nil
    var rememberedModel: String? = nil

    var profileId: String { profile.id }
    var id: String { agentId.map { "\($0)\u{0000}\(profile.id)" } ?? profile.id }
    var isUnusable: Bool { (!available || issue != nil) && (models?.isEmpty ?? true) }
}

/// One Agent and its providers in the new-session three-column model picker (`Agent | 提供商 | 模型`).
struct AgentModelsGroup: Identifiable {
    let agentId: String
    let label: String
    let providers: [ProviderModels]
    var preferredProviderId: String? = nil

    var id: String { agentId }
    var isUnusable: Bool { !providers.isEmpty && providers.allSatisfy(\.isUnusable) }
}

private enum ModelLabelRegex {
    static let claude = try? NSRegularExpression(
        pattern: "^claude-(fable|opus|sonnet|haiku)-(\\d+)(?:-(\\d{1,2}))?(?:-\\d{8})?$",
        options: [.caseInsensitive]
    )
    static let trailing1m = try? NSRegularExpression(pattern: "(?:\\[1m\\])+$", options: [.caseInsensitive])
}

/// Formats a raw model identifier into a readable display label, preferring catalog names when
/// available (`displayModelLabel` in `apps/web/src/lib/models.ts`). Safe off the main actor.
nonisolated func displayModelLabel(_ id: String, catalog: [ModelInfo] = []) -> String {
    let bare = parseSelection(value: id).model.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !bare.isEmpty else { return "" }
    let fullRange = NSRange(bare.startIndex..., in: bare)
    let withoutContext = ModelLabelRegex.trailing1m?.stringByReplacingMatches(in: bare, range: fullRange, withTemplate: "") ?? bare
    if let entry = catalog.first(where: { $0.value == bare || $0.value == withoutContext }) {
        return cleanLabel(value: entry.name)
    }
    if let regex = ModelLabelRegex.claude,
       let match = regex.firstMatch(in: withoutContext, range: NSRange(withoutContext.startIndex..., in: withoutContext)),
       let familyRange = Range(match.range(at: 1), in: withoutContext),
       let majorRange = Range(match.range(at: 2), in: withoutContext) {
        let family = withoutContext[familyRange].lowercased()
        let titled = family.prefix(1).uppercased() + family.dropFirst()
        let major = withoutContext[majorRange]
        if let minorRange = Range(match.range(at: 3), in: withoutContext) {
            return "\(titled) \(major).\(withoutContext[minorRange])"
        }
        return "\(titled) \(major)"
    }
    return cleanLabel(value: withoutContext)
}

/// One-line summary describing an active model fallback, matching Web `ModelPicker.tsx`.
nonisolated func modelFallbackSummary(_ fallback: NativeModelFallback, catalog: [ModelInfo] = []) -> String {
    let actual = displayModelLabel(fallback.model, catalog: catalog)
    let original = fallback.originalModel.flatMap { $0.isEmpty ? nil : displayModelLabel($0, catalog: catalog) }
    if let original, !original.isEmpty {
        return String(localized: "已由 \(original) 降级为 \(actual)")
    }
    return String(localized: "当前已切换为 \(actual)")
}

/// Finds a model's per-model quota/load status, checking direct id and declared aliases (including
/// effort-specific aliases when selected), matching Web `modelUsageStatus`.
func modelUsageStatus(
    usage: NativeBackendUsage?,
    info: ModelInfo,
    selectedEffort: String?,
    isSelected: Bool
) -> ModelStatus? {
    guard let usage else { return nil }
    if let direct = usage.models[info.value] { return direct }
    guard let aliases = info.aliases, !aliases.isEmpty else { return nil }
    if isSelected, let selectedEffort, !selectedEffort.isEmpty, selectedEffort != "default" {
        let effortId = "\(info.value)-\(selectedEffort)"
        if aliases.contains(effortId), let hit = usage.models[effortId] { return hit }
    }
    var picked: ModelStatus?
    var pickedPercent = -1
    for alias in aliases {
        guard let candidate = usage.models[alias] else { continue }
        let used = candidate.quota?.depleted == true ? 100 : Int(candidate.quota?.usedPercent ?? -1)
        if picked == nil || used > pickedPercent {
            picked = candidate
            pickedPercent = used
        }
    }
    return picked
}

/// `pickedSelection` of the shared contract: the provider's remembered selection when it names the
/// picked model, else the parameters in force ([current]) wherever the picked model accepts them.
func pickedModelSelection(catalog: [ModelInfo], model: String, current: [String: String], remembered: String?) -> String {
    if let remembered, !remembered.isEmpty,
       resolveModelSelection(catalog: catalog, selection: remembered).model == resolveModelSelection(catalog: catalog, selection: model).model {
        return remembered
    }
    return catalogSelection(catalog: catalog, model: model, overrides: current, preferredParam: nil)
}

struct ModelUsageSupplement: View {
    let usage: NativeBackendUsage?
    var openDetails: (() -> Void)?
    @Environment(\.palette) private var palette

    var body: some View {
        let items = usageSupplement(usage: usage, creditsValue: ModelUsageCopy.creditsValue)
        if !items.isEmpty || openDetails != nil {
            if let openDetails {
                Button(action: openDetails) { row(items) }
                    .buttonStyle(HoverRowStyle(radius: Radius.control))
                    .accessibilityHint("查看详情")
            } else {
                row(items)
            }
        }
    }

    private func row(_ items: [UsageSupplementItem]) -> some View {
        HStack(spacing: Space.sm) {
            if items.isEmpty { Text("查看详情") }
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
                    Text(verbatim: item.label)
                    Spacer(minLength: 0)
                    Text(verbatim: item.value)
                        .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(palette.fg2)
                }
            }
        }
        .font(RiffetFont.caption)
        .foregroundStyle(palette.fg3)
        .lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: Space.xl)
        .accessibilityElement(children: .combine)
    }
}

/// Compact account quota rows tucked inside the model panel's parameter footer (DECISIONS 2026-11-16).
/// Keeps reset time in the hover tip and shows it inline beside absolute amounts or a low quota.
struct ModelAccountUsage: View {
    static func hasContent(account: AccountUsage) -> Bool {
        !account.windows.isEmpty || account.limitReached || account.credits.flatMap(ModelUsageCopy.creditsValue) != nil
    }

    let account: AccountUsage
    var refreshing = false
    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            if !account.windows.isEmpty {
                let hasZeroWindow = account.windows.contains { $0.usedPercent >= 100 }
                VStack(alignment: .leading, spacing: Space.xs) {
                    HStack(alignment: .firstTextBaseline, spacing: Space.xs + Space.xxs) {
                        Text(verbatim: "Quota left")
                            .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                            .foregroundStyle(palette.fg2)
                        Text(verbatim: "All models")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.fg3)
                        Spacer(minLength: Space.xs)
                        if account.limitReached && !hasZeroWindow {
                            Text(verbatim: "Limit reached")
                                .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                                .foregroundStyle(palette.danger)
                        }
                    }
                    VStack(spacing: Space.xxs) {
                        ForEach(Array(account.windows.enumerated()), id: \.offset) { _, window in
                            usageWindowView(window)
                        }
                        if hasSupplementalCredits(credits: account.credits), let value = accountCreditsLabel(account: account) {
                            HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
                                Text("补充余额").font(RiffetFont.caption).foregroundStyle(palette.fg3)
                                Spacer(minLength: Space.sm)
                                Text(verbatim: value)
                                    .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                                    .monospacedDigit().foregroundStyle(palette.fg2)
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                }
            } else if account.limitReached {
                HStack(spacing: Space.sm) {
                    HStack(alignment: .firstTextBaseline, spacing: Space.xs + Space.xxs) {
                        Text(verbatim: "Quota left")
                            .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                            .foregroundStyle(palette.fg2)
                        Text(verbatim: "All models")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.fg3)
                    }
                    Spacer()
                    Text(verbatim: "Limit reached")
                        .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                        .foregroundStyle(palette.danger)
                }
            } else if let credits = account.credits, let value = standaloneCredits(credits) {
                HStack(spacing: Space.sm) {
                    HStack(alignment: .firstTextBaseline, spacing: Space.xs + Space.xxs) {
                        Text(verbatim: "Quota left")
                            .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                            .foregroundStyle(palette.fg2)
                        Text(verbatim: "All models")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.fg3)
                    }
                    Spacer()
                    Text(verbatim: value)
                        .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(palette.fg2)
                }
            }
        }
        .opacity(refreshing ? 0.65 : 1)
    }

    private func usageWindowView(_ window: UsageWindow) -> some View {
        let left = max(0, 100 - Int(window.usedPercent))
        let reached = left <= 0
        let urgent = reached || left < 20
        let tone = reached ? palette.danger : left < 20 ? palette.warning : palette.fg2
        let title = ModelUsageCopy.window(window.windowMinutes?.intValue)
        let reset = ModelUsageCopy.reset(window.resetsAt)
        let exact = ModelUsageCopy.exactReset(window.resetsAt)
        let amount = formatWindowAmount(amount: window.amount)
        return VStack(alignment: .leading, spacing: Space.xxs) {
            HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
                Text(verbatim: title)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .fixedSize()
                Spacer(minLength: Space.sm)
                if urgent || amount != nil, let reset {
                    Text(verbatim: reset)
                        .font(RiffetFont.footnote)
                        .foregroundStyle(palette.fg4)
                        .lineLimit(1)
                }
                Text(verbatim: "\(left)%")
                    .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(tone)
                    .frame(minWidth: Space.xxl, alignment: .trailing)
            }
            .frame(height: Space.lg + Space.xs)
            if let amount {
                Text(verbatim: amount).font(RiffetFont.footnote).monospacedDigit().foregroundStyle(palette.fg3)
            }
        }
        .contentShape(Rectangle())
        .tip(["\(title): \(left)% left", exact].compactMap { $0 }.joined(separator: " · "))
        .accessibilityElement(children: .combine)
        .accessibilityValue(reset ?? "")
    }

    private func standaloneCredits(_ credits: UsageCredits) -> String? {
        if credits.unit != nil { return accountCreditsLabel(account: account) }
        return ModelUsageCopy.creditsValue(credits).map { "\($0) credits" }
    }
}

struct ModelStatusTags: View {
    let status: ModelStatus
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: Space.xs + Space.xxs) {
            if let quota = status.quota {
                tag(ModelUsageCopy.quota(quota), tone: quota.depleted ? .danger : quota.usedPercent >= 80 ? .warning : .muted)
            }
            if let daily = status.dailyQuota {
                tag("Daily \(formatQuotaAmount(value: daily.remaining))/\(formatQuotaAmount(value: daily.limit)) left", tone: .muted)
                if daily.depleted { tag("Low priority", tone: .muted) }
            }
            if quotaUnavailable(status: status) { tag("Quota unavailable", tone: .muted) }
            if let load = status.loadPercent?.intValue { tag("Load \(load)%", tone: loadTone(percent: Int32(load))) }
        }
        .fixedSize()
    }

    private func tag(_ text: String, tone: LoadTone) -> some View {
        let color: Color = switch tone {
        case .danger: palette.danger
        case .warning: palette.warning
        default: palette.fg3
        }
        return Text(verbatim: text)
            .font(RiffetFont.footnote)
            .monospacedDigit()
            .foregroundStyle(color)
    }
}

/// Usage figures in the model panel, which reads in English throughout as the web's does (model,
/// parameter and provider names are English). Worded as the shared layer's `en` table.
enum ModelUsageCopy {
    static func creditsValue(_ credits: UsageCredits) -> String? {
        if credits.unlimited { return "Unlimited" }
        guard let balance = credits.balance?.doubleValue, balance.isFinite else { return nil }
        let format = FloatingPointFormatStyle<Double>.number.locale(AppLocale.current).precision(.fractionLength(0...2))
        if balance > 0, balance < 0.01 { return "<\((0.01).formatted(format))" }
        return balance.formatted(format)
    }

    private static let weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    private static let fractionalISO: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let plainISO: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    static func window(_ minutes: Int?) -> String {
        switch minutes {
        case nil, 0: "Quota"
        case 300: "5h"
        case 1440: "Daily"
        case 10080: "Weekly"
        case let minutes? where (40320...44640).contains(minutes): "Monthly"
        case let minutes? where minutes % 60 == 0: "\(minutes / 60)h"
        case let minutes?: "\(minutes)m"
        }
    }

    static func quota(_ quota: ModelQuota) -> String {
        if quota.depleted { return "Quota used up" }
        if let remaining = quota.remaining, let limit = quota.limit { return "\(remaining.intValue) of \(limit.intValue) left" }
        return "\(max(0, 100 - quota.usedPercent))% left"
    }

    static func reset(_ iso: String?, now: Date = Date()) -> String? {
        guard let iso, let at = parse(iso) else { return nil }
        let left = at.timeIntervalSince(now)
        if left <= 0 { return "Resets soon" }
        let mins = max(1, Int((left / 60).rounded()))
        if mins < 60 { return "Resets in \(mins) min" }
        let hrs = Int((left / 3600).rounded())
        if hrs < 24 { return "Resets in \(hrs) hr" }
        let parts = Calendar.current.dateComponents([.weekday, .month, .day, .hour, .minute], from: at)
        let clock = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
        if left < 6 * 86400, let weekday = parts.weekday, (1...7).contains(weekday) {
            return "Resets \(weekdays[weekday - 1]) \(clock)"
        }
        return "Resets \(parts.month ?? 0)/\(parts.day ?? 0) \(clock)"
    }

    static func exactReset(_ iso: String?) -> String? {
        guard let iso, let at = parse(iso) else { return nil }
        let parts = Calendar.current.dateComponents([.weekday, .month, .day, .hour, .minute], from: at)
        let clock = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
        let dayName = parts.weekday.flatMap { (1...7).contains($0) ? weekdays[$0 - 1] : nil }
        return ["Resets", dayName, "\(parts.month ?? 0)/\(parts.day ?? 0)", clock].compactMap { $0 }.joined(separator: " ")
    }

    private static func parse(_ iso: String) -> Date? {
        fractionalISO.date(from: iso) ?? plainISO.date(from: iso)
    }
}
