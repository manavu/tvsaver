import muxjs from 'mux.js';
import type { OutputFormat } from '../shared/types';
import { type Fmp4TrackStream, mergeFmp4Streams } from './fmp4Merger';

export interface MuxResult {
  blob: Blob;
  extension: 'mp4' | 'ts';
  warningMessage?: string;
}

export interface TsStreamSummary {
  hasH264Video: boolean;
  hasAdtsAudio: boolean;
  unsupportedStreamTypes: number[];
}

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_ADTS_AAC = 0x0f;
const IGNORED_METADATA_STREAM_TYPES = new Set([0x06, 0x15, 0x86]);

function toBlobParts(chunks: Uint8Array[]): BlobPart[] {
  return chunks.map(
    (c) => new Uint8Array(c.buffer as ArrayBuffer, c.byteOffset, c.byteLength)
  );
}

/**
 * Inspect PAT & PMT in an MPEG-TS buffer to verify mux.js codec compatibility (H.264 + ADTS AAC).
 */
export function inspectTsCodecs(segment: Uint8Array): TsStreamSummary | null {
  let syncOffset = -1;
  const maxSearch = Math.min(segment.byteLength - TS_PACKET_SIZE, TS_PACKET_SIZE * 5);
  for (let i = 0; i <= maxSearch; i++) {
    if (
      segment[i] === TS_SYNC_BYTE &&
      (i + TS_PACKET_SIZE >= segment.byteLength || segment[i + TS_PACKET_SIZE] === TS_SYNC_BYTE)
    ) {
      syncOffset = i;
      break;
    }
  }
  if (syncOffset < 0) return null;

  let pmtPid = -1;
  const limit = Math.min(segment.byteLength, syncOffset + TS_PACKET_SIZE * 400);

  for (let pos = syncOffset; pos + TS_PACKET_SIZE <= limit; pos += TS_PACKET_SIZE) {
    if (segment[pos] !== TS_SYNC_BYTE) continue;
    const pusi = (segment[pos + 1] & 0x40) !== 0;
    const pid = ((segment[pos + 1] & 0x1f) << 8) | segment[pos + 2];
    const adaptationControl = (segment[pos + 3] & 0x30) >>> 4;
    if ((adaptationControl & 0x01) === 0) continue; // No payload

    let offset = pos + 4;
    if (adaptationControl > 0x01) {
      offset += segment[offset] + 1;
    }
    if (pusi) {
      offset += segment[offset] + 1; // PSI pointer_field
    }
    if (offset >= pos + TS_PACKET_SIZE) continue;

    // PAT (PID 0, table_id 0x00)
    if (pid === 0 && segment[offset] === 0x00 && pmtPid < 0) {
      const sectionLength = ((segment[offset + 1] & 0x0f) << 8) | segment[offset + 2];
      const tableEnd = Math.min(pos + TS_PACKET_SIZE, offset + 3 + sectionLength - 4);
      for (let entry = offset + 8; entry + 4 <= tableEnd; entry += 4) {
        const programNum = (segment[entry] << 8) | segment[entry + 1];
        if (programNum !== 0) {
          pmtPid = ((segment[entry + 2] & 0x1f) << 8) | segment[entry + 3];
          break;
        }
      }
      continue;
    }

    // PMT (table_id 0x02)
    if (pmtPid > 0 && pid === pmtPid && segment[offset] === 0x02) {
      const sectionLength = ((segment[offset + 1] & 0x0f) << 8) | segment[offset + 2];
      const tableEnd = Math.min(pos + TS_PACKET_SIZE, offset + 3 + sectionLength - 4);
      const programInfoLength = ((segment[offset + 10] & 0x0f) << 8) | segment[offset + 11];
      let cursor = offset + 12 + programInfoLength;

      let hasH264Video = false;
      let hasAdtsAudio = false;
      const unsupportedStreamTypes: number[] = [];

      while (cursor + 5 <= tableEnd) {
        const streamType = segment[cursor];
        const esInfoLen = ((segment[cursor + 3] & 0x0f) << 8) | segment[cursor + 4];
        if (streamType === STREAM_TYPE_H264) {
          hasH264Video = true;
        } else if (streamType === STREAM_TYPE_ADTS_AAC) {
          hasAdtsAudio = true;
        } else if (!IGNORED_METADATA_STREAM_TYPES.has(streamType)) {
          unsupportedStreamTypes.push(streamType);
        }
        cursor += 5 + esInfoLen;
      }

      return {
        hasH264Video,
        hasAdtsAudio,
        unsupportedStreamTypes,
      };
    }
  }

  return null;
}

