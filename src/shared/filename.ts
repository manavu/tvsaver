import type { MediaType, OutputFormat } from './types';

const ILLEGAL_FILENAME_CHARS =
  /[<>:"/\\|?*\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const WINDOWS_RESERVED_BASENAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_BASENAME_LENGTH = 110;

export function sanitizeBasename(rawTitle: string): string {
  let cleaned = rawTitle
    .replace(ILLEGAL_FILENAME_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();

  if (cleaned.length > MAX_BASENAME_LENGTH) {
    cleaned = cleaned
      .slice(0, MAX_BASENAME_LENGTH)
      .trim()
      .replace(/^\.+|\.+$/g, '')
      .trim();
  }

  if (!cleaned) {
    return `video_${formatTimestamp(new Date())}`;
  }

  if (WINDOWS_RESERVED_BASENAME.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }

  return cleaned;
}

export function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '_',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

export function buildDownloadFilename(
  rawTitle: string,
  mediaType: MediaType,
  options?: {
    resolution?: string;
    outputFormat?: OutputFormat;
  }
): string {
  const ext =
    mediaType === 'hls'
      ? (options?.outputFormat ?? 'mp4')
      : mediaType;

  // Strip matching trailing extension if user already typed it
  const stripped = rawTitle.replace(/\.(mp4|webm|ts|m3u8)$/i, '');
  let base = sanitizeBasename(stripped);

  if (options?.resolution) {
    const heightMatch = options.resolution.match(/x(\d+)/i);
    const qualityTag = heightMatch ? `${heightMatch[1]}p` : options.resolution;
    if (!base.toLowerCase().includes(qualityTag.toLowerCase())) {
      base = `${base}_${qualityTag}`;
    }
  }

  return `${base}.${ext}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unitIdx]}`;
}
