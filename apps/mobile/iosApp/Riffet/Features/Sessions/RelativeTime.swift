import Foundation

// Android's `relativeTimeLabel` / `relativeTimeAgo` (shared `ui/sessionlist/RelativeTime.kt`): the same buckets, for
// figures that say how long ago without a clock (the project scope, the details panel's footnote).

/// The bare relative time: 刚刚, 12 分钟, 3 小时, 2 天, 4 个月, 1 年.
func relativeTimeLabel(_ date: Date, now: Date = .now) -> String {
    let minutes = max(0, Int(now.timeIntervalSince(date) / 60))
    if minutes < 1 { return String(localized: "刚刚", bundle: .riffet) }
    if minutes < 60 { return String(localized: "\(minutes) 分钟", bundle: .riffet) }
    if minutes < 1_440 { return String(localized: "\(minutes / 60) 小时", bundle: .riffet) }
    if minutes < 43_200 { return String(localized: "\(minutes / 1_440) 天", bundle: .riffet) }
    if minutes < 525_600 { return String(localized: "\(minutes / 43_200) 个月", bundle: .riffet) }
    return String(localized: "\(minutes / 525_600) 年", bundle: .riffet)
}

/// The relative time with the past suffix: 刚刚, 12 分钟前.
func relativeTimeAgo(_ date: Date, now: Date = .now) -> String {
    if now.timeIntervalSince(date) < 60 { return String(localized: "刚刚", bundle: .riffet) }
    let label = relativeTimeLabel(date, now: now)
    return String(localized: "\(label)前", bundle: .riffet)
}
