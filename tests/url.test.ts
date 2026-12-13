import { describe, expect, it } from 'vitest';
import {
  createMediaId,
  detectMediaType,
  isSegmentUrl,
  normalizeMediaUrl,
  parseTotalBytesFromHeaders,
  resolveRelativeUrl,
} from '../src/shared/url';

describe('url utilities', () => {
  it('detects media types from URL extensions', () => {
    expect(detectMediaType('https://cdn.example.com/video/master.m3u8?token=123')).toBe('hls');
    expect(detectMediaType('https://cdn.example.com/files/movie.mp4')).toBe('mp4');
    expect(detectMediaType('https://cdn.example.com/files/clip.webm')).toBe('webm');
  });

  it('detects media types from Content-Type when extension is missing', () => {
    expect(
      detectMediaType(
        'https://cdn.example.com/stream?id=42',
        'application/vnd.apple.mpegurl; charset=utf-8',
        { resourceType: 'xmlhttprequest' }
      )
    ).toBe('hls');
    expect(
      detectMediaType('https://cdn.example.com/play?id=42', 'video/mp4', {
        resourceType: 'media',
      })
    ).toBe('mp4');
    expect(
      detectMediaType('https://cdn.example.com/play?id=42', 'video/webm', {
        resourceType: 'media',
      })
    ).toBe('webm');
  });

  it('rejects fMP4 / LL-HLS chunks and XHR-fetched MP4 fragments to prevent infinite list growth', () => {
    // Real-world live fMP4 chunk pattern observed on media-hls.*
    expect(
      detectMediaType(
        'https://media-hls.example.com/232208681_240p_h264_0042.mp4',
        'video/mp4',
        { resourceType: 'xmlhttprequest' }
      )
    ).toBeNull();
    expect(
      isSegmentUrl('https://media-hls.example.com/232208681_240p_h264_0042.mp4')
    ).toBe(true);

    // XHR-fetched MP4 range/segments from MSE players are ignored while HLS playlists pass
    expect(
      detectMediaType('https://cdn.example.com/video/frag.mp4', 'video/mp4', {
        resourceType: 'xmlhttprequest',
      })
    ).toBeNull();
    expect(
      detectMediaType('https://cdn.example.com/video/index.m3u8', 'application/x-mpegurl', {
        resourceType: 'xmlhttprequest',
      })
    ).toBe('hls');

    // LL-HLS query params and CMAF chunk filenames
    expect(isSegmentUrl('https://cdn.example.com/stream.mp4?_HLS_msn=102&_HLS_part=1')).toBe(true);
    expect(isSegmentUrl('https://cdn.example.com/video/seg-0012.mp4')).toBe(true);
    expect(isSegmentUrl('https://cdn.example.com/video/init.mp4')).toBe(true);
    expect(isSegmentUrl('https://cdn.example.com/video/chunk1.cmfv')).toBe(true);
  });

  it('ignores segment URLs and non-http URLs', () => {
    expect(isSegmentUrl('https://cdn.example.com/seg-001.ts')).toBe(true);
    expect(detectMediaType('https://cdn.example.com/seg-001.ts')).toBeNull();
    expect(detectMediaType('https://cdn.example.com/chunk-001.m4s')).toBeNull();
    expect(detectMediaType('blob:https://player.example.com/abc-123')).toBeNull();
  });

  it('extracts total file size from Content-Range before Content-Length', () => {
    expect(parseTotalBytesFromHeaders('65536', 'bytes 0-65535/157286400')).toBe(157286400);
    expect(parseTotalBytesFromHeaders('2097152', undefined)).toBe(2097152);
    expect(parseTotalBytesFromHeaders(undefined, undefined)).toBeUndefined();
  });

  it('normalizes URLs by stripping hash and creates deterministic IDs', () => {
    const a = normalizeMediaUrl('https://cdn.example.com/v.mp4#t=10');
    const b = normalizeMediaUrl('https://cdn.example.com/v.mp4');
    expect(a).toBe(b);
    expect(createMediaId('https://cdn.example.com/v.mp4#t=10')).toBe(
      createMediaId('https://cdn.example.com/v.mp4')
    );
  });

  it('resolves relative HTTP(S) URLs and rejects unsafe schemes', () => {
    expect(resolveRelativeUrl('720p/index.m3u8', 'https://cdn.example.com/hls/master.m3u8')).toBe(
      'https://cdn.example.com/hls/720p/index.m3u8'
    );
    expect(resolveRelativeUrl('/keys/enc.key', 'https://cdn.example.com/hls/720p/index.m3u8')).toBe(
      'https://cdn.example.com/keys/enc.key'
    );
    expect(() =>
      resolveRelativeUrl('file:///etc/passwd', 'https://cdn.example.com/hls/index.m3u8')
    ).toThrow();
    expect(() =>
      resolveRelativeUrl('chrome-extension://abcd/secret', 'https://cdn.example.com/hls/index.m3u8')
    ).toThrow();
  });
});
