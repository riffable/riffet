import CoreGraphics
import Foundation

// Wire protocol types and binary frame decoder for `riffet.mobile-virtual-screen/live`
// (`plugins/riffet/mobile-virtual-screen/protocol.ts`). Pure value types; no UI dependencies.

enum PhoneScreenTarget: String, Hashable, CaseIterable, Decodable {
    case main
    case virtual
}

enum PhoneMainTransport: String, Hashable, Decodable {
    case daemon
    case accessibility
    case none
}

enum PhoneAdbState: String, Hashable, Decodable {
    case ready
    case noAdb = "no-adb"
    case absent
    case unauthorized
}

struct PhoneScreenStatus: Decodable, Equatable {
    let deviceId: String
    let adbState: PhoneAdbState
    let dexReady: Bool
    let running: Bool
    let displayId: Int?
    let width: Int?
    let height: Int?
    let dpi: Int?
    let trusted: Bool?
    let ownFocus: Bool?
    let target: PhoneScreenTarget?
    let mainTransport: PhoneMainTransport?
}

struct PhoneAppInfo: Decodable, Equatable, Identifiable {
    let packageName: String
    let label: String
    var id: String { packageName }
}

struct PhoneLatencySample: Equatable {
    let totalMs: Int
    let captureMs: Int?
    let linkMs: Int
    let fps: Double?
}

/// Normalized 0...999 coordinate on the Android daemon grid.
struct PhoneNormPoint: Equatable {
    let x: Int
    let y: Int

    init(x: Int, y: Int) {
        self.x = min(999, max(0, x))
        self.y = min(999, max(0, y))
    }

    init(unitX: CGFloat, unitY: CGFloat) {
        self.init(
            x: Int((unitX * 999).rounded()),
            y: Int((unitY * 999).rounded())
        )
    }

    func distance(to other: PhoneNormPoint) -> Double {
        hypot(Double(x - other.x), Double(y - other.y))
    }
}

enum PhoneScreenKeyCode {
    static let home = 3
    static let back = 4
    static let dpadUp = 19
    static let dpadDown = 20
    static let dpadLeft = 21
    static let dpadRight = 22
    static let volumeUp = 24
    static let volumeDown = 25
    static let power = 26
    static let enter = 66
    static let backspace = 67
    static let recents = 187
}

enum PhoneQuickAction: String {
    case notifications
    case quickSettings = "quick_settings"
}

/// Decoded binary JPEG frame (20-byte big-endian RF header + raw JPEG payload).
struct PhoneBinaryFrame {
    static let magic: UInt16 = 0x5246 // 'R' 'F'
    static let version: UInt8 = 1
    static let headerBytes = 20
    static let flagSecure: UInt8 = 0x01

    let displayId: UInt32
    let width: Int
    let height: Int
    let timestampMs: Double
    let secure: Bool
    let jpegData: Data

    static func decode(_ data: Data) -> PhoneBinaryFrame? {
        guard data.count >= headerBytes else { return nil }
        return data.withUnsafeBytes { raw -> PhoneBinaryFrame? in
            let magicVal = (UInt16(raw[0]) << 8) | UInt16(raw[1])
            guard magicVal == magic, raw[2] == version else { return nil }
            let flags = raw[3]
            let displayId = (UInt32(raw[4]) << 24)
                | (UInt32(raw[5]) << 16)
                | (UInt32(raw[6]) << 8)
                | UInt32(raw[7])
            let width = Int((UInt16(raw[8]) << 8) | UInt16(raw[9]))
            let height = Int((UInt16(raw[10]) << 8) | UInt16(raw[11]))
            let tsBits = (UInt64(raw[12]) << 56)
                | (UInt64(raw[13]) << 48)
                | (UInt64(raw[14]) << 40)
                | (UInt64(raw[15]) << 32)
                | (UInt64(raw[16]) << 24)
                | (UInt64(raw[17]) << 16)
                | (UInt64(raw[18]) << 8)
                | UInt64(raw[19])
            let timestampMs = Double(bitPattern: tsBits)
            let jpeg = data.subdata(in: headerBytes..<data.count)
            return PhoneBinaryFrame(
                displayId: displayId,
                width: width,
                height: height,
                timestampMs: timestampMs,
                secure: (flags & flagSecure) != 0,
                jpegData: jpeg
            )
        }
    }
}

enum PhoneScreenProtocol {
    static let pluginId = "riffet.mobile-virtual-screen"
    static let channelName = "live"
    static let viewId = "riffet.mobile-virtual-screen/panel"
    static let maxTextLength = 2000
    static let maxDragPoints = 48
    static let maxDragDurationMs = 10_000
    static let viewportQuantum = 64
    static let viewportMinEdge = 448
    static let viewportMaxEdge = 960
    static let settingsPackage = "com.android.settings"

    private static let packageRegex = try? NSRegularExpression(
        pattern: "^[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*){1,7}$"
    )

    static func isValidPackageName(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 255, let packageRegex else { return false }
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        return packageRegex.firstMatch(in: value, range: range) != nil
    }

    /// Quantizes the stage long edge (with scale clamped 1.0...1.5) to a 64-multiple in [448, 960].
    static func quantizeViewportEdge(size: CGSize, scale: CGFloat) -> Int? {
        guard size.width > 0, size.height > 0 else { return nil }
        let clampedScale = min(1.5, max(1.0, scale))
        let longEdge = max(size.width, size.height) * clampedScale
        let quantized = Int((longEdge / CGFloat(viewportQuantum)).rounded()) * viewportQuantum
        return min(viewportMaxEdge, max(viewportMinEdge, quantized))
    }

    /// Evenly downsamples a drag path while preserving the start and end points.
    static func downsampleDrag(_ raw: [PhoneNormPoint], limit: Int = maxDragPoints) -> [PhoneNormPoint] {
        guard raw.count > limit, limit >= 2 else { return raw }
        let lastIndex = raw.count - 1
        return (0..<limit).map { index in
            let sourceIndex = Int((Double(index * lastIndex) / Double(limit - 1)).rounded())
            return raw[min(lastIndex, max(0, sourceIndex))]
        }
    }
}
