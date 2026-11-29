import AppKit
import SwiftUI
import RiffetKit

/// The drawn sidebar's floating footer capsule: personal menu and settings over a blurred glass pill.
struct CustomSidebarFooter: View {
    let workbench: Workbench
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var scheme
    @Environment(\.openSettings) private var openSettings
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.customSidebarShown) private var sidebarShown
    @Environment(\.customSidebarPeeking) private var sidebarPeeking
    @Environment(\.sidebarHoverGate) private var hoverGate
    @State private var menuAnchor = MenuAnchor()
    @State private var profileHovered = false

    private var ownerName: String? {
        workbench.owner?.name.flatMap { $0.isEmpty ? nil : $0 }
    }

    var body: some View {
        HStack(spacing: Space.xs) {
            Button {
                SidebarFooterSupport.popUp(menuAnchor, scheme: scheme, workbench: workbench, openSettings: openSettings)
                // DrawnMenu's nested event loop swallows `.mouseExited`; clear hover gate on return.
                hoverGate?.setBlocked(false)
            } label: {
                HStack(spacing: Space.sm) {
                    OwnerAvatar(workbench: workbench, size: Space.xl)
                        .overlay(alignment: .bottomTrailing) {
                            if SidebarFooterSupport.unhealthy(workbench) || workbench.backendNotice != nil {
                                Circle()
                                    .fill(palette.warning)
                                    .frame(width: Space.sm, height: Space.sm)
                                    .overlay(Circle().strokeBorder(palette.bgPopover, lineWidth: 1))
                                    .allowsHitTesting(false)
                            }
                        }
                    if let ownerName {
                        Text(ownerName)
                            .font(RiffetFont.label)
                            .foregroundStyle(appearsActive ? palette.fg : palette.fg2)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .padding(.leading, Space.xxs)
                .padding(.trailing, ownerName == nil ? Space.xxs : Space.sm)
                .frame(height: Space.xl + Space.xs)
                .background(Capsule().fill(profileHovered ? palette.bgHover : .clear))
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .onHover { profileHovered = $0 }
            .animation(reduceMotion ? nil : Motion.fast, value: profileHovered)
            .background(MenuAnchorView(anchor: menuAnchor))
            .help(SidebarFooterSupport.menuHelp(workbench))
            .accessibilityLabel(SidebarFooterSupport.menuHelp(workbench))

            Spacer(minLength: Space.xs)

            Button {
                hoverGate?.setBlocked(false)
                openSettings()
                NSApp.activate()
            } label: {
                Image(icon: "gearshape")
            }
            .buttonStyle(IconButtonStyle(size: Space.xl + Space.xs, round: true))
            .help(SidebarFooterSupport.settingsHelp(workbench))
            .accessibilityLabel("设置")
        }
        .padding(.horizontal, Space.xs)
        .padding(.vertical, Space.xs)
        .frame(maxWidth: .infinity)
        .riffetGlass(in: Capsule())
        .contentShape(Capsule())
        .onTapGesture {}
        .opacity(appearsActive ? 1 : 0.78)
        .animation(reduceMotion ? nil : Motion.fast, value: appearsActive)
        .padding(.horizontal, Space.sm)
        .padding(.bottom, Space.sm)
        .contentShape(Rectangle())
        .onHover { hoverGate?.setBlocked($0) }
        .onChange(of: appearsActive) { _, active in if !active { hoverGate?.setBlocked(false) } }
        .onChange(of: sidebarShown || sidebarPeeking) { _, visible in if !visible { hoverGate?.setBlocked(false) } }
        .onDisappear { hoverGate?.setBlocked(false) }
    }
}