export function buildVideoBlob(
  segments: Uint8Array[],
  options: {
    isFmp4: boolean;
    outputFormat: OutputFormat;
    hasDiscontinuity?: boolean;
  }
): MuxResult {
  if (options.isFmp4) {
    return {
      blob: new Blob(toBlobParts(segments), { type: 'video/mp4' }),
      extension: 'mp4',
    };
  }

  if (options.outputFormat === 'ts') {
    return {
      blob: new Blob(toBlobParts(segments), { type: 'video/mp2t' }),
      extension: 'ts',
    };
  }

  if (options.hasDiscontinuity) {
    return {
      blob: new Blob(toBlobParts(segments), { type: 'video/mp2t' }),
      extension: 'ts',
      warningMessage:
        'タイムライン不連続タグ (#EXT-X-DISCONTINUITY) を含むため、音ズレ防止のため .ts 形式で保存しました。',
    };
  }

  const firstNonEmpty = segments.find((s) => s.byteLength >= TS_PACKET_SIZE);
  const codecSummary = firstNonEmpty ? inspectTsCodecs(firstNonEmpty) : null;
  if (codecSummary && codecSummary.unsupportedStreamTypes.length > 0) {
    return {
      blob: new Blob(toBlobParts(segments), { type: 'video/mp2t' }),
      extension: 'ts',
      warningMessage:
        'H.265/AC-3 等のブラウザ内 MP4 変換非対応コーデックを含むため、欠落防止のため無劣化 .ts 形式で保存しました。',
    };
  }

  // Remux MPEG-TS -> fragmented MP4 segment-by-segment with normalized 0-based timestamps
  try {
    const transmuxer = new muxjs.mp4.Transmuxer({
      keepOriginalTimestamps: false,
    });

    const mp4Parts: Uint8Array[] = [];
    let initPushed = false;
    let trackHasVideo = false;
    let trackHasAudio = false;
    let emittedBytes = 0;

    transmuxer.on('trackinfo', (info) => {
      if (info.hasVideo) trackHasVideo = true;
      if (info.hasAudio) trackHasAudio = true;
    });

    transmuxer.on('data', (segment) => {
      if (!initPushed && segment.initSegment?.byteLength) {
        mp4Parts.push(new Uint8Array(segment.initSegment));
        initPushed = true;
      }
      if (segment.data?.byteLength) {
        mp4Parts.push(new Uint8Array(segment.data));
        emittedBytes += segment.data.byteLength;
      }
    });

    for (const seg of segments) {
      if (seg.byteLength === 0) continue;
      transmuxer.push(seg);
      transmuxer.flush();
    }

    const expectedVideoMissing = Boolean(codecSummary?.hasH264Video && !trackHasVideo);
    const expectedAudioMissing = Boolean(codecSummary?.hasAdtsAudio && !trackHasAudio);

    if (
      initPushed &&
      emittedBytes > 0 &&
      !expectedVideoMissing &&
      !expectedAudioMissing
    ) {
      return {
        blob: new Blob(toBlobParts(mp4Parts), { type: 'video/mp4' }),
        extension: 'mp4',
      };
    }
  } catch {
    // Fallback to lossless .ts container below
  }

  return {
    blob: new Blob(toBlobParts(segments), { type: 'video/mp2t' }),
    extension: 'ts',
    warningMessage: 'MP4 リマックス非対応ストリームのため、無劣化 .ts 形式で保存しました。',
  };
}

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function stripId3AndExtractTimestamp(segment: Uint8Array): {
  payload: Uint8Array;
  timestamp90k: number | null;
} {
  let offset = 0;
  let timestamp90k: number | null = null;

  while (
    offset + 10 <= segment.byteLength &&
    segment[offset] === 0x49 && // 'I'
    segment[offset + 1] === 0x44 && // 'D'
    segment[offset + 2] === 0x33 // '3'
  ) {
    const tagSize =
      ((segment[offset + 6] & 0x7f) << 21) |
      ((segment[offset + 7] & 0x7f) << 14) |
      ((segment[offset + 8] & 0x7f) << 7) |
      (segment[offset + 9] & 0x7f);
    const tagEnd = offset + 10 + tagSize;
    if (tagEnd > segment.byteLength) break;

    // Look for RFC 8216 PRIV frame: "com.apple.streaming.transportStreamTimestamp\0" + 8-byte BE 90kHz PTS
    const owner = 'com.apple.streaming.transportStreamTimestamp';
    let pos = offset + 10;
    while (pos + 10 <= tagEnd) {
      const frameId = String.fromCharCode(
        segment[pos],
        segment[pos + 1],
        segment[pos + 2],
        segment[pos + 3]
      );
      const frameSize =
        ((segment[pos + 4] << 24) |
          (segment[pos + 5] << 16) |
          (segment[pos + 6] << 8) |
          segment[pos + 7]) >>>
        0;
      if (frameSize === 0 || pos + 10 + frameSize > tagEnd) break;
      if (frameId === 'PRIV' && frameSize >= owner.length + 1 + 8) {
        let matched = true;
        for (let k = 0; k < owner.length; k++) {
          if (segment[pos + 10 + k] !== owner.charCodeAt(k)) {
            matched = false;
            break;
          }
        }
        if (matched && segment[pos + 10 + owner.length] === 0) {
          const tsPos = pos + 10 + owner.length + 1;
          const high =
            ((segment[tsPos] << 24) |
              (segment[tsPos + 1] << 16) |
              (segment[tsPos + 2] << 8) |
              segment[tsPos + 3]) >>>
            0;
          const low =
            ((segment[tsPos + 4] << 24) |
              (segment[tsPos + 5] << 16) |
              (segment[tsPos + 6] << 8) |
              segment[tsPos + 7]) >>>
            0;
          timestamp90k = high * 0x100000000 + low;
        }
      }
      pos += 10 + frameSize;
    }

    offset = tagEnd;
  }

  return {
    payload: offset > 0 ? segment.subarray(offset) : segment,
    timestamp90k,
  };
}

