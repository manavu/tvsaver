import type { MediaType } from './types';

const SEGMENT_EXTENSIONS = new Set([
  '.ts',
  '.m4s',
  '.m4a',
  '.m4f',
  '.cmfv',
  '.cmfa',
  '.cmft',
  '.aac',
  '.mp3',
  '.vtt',
  '.srt',
  '.key',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.svg',
  '.woff',
  '.woff2',
]);

const HLS_CONTENT_TYPES = [
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
];

const CHUNK_QUERY_PARAMS = [
  '_hls_msn',
  '_hls_part',
  'bytestart',
  'byteend',
  'segment',
  'seg',
  'chunk',
  'frag',
];

const CHUNK_FILENAME_PATTERNS = [
  /(?:^|[/_.-])(?:init|seg|segment|chunk|frag|fragment|part)[-_.]?\d+\.(?:mp4|m4v|webm)$/i,
  /(?:^|[/_.-])init\.(?:mp4|m4v|webm)$/i,
  /_\d{3,4}p_h26[45][_-].*\.(?:mp4|m4v)$/i,
];

export function isHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function getPathnameExtension(rawUrl: string): string {
  try {
    const { pathname } = new URL(rawUrl);
    const lastSegment = pathname.split('/').pop() ?? '';
    const dotIndex = lastSegment.lastIndexOf('.');
    if (dotIndex <= 0) return '';
    return lastSegment.slice(dotIndex).toLowerCase();
  } catch {
    return '';
  }
}

export function isSegmentUrl(rawUrl: string): boolean {
  const ext = getPathnameExtension(rawUrl);
  if (SEGMENT_EXTENSIONS.has(ext)) {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    const lowerHost = parsed.hostname.toLowerCase();
    const lowerPath = parsed.pathname.toLowerCase();

    // LL-HLS / DASH query indicators
    for (const key of parsed.searchParams.keys()) {
      if (CHUNK_QUERY_PARAMS.includes(key.toLowerCase())) {
        return true;
      }
    }

    // fMP4 segment filenames or HLS chunk CDN paths serving .mp4 fragments
    if (CHUNK_FILENAME_PATTERNS.some((re) => re.test(lowerPath))) {
      return true;
    }

    if (
      (lowerHost.startsWith('media-hls.') || lowerPath.includes('/hls/')) &&
      ext !== '.m3u8' &&
      ext !== '.m3u'
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export interface DetectMediaOptions {
  resourceType?: string;
}

export function detectMediaType(
  rawUrl: string,
  contentType?: string,
  options?: DetectMediaOptions
): MediaType | null {
  if (!isHttpUrl(rawUrl)) {
    return null;
  }

  const ext = getPathnameExtension(rawUrl);
  const normalizedMime = contentType ? contentType.split(';')[0].trim().toLowerCase() : '';

  // 1. Check HLS playlists first (playlists are routinely fetched via XHR/fetch)
  if (ext === '.m3u8' || ext === '.m3u' || HLS_CONTENT_TYPES.includes(normalizedMime)) {
    return 'hls';
  }

  // 2. Reject segment / chunk URLs
  if (isSegmentUrl(rawUrl)) {
    return null;
  }

  // 3. Direct MP4/WebM playback in browsers uses <video> (resourceType 'media'),
  // whereas MSE players fetch fMP4 chunks via XHR/fetch ('xmlhttprequest').
  if (options?.resourceType === 'xmlhttprequest') {
    return null;
  }

  if (ext === '.mp4' || ext === '.m4v') {
    return 'mp4';
  }
  if (ext === '.webm') {
    return 'webm';
  }

  if (normalizedMime === 'video/mp4') {
    return 'mp4';
  }
  if (normalizedMime === 'video/webm') {
    return 'webm';
  }

  return null;
}

export function parseTotalBytesFromHeaders(
  contentLengthHeader?: string,
  contentRangeHeader?: string
): number | undefined {
  // Prefer total size from Content-Range: bytes 0-1023/104857600
  if (contentRangeHeader) {
    const match = contentRangeHeader.match(/\/(\d+)\s*$/);
    if (match) {
      const total = parseInt(match[1], 10);
      if (Number.isFinite(total) && total > 0) {
        return total;
      }
    }
  }
  if (contentLengthHeader) {
    const len = parseInt(contentLengthHeader, 10);
    if (Number.isFinite(len) && len >= 0) {
      return len;
    }
  }
  return undefined;
}

export function normalizeMediaUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function stripUrlHash(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function createMediaId(rawUrl: string): string {
  const normalized = normalizeMediaUrl(rawUrl);
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `m_${(hash >>> 0).toString(36)}`;
}

export function resolveRelativeUrl(target: string, baseUrl: string): string {
  const resolved = new URL(target.trim(), baseUrl).toString();
  if (!isHttpUrl(resolved)) {
    throw new Error(`非対応の URL スキームです: ${resolved}`);
  }
  return resolved;
}
