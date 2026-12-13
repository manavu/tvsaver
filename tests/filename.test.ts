import { describe, expect, it } from 'vitest';
import { buildDownloadFilename, formatBytes, sanitizeBasename } from '../src/shared/filename';

describe('filename utilities', () => {
  it('sanitizes illegal characters, Bidi control chars, and collapses whitespace', () => {
    expect(sanitizeBasename('  My:Video / Test? * \u202E"2026"  ')).toBe('My Video Test 2026');
  });

  it('escapes Windows reserved device names and removes trailing dots after truncation', () => {
    expect(sanitizeBasename('AUX')).toBe('_AUX');
    expect(sanitizeBasename('com1')).toBe('_com1');

    const longWithDotAt110 = `${'a'.repeat(109)}.extra`;
    const result = sanitizeBasename(longWithDotAt110);
    expect(result.endsWith('.')).toBe(false);
    expect(result.length).toBe(109);
  });

  it('falls back to timestamp when title is empty', () => {
    expect(sanitizeBasename('   ...   ')).toMatch(/^video_\d{8}_\d{6}$/);
  });

  it('builds filenames with quality tag and extension', () => {
    expect(
      buildDownloadFilename('Sample Title', 'hls', {
        resolution: '1920x1080',
        outputFormat: 'mp4',
      })
    ).toBe('Sample Title_1080p.mp4');

    expect(buildDownloadFilename('clip.mp4', 'mp4')).toBe('clip.mp4');

    expect(
      buildDownloadFilename('Stream 720p', 'hls', {
        resolution: '1280x720',
        outputFormat: 'ts',
      })
    ).toBe('Stream 720p.ts');
  });

  it('formats byte sizes cleanly', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});