function isLikelyRawAdts(segment: Uint8Array): boolean {
  if (segment.byteLength < 7) return false;
  // MPEG-TS sync byte at 0 and 188 -> definitely TS, not raw ADTS
  if (
    segment[0] === TS_SYNC_BYTE &&
    (segment.byteLength < TS_PACKET_SIZE + 1 || segment[TS_PACKET_SIZE] === TS_SYNC_BYTE)
  ) {
    return false;
  }
  const { payload } = stripId3AndExtractTimestamp(segment);
  return payload.byteLength >= 7 && payload[0] === 0xff && (payload[1] & 0xf6) === 0xf0;
}

function countAdtsFrames(payload: Uint8Array): { frames: number; sampleRate: number } {
  let offset = 0;
  let frames = 0;
  let sampleRate = 48000;

  while (offset + 7 <= payload.byteLength) {
    if (payload[offset] !== 0xff || (payload[offset + 1] & 0xf6) !== 0xf0) {
      offset++;
      continue;
    }
    const srIdx = (payload[offset + 2] >>> 2) & 0x0f;
    if (srIdx < ADTS_SAMPLE_RATES.length) {
      sampleRate = ADTS_SAMPLE_RATES[srIdx];
    }
    const frameLength =
      ((payload[offset + 3] & 0x03) << 11) |
      (payload[offset + 4] << 3) |
      ((payload[offset + 5] >>> 5) & 0x07);
    if (frameLength < 7 || offset + frameLength > payload.byteLength) break;
    frames++;
    offset += frameLength;
  }

  return { frames, sampleRate };
}

