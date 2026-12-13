/**
 * Pure TypeScript ISO BMFF (fragmented MP4) two-track merger.
 * Combines a video-only fMP4 stream and an audio-only fMP4 stream into a single
 * two-track fragmented MP4 without re-encoding and without copying `mdat` payloads.
 */

export interface Fmp4TrackStream {
  initSegment: Uint8Array;
  fragments: Uint8Array[];
}

interface BoxInfo {
  type: string;
  start: number;
  end: number;
  headerSize: number;
  dataStart: number;
}

interface ParsedInit {
  ftyp: Uint8Array | null;
  mvhd: Uint8Array;
  trak: Uint8Array;
  trex: Uint8Array | null;
  trackId: number;
  timescale: number;
}

interface FragmentPair {
  moof: Uint8Array;
  mdat: Uint8Array;
  mfhdSeqOffset: number | null;
  tfhdFlagsOffset: number | null;
  tfhdTrackIdOffset: number | null;
  tfdtOffset: number | null;
  tfdtVersion: number;
  baseDecodeTime: bigint;
  fragmentDuration: bigint;
}

function readUint32(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function writeUint32(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function readUint64(buf: Uint8Array, offset: number): bigint {
  const high = BigInt(readUint32(buf, offset));
  const low = BigInt(readUint32(buf, offset + 4));
  return (high << 32n) | low;
}

function writeUint64(buf: Uint8Array, offset: number, value: bigint): void {
  const clamped = value < 0n ? 0n : value;
  const high = Number((clamped >> 32n) & 0xffffffffn);
  const low = Number(clamped & 0xffffffffn);
  writeUint32(buf, offset, high);
  writeUint32(buf, offset + 4, low);
}

function readType(buf: Uint8Array, offset: number): string {
  return String.fromCharCode(
    buf[offset],
    buf[offset + 1],
    buf[offset + 2],
    buf[offset + 3]
  );
}

function parseBoxes(buf: Uint8Array, start = 0, end = buf.byteLength): BoxInfo[] {
  const boxes: BoxInfo[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = readUint32(buf, pos);
    const type = readType(buf, pos + 4);
    let headerSize = 8;

    if (size === 1) {
      if (pos + 16 > end) break;
      const largeSize = Number(readUint64(buf, pos + 8));
      size = largeSize;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }

    if (size < headerSize || pos + size > end) {
      break;
    }

    boxes.push({
      type,
      start: pos,
      end: pos + size,
      headerSize,
      dataStart: pos + headerSize,
    });
    pos += size;
  }
  return boxes;
}

function findBox(buf: Uint8Array, type: string, start = 0, end = buf.byteLength): BoxInfo | null {
  for (const box of parseBoxes(buf, start, end)) {
    if (box.type === type) return box;
  }
  return null;
}

function wrapBox(type: string, children: Uint8Array[]): Uint8Array {
  let payloadLen = 0;
  for (const child of children) {
    payloadLen += child.byteLength;
  }
  const totalLen = 8 + payloadLen;
  const out = new Uint8Array(totalLen);
  writeUint32(out, 0, totalLen);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  let offset = 8;
  for (const child of children) {
    out.set(child, offset);
    offset += child.byteLength;
  }
  return out;
}

function createDefaultFtyp(): Uint8Array {
  const payload = new Uint8Array([
    0x69, 0x73, 0x6f, 0x6d, // isom
    0x00, 0x00, 0x02, 0x00, // minor_version
    0x69, 0x73, 0x6f, 0x6d, // isom
    0x69, 0x73, 0x6f, 0x35, // iso5
    0x6d, 0x70, 0x34, 0x31, // mp41
  ]);
  return wrapBox('ftyp', [payload]);
}

function createDefaultTrex(trackId: number): Uint8Array {
  const payload = new Uint8Array(24);
  // version(1) + flags(3) = 0
  writeUint32(payload, 4, trackId);
  writeUint32(payload, 8, 1); // default_sample_description_index = 1
  return wrapBox('trex', [payload]);
}

function parseInitSegment(initBytes: Uint8Array): ParsedInit | null {
  const ftypBox = findBox(initBytes, 'ftyp');
  const moovBox = findBox(initBytes, 'moov');
  if (!moovBox) return null;

  const moovChildren = parseBoxes(initBytes, moovBox.dataStart, moovBox.end);
  const mvhdBox = moovChildren.find((b) => b.type === 'mvhd');
  const trakBox = moovChildren.find((b) => b.type === 'trak');
  const mvexBox = moovChildren.find((b) => b.type === 'mvex');
  if (!mvhdBox || !trakBox) return null;

  // Read tkhd.track_ID
  const tkhdBox = findBox(initBytes, 'tkhd', trakBox.dataStart, trakBox.end);
  if (!tkhdBox || tkhdBox.end - tkhdBox.dataStart < 24) return null;
  const tkhdVersion = initBytes[tkhdBox.dataStart];
  const trackIdOffset = tkhdVersion === 1 ? tkhdBox.dataStart + 20 : tkhdBox.dataStart + 12;
  if (trackIdOffset + 4 > tkhdBox.end) return null;
  const trackId = readUint32(initBytes, trackIdOffset);

  // Read mdhd.timescale
  let timescale = 90000;
  const mdiaBox = findBox(initBytes, 'mdia', trakBox.dataStart, trakBox.end);
  if (mdiaBox) {
    const mdhdBox = findBox(initBytes, 'mdhd', mdiaBox.dataStart, mdiaBox.end);
    if (mdhdBox) {
      const mdhdVersion = initBytes[mdhdBox.dataStart];
      const tsOffset = mdhdVersion === 1 ? mdhdBox.dataStart + 20 : mdhdBox.dataStart + 12;
      if (tsOffset + 4 <= mdhdBox.end) {
        const parsedTs = readUint32(initBytes, tsOffset);
        if (parsedTs > 0) timescale = parsedTs;
      }
    }
  }

  // Find matching trex in mvex
  let trex: Uint8Array | null = null;
  if (mvexBox) {
    const mvexChildren = parseBoxes(initBytes, mvexBox.dataStart, mvexBox.end);
    for (const child of mvexChildren) {
      if (child.type === 'trex' && child.end - child.dataStart >= 8) {
        const trexTrackId = readUint32(initBytes, child.dataStart + 4);
        if (trexTrackId === trackId || !trex) {
          trex = initBytes.slice(child.start, child.end);
          if (trexTrackId === trackId) break;
        }
      }
    }
  }

  return {
    ftyp: ftypBox ? initBytes.slice(ftypBox.start, ftypBox.end) : null,
    mvhd: initBytes.slice(mvhdBox.start, mvhdBox.end),
    trak: initBytes.slice(trakBox.start, trakBox.end),
    trex,
    trackId,
    timescale,
  };
}

function patchTrackIdInTrak(trak: Uint8Array, newTrackId: number): Uint8Array {
  const copy = new Uint8Array(trak);
  const trakHeader = parseBoxes(copy, 0, copy.byteLength)[0];
  if (!trakHeader) return copy;

  const tkhdBox = findBox(copy, 'tkhd', trakHeader.dataStart, trakHeader.end);
  if (tkhdBox) {
    const version = copy[tkhdBox.dataStart];
    const idOffset = version === 1 ? tkhdBox.dataStart + 20 : tkhdBox.dataStart + 12;
    if (idOffset + 4 <= tkhdBox.end) {
      writeUint32(copy, idOffset, newTrackId);
    }
  }
  return copy;
}

function patchTrackIdInTrex(trex: Uint8Array | null, newTrackId: number): Uint8Array {
  if (!trex) return createDefaultTrex(newTrackId);
  const copy = new Uint8Array(trex);
  const box = parseBoxes(copy, 0, copy.byteLength)[0];
  if (box && box.dataStart + 8 <= box.end) {
    writeUint32(copy, box.dataStart + 4, newTrackId);
  }
  return copy;
}

function patchMvhdNextTrackId(mvhd: Uint8Array, nextTrackId: number): Uint8Array {
  const copy = new Uint8Array(mvhd);
  const box = parseBoxes(copy, 0, copy.byteLength)[0];
  if (!box || box.dataStart >= box.end) return copy;

  const version = copy[box.dataStart];
  // Zero out duration for fragmented MP4 so players compute total duration from fragments
  if (version === 1) {
    if (box.dataStart + 32 <= box.end) {
      writeUint64(copy, box.dataStart + 24, 0n);
    }
    if (box.dataStart + 112 <= box.end) {
      writeUint32(copy, box.dataStart + 108, nextTrackId);
    }
  } else {
    if (box.dataStart + 20 <= box.end) {
      writeUint32(copy, box.dataStart + 16, 0);
    }
    if (box.dataStart + 100 <= box.end) {
      writeUint32(copy, box.dataStart + 96, nextTrackId);
    }
  }
  return copy;
}

function extractFragments(chunks: Uint8Array[]): FragmentPair[] {
  const pairs: FragmentPair[] = [];

  for (const chunk of chunks) {
    if (chunk.byteLength < 16) continue;
    const boxes = parseBoxes(chunk, 0, chunk.byteLength);

    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].type !== 'moof') continue;
      // Find the matching mdat immediately following (skipping optional metadata boxes if any)
      let mdatIdx = -1;
      for (let j = i + 1; j < boxes.length; j++) {
        if (boxes[j].type === 'mdat') {
          mdatIdx = j;
          break;
        }
        if (boxes[j].type === 'moof') break;
      }
      if (mdatIdx < 0) continue;

      const moofBox = boxes[i];
      const mdatBox = boxes[mdatIdx];
      // Clone only the small moof header; keep mdat as a zero-copy subarray
      const moof = chunk.slice(moofBox.start, moofBox.end);
      const mdat = chunk.subarray(mdatBox.start, mdatBox.end);

      const moofTop = parseBoxes(moof, 0, moof.byteLength)[0];
      if (!moofTop) continue;

      let mfhdSeqOffset: number | null = null;
      let tfhdFlagsOffset: number | null = null;
      let tfhdTrackIdOffset: number | null = null;
      let tfdtOffset: number | null = null;
      let tfdtVersion = 0;
      let baseDecodeTime = 0n;
      let defaultSampleDuration = 0;
      let fragmentDuration = 0n;

      const moofChildren = parseBoxes(moof, moofTop.dataStart, moofTop.end);
      for (const child of moofChildren) {
        if (child.type === 'mfhd' && child.dataStart + 8 <= child.end) {
          mfhdSeqOffset = child.dataStart + 4;
        } else if (child.type === 'traf') {
          const trafChildren = parseBoxes(moof, child.dataStart, child.end);
          for (const tc of trafChildren) {
            if (tc.type === 'tfhd' && tc.dataStart + 8 <= tc.end) {
              tfhdFlagsOffset = tc.dataStart + 1;
              tfhdTrackIdOffset = tc.dataStart + 4;
              const tfFlags =
                (moof[tc.dataStart + 1] << 16) |
                (moof[tc.dataStart + 2] << 8) |
                moof[tc.dataStart + 3];
              let cursor = tc.dataStart + 8;
              if (tfFlags & 0x000001) cursor += 8; // base-data-offset
              if (tfFlags & 0x000002) cursor += 4; // sample-description-index
              if ((tfFlags & 0x000008) && cursor + 4 <= tc.end) {
                defaultSampleDuration = readUint32(moof, cursor);
              }
            } else if (tc.type === 'tfdt' && tc.dataStart + 8 <= tc.end) {
              tfdtVersion = moof[tc.dataStart];
              tfdtOffset = tc.dataStart + 4;
              if (tfdtVersion === 1 && tc.dataStart + 12 <= tc.end) {
                baseDecodeTime = readUint64(moof, tfdtOffset);
              } else {
                baseDecodeTime = BigInt(readUint32(moof, tfdtOffset));
              }
            } else if (tc.type === 'trun' && tc.dataStart + 8 <= tc.end) {
              const trFlags =
                (moof[tc.dataStart + 1] << 16) |
                (moof[tc.dataStart + 2] << 8) |
                moof[tc.dataStart + 3];
              const sampleCount = readUint32(moof, tc.dataStart + 4);
              let cursor = tc.dataStart + 8;
              if (trFlags & 0x000001) cursor += 4; // data-offset
              if (trFlags & 0x000004) cursor += 4; // first-sample-flags
              const hasDuration = (trFlags & 0x000100) !== 0;
              const hasSize = (trFlags & 0x000200) !== 0;
              const hasFlags = (trFlags & 0x000400) !== 0;
              const hasCto = (trFlags & 0x000800) !== 0;
              if (hasDuration) {
                const entryStride =
                  4 + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
                for (let s = 0; s < sampleCount && cursor + 4 <= tc.end; s++) {
                  fragmentDuration += BigInt(readUint32(moof, cursor));
                  cursor += entryStride;
                }
              } else if (defaultSampleDuration > 0) {
                fragmentDuration += BigInt(sampleCount) * BigInt(defaultSampleDuration);
              }
            }
          }
        }
      }

      pairs.push({
        moof,
        mdat,
        mfhdSeqOffset,
        tfhdFlagsOffset,
        tfhdTrackIdOffset,
        tfdtOffset,
        tfdtVersion,
        baseDecodeTime,
        fragmentDuration,
      });

      i = mdatIdx;
    }
  }

  return pairs;
}

