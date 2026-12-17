// Pure TypeScript Annex-B H.264 helpers for the WebCodecs path. The device pushes Annex-B NAL units
// (start-code delimited) inside VS2 payloads; `VideoDecoder` wants either an avcC description for the
// config frame or 4-byte length-prefixed AVCC chunks for each encoded frame. No Node/DOM APIs here so
// the helpers are unit-testable in isolation and reusable by any web stage.

/** NAL unit types in the H.264 base spec (first byte & 0x1f). */
const NAL_TYPE_SPS = 7;
const NAL_TYPE_PPS = 8;

/**
 * Split an Annex-B byte stream into NAL units, stripping every start code. Both 3-byte (`00 00 01`) and
 * 4-byte (`00 00 00 01`) start codes are recognized; the returned slices are views into `bytes`.
 * Consecutive start codes yield empty NAL slices; callers that feed a decoder should skip those.
 */
export function splitAnnexBNalus(bytes: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  let nalStart = -1;
  let i = 0;
  while (i < bytes.length) {
    let codeLength = 0;
    if (
      i + 3 < bytes.length
      && bytes[i] === 0x00 && bytes[i + 1] === 0x00 && bytes[i + 2] === 0x00 && bytes[i + 3] === 0x01
    ) {
      codeLength = 4;
    } else if (
      i + 2 < bytes.length
      && bytes[i] === 0x00 && bytes[i + 1] === 0x00 && bytes[i + 2] === 0x01
    ) {
      codeLength = 3;
    }
    if (codeLength > 0) {
      // The previous NAL ends exactly where this start code begins (all start-code zeroes excluded).
      if (nalStart !== -1) nalus.push(bytes.subarray(nalStart, i));
      nalStart = i + codeLength;
      i += codeLength;
    } else {
      i += 1;
    }
  }
  // No start code at all: the whole buffer is one (unframed) NAL unit.
  if (nalStart === -1) return bytes.byteLength > 0 ? [bytes] : [];
  nalus.push(bytes.subarray(nalStart));
  return nalus;
}

/**
 * Convert Annex-B NAL units into one AVCC buffer: each non-empty NAL is prefixed with its 4-byte
 * big-endian length. The result is the `data` for an `EncodedVideoChunk`.
 */
export function annexBToAvcc(annexB: Uint8Array): Uint8Array {
  const nalus = splitAnnexBNalus(annexB).filter(nalu => nalu.byteLength > 0);
  const total = nalus.reduce((sum, nalu) => sum + 4 + nalu.byteLength, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const nalu of nalus) {
    view.setUint32(offset, nalu.byteLength, false);
    out.set(nalu, offset + 4);
    offset += 4 + nalu.byteLength;
  }
  return out;
}

export interface AvcConfig {
  /** RFC 6381 codec string, e.g. `avc1.42e01e` for Baseline 3.0. */
  codec: string;
  /** ISO/IEC 14496-15 `AVCDecoderConfigurationRecord` (avcC). */
  description: Uint8Array;
}

/** Two-digit lowercase hex for one byte. */
const hex2 = (value: number): string => value.toString(16).padStart(2, '0');

/** Build avcC + RFC 6381 codec string directly from already-extracted SPS and PPS NAL units. */
export function buildAvcConfigFromSpsPps(sps: Uint8Array, pps: Uint8Array): AvcConfig | null {
  if (sps.byteLength < 4 || pps.byteLength === 0) return null;
  const profile = sps[1]!;
  const compatibility = sps[2]!;
  const level = sps[3]!;

  // [version, profile, compat, level, lengthSize=4 (0xff), 1 SPS (0xe1), spsLen u16, SPS,
  //  1 PPS, ppsLen u16, PPS]
  const description = new Uint8Array(11 + sps.byteLength + pps.byteLength);
  const view = new DataView(description.buffer);
  description[0] = 1;
  description[1] = profile;
  description[2] = compatibility;
  description[3] = level;
  description[4] = 0xff; // 6 reserved bits + lengthSizeMinusOne = 3 (4-byte lengths)
  description[5] = 0xe1; // 3 reserved bits + numOfSequenceParameterSets = 1
  view.setUint16(6, sps.byteLength, false);
  description.set(sps, 8);
  let offset = 8 + sps.byteLength;
  description[offset] = 1; // numOfPictureParameterSets
  offset += 1;
  view.setUint16(offset, pps.byteLength, false);
  offset += 2;
  description.set(pps, offset);

  return { codec: `avc1.${hex2(profile)}${hex2(compatibility)}${hex2(level)}`, description };
}

/**
 * Build the WebCodecs `description` (avcC) and RFC 6381 codec string from an Annex-B CONFIG payload
 * containing SPS (type 7) and PPS (type 8). Returns `null` when either parameter set is missing.
 */
export function extractAvcConfig(annexB: Uint8Array): AvcConfig | null {
  let sps: Uint8Array | undefined;
  let pps: Uint8Array | undefined;
  for (const nalu of splitAnnexBNalus(annexB)) {
    if (nalu.byteLength === 0) continue;
    const type = nalu[0]! & 0x1f;
    if (type === NAL_TYPE_SPS && !sps) sps = nalu;
    else if (type === NAL_TYPE_PPS && !pps) pps = nalu;
  }
  if (!sps || !pps) return null;
  return buildAvcConfigFromSpsPps(sps, pps);
}
