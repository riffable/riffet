import AppKit
import SwiftUI
import RiffetKit

/// The drawn sidebar's last row, under the list rather than over it: the personal menu and settings.
struct CustomSidebarFooter: View {
    let workbench: Workbench
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var scheme
    @Environment(\.openSettings) private var openSettings
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var menuAnchor = MenuAnchor()
    @State private var profileHovered = false

    private var ownerName: String? {
        workbench.owner?.name.flatMap { $0.isEmpty ? nil : $0 }
    }

    var body: some View {
        HStack(spacing: Space.xs) {
            Button {
                SidebarFooterSupport.popUp(menuAnchor, scheme: scheme, workbench: workbench, openSettings: openSettings)
            } label: {
                HStack(spacing: Space.sm) {
                    OwnerAvatar(workbench: workbench, size: Space.xl)
                        .overlay(alignment: .bottomTrailing) {
                            if SidebarFooterSupport.unhealthy(workbench) || workbench.backendNotice != nil {
                                Circle()
                                    .fill(palette.warning)
                                    .frame(width: Space.sm, height: Space.sm)
                                    .overlay(Circle().strokeBorder(palette.bgSidebar, lineWidth: 1))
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
                .padding(.leading, Space.xs)
                .padding(.trailing, ownerName == nil ? Space.xs : Space.sm)
                .frame(height: Space.xl + Space.xs)
                .background(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).fill(profileHovered ? palette.bgHover : .clear))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { profileHovered = $0 }
            .animation(reduceMotion ? nil : Motion.fast, value: profileHovered)
            .background(MenuAnchorView(anchor: menuAnchor))
            .tip(SidebarFooterSupport.menuHelp(workbench))
            .accessibilityLabel(SidebarFooterSupport.menuHelp(workbench))

            Spacer(minLength: Space.xs)

            Button {
                openSettings()
                NSApp.activate()
            } label: {
                Image(icon: "gearshape")
            }
            .buttonStyle(IconButtonStyle(size: Space.xl + Space.xs))
            .tip(SidebarFooterSupport.settingsHelp(workbench))
            .accessibilityLabel("设置")
        }
        .padding(.horizontal, Space.sm)
        .padding(.vertical, Space.sm)
        .frame(maxWidth: .infinity)
    }
}