function patchFragment(
  frag: FragmentPair,
  trackId: number,
  sequenceNumber: number,
  newBaseDecodeTime: bigint
): void {
  if (frag.mfhdSeqOffset !== null) {
    writeUint32(frag.moof, frag.mfhdSeqOffset, sequenceNumber);
  }
  if (frag.tfhdFlagsOffset !== null) {
    // Ensure ISO BMFF default-base-is-moof (0x020000) is set when base-data-offset-present (0x000001) is absent
    const hasBaseDataOffset = (frag.moof[frag.tfhdFlagsOffset + 2] & 0x01) !== 0;
    if (!hasBaseDataOffset) {
      frag.moof[frag.tfhdFlagsOffset] |= 0x02;
    }
  }
  if (frag.tfhdTrackIdOffset !== null) {
    writeUint32(frag.moof, frag.tfhdTrackIdOffset, trackId);
  }
  if (frag.tfdtOffset !== null) {
    const clamped = newBaseDecodeTime < 0n ? 0n : newBaseDecodeTime;
    if (frag.tfdtVersion === 1) {
      writeUint64(frag.moof, frag.tfdtOffset, clamped);
    } else {
      const val32 = clamped > 0xffffffffn ? 0xffffffff : Number(clamped);
      writeUint32(frag.moof, frag.tfdtOffset, val32);
    }
  }
}

