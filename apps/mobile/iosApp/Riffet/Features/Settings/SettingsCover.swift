import SwiftUI
import RiffetKit

/*
 * The settings home's cover (mobile.md §2.4「设置首页」, DECISIONS 2026-12-07「设置首页的封面」): the owner's avatar,
 * name and 「● 服务器」 on a flat paper of the theme's hue that fades into the page. On the phone, scrolling folds it:
 * the cover rides up at half the page's speed and fades, 设置 fades into the bar, and a small avatar fades in beside
 * the search key. Only the scroll position drives it. The system bar cannot carry a view along an arc into one of its
 * items, so the avatar cross-fades instead of flying (mobile.md §2.4 records the difference).
 */

/// How far the list has scrolled under the cover, written by the list and read only by the cover's parts.
@MainActor @Observable
final class SettingsCoverFold {
    var offset: CGFloat = 0

    /// 0 at rest, 1 once the cover has folded away.
    var progress: CGFloat { min(max(offset / RiffetSettingsCover.collapse, 0), 1) }

    /// How far `progress` is through `from...to`, clamped.
    func phase(_ from: CGFloat, _ to: CGFloat) -> CGFloat { min(max((progress - from) / (to - from), 0), 1) }
}

/// The paper behind the cover: solid through the bar and `solid` under it, then easing into the page over the rest of
/// `height`. `reach` is how far it runs up past the cover's top (the bar and the status bar).
struct SettingsCoverPaper: View {
    let reach: CGFloat
    var solid: CGFloat = RiffetSettingsCover.solid
    var height: CGFloat = RiffetSettingsCover.height
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: 0) {
            palette.coverPaper.frame(height: reach + solid)
            LinearGradient(stops: Self.fade.map { .init(color: palette.coverPaper.opacity(1 - $0), location: $0) }, startPoint: .top, endPoint: .bottom)
                .frame(height: max(height - solid, 0))
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    /// An eased fade: a straight two-stop gradient leaves a visible edge where the paper ends.
    private static let fade: [CGFloat] = (0...8).map { step in
        let t = CGFloat(step) / 8
        return t * t * (3 - 2 * t)
    }
}

/// The avatar, the name and 「● 服务器」. The whole of it opens the profile; the server line opens 服务器与设备.
struct SettingsCoverIdentity: View {
    let workbench: Workbench
    let server: String
    let avatar: CGFloat
    /// The name's size; it steps down to the page-title tier when the name does not fit.
    var nameSize: CGFloat = NewSessionType.title
    var fold: SettingsCoverFold?
    let openProfile: () -> Void
    let openServer: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var width: CGFloat = 0

