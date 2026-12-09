import SwiftUI

/*
 * The new-session page (docs/design/system/mobile.md §9.13): the 雾面 lights over the page, the mark in the middle
 * with the project and its server under it, and the composer (or the first-run setup card) docked above the tab bar.
 * Android's is `ui/home/NewSessionPage.kt`.
 *
 * The keyboard's travel drives the one fold (`KeyboardTravel`): the project and server lines fade out over its first
 * 40%, the top bar's switcher fades in over the last 60%, the mark shrinks to 48 and moves to the middle of the room
 * left above the composer, and the lights press into it. Only opacity, scale and position change; no text is measured
 * again.
 */

/// Where the next session starts, as the centre and the folded top bar both show it.
struct NewSessionPlace {
    /// The project's name, the brand before there is one; nil shows the mark alone (still loading).
    var title: String?
    /// The title opens the project sheet.
    var switchable: Bool
    /// The server's name, or that there is none.
    var server: String?
    var online: Bool
    /// Sessions running in the project now.
    var running = 0
    /// The server line opens the server sheet: more than one server.
    var serverSwitch = false
    /// A tablet shows the server line too: no sidebar names the server (before pairing).
    var serverOnTablet = false
}

/// Where the switcher in the top bar starts to come in, as the centre's name goes out: they never show at once.
private let foldHandover: CGFloat = 0.4

/// Fades a part of the page with the keyboard's travel: out over the first 40% (`entering` false), in over the last 60%.
/// Animatable on the keyboard's height, so each frame of the keyboard's spring sets an opacity and nothing else.
struct FoldFade: ViewModifier, Animatable {
    var keyboard: CGFloat
    let entering: Bool
    var animatableData: CGFloat {
        get { keyboard }
        set { keyboard = newValue }
    }

    func body(content: Content) -> some View {
        let fold = KeyboardTravel.fold(keyboard)
        let shown = entering ? min(max((fold - foldHandover) / (1 - foldHandover), 0), 1) : min(max(1 - fold / foldHandover, 0), 1)
        content.opacity(shown).allowsHitTesting(shown > 0.5).accessibilityHidden(shown < 0.5)
    }
}

/// 「● 服务器 · N 个运行中」: whether the server answers, its name, and what is running in the project.
struct NewSessionServerLine: View {
    let place: NewSessionPlace
    var running = true
    @Environment(\.palette) private var palette

    var body: some View {
        if let server = place.server {
            HStack(spacing: RiffetMetrics.terminalInset) {
                Circle().fill(place.online ? palette.success : palette.fg4)
                    .frame(width: RiffetSidePanes.serverDot, height: RiffetSidePanes.serverDot)
                Text(running && place.running > 0 ? "\(server) · \(String(localized: "\(place.running) 个运行中", bundle: .riffet))" : server)
                    .riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
            }
            .accessibilityElement(children: .combine)
        }
    }
}

/// The page under the system top bar: the lights, the centre, and `dock` above the tab bar. On a tablet the dock sits
/// centred under the name instead, as wide as the reading column.
struct NewSessionPage<Dock: View>: View {
    let place: NewSessionPlace
    let travel: KeyboardTravel
    var tablet = false
    /// A sheet covers the page (the side panel, the `+` sheet): the lights stand still under it.
    var covered = false
    let onTitle: () -> Void
    let onServer: () -> Void
    let dismissKeyboard: () -> Void
    @ViewBuilder let dock: () -> Dock
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var scheme
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var visible = false
    @State private var markCenter: CGPoint?
    @State private var captionHeight: CGFloat = 0
    @State private var pageHeight: CGFloat?