function transmuxRawAdtsToFmp4(
  segments: Uint8Array[],
  keepOriginalTimestamps: boolean
): Fmp4TrackStream | null {
  try {
    const adtsStream = new muxjs.codecs.Adts();
    const audioTrack = {
      type: 'audio' as const,
      id: 2,
      timelineStartInfo: { baseMediaDecodeTime: 0 },
    };
    const audioSegStream = new muxjs.mp4.AudioSegmentStream(audioTrack, {
      keepOriginalTimestamps,
    });
    adtsStream.pipe(audioSegStream);

    const fragments: Uint8Array[] = [];
    let resolvedTrack = audioTrack;

    audioSegStream.on('data', (seg) => {
      if (seg.track) {
        resolvedTrack = seg.track;
      }
      if (seg.boxes?.byteLength) {
        fragments.push(new Uint8Array(seg.boxes));
      }
    });

    let runningPts = 0;
    let firstTimestampSet = false;

    for (const seg of segments) {
      if (seg.byteLength === 0) continue;
      const { payload, timestamp90k } = stripId3AndExtractTimestamp(seg);
      if (payload.byteLength < 7) continue;

      let pts = runningPts;
      if (keepOriginalTimestamps && timestamp90k !== null) {
        pts = timestamp90k;
        if (!firstTimestampSet) {
          audioTrack.timelineStartInfo.baseMediaDecodeTime = timestamp90k;
          firstTimestampSet = true;
        }
      }

      adtsStream.push({
        type: 'audio',
        data: payload,
        pts,
        dts: pts,
      });
      adtsStream.flush();

      const { frames, sampleRate } = countAdtsFrames(payload);
      if (frames > 0 && sampleRate > 0) {
        runningPts = pts + Math.round((frames * 1024 * 90000) / sampleRate);
      }
    }

    if (fragments.length === 0) return null;
    const initSegment = muxjs.mp4.generator.initSegment([resolvedTrack]);
    if (!initSegment || initSegment.byteLength === 0) return null;

    return {
      initSegment: new Uint8Array(initSegment),
      fragments,
    };
  } catch {
    return null;
  }
}

interface TrackConversionResult {
  stream: Fmp4TrackStream | null;
  reason?: string;
}

function transmuxTsToFmp4(
  segments: Uint8Array[],
  expectedTrack: 'video' | 'audio',
  keepOriginalTimestamps: boolean
): TrackConversionResult {
  const firstNonEmpty = segments.find((s) => s.byteLength >= TS_PACKET_SIZE);
  const codecSummary = firstNonEmpty ? inspectTsCodecs(firstNonEmpty) : null;
  if (codecSummary) {
    const missingExpected =
      (expectedTrack === 'video' && !codecSummary.hasH264Video) ||
      (expectedTrack === 'audio' && !codecSummary.hasAdtsAudio);
    if (missingExpected && codecSummary.unsupportedStreamTypes.length > 0) {
      const typesHex = codecSummary.unsupportedStreamTypes
        .map((t) => `0x${t.toString(16)}`)
        .join(',');
      return {
        stream: null,
        reason: `非対応コーデック (${expectedTrack}: ${typesHex})`,
      };
    }
  }

  try {
    // Use remux: false so a dummy/empty peer PID in the PMT never blocks track emission
    const transmuxer = new muxjs.mp4.Transmuxer({
      remux: false,
      keepOriginalTimestamps,
    });

    let initSegment: Uint8Array | null = null;
    const fragments: Uint8Array[] = [];
    let hasExpectedTrack = false;

    transmuxer.on('trackinfo', (info) => {
      if (expectedTrack === 'video' && info.hasVideo) hasExpectedTrack = true;
      if (expectedTrack === 'audio' && info.hasAudio) hasExpectedTrack = true;
    });

    transmuxer.on('data', (segment) => {
      if (segment.type && segment.type !== expectedTrack && segment.type !== 'combined') {
        return;
      }
      if (!initSegment && segment.initSegment?.byteLength) {
        initSegment = new Uint8Array(segment.initSegment);
      }
      if (segment.data?.byteLength) {
        fragments.push(new Uint8Array(segment.data));
      }
    });

    for (const seg of segments) {
      if (seg.byteLength === 0) continue;
      transmuxer.push(seg);
      transmuxer.flush();
    }

    if (!initSegment || fragments.length === 0 || !hasExpectedTrack) {
      return {
        stream: null,
        reason: `${expectedTrack} トラックを TS から抽出できませんでした`,
      };
    }

    return { stream: { initSegment, fragments } };
  } catch (err) {
    return {
      stream: null,
      reason: `${expectedTrack} TS 変換エラー (${err instanceof Error ? err.message : 'unknown'})`,
    };
  }
}