    var body: some View {
        let progress = fold?.progress ?? 0
        let nameOut = min(progress / RiffetSettingsCover.nameOut, 1)
        VStack(spacing: 0) {
            Button(action: openProfile) {
                VStack(spacing: 0) {
                    OwnerAvatarView(workbench: workbench, owner: workbench.owner, size: avatar)
                        // Gone before the rising row would cut it at its lower edge; the bar's avatar takes over.
                        .opacity(1 - (fold?.phase(RiffetSettingsCover.coverOut, Self.avatarGone) ?? 0))
                    NewSessionTitle(title: name, chevron: false, width: width, size: nameSize, minSize: NewSessionType.titleMin,
                                    lineHeight: nameSize + RiffetMetrics.terminalInset)
                        .padding(.top, nameGap)
                        .opacity(1 - nameOut)
                        .scaleEffect(reduceMotion ? 1 : 1 - RiffetSettingsCover.nameShrink * nameOut)
                }
                .frame(maxWidth: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(RiffetDimPressStyle())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(name)
            .accessibilityHint(String(localized: "个人资料", bundle: .riffet))
            .accessibilityIdentifier("settingsProfile")
            Button(action: openServer) {
                HStack(spacing: RiffetMetrics.floatingGap) {
                    Circle().fill(workbench.serverReachable ? palette.success : palette.fg4)
                        .frame(width: RiffetMetrics.terminalInset, height: RiffetMetrics.terminalInset)
                    Text(server).riffetFont(.caption).foregroundStyle(palette.fg2).lineLimit(1)
                }
                .padding(.horizontal, RiffetMetrics.pageInset)
                .frame(minHeight: RiffetMetrics.hitTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(RiffetDimPressStyle())
            // The line's text sits `terminalInset` under the name; the rest of the hit target reaches up behind it.
            .padding(.top, -RiffetMetrics.terminalInset)
            .opacity(1 - min(progress / RiffetSettingsCover.serverOut, 1))
            .accessibilityLabel(server)
            .accessibilityValue(workbench.serverReachable ? String(localized: "已连接", bundle: .riffet) : String(localized: "未连接", bundle: .riffet))
            .accessibilityHint(String(localized: "服务器与设备", bundle: .riffet))
        }
        .padding(.horizontal, RiffetMetrics.pageInset)
        .onGeometryChange(for: CGFloat.self) { $0.size.width - 2 * RiffetMetrics.pageInset } action: { width = $0 }
    }

    /// Where the cover's avatar has faded out: before 设置 and the bar's avatar start to come in at `titleIn`, since by
    /// then the rising avatar sits under them in the bar. The name is gone earlier still (`nameOut`), before the first
    /// group's title, rising at the page's full speed, reaches it.
    private static let avatarGone: CGFloat = RiffetSettingsCover.titleIn - 0.05

    private var name: String { workbench.owner?.name ?? String(localized: "个人资料", bundle: .riffet) }

    /// Avatar to name: the gap between the avatar's lower edge and the name line's top on the phone's cover.
    private var nameGap: CGFloat {
        RiffetSettingsCover.nameTop - RiffetSettingsCover.avatarCenter - RiffetSettingsCover.avatar / 2
    }
}

/// The phone's cover as the list's first row: placed `RiffetSettingsCover`'s distances under the bar, riding up at
/// half the page's speed as it scrolls (not with Reduce Motion). Its paper is the list's backdrop
/// (`SettingsPhoneCoverPaper`): a cell clips what it holds to its card, and the paper spans the width and the bar.
struct SettingsPhoneCover: View {
    let workbench: Workbench
    let server: String
    let fold: SettingsCoverFold
    let openProfile: () -> Void
    let openServer: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let lift = reduceMotion ? 0 : max(fold.offset, 0) * (1 - RiffetSettingsCover.parallax)
        SettingsCoverIdentity(workbench: workbench, server: server, avatar: RiffetSettingsCover.avatar, fold: fold,
                              openProfile: openProfile, openServer: openServer)
            .padding(.top, RiffetSettingsCover.avatarCenter - RiffetSettingsCover.avatar / 2)
            .frame(maxWidth: .infinity, minHeight: Self.height, alignment: .top)
            .offset(y: lift)
    }

    /// The cover's row: from the bar to where the first group starts.
    static let height = RiffetSettingsCover.listTop - RiffetMetrics.groupGap * 3
}

/// The phone cover's paper behind the list, from the screen's top edge: it rides up at half the page's speed (with
/// the page under Reduce Motion) and fades with the cover; pulled down past the top, its solid part grows with the gap.
struct SettingsPhoneCoverPaper: View {
    let fold: SettingsCoverFold
    /// The status bar and the bar above the list's top.
    let reach: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let offset = fold.offset
        VStack(spacing: 0) {
            SettingsCoverPaper(reach: reach + max(-offset, 0))
                .offset(y: -max(offset, 0) * (reduceMotion ? 1 : RiffetSettingsCover.parallax))
                .opacity(1 - fold.phase(RiffetSettingsCover.coverOut, 1))
            Spacer(minLength: 0)
        }
        .ignoresSafeArea(edges: .top)
    }
}

/// 设置 in the bar: absent at rest, fading in (and rising into place) once the cover is mostly folded.
struct SettingsBarTitle: View {
    let fold: SettingsCoverFold
    /// No cover above it (no server, or searching): the title simply shows.
    var folded = false
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let shown = folded ? 1 : fold.phase(RiffetSettingsCover.titleIn, 1)
        Text(String(localized: "设置", bundle: .riffet))
            .riffetFont(.barTitle).foregroundStyle(palette.fg).lineLimit(1)
            .opacity(shown)
            .offset(y: reduceMotion ? 0 : (1 - shown) * RiffetSettingsCover.titleRise)
            .accessibilityAddTraits(.isHeader)
    }
}

/// The folded cover's avatar beside the search key: on a backing a step darker than the page, which the avatar's own
/// light paper would otherwise melt into. Taps open the profile once it shows.
struct SettingsBarAvatar: View {
    let workbench: Workbench
    let fold: SettingsCoverFold
    let openProfile: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let shown = fold.phase(RiffetSettingsCover.titleIn, 1)
        Button(action: openProfile) {
            ZStack {
                Circle().fill(palette.bgActive)
                OwnerAvatarView(workbench: workbench, owner: workbench.owner, size: RiffetSettingsCover.avatarFolded)
                    .blendMode(scheme == .light ? .multiply : .normal)
            }
            .frame(width: RiffetSettingsCover.avatarFolded, height: RiffetSettingsCover.avatarFolded)
            .compositingGroup()
            .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(RiffetDimPressStyle())
        .opacity(shown)
        .allowsHitTesting(shown > 0.5)
        .accessibilityHidden(shown < 0.5)
        .accessibilityLabel(String(localized: "个人资料", bundle: .riffet))
    }
}
