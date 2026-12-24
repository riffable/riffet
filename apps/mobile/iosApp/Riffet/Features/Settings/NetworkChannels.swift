import SwiftUI

/// A vendor-neutral client-side network channel (userspace tunnel / zero-trust proxy).
///
/// This is the iOS counterpart of the Android `:features:netcap-api` `NetworkChannel`
/// SPI. The public Riffet app only knows this protocol and renders a settings group;
/// concrete providers (e.g. the private Feilian/CorpLink adapter) are compiled in only
/// for personal builds via the `RIFFET_FEILIAN` extension gate and register at launch.
/// The default open-source / CI build registers none, so the group stays hidden.
public protocol NetworkChannel: Identifiable {
    var id: String { get }
    var title: String { get }
    /// SF Symbol name for the settings row.
    var icon: String { get }
    /// The channel's management/connection screen, presented in a NavigationLink.
    @ViewBuilder func makeContentView() -> AnyView
}

/// Process-wide registry for optional network channels. Registration is main-actor
/// confined and happens once at app launch from the gated extension bootstrap.
@MainActor
public enum NetworkChannelRegistry {
    private static var channels: [any NetworkChannel] = []

    public static var all: [any NetworkChannel] { channels }

    public static func register(_ channel: any NetworkChannel) {
        guard !channels.contains(where: { $0.id == channel.id }) else { return }
        channels.append(channel)
    }
}

/// Settings group listing registered network channels. Renders nothing when no provider
/// is compiled in, so default builds have no empty group.
public struct NetworkChannelsSection: View {
    @Environment(\.palette) private var palette

    public init() {}

    public var body: some View {
        let channels = NetworkChannelRegistry.all
        if !channels.isEmpty {
            Section {
                ForEach(channels, id: \.id) { channel in
                    NavigationLink {
                        channel.makeContentView()
                            .background(TabBarVisibility(hidden: true))
                    } label: {
                        HStack(spacing: RiffetMetrics.groupGap) {
                            SettingsIcon(symbol: channel.icon)
                            Text(channel.title).riffetFont(.body).foregroundStyle(palette.fg)
                            Spacer(minLength: 0)
                        }
                        .frame(minHeight: RiffetMetrics.rowMinHeight)
                        .accessibilityElement(children: .combine)
                    }
                }
            } header: {
                RiffetSectionTitle(String(localized: "网络通道", bundle: .riffet))
            }
        }
    }
}
