import type { HlsVariant } from '../shared/types';
import { resolveRelativeUrl } from '../shared/url';

export interface HlsByteRange {
  length: number;
  offset: number;
}

export interface HlsKeyInfo {
  method: 'NONE' | 'AES-128' | 'UNSUPPORTED';
  rawMethod: string;
  uri?: string;
  iv?: Uint8Array;
}

export interface HlsInitSegment {
  url: string;
  byteRange?: HlsByteRange;
  key?: HlsKeyInfo;
  sequence: number;
}

export interface HlsSegment {
  url: string;
  duration: number;
  sequence: number;
  key?: HlsKeyInfo;
  byteRange?: HlsByteRange;
  discontinuity?: boolean;
}

export interface ParsedMasterPlaylist {
  kind: 'master';
  variants: HlsVariant[];
}

export interface ParsedMediaPlaylist {
  kind: 'media';
  mediaSequence: number;
  initSegmentUrl?: string;
  initSegment?: HlsInitSegment;
  segments: HlsSegment[];
  isFmp4: boolean;
  hasDiscontinuity: boolean;
  unsupportedDrmMethod?: string;
}

export type ParsedM3u8 = ParsedMasterPlaylist | ParsedMediaPlaylist;

export function parseAttributeList(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const key = match[1];
    const value = match[3] !== undefined ? match[3] : match[4];
    attrs[key] = value.trim();
  }
  return attrs;
}

export function parseHexIv(hex: string): Uint8Array {
  const stripped = hex.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{1,32}$/.test(stripped)) {
    throw new Error(`不正な AES-128 IV 形式です: ${hex}`);
  }
  const cleaned = stripped.padStart(32, '0');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function sequenceToIv(sequence: number): Uint8Array {
  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  const high = Math.floor(sequence / 0x100000000);
  const low = sequence >>> 0;
  view.setUint32(8, high, false);
  view.setUint32(12, low, false);
  return iv;
}

export function parseByteRangeSpec(
  spec: string,
  implicitOffset = 0
): HlsByteRange | undefined {
  const match = spec.trim().match(/^(\d+)(?:@(\d+))?$/);
  if (!match) return undefined;
  const length = parseInt(match[1], 10);
  const offset = match[2] !== undefined ? parseInt(match[2], 10) : implicitOffset;
  if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(offset) || offset < 0) {
    return undefined;
  }
  return { length, offset };
}

function extractVideoCodecLabel(codecs?: string): string | undefined {
  if (!codecs) return undefined;
  const lower = codecs.toLowerCase();
  if (lower.includes('avc1') || lower.includes('avc3')) return 'H.264';
  if (lower.includes('hvc1') || lower.includes('hev1')) return 'HEVC';
  if (lower.includes('av01')) return 'AV1';
  if (lower.includes('vp09') || lower.includes('vp9')) return 'VP9';
  return undefined;
}

function formatVariantLabel(
  resolution?: string,
  bandwidth?: number,
  hasSeparateAudio?: boolean,
  extras?: string[]
): string {
  const parts: string[] = [];
  if (resolution) {
    const match = resolution.match(/x(\d+)/i);
    parts.push(match ? `${match[1]}p` : resolution);
  }
  if (bandwidth && Number.isFinite(bandwidth)) {
    if (bandwidth >= 1_000_000) {
      parts.push(`${(bandwidth / 1_000_000).toFixed(1)} Mbps`);
    } else {
      parts.push(`${Math.round(bandwidth / 1000)} kbps`);
    }
  }
  if (extras && extras.length > 0) {
    parts.push(...extras);
  }
  const base = parts.length > 0 ? parts.join(' · ') : 'Default';
  return hasSeparateAudio ? `${base} (音声合成)` : base;
}

function resolutionHeight(resolution?: string): number {
  if (!resolution) return 0;
  const match = resolution.match(/x(\d+)/i);
  return match ? parseInt(match[1], 10) : 0;
}

