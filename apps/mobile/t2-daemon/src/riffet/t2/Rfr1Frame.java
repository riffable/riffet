package riffet.t2;

import java.io.IOException;
import java.io.OutputStream;

/**
 * RFR1 (Riffet Frame Raw v1) binary frame codec.
 *
 * Fixed 28-byte big-endian header followed by raw pixel or compressed payload:
 * <pre>
 * Offset  Size  Field
 * 0..3    4     magic = 'R','F','R','1' (0x52 0x46 0x52 0x31)
 * 4       1     version = 1
 * 5       1     pixelFormat: 1=RGBA_8888, 2=RGB_888, 3=GRAY_8, 4=JPEG, 5=LZ4_RGB888
 * 6..7    2     width  (u16 BE)
 * 8..9    2     height (u16 BE)
 * 10      1     rotation (0=0, 1=90, 2=180, 3=270)
 * 11      1     flags (bit0=KEY/FULL, bit1=SECURE_BLACK, bit2=DROPPED_PREV)
 * 12..15  4     seq (u32 BE, monotonically increasing)
 * 16..23  8     captureUptimeUs (u64 BE, SystemClock.elapsedRealtimeNanos()/1000)
 * 24..27  4     payloadLen (u32 BE)
 * 28..    N     payload bytes
 * </pre>
 *
 * Pure Java 8 with zero Android dependencies so it can be verified offline on host JVM.
 */
public final class Rfr1Frame {
    public static final int HEADER_SIZE = 28;
    public static final int VERSION = 1;
    public static final int MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

    public static final int FMT_RGBA_8888 = 1;
    public static final int FMT_RGB_888 = 2;
    public static final int FMT_GRAY_8 = 3;
    public static final int FMT_JPEG = 4;
    public static final int FMT_LZ4_RGB888 = 5;

    public static final int FLAG_KEY = 0x01;
    public static final int FLAG_SECURE_BLACK = 0x02;
    public static final int FLAG_DROPPED_PREV = 0x04;

    public static final class Header {
        public final int version;
        public final int pixelFormat;
        public final int width;
        public final int height;
        public final int rotation;
        public final int flags;
        public final long seq;
        public final long captureUptimeUs;
        public final int payloadLen;

        public Header(
            int version,
            int pixelFormat,
            int width,
            int height,
            int rotation,
            int flags,
            long seq,
            long captureUptimeUs,
            int payloadLen
        ) {
            this.version = version;
            this.pixelFormat = pixelFormat;
            this.width = width;
            this.height = height;
            this.rotation = rotation;
            this.flags = flags;
            this.seq = seq;
            this.captureUptimeUs = captureUptimeUs;
            this.payloadLen = payloadLen;
        }
    }

    private Rfr1Frame() {}

    public static int parsePixelFormat(String fmt) {
        if (fmt == null) return FMT_RGB_888;
        String s = fmt.trim().toLowerCase();
        switch (s) {
            case "rgba":
            case "rgba8888":
            case "rgba_8888":
            case "1":
                return FMT_RGBA_8888;
            case "rgb":
            case "rgb24":
            case "rgb888":
            case "rgb_888":
            case "2":
                return FMT_RGB_888;
            case "gray":
            case "gray8":
            case "gray_8":
            case "luma":
            case "3":
                return FMT_GRAY_8;
            case "jpeg":
            case "jpg":
            case "4":
                return FMT_JPEG;
            default:
                return FMT_RGB_888;
        }
    }

    public static String formatName(int pixelFormat) {
        switch (pixelFormat) {
            case FMT_RGBA_8888: return "rgba8888";
            case FMT_RGB_888: return "rgb24";
            case FMT_GRAY_8: return "gray8";
            case FMT_JPEG: return "jpeg";
            case FMT_LZ4_RGB888: return "lz4_rgb888";
            default: return "unknown";
        }
    }

    public static int bytesPerPixel(int pixelFormat) {
        switch (pixelFormat) {
            case FMT_RGBA_8888: return 4;
            case FMT_RGB_888: return 3;
            case FMT_GRAY_8: return 1;
            default: return 0;
        }
    }

