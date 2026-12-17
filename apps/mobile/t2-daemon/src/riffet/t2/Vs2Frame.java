package riffet.t2;

import java.io.IOException;
import java.io.OutputStream;

/**
 * VS2 binary frame codec: a fixed 24-byte big-endian header followed by one raw Annex-B H.264
 * NALU payload. Shared verbatim by the daemon media socket and the server/web parsers so the bytes
 * can be forwarded without re-framing.
 *
 * <pre>
 *  0..3   magic 'R','V','S','2' (0x52 0x56 0x53 0x32)
 *  4      version = 2
 *  5      flags (bit0 CONFIG, bit1 KEY, bit2 DELTA, bit3 DISCONTINUITY)
 *  6..7   streamId (u16 BE)
 *  8..11  seq (u32 BE, starts at 0 per streamId)
 *  12..19 ptsUs (u64 BE, MediaCodec presentationTimeUs)
 *  20..23 payloadLen (u32 BE)
 *  24..   Annex-B H.264 payload
 * </pre>
 */
final class Vs2Frame {
    static final int HEADER_SIZE = 24;
    static final int VERSION = 2;

    static final int FLAG_CONFIG = 0x01;
    static final int FLAG_KEY = 0x02;
    static final int FLAG_DELTA = 0x04;
    static final int FLAG_DISCONTINUITY = 0x08;

    private Vs2Frame() {}

    /** Builds the 24-byte header for one frame. */
    static byte[] buildHeader(int flags, int streamId, long seq, long ptsUs, int payloadLen) {
        byte[] h = new byte[HEADER_SIZE];
        h[0] = 'R';
        h[1] = 'V';
        h[2] = 'S';
        h[3] = '2';
        h[4] = (byte) VERSION;
        h[5] = (byte) (flags & 0xFF);
        h[6] = (byte) ((streamId >>> 8) & 0xFF);
        h[7] = (byte) (streamId & 0xFF);
        h[8] = (byte) ((seq >>> 24) & 0xFF);
        h[9] = (byte) ((seq >>> 16) & 0xFF);
        h[10] = (byte) ((seq >>> 8) & 0xFF);
        h[11] = (byte) (seq & 0xFF);
        for (int i = 0; i < 8; i++) {
            h[12 + i] = (byte) ((ptsUs >>> (56 - 8 * i)) & 0xFF);
        }
        h[20] = (byte) ((payloadLen >>> 24) & 0xFF);
        h[21] = (byte) ((payloadLen >>> 16) & 0xFF);
        h[22] = (byte) ((payloadLen >>> 8) & 0xFF);
        h[23] = (byte) (payloadLen & 0xFF);
        return h;
    }

    /** Writes the header then {@code payload[offset..offset+len)} as one VS2 frame. */
    static void writeFrame(OutputStream out, int flags, int streamId, long seq, long ptsUs,
                           byte[] payload, int offset, int len) throws IOException {
        if (out == null) throw new IOException("VS2 output stream is null");
        if (payload == null) throw new IOException("VS2 payload is null");
        if (offset < 0 || len < 0 || offset + len > payload.length) {
            throw new IndexOutOfBoundsException("VS2 payload range [" + offset + "," + len
                + ") out of bounds for length " + payload.length);
        }
        byte[] header = buildHeader(flags, streamId, seq, ptsUs, len);
        out.write(header);
        if (len > 0) out.write(payload, offset, len);
    }
}