    var body: some View {
        let values = scheme == .dark ? palette.values.dark : palette.values.light
        ZStack {
            palette.bg.ignoresSafeArea()
            MistLights(accent: values.accent, page: values.bg, dark: scheme == .dark, markCenter: markCenter,
                       keyboard: travel.height, keyboardDuration: travel.duration, keyboardCurve: travel.curve,
                       running: visible && !covered && phase == .active && !reduceMotion)
                .ignoresSafeArea()
                .accessibilityHidden(true)
            // A tap on the page's empty room puts the keyboard away. Under the stage rather than on it: on the iPad the
            // composer is in the stage, and a tap in it (moving the cursor) must not drop the keyboard.
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture(perform: dismissKeyboard)
            GeometryReader { room in
                if tablet { tabletStage(room.size) } else { stage(room.size) }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !tablet {
                dock()
                    .padding(.horizontal, RiffetMetrics.pageInset)
                    .padding(.bottom, RiffetMetrics.floatingGap)
                    .environment(\.riffetDockRoom, pageHeight.map { max(0, $0 - dockClearance) })
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { pageHeight = $0 }
        .onAppear { visible = true; travel.onScreen = true }
        .onDisappear { visible = false; travel.onScreen = false }
    }

    /// What a card in the dock leaves above it: the mark and a margin on each side of it.
    private var dockClearance: CGFloat { RiffetNewSession.markSize + 4 * RiffetMetrics.groupGap }

    /// The phone: the mark, the name and the server line as one group centred between the bar and the composer;
    /// folded, the mark alone is centred and smaller.
    private func stage(_ size: CGSize) -> some View {
        let fold = travel.fold
        let mark = RiffetNewSession.markSize
        let scale = 1 - (1 - RiffetNewSession.markFoldedSize / mark) * fold
        let group = mark + RiffetNewSession.markGap + captionHeight
        let rest = max(0, (size.height - group) / 2) + mark / 2
        let centre = rest + (size.height / 2 - rest) * fold
        return ZStack {
            LiveBrandMark(front: palette.fg, back: palette.accent)
                .frame(width: mark, height: mark)
                .allowsHitTesting(false)
                .scaleEffect(scale)
                // Before `position`, which fills the room: this reads the mark's own frame.
                .onGeometryChange(for: CGPoint.self) { proxy in
                    let frame = proxy.frame(in: .global)
                    return CGPoint(x: frame.midX, y: frame.midY)
                } action: { markCenter = $0 }
                .position(x: size.width / 2, y: centre)
            caption(width: size.width - 2 * RiffetMetrics.pageInset, server: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { captionHeight = $0 }
                .position(x: size.width / 2, y: centre + mark * scale / 2 + RiffetNewSession.markGap + captionHeight / 2)
                .modifier(FoldFade(keyboard: travel.height, entering: false))
        }
        .frame(width: size.width, height: size.height)
    }

    /// The tablet: mark, name and composer as one group in the middle of the page; the server is in the sidebar.
    private func tabletStage(_ size: CGSize) -> some View {
        let fold = travel.fold
        let mark = RiffetNewSession.markSize
        return VStack(spacing: 0) {
            LiveBrandMark(front: palette.fg, back: palette.accent)
                .frame(width: mark, height: mark)
                .allowsHitTesting(false)
                .scaleEffect(1 - (1 - RiffetNewSession.markFoldedSize / mark) * fold)
                .onGeometryChange(for: CGPoint.self) { proxy in
                    let frame = proxy.frame(in: .global)
                    return CGPoint(x: frame.midX, y: frame.midY)
                } action: { markCenter = $0 }
            caption(width: min(RiffetMetrics.readingWidth, size.width - 2 * RiffetMetrics.pageInset), server: place.serverOnTablet)
                .padding(.top, RiffetNewSession.markGap)
                .modifier(FoldFade(keyboard: travel.height, entering: false))
            dock()
                .environment(\.riffetDockRoom, max(0, size.height - dockClearance))
                .frame(maxWidth: RiffetMetrics.readingWidth)
                .padding(.top, RiffetMetrics.groupGap * 2)
                .padding(.horizontal, RiffetMetrics.pageInset)
        }
        .frame(width: size.width, height: size.height)
    }

    @ViewBuilder private func caption(width: CGFloat, server: Bool) -> some View {
        if let title = place.title {
            VStack(spacing: RiffetNewSession.placeGap / 2) {
                Button(action: onTitle) {
                    NewSessionTitle(title: title, chevron: place.switchable, width: width, minSize: NewSessionType.titleMin)
                        .padding(.horizontal, RiffetMetrics.terminalInset)
                        .contentShape(Rectangle())
                }
                .buttonStyle(RiffetDimPressStyle())
                .disabled(!place.switchable)
                .accessibilityLabel(title)
                .accessibilityHint(place.switchable ? String(localized: "切换项目", bundle: .riffet) : "")
                .accessibilityIdentifier("newTaskProject")
                if server {
                    Button(action: onServer) {
                        NewSessionServerLine(place: place)
                            .padding(.horizontal, RiffetMetrics.terminalInset)
                            .padding(.vertical, RiffetNewSession.placeGap / 2)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(RiffetDimPressStyle())
                    .disabled(!place.serverSwitch)
                    .accessibilityIdentifier("newTaskServer")
                }
            }
            .frame(width: width)
        }
    }
}

/// The top bar's switcher, shown once the keyboard has folded the page: the project's name and ⌄, and 「● 服务器」.
struct NewSessionBarSwitcher: View {
    let place: NewSessionPlace
    let travel: KeyboardTravel
    let onTitle: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        if let title = place.title {
            Button(action: onTitle) {
                VStack(spacing: 0) {
                    HStack(spacing: 4) {
                        Text(title).riffetFont(.barTitle).foregroundStyle(palette.fg).lineLimit(1)
                        if place.switchable {
                            Image(systemName: "chevron.down").riffetFont(.caption, weight: .medium).imageScale(.small).foregroundStyle(palette.fg3)
                        }
                    }
                    NewSessionServerLine(place: place, running: false)
                }
                .frame(maxWidth: RiffetMetrics.switcherWidth * 2 / 3)
                .contentShape(Rectangle())
            }
            .buttonStyle(RiffetDimPressStyle())
            .disabled(!place.switchable)
            .accessibilityLabel(title)
            .modifier(FoldFade(keyboard: travel.height, entering: true))
        }
    }
}
