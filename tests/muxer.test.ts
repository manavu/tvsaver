import { describe, expect, it } from 'vitest';
import { buildVideoBlob, inspectTsCodecs } from '../src/offscreen/muxer';

function makeTsPacket(pid: number, payload: number[], pusi = true): Uint8Array {
  const pkt = new Uint8Array(188);
  pkt.fill(0xff);
  pkt[0] = 0x47;
  pkt[1] = ((pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f)) & 0xff;
  pkt[2] = pid & 0xff;
  pkt[3] = 0x10; // Payload only
  let offset = 4;
  if (pusi) {
    pkt[offset++] = 0x00; // PSI pointer_field = 0
  }
  for (let i = 0; i < payload.length && offset + i < 188; i++) {
    pkt[offset + i] = payload[i];
  }
  return pkt;
}

function buildSyntheticPatPmtTs(streamTypes: number[]): Uint8Array {
  // PAT pointing program 1 -> PMT PID 0x0100
  const patSection = [
    0x00, // table_id = PAT
    0xb0,
    0x0d, // section_length = 13
    0x00,
    0x01, // transport_stream_id
    0xc1, // version 0, current_next_indicator = 1
    0x00,
    0x00,
    0x00,
    0x01, // program_number = 1
    0xe1,
    0x00, // PMT PID = 0x0100
    0x00,
    0x00,
    0x00,
    0x00, // dummy CRC
  ];

  const esEntries: number[] = [];
  streamTypes.forEach((st, idx) => {
    const esPid = 0x0101 + idx;
    esEntries.push(st, 0xe0 | ((esPid >> 8) & 0x1f), esPid & 0xff, 0xf0, 0x00);
  });

  const pmtSectionLength = 9 + esEntries.length + 4;
  const pmtSection = [
    0x02, // table_id = PMT
    0xb0 | ((pmtSectionLength >> 8) & 0x0f),
    pmtSectionLength & 0xff,
    0x00,
    0x01, // program_number = 1
    0xc1,
    0x00,
    0x00,
    0xe1,
    0x01, // PCR PID
    0xf0,
    0x00, // program_info_length = 0
    ...esEntries,
    0x00,
    0x00,
    0x00,
    0x00, // dummy CRC
  ];

  const patPkt = makeTsPacket(0x0000, patSection, true);
  const pmtPkt = makeTsPacket(0x0100, pmtSection, true);
  const combined = new Uint8Array(376);
  combined.set(patPkt, 0);
  combined.set(pmtPkt, 188);
  return combined;
}

describe('muxer', () => {
  it('detects H.264 + AAC vs unsupported HEVC/AC-3 streams in MPEG-TS PMT', () => {
    const h264Aac = buildSyntheticPatPmtTs([0x1b, 0x0f]);
    expect(inspectTsCodecs(h264Aac)).toEqual({
      hasH264Video: true,
      hasAdtsAudio: true,
      unsupportedStreamTypes: [],
    });

    const hevcAac = buildSyntheticPatPmtTs([0x24, 0x0f]);
    expect(inspectTsCodecs(hevcAac)).toEqual({
      hasH264Video: false,
      hasAdtsAudio: true,
      unsupportedStreamTypes: [0x24],
    });
  });

  it('falls back to lossless .ts when MPEG-TS contains unsupported HEVC video', () => {
    const hevcTs = buildSyntheticPatPmtTs([0x24, 0x0f]);
    const res = buildVideoBlob([hevcTs], {
      isFmp4: false,
      outputFormat: 'mp4',
    });
    expect(res.extension).toBe('ts');
    expect(res.blob.size).toBe(hevcTs.byteLength);
    expect(res.warningMessage).toContain('.ts');
  });

  it('falls back to .ts when stream has #EXT-X-DISCONTINUITY', () => {
    const ts = buildSyntheticPatPmtTs([0x1b, 0x0f]);
    const res = buildVideoBlob([ts], {
      isFmp4: false,
      outputFormat: 'mp4',
      hasDiscontinuity: true,
    });
    expect(res.extension).toBe('ts');
    expect(res.warningMessage).toContain('EXT-X-DISCONTINUITY');
  });

  it('concatenates fMP4 segments directly into video/mp4 without remuxing', () => {
    const init = new Uint8Array([1, 2, 3, 4]);
    const seg = new Uint8Array([5, 6, 7, 8]);
    const res = buildVideoBlob([init, seg], {
      isFmp4: true,
      outputFormat: 'mp4',
    });
    expect(res.extension).toBe('mp4');
    expect(res.blob.size).toBe(8);
  });
});
