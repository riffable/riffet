import PhotosUI
import SwiftUI
import RiffetKit

/// The owner's name and avatar, shared by every device paired with this server.
struct OwnerProfileView: View {
    let workbench: Workbench
    var avatarPluginID: String? = nil
    @Environment(\.palette) private var palette
    @State private var picked: PhotosPickerItem?
    @State private var pickingPhoto = false
    @State private var busy = false
    @State private var error: String?
    @State private var styles: [OwnerAvatarStyle] = []
    @State private var randomizing = false
    @State private var editingName = false
    @State private var nameDraft = ""

    private var name: String { workbench.owner?.name ?? "" }

    var body: some View {
        RiffetForm {
            Section { header }.listRowBackground(Color.clear).listRowSeparator(.hidden)
            if let history = workbench.owner?.history, !history.isEmpty {
                Section {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: RiffetMetrics.floatingGap) {
                            ForEach(history, id: \.sha256) { avatar in
                                Button { Task { await run { try await workbench.restoreOwnerAvatar(avatar) } } } label: {
                                    OwnerAvatarView(workbench: workbench, owner: nil, size: RiffetMetrics.avatar, url: workbench.ownerAvatarURL(avatar))
                                }
                                .buttonStyle(.plain).disabled(busy)
                                .contextMenu {
                                    Button("删除", role: .destructive) { Task { await run { try await workbench.deleteOwnerAvatarHistory(avatar) } } }
                                }
                            }
                        }
                    }
                } header: { RiffetSectionTitle(String(localized: "历史头像", bundle: .riffet)) }
            }
            RiffetNotice.section(.error, error)
        }
        .navigationTitle(String(localized: "个人资料", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .task {
            let styles = await workbench.ownerAvatarStyles()
            guard !Task.isCancelled else { return }
            if let avatarPluginID {
                self.styles = styles.filter { $0.pluginId == avatarPluginID }
                if canRandomize { randomizing = true }
            } else {
                self.styles = styles
            }
        }
        .photosPicker(isPresented: $pickingPhoto, selection: $picked, matching: .images)
        .sheet(isPresented: $randomizing) {
            RandomAvatarSheet(workbench: workbench, styles: styles) { style, seed, ink, paper in
                await run { try await workbench.generateOwnerAvatar(style: style, seed: seed, ink: ink, paper: paper) }
            }
        }
        .alert(String(localized: "名称", bundle: .riffet), isPresented: $editingName) {
            TextField(String(localized: "名称", bundle: .riffet), text: $nameDraft)
            Button("取消", role: .cancel) {}
            Button("保存") {
                let value = String(String.UnicodeScalarView(nameDraft.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.prefix(32 /* OWNER_NAME_MAX */)))
                guard value != name else { return }
                Task { await run { try await workbench.updateOwnerName(value) } }
            }
        }
        .onChange(of: picked) { _, item in
            guard let item else { return }
            picked = nil
            Task {
                await run {
                    guard let data = try await item.loadTransferable(type: Data.self) else { throw OwnerAvatarError.unreadable }
                    let avatar = try await Task.detached(priority: .userInitiated) { try OwnerAvatarEncoder.encode(data) }.value
                    try await workbench.uploadOwnerAvatar(avatar.data, type: avatar.type)
                }
            }
        }
    }

    private var canRandomize: Bool { styles.contains { !name.isEmpty || !$0.needsName } }

    private var header: some View {
        VStack(spacing: 12) {
            Menu {
                Button("从相册选择", systemImage: "photo") { pickingPhoto = true }
                if canRandomize { Button("随机", systemImage: "dice") { randomizing = true } }
                if workbench.owner?.avatar != nil {
                    Button("移除", systemImage: "trash", role: .destructive) { Task { await run { try await workbench.removeOwnerAvatar() } } }
                }
            } label: {
                OwnerAvatarView(workbench: workbench, owner: workbench.owner, size: 96)
                    .overlay(alignment: .bottomTrailing) {
                        Image(systemName: "pencil").riffetFont(.caption, weight: .semibold).foregroundStyle(palette.fg2)
                            .frame(width: RiffetMetrics.iconSlot, height: RiffetMetrics.iconSlot)
                            .background(palette.bgSubtle, in: Circle())
                            .overlay(Circle().strokeBorder(palette.line, lineWidth: 0.5))
                    }
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain).disabled(busy)
            .accessibilityLabel("更换头像")
            Button { nameDraft = name; editingName = true } label: {
                Text(name.isEmpty ? String(localized: "名称", bundle: .riffet) : name)
                    .riffetFont(.barTitle).foregroundStyle(name.isEmpty ? palette.fg3 : palette.fg).lineLimit(1)
                    .frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
            }.buttonStyle(.plain)
            Text("所有连接这台服务器的设备共用").riffetFont(.caption).foregroundStyle(palette.fg3)
        }.frame(maxWidth: .infinity)
    }

    private func run(_ action: () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do { try await action(); error = nil } catch is CancellationError {} catch { self.error = error.riffetMessage }
    }
}