/**
 * Make fragment baseDecodeTimes monotonically non-decreasing across #EXT-X-DISCONTINUITY
 * boundaries (where PTS/DTS may reset to 0 or jump backwards).
 */
function normalizeMonotonicTimeline(frags: FragmentPair[], timescale: number): bigint[] {
  const result = new Array<bigint>(frags.length);
  let offset = 0n;
  let prevEnd = 0n;
  const maxForwardJump = BigInt(timescale) * 60n; // >60s sudden jump indicates discontinuity

  for (let i = 0; i < frags.length; i++) {
    const raw = frags[i].baseDecodeTime;
    let adjusted = raw + offset;

    if (i > 0 && (adjusted < prevEnd || adjusted - prevEnd > maxForwardJump)) {
      offset = prevEnd - raw;
      adjusted = prevEnd;
    }

    result[i] = adjusted;
    prevEnd = adjusted + frags[i].fragmentDuration;
  }

  return result;
}

/**
 * Merge a video-only fMP4 stream (assigned track ID 1) and an audio-only fMP4 stream
 * (assigned track ID 2) into an interleaved fragmented MP4 byte array list.
 * Returns null if either init segment or fragment list cannot be parsed.
 */
export function mergeFmp4Streams(
  video: Fmp4TrackStream,
  audio: Fmp4TrackStream
): Uint8Array[] | null {
  const vInit = parseInitSegment(video.initSegment);
  const aInit = parseInitSegment(audio.initSegment);
  if (!vInit || !aInit) return null;

  const vFrags = extractFragments(video.fragments);
  const aFrags = extractFragments(audio.fragments);
  if (vFrags.length === 0 || aFrags.length === 0) return null;

  // Build combined init segment: ftyp + moov(mvhd, video trak#1, audio trak#2, mvex(trex#1, trex#2))
  const ftyp = vInit.ftyp ?? aInit.ftyp ?? createDefaultFtyp();
  const mvhd = patchMvhdNextTrackId(vInit.mvhd, 3);
  const vTrak = patchTrackIdInTrak(vInit.trak, 1);
  const aTrak = patchTrackIdInTrak(aInit.trak, 2);
  const vTrex = patchTrackIdInTrex(vInit.trex, 1);
  const aTrex = patchTrackIdInTrex(aInit.trex, 2);
  const mvex = wrapBox('mvex', [vTrex, aTrex]);
  const moov = wrapBox('moov', [mvhd, vTrak, aTrak, mvex]);

  // Ensure each track has a monotonic timeline (handling #EXT-X-DISCONTINUITY resets)
  const vTimes = normalizeMonotonicTimeline(vFrags, vInit.timescale);
  const aTimes = normalizeMonotonicTimeline(aFrags, aInit.timescale);

  // Compute timeline base shift to normalize timestamps to ~0 while preserving A/V offset
  const vFirstHasTfdt = vFrags[0].tfdtOffset !== null;
  const aFirstHasTfdt = aFrags[0].tfdtOffset !== null;
  let vShift = 0n;
  let aShift = 0n;

  if (vFirstHasTfdt && aFirstHasTfdt) {
    const vStartSec = Number(vTimes[0]) / vInit.timescale;
    const aStartSec = Number(aTimes[0]) / aInit.timescale;
    if (Math.abs(vStartSec - aStartSec) < 30) {
      // Same timeline epoch: preserve exact A/V sync by subtracting the common minimum
      const commonStartSec = Math.min(vStartSec, aStartSec);
      vShift = BigInt(Math.round(commonStartSec * vInit.timescale));
      aShift = BigInt(Math.round(commonStartSec * aInit.timescale));
    } else {
      // Different epochs: normalize each track independently to 0
      vShift = vTimes[0];
      aShift = aTimes[0];
    }
  } else if (vFirstHasTfdt) {
    vShift = vTimes[0];
  } else if (aFirstHasTfdt) {
    aShift = aTimes[0];
  }

  // Interleave video and audio fragments chronologically by aligned decode time
  const outputParts: Uint8Array[] = [ftyp, moov];
  let vi = 0;
  let ai = 0;
  let seqNum = 1;

  while (vi < vFrags.length || ai < aFrags.length) {
    let pickVideo: boolean;
    if (vi >= vFrags.length) {
      pickVideo = false;
    } else if (ai >= aFrags.length) {
      pickVideo = true;
    } else {
      const vAligned = vTimes[vi] - vShift;
      const aAligned = aTimes[ai] - aShift;
      const vSec = Number(vAligned < 0n ? 0n : vAligned) / vInit.timescale;
      const aSec = Number(aAligned < 0n ? 0n : aAligned) / aInit.timescale;
      pickVideo = vSec <= aSec;
    }

    if (pickVideo) {
      const frag = vFrags[vi];
      const aligned = vTimes[vi] - vShift;
      vi++;
      patchFragment(frag, 1, seqNum++, aligned < 0n ? 0n : aligned);
      outputParts.push(frag.moof, frag.mdat);
    } else {
      const frag = aFrags[ai];
      const aligned = aTimes[ai] - aShift;
      ai++;
      patchFragment(frag, 2, seqNum++, aligned < 0n ? 0n : aligned);
      outputParts.push(frag.moof, frag.mdat);
    }
  }

  return outputParts;
}