export function parseM3u8(content: string, baseUrl: string): ParsedM3u8 {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const isMaster = lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'));

  if (isMaster) {
    // Collect separate #EXT-X-MEDIA:TYPE=AUDIO renditions (with dedicated URI)
    interface AudioGroupMeta {
      url: string;
      name?: string;
      language?: string;
      channels?: string;
    }
    const audioGroupMap = new Map<string, AudioGroupMeta>();
    for (const line of lines) {
      if (!line.startsWith('#EXT-X-MEDIA:')) continue;
      const attrs = parseAttributeList(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs.TYPE?.toUpperCase() === 'AUDIO' && attrs['GROUP-ID'] && attrs.URI) {
        try {
          const resolvedAudioUrl = resolveRelativeUrl(attrs.URI, baseUrl);
          const groupId = attrs['GROUP-ID'];
          const isDefault = attrs.DEFAULT?.toUpperCase() === 'YES';
          if (isDefault || !audioGroupMap.has(groupId)) {
            audioGroupMap.set(groupId, {
              url: resolvedAudioUrl,
              name: attrs.NAME?.trim() || undefined,
              language: attrs.LANGUAGE?.trim() || undefined,
              channels: attrs.CHANNELS?.trim() || undefined,
            });
          }
        } catch {
          // Ignore non-HTTP audio URI
        }
      }
    }

    interface RawVariantEntry {
      url: string;
      bandwidth?: number;
      resolution?: string;
      audioUrl?: string;
      hasSeparateAudio: boolean;
      videoCodec?: string;
      frameRate?: number;
      audioLabel?: string;
      audioSemanticKey: string;
    }

    const rawEntries: RawVariantEntry[] = [];
    const seenSemanticKeys = new Set<string>();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

      const attrs = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
      let nextIdx = i + 1;
      let abortedByNextStreamInf = false;
      while (nextIdx < lines.length && lines[nextIdx].startsWith('#')) {
        if (lines[nextIdx].startsWith('#EXT-X-STREAM-INF:')) {
          abortedByNextStreamInf = true;
          break;
        }
        nextIdx++;
      }
      if (abortedByNextStreamInf || nextIdx >= lines.length) {
        continue;
      }

      let url: string;
      try {
        url = resolveRelativeUrl(lines[nextIdx], baseUrl);
      } catch {
        i = nextIdx;
        continue;
      }

      const parsedBw = attrs.BANDWIDTH ? parseInt(attrs.BANDWIDTH, 10) : undefined;
      const bandwidth = parsedBw !== undefined && Number.isFinite(parsedBw) ? parsedBw : undefined;
      const resolution = attrs.RESOLUTION;
      const audioGroup = attrs.AUDIO;
      const audioMeta = audioGroup ? audioGroupMap.get(audioGroup) : undefined;
      const audioUrl = audioMeta?.url;
      const hasSeparateAudio = Boolean(audioUrl);
      const videoCodec = extractVideoCodecLabel(attrs.CODECS);
      const parsedFps = attrs['FRAME-RATE'] ? parseFloat(attrs['FRAME-RATE']) : undefined;
      const frameRate = parsedFps !== undefined && Number.isFinite(parsedFps) ? Math.round(parsedFps) : undefined;
      const audioLabel = audioMeta?.name || audioMeta?.language;
      const audioSemanticKey = hasSeparateAudio
        ? `${audioMeta?.name ?? ''}|${audioMeta?.language ?? ''}|${audioMeta?.channels ?? ''}`
        : 'muxed';

      // Deduplicate redundant CDN backup variants with identical quality/codec/audio semantics
      const semanticKey = [
        resolution ?? '',
        bandwidth ?? '',
        videoCodec ?? '',
        frameRate ?? '',
        audioSemanticKey,
      ].join('::');

      if (seenSemanticKeys.has(semanticKey)) {
        i = nextIdx;
        continue;
      }
      seenSemanticKeys.add(semanticKey);

      rawEntries.push({
        url,
        bandwidth,
        resolution,
        audioUrl,
        hasSeparateAudio,
        videoCodec,
        frameRate,
        audioLabel,
        audioSemanticKey,
      });
      i = nextIdx;
    }

    // Group by base (resolution + bandwidth) to add disambiguating tags only when needed
    const baseGroups = new Map<string, RawVariantEntry[]>();
    for (const entry of rawEntries) {
      const baseKey = `${entry.resolution ?? ''}::${entry.bandwidth ?? ''}`;
      const list = baseGroups.get(baseKey);
      if (list) {
        list.push(entry);
      } else {
        baseGroups.set(baseKey, [entry]);
      }
    }

    const variants: HlsVariant[] = rawEntries.map((entry) => {
      const baseKey = `${entry.resolution ?? ''}::${entry.bandwidth ?? ''}`;
      const siblings = baseGroups.get(baseKey) ?? [entry];
      const extras: string[] = [];

      if (siblings.length > 1) {
        const distinctCodecs = new Set(siblings.map((s) => s.videoCodec).filter(Boolean));
        if (distinctCodecs.size > 1 && entry.videoCodec) {
          extras.push(entry.videoCodec);
        }
        const distinctFps = new Set(siblings.map((s) => s.frameRate).filter(Boolean));
        if (distinctFps.size > 1 && entry.frameRate) {
          extras.push(`${entry.frameRate}fps`);
        }
        const distinctAudio = new Set(siblings.map((s) => s.audioSemanticKey));
        if (distinctAudio.size > 1 && entry.audioLabel) {
          extras.push(entry.audioLabel);
        }
      }

      return {
        url: entry.url,
        bandwidth: entry.bandwidth,
        resolution: entry.resolution,
        audioUrl: entry.audioUrl,
        hasSeparateAudio: entry.hasSeparateAudio || undefined,
        label: formatVariantLabel(
          entry.resolution,
          entry.bandwidth,
          entry.hasSeparateAudio,
          extras
        ),
      };
    });

    variants.sort((a, b) => {
      const hDiff = resolutionHeight(b.resolution) - resolutionHeight(a.resolution);
      if (hDiff !== 0) return hDiff;
      return (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
    });

    return { kind: 'master', variants };
  }

  let mediaSequence = 0;
  let currentKey: HlsKeyInfo | undefined;
  let initSegment: HlsInitSegment | undefined;
  let pendingDuration: number | null = null;
  let pendingByteRangeRaw: string | null = null;
  let pendingDiscontinuity = false;
  let hasDiscontinuity = false;
  let unsupportedDrmMethod: string | undefined;
  const lastByteRangeEndByUrl = new Map<string, number>();
  const segments: HlsSegment[] = [];

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const parsed = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10);
      if (Number.isFinite(parsed)) {
        mediaSequence = parsed;
      }
      continue;
    }

    if (line === '#EXT-X-DISCONTINUITY') {
      if (segments.length > 0) {
        pendingDiscontinuity = true;
        hasDiscontinuity = true;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        const url = resolveRelativeUrl(attrs.URI, baseUrl);
        let byteRange: HlsByteRange | undefined;
        if (attrs.BYTERANGE) {
          const prevEnd = lastByteRangeEndByUrl.get(url) ?? 0;
          byteRange = parseByteRangeSpec(attrs.BYTERANGE, prevEnd);
          if (byteRange) {
            lastByteRangeEndByUrl.set(url, byteRange.offset + byteRange.length);
          }
        }
        initSegment = {
          url,
          byteRange,
          key: currentKey,
          sequence: mediaSequence + segments.length,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
      const rawMethod = (attrs.METHOD ?? 'NONE').toUpperCase();
      const keyFormat = (attrs.KEYFORMAT ?? 'identity').toLowerCase();

      if (rawMethod === 'NONE') {
        currentKey = undefined;
      } else if (keyFormat !== 'identity') {
        unsupportedDrmMethod = attrs.KEYFORMAT ?? rawMethod;
        currentKey = {
          method: 'UNSUPPORTED',
          rawMethod: unsupportedDrmMethod,
        };
      } else if (rawMethod === 'AES-128' && attrs.URI) {
        try {
          const resolvedKeyUri = resolveRelativeUrl(attrs.URI, baseUrl);
          currentKey = {
            method: 'AES-128',
            rawMethod,
            uri: resolvedKeyUri,
            iv: attrs.IV ? parseHexIv(attrs.IV) : undefined,
          };
        } catch {
          unsupportedDrmMethod = `${rawMethod} (${attrs.URI.split(':')[0]})`;
          currentKey = {
            method: 'UNSUPPORTED',
            rawMethod: unsupportedDrmMethod,
          };
        }
      } else {
        unsupportedDrmMethod = rawMethod;
        currentKey = {
          method: 'UNSUPPORTED',
          rawMethod,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRangeRaw = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const rawDur = line.slice('#EXTINF:'.length).split(',')[0];
      const dur = parseFloat(rawDur);
      pendingDuration = Number.isFinite(dur) ? dur : 0;
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    if (pendingDuration !== null) {
      const url = resolveRelativeUrl(line, baseUrl);
      const sequence = mediaSequence + segments.length;
      let byteRange: HlsByteRange | undefined;
      if (pendingByteRangeRaw) {
        const prevEnd = lastByteRangeEndByUrl.get(url) ?? 0;
        byteRange = parseByteRangeSpec(pendingByteRangeRaw, prevEnd);
        if (byteRange) {
          lastByteRangeEndByUrl.set(url, byteRange.offset + byteRange.length);
        }
        pendingByteRangeRaw = null;
      }

      segments.push({
        url,
        duration: pendingDuration,
        sequence,
        key: currentKey,
        byteRange,
        discontinuity: pendingDiscontinuity || undefined,
      });
      pendingDuration = null;
      pendingDiscontinuity = false;
    }
  }

  const isFmp4 =
    Boolean(initSegment) ||
    segments.some((s) => /\.(m4s|mp4|cmfv|m4f)(\?|$)/i.test(s.url));

  return {
    kind: 'media',
    mediaSequence,
    initSegmentUrl: initSegment?.url,
    initSegment,
    segments,
    isFmp4,
    hasDiscontinuity,
    unsupportedDrmMethod,
  };
}
