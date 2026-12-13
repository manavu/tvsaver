import { describe, expect, it } from 'vitest';
import { parseHexIv, parseM3u8, sequenceToIv } from '../src/offscreen/m3u8Parser';

describe('m3u8Parser', () => {
  it('parses master playlists, sorts variants by resolution, and flags separate audio renditions', () => {
    const master = `
#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",DEFAULT=YES,URI="audio/main.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480
480p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,AUDIO="aud"
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
/abs/720p/index.m3u8
`;
    const parsed = parseM3u8(master, 'https://cdn.example.com/hls/master.m3u8');
    expect(parsed.kind).toBe('master');
    if (parsed.kind !== 'master') return;

    expect(parsed.variants).toHaveLength(3);
    expect(parsed.variants[0]).toMatchObject({
      url: 'https://cdn.example.com/hls/1080p/index.m3u8',
      resolution: '1920x1080',
      bandwidth: 4500000,
      hasSeparateAudio: true,
      audioUrl: 'https://cdn.example.com/hls/audio/main.m3u8',
    });
    expect(parsed.variants[1].url).toBe('https://cdn.example.com/abs/720p/index.m3u8');
    expect(parsed.variants[1].hasSeparateAudio).toBeUndefined();
    expect(parsed.variants[2].url).toBe('https://cdn.example.com/hls/480p/index.m3u8');
  });

  it('parses media playlists with AES-128 key and sequence numbers', () => {
    const media = `
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-KEY:METHOD=AES-128,URI="enc.key",IV=0x0000000000000000000000000000000a
#EXTINF:6.0,
seg0.ts
#EXTINF:6.0,
seg1.ts
#EXT-X-ENDLIST
`;
    const parsed = parseM3u8(media, 'https://cdn.example.com/hls/720p/index.m3u8');
    expect(parsed.kind).toBe('media');
    if (parsed.kind !== 'media') return;

    expect(parsed.mediaSequence).toBe(10);
    expect(parsed.isFmp4).toBe(false);
    expect(parsed.unsupportedDrmMethod).toBeUndefined();
    expect(parsed.segments).toHaveLength(2);
    expect(parsed.segments[0]).toMatchObject({
      url: 'https://cdn.example.com/hls/720p/seg0.ts',
      sequence: 10,
      duration: 6,
    });
    expect(parsed.segments[0].key?.method).toBe('AES-128');
    expect(parsed.segments[0].key?.uri).toBe('https://cdn.example.com/hls/720p/enc.key');
    expect(parsed.segments[0].key?.iv?.[15]).toBe(0x0a);
    expect(parsed.segments[1].sequence).toBe(11);
  });

  it('parses fMP4 playlists with encrypted EXT-X-MAP and sequential EXT-X-BYTERANGE', () => {
    const media = `
#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="init.key"
#EXT-X-MAP:URI="main.mp4",BYTERANGE="800@0"
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000@800
main.mp4
#EXT-X-DISCONTINUITY
#EXTINF:4.0,
#EXT-X-BYTERANGE:1200
main.mp4
`;
    const parsed = parseM3u8(media, 'https://cdn.example.com/fmp4/index.m3u8');
    expect(parsed.kind).toBe('media');
    if (parsed.kind !== 'media') return;

    expect(parsed.isFmp4).toBe(true);
    expect(parsed.hasDiscontinuity).toBe(true);
    expect(parsed.initSegmentUrl).toBe('https://cdn.example.com/fmp4/main.mp4');
    expect(parsed.initSegment?.byteRange).toEqual({ length: 800, offset: 0 });
    expect(parsed.initSegment?.key?.method).toBe('AES-128');
    expect(parsed.segments[0].byteRange).toEqual({ length: 1000, offset: 800 });
    expect(parsed.segments[1].byteRange).toEqual({ length: 1200, offset: 1800 });
    expect(parsed.segments[1].discontinuity).toBe(true);
  });

  it('flags unsupported DRM methods including SAMPLE-AES and non-identity KEYFORMAT', () => {
    const sampleAes = `
#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"
#EXTINF:4.0,
seg0.ts
`;
    const parsed1 = parseM3u8(sampleAes, 'https://cdn.example.com/drm/index.m3u8');
    expect(parsed1.kind === 'media' && parsed1.unsupportedDrmMethod).toBe('SAMPLE-AES');

    const widevine = `
#EXTM3U
#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",URI="https://cdn.example.com/wv"
#EXTINF:4.0,
seg0.ts
`;
    const parsed2 = parseM3u8(widevine, 'https://cdn.example.com/drm/index.m3u8');
    expect(parsed2.kind === 'media' && parsed2.unsupportedDrmMethod).toBe(
      'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed'
    );
  });

  it('converts hex IV and sequence number to 16-byte big-endian IV and rejects malformed hex', () => {
    const hexIv = parseHexIv('0x1234');
    expect(hexIv).toHaveLength(16);
    expect(hexIv[14]).toBe(0x12);
    expect(hexIv[15]).toBe(0x34);

    expect(() => parseHexIv('0xZZZZ')).toThrow();

    const seqIv = sequenceToIv(258);
    expect(seqIv[14]).toBe(1);
    expect(seqIv[15]).toBe(2);
  });

  it('deduplicates redundant CDN backup variants and disambiguates codec/audio differences', () => {
    const master = `
#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-cdn1",NAME="Main",LANGUAGE="ja",DEFAULT=YES,URI="https://cdn1.example.com/audio.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-cdn2",NAME="Main",LANGUAGE="ja",DEFAULT=YES,URI="https://cdn2.example.com/audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4800000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud-cdn1"
https://cdn1.example.com/1080p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4800000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud-cdn2"
https://cdn2.example.com/1080p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud-cdn1"
https://cdn1.example.com/720p-h264.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1280x720,CODECS="hvc1.1.6.L120.90,mp4a.40.2",AUDIO="aud-cdn1"
https://cdn1.example.com/720p-hevc.m3u8
`;
    const parsed = parseM3u8(master, 'https://manifest.example.com/manifest.m3u8');
    expect(parsed.kind).toBe('master');
    if (parsed.kind !== 'master') return;

    // 1080p CDN2 backup is deduplicated; 720p H.264 & HEVC are both kept with disambiguating labels
    expect(parsed.variants).toHaveLength(3);
    expect(parsed.variants[0]).toMatchObject({
      url: 'https://cdn1.example.com/1080p.m3u8',
      label: '1080p · 4.8 Mbps (音声合成)',
    });
    expect(parsed.variants[1].label).toBe('720p · 3.2 Mbps · H.264 (音声合成)');
    expect(parsed.variants[2].label).toBe('720p · 3.2 Mbps · HEVC (音声合成)');
  });
});