function toFmp4TrackStream(
  segments: Uint8Array[],
  options: {
    isFmp4: boolean;
    expectedTrack: 'video' | 'audio';
    keepOriginalTimestamps: boolean;
  }
): TrackConversionResult {
  if (segments.length === 0) {
    return { stream: null, reason: `${options.expectedTrack} セグメントが空です` };
  }

  if (options.isFmp4) {
    if (segments.length < 2) {
      return { stream: null, reason: `${options.expectedTrack} fMP4 セグメント不足` };
    }
    return {
      stream: {
        initSegment: segments[0],
        fragments: segments.slice(1),
      },
    };
  }

  if (options.expectedTrack === 'audio') {
    const firstNonEmpty = segments.find((s) => s.byteLength > 0);
    if (firstNonEmpty && isLikelyRawAdts(firstNonEmpty)) {
      const adtsStream = transmuxRawAdtsToFmp4(segments, options.keepOriginalTimestamps);
      return adtsStream
        ? { stream: adtsStream }
        : { stream: null, reason: 'ADTS AAC 変換に失敗しました' };
    }
  }

  return transmuxTsToFmp4(segments, options.expectedTrack, options.keepOriginalTimestamps);
}

export function buildMuxedVideoAudioBlob(options: {
  videoSegments: Uint8Array[];
  videoIsFmp4: boolean;
  videoHasDiscontinuity?: boolean;
  audioSegments: Uint8Array[];
  audioIsFmp4: boolean;
  audioHasDiscontinuity?: boolean;
  outputFormat: OutputFormat;
}): MuxResult {
  if (options.outputFormat === 'ts') {
    const videoOnly = buildVideoBlob(options.videoSegments, {
      isFmp4: options.videoIsFmp4,
      outputFormat: 'ts',
      hasDiscontinuity: options.videoHasDiscontinuity,
    });
    return {
      ...videoOnly,
      warningMessage:
        'TS 形式では分離音声の合成に非対応のため、映像トラックのみ保存しました。音声付きで保存する場合は MP4 を選択してください。',
    };
  }

  // Always keep original timestamps so fmp4Merger can preserve exact A/V offset
  // and monotonically rebase across any #EXT-X-DISCONTINUITY boundaries.
  const keepOriginalTimestamps = true;

  const videoRes = toFmp4TrackStream(options.videoSegments, {
    isFmp4: options.videoIsFmp4,
    expectedTrack: 'video',
    keepOriginalTimestamps,
  });

  const audioRes = toFmp4TrackStream(options.audioSegments, {
    isFmp4: options.audioIsFmp4,
    expectedTrack: 'audio',
    keepOriginalTimestamps,
  });

  if (videoRes.stream && audioRes.stream) {
    const mergedParts = mergeFmp4Streams(videoRes.stream, audioRes.stream);
    if (mergedParts && mergedParts.length > 0) {
      return {
        blob: new Blob(toBlobParts(mergedParts), { type: 'video/mp4' }),
        extension: 'mp4',
      };
    }
  }

  // Fallback to video-only save with a clear diagnostic explanation
  const fallback = buildVideoBlob(options.videoSegments, {
    isFmp4: options.videoIsFmp4,
    outputFormat: options.outputFormat,
    hasDiscontinuity: options.videoHasDiscontinuity,
  });
  const detail = [videoRes.reason, audioRes.reason].filter(Boolean).join(', ') || 'MP4 結合失敗';
  const reason = `映像と音声の合成に失敗したため、映像トラックのみ保存しました (${detail})。`;
  return {
    ...fallback,
    warningMessage: fallback.warningMessage ? `${reason} / ${fallback.warningMessage}` : reason,
  };
}