    /** Writes the 28-byte RFR1 header into {@code dst} (must have length >= 28). */
    public static void encodeHeader(
        byte[] dst,
        int pixelFormat,
        int width,
        int height,
        int rotation,
        int flags,
        long seq,
        long captureUptimeUs,
        int payloadLen
    ) {
        if (dst == null || dst.length < HEADER_SIZE) {
            throw new IllegalArgumentException("RFR1 header buffer must be at least " + HEADER_SIZE + " bytes");
        }
        dst[0] = 'R';
        dst[1] = 'F';
        dst[2] = 'R';
        dst[3] = '1';
        dst[4] = (byte) VERSION;
        dst[5] = (byte) (pixelFormat & 0xFF);
        dst[6] = (byte) ((width >>> 8) & 0xFF);
        dst[7] = (byte) (width & 0xFF);
        dst[8] = (byte) ((height >>> 8) & 0xFF);
        dst[9] = (byte) (height & 0xFF);
        dst[10] = (byte) (rotation & 0xFF);
        dst[11] = (byte) (flags & 0xFF);
        dst[12] = (byte) ((seq >>> 24) & 0xFF);
        dst[13] = (byte) ((seq >>> 16) & 0xFF);
        dst[14] = (byte) ((seq >>> 8) & 0xFF);
        dst[15] = (byte) (seq & 0xFF);
        dst[16] = (byte) ((captureUptimeUs >>> 56) & 0xFF);
        dst[17] = (byte) ((captureUptimeUs >>> 48) & 0xFF);
        dst[18] = (byte) ((captureUptimeUs >>> 40) & 0xFF);
        dst[19] = (byte) ((captureUptimeUs >>> 32) & 0xFF);
        dst[20] = (byte) ((captureUptimeUs >>> 24) & 0xFF);
        dst[21] = (byte) ((captureUptimeUs >>> 16) & 0xFF);
        dst[22] = (byte) ((captureUptimeUs >>> 8) & 0xFF);
        dst[23] = (byte) (captureUptimeUs & 0xFF);
        dst[24] = (byte) ((payloadLen >>> 24) & 0xFF);
        dst[25] = (byte) ((payloadLen >>> 16) & 0xFF);
        dst[26] = (byte) ((payloadLen >>> 8) & 0xFF);
        dst[27] = (byte) (payloadLen & 0xFF);
    }

    public static byte[] buildHeader(
        int pixelFormat,
        int width,
        int height,
        int rotation,
        int flags,
        long seq,
        long captureUptimeUs,
        int payloadLen
    ) {
        byte[] h = new byte[HEADER_SIZE];
        encodeHeader(h, pixelFormat, width, height, rotation, flags, seq, captureUptimeUs, payloadLen);
        return h;
    }

    /** Decodes and validates a 28-byte big-endian RFR1 header starting at {@code offset}. */
    public static Header decodeHeader(byte[] src, int offset) {
        if (src == null || offset < 0 || offset + HEADER_SIZE > src.length) {
            throw new IllegalArgumentException("RFR1 header requires " + HEADER_SIZE + " bytes");
        }
        if (src[offset] != 'R' || src[offset + 1] != 'F'
            || src[offset + 2] != 'R' || src[offset + 3] != '1') {
            throw new IllegalArgumentException("Invalid RFR1 magic header");
        }
        int version = src[offset + 4] & 0xFF;
        if (version != VERSION) {
            throw new IllegalArgumentException("Unsupported RFR1 version: " + version);
        }
        int pixelFormat = src[offset + 5] & 0xFF;
        int width = ((src[offset + 6] & 0xFF) << 8) | (src[offset + 7] & 0xFF);
        int height = ((src[offset + 8] & 0xFF) << 8) | (src[offset + 9] & 0xFF);
        int rotation = src[offset + 10] & 0xFF;
        int flags = src[offset + 11] & 0xFF;
        long seq = ((long) (src[offset + 12] & 0xFF) << 24)
            | ((long) (src[offset + 13] & 0xFF) << 16)
            | ((long) (src[offset + 14] & 0xFF) << 8)
            | ((long) (src[offset + 15] & 0xFF));
        long captureUptimeUs = 0L;
        for (int i = 0; i < 8; i++) {
            captureUptimeUs = (captureUptimeUs << 8) | (src[offset + 16 + i] & 0xFFL);
        }
        long payloadLenLong = ((long) (src[offset + 24] & 0xFF) << 24)
            | ((long) (src[offset + 25] & 0xFF) << 16)
            | ((long) (src[offset + 26] & 0xFF) << 8)
            | ((long) (src[offset + 27] & 0xFF));
        if (payloadLenLong > MAX_PAYLOAD_BYTES) {
            throw new IllegalArgumentException(
                "RFR1 payload length " + payloadLenLong + " exceeds " + MAX_PAYLOAD_BYTES
            );
        }
        return new Header(
            version, pixelFormat, width, height, rotation, flags, seq, captureUptimeUs, (int) payloadLenLong
        );
    }

    /** Writes header + payload without allocating a temporary header array. */
    public static void writeFrame(
        OutputStream out,
        byte[] headerScratch,
        int pixelFormat,
        int width,
        int height,
        int rotation,
        int flags,
        long seq,
        long captureUptimeUs,
        byte[] payload,
        int offset,
        int len
    ) throws IOException {
        if (out == null) throw new IOException("RFR1 output stream is null");
        if (payload == null) throw new IOException("RFR1 payload is null");
        if (offset < 0 || len < 0 || offset + len > payload.length) {
            throw new IndexOutOfBoundsException("RFR1 payload range out of bounds");
        }
        encodeHeader(headerScratch, pixelFormat, width, height, rotation, flags, seq, captureUptimeUs, len);
        out.write(headerScratch, 0, HEADER_SIZE);
        if (len > 0) out.write(payload, offset, len);
    }
}
