import { describe, expect, it } from 'vitest';
import { mergeFmp4Streams } from '../src/offscreen/fmp4Merger';
import { buildMuxedVideoAudioBlob } from '../src/offscreen/muxer';

function writeU32(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function readU32(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function box(type: string, payload: Uint8Array | Uint8Array[]): Uint8Array {
  const parts = Array.isArray(payload) ? payload : [payload];
  const len = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(8 + len);
  writeU32(out, 0, 8 + len);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  let pos = 8;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(len);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function makeSyntheticInit(trackId: number, timescale: number): Uint8Array {
  const ftyp = box('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]));

  const mvhdPayload = new Uint8Array(100); // version 0
  writeU32(mvhdPayload, 12, timescale);
  writeU32(mvhdPayload, 16, 12345); // non-zero duration to verify zeroing
  writeU32(mvhdPayload, 96, trackId + 1);
  const mvhd = box('mvhd', mvhdPayload);

  const tkhdPayload = new Uint8Array(84); // version 0
  writeU32(tkhdPayload, 12, trackId);
  const tkhd = box('tkhd', tkhdPayload);

  const mdhdPayload = new Uint8Array(24); // version 0
  writeU32(mdhdPayload, 12, timescale);
  const mdhd = box('mdhd', mdhdPayload);
  const mdia = box('mdia', [mdhd]);
  const trak = box('trak', [tkhd, mdia]);

  const trexPayload = new Uint8Array(24);
  writeU32(trexPayload, 4, trackId);
  writeU32(trexPayload, 8, 1);
  const mvex = box('mvex', [box('trex', trexPayload)]);

  const moov = box('moov', [mvhd, trak, mvex]);
  return concat([ftyp, moov]);
}

function makeSyntheticFragment(
  trackId: number,
  seqNum: number,
  baseDecodeTime: number,
  payloadByte: number
): Uint8Array {
  const mfhdPayload = new Uint8Array(8);
  writeU32(mfhdPayload, 4, seqNum);
  const mfhd = box('mfhd', mfhdPayload);

  const tfhdPayload = new Uint8Array(8);
  writeU32(tfhdPayload, 4, trackId);
  const tfhd = box('tfhd', tfhdPayload);

  const tfdtPayload = new Uint8Array(8); // version 0
  writeU32(tfdtPayload, 4, baseDecodeTime);
  const tfdt = box('tfdt', tfdtPayload);

  const traf = box('traf', [tfhd, tfdt]);
  const moof = box('moof', [mfhd, traf]);
  const mdat = box('mdat', new Uint8Array([payloadByte, payloadByte]));
  return concat([moof, mdat]);
}

function parseTopBoxes(buf: Uint8Array): Array<{ type: string; data: Uint8Array }> {
  const res: Array<{ type: string; data: Uint8Array }> = [];
  let pos = 0;
  while (pos + 8 <= buf.byteLength) {
    const size = readU32(buf, pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    res.push({ type, data: buf.subarray(pos + 8, pos + size) });
    pos += size;
  }
  return res;
}

describe('fmp4Merger', () => {
  it('merges video and audio fMP4 streams with distinct track IDs, interleaved fragments, and preserved A/V offset', () => {
    // Both tracks originally have track_ID = 1, same timeline epoch around 10.0s
    const vInit = makeSyntheticInit(1, 90000);
    const aInit = makeSyntheticInit(1, 48000);

    // Video starts at 10.0s (900000) and 12.0s (1080000)
    const vFrags = [
      makeSyntheticFragment(1, 1, 900000, 0xaa),
      makeSyntheticFragment(1, 2, 1080000, 0xab),
    ];
    // Audio starts at 10.5s (504000) and 11.5s (552000)
    const aFrags = [
      makeSyntheticFragment(1, 1, 504000, 0xbb),
      makeSyntheticFragment(1, 2, 552000, 0xbc),
    ];

    const mergedParts = mergeFmp4Streams(
      { initSegment: vInit, fragments: vFrags },
      { initSegment: aInit, fragments: aFrags }
    );
    expect(mergedParts).not.toBeNull();
    const combined = concat(mergedParts!);

    const top = parseTopBoxes(combined);
    expect(top[0].type).toBe('ftyp');
    expect(top[1].type).toBe('moov');

    // Inspect moov children
    const moovChildren = parseTopBoxes(top[1].data);
    const mvhd = moovChildren.find((b) => b.type === 'mvhd')!;
    const traks = moovChildren.filter((b) => b.type === 'trak');
    const mvex = moovChildren.find((b) => b.type === 'mvex')!;
    expect(readU32(mvhd.data, 16)).toBe(0); // duration zeroed
    expect(readU32(mvhd.data, 96)).toBe(3); // next_track_ID = 3
    expect(traks).toHaveLength(2);

    // Check tkhd track IDs are 1 (video) and 2 (audio)
    const vTkhd = parseTopBoxes(traks[0].data).find((b) => b.type === 'tkhd')!;
    const aTkhd = parseTopBoxes(traks[1].data).find((b) => b.type === 'tkhd')!;
    expect(readU32(vTkhd.data, 12)).toBe(1);
    expect(readU32(aTkhd.data, 12)).toBe(2);

    // Check mvex has trex for track 1 and 2
    const trexes = parseTopBoxes(mvex.data).filter((b) => b.type === 'trex');
    expect(trexes).toHaveLength(2);
    expect(readU32(trexes[0].data, 4)).toBe(1);
    expect(readU32(trexes[1].data, 4)).toBe(2);

    // Check chronological interleaving: v(0.0s), a(0.5s), a(1.5s), v(2.0s)
    const moofs = top.filter((b) => b.type === 'moof');
    const mdats = top.filter((b) => b.type === 'mdat');
    expect(moofs).toHaveLength(4);
    expect(mdats).toHaveLength(4);
    expect(mdats.map((m) => m.data[0])).toEqual([0xaa, 0xbb, 0xbc, 0xab]);

    // Check sequence numbers 1..4 and track IDs [1, 2, 2, 1] and normalized tfdt
    const expectedTrackIds = [1, 2, 2, 1];
    const expectedTfdts = [0, 24000, 72000, 180000];
    moofs.forEach((moof, idx) => {
      const children = parseTopBoxes(moof.data);
      const mfhd = children.find((b) => b.type === 'mfhd')!;
      const traf = children.find((b) => b.type === 'traf')!;
      const trafChildren = parseTopBoxes(traf.data);
      const tfhd = trafChildren.find((b) => b.type === 'tfhd')!;
      const tfdt = trafChildren.find((b) => b.type === 'tfdt')!;
      expect(readU32(mfhd.data, 4)).toBe(idx + 1);
      expect(readU32(tfhd.data, 4)).toBe(expectedTrackIds[idx]);
      expect(readU32(tfdt.data, 4)).toBe(expectedTfdts[idx]);
    });
  });

  it('muxes fMP4 video with raw ADTS AAC audio into a single MP4 without warning', async () => {
    const vInit = makeSyntheticInit(1, 90000);
    const vFrag = makeSyntheticFragment(1, 1, 0, 0xaa);
    // Minimal 11-byte ADTS AAC frame (44.1kHz stereo AAC-LC)
    const adtsFrame = new Uint8Array([
      0xff, 0xf1, 0x50, 0x80, 0x01, 0x7f, 0xfc, 0x21, 0x10, 0x04, 0x60,
    ]);

    const res = buildMuxedVideoAudioBlob({
      videoSegments: [vInit, vFrag],
      videoIsFmp4: true,
      audioSegments: [adtsFrame],
      audioIsFmp4: false,
      outputFormat: 'mp4',
    });

    expect(res.extension).toBe('mp4');
    expect(res.warningMessage).toBeUndefined();
    const bytes = new Uint8Array(await res.blob.arrayBuffer());
    const top = parseTopBoxes(bytes);
    expect(top[0].type).toBe('ftyp');
    expect(top[1].type).toBe('moov');
    const traks = parseTopBoxes(top[1].data).filter((b) => b.type === 'trak');
    expect(traks).toHaveLength(2);
  });

  it('warns and saves video-only when TS output is requested for separate-audio stream', () => {
    const dummyTs = new Uint8Array(188);
    dummyTs[0] = 0x47;
    const res = buildMuxedVideoAudioBlob({
      videoSegments: [dummyTs],
      videoIsFmp4: false,
      audioSegments: [dummyTs],
      audioIsFmp4: false,
      outputFormat: 'ts',
    });

    expect(res.extension).toBe('ts');
    expect(res.warningMessage).toContain('MP4');
  });

  it('sets default-base-is-moof flag and rebases tfdt monotonically across PTS discontinuity', () => {
    const vInit = makeSyntheticInit(1, 90000);
    const aInit = makeSyntheticInit(1, 48000);

    // Helper with trun sample duration so discontinuity rebasing knows fragment duration
    const makeFragWithDur = (
      trackId: number,
      seqNum: number,
      baseDecodeTime: number,
      sampleDuration: number,
      payloadByte: number
    ): Uint8Array => {
      const mfhdPayload = new Uint8Array(8);
      writeU32(mfhdPayload, 4, seqNum);
      const tfhdPayload = new Uint8Array(8);
      tfhdPayload[3] = 0x3a; // flags like mux.js (no default-base-is-moof)
      writeU32(tfhdPayload, 4, trackId);
      const tfdtPayload = new Uint8Array(8);
      writeU32(tfdtPayload, 4, baseDecodeTime);
      // trun with flags=0x000100 (sample-duration-present), 1 sample
      const trunPayload = new Uint8Array(12);
      trunPayload[2] = 0x01;
      writeU32(trunPayload, 4, 1);
      writeU32(trunPayload, 8, sampleDuration);

      const traf = box('traf', [
        box('tfhd', tfhdPayload),
        box('tfdt', tfdtPayload),
        box('trun', trunPayload),
      ]);
      const moof = box('moof', [box('mfhd', mfhdPayload), traf]);
      const mdat = box('mdat', new Uint8Array([payloadByte, payloadByte]));
      return concat([moof, mdat]);
    };

    // Video has a discontinuity where PTS resets to 0 after a 2s (180000) fragment
    const vFrags = [
      makeFragWithDur(1, 1, 900000, 180000, 0x11),
      makeFragWithDur(1, 2, 0, 180000, 0x12),
    ];
    const aFrags = [
      makeFragWithDur(1, 1, 480000, 96000, 0x21),
      makeFragWithDur(1, 2, 0, 96000, 0x22),
    ];

    const mergedParts = mergeFmp4Streams(
      { initSegment: vInit, fragments: vFrags },
      { initSegment: aInit, fragments: aFrags }
    );
    expect(mergedParts).not.toBeNull();
    const combined = concat(mergedParts!);
    const moofs = parseTopBoxes(combined).filter((b) => b.type === 'moof');
    expect(moofs).toHaveLength(4);

    // Every tfhd must have default-base-is-moof (0x020000) set
    for (const moof of moofs) {
      const traf = parseTopBoxes(moof.data).find((b) => b.type === 'traf')!;
      const tfhd = parseTopBoxes(traf.data).find((b) => b.type === 'tfhd')!;
      expect((tfhd.data[1] & 0x02) !== 0).toBe(true);
    }

    // Second video fragment should be rebased to 180000 (2.0s), second audio to 96000 (2.0s)
    const videoTfdts: number[] = [];
    const audioTfdts: number[] = [];
    for (const moof of moofs) {
      const traf = parseTopBoxes(moof.data).find((b) => b.type === 'traf')!;
      const trafChildren = parseTopBoxes(traf.data);
      const tfhd = trafChildren.find((b) => b.type === 'tfhd')!;
      const tfdt = trafChildren.find((b) => b.type === 'tfdt')!;
      const tid = readU32(tfhd.data, 4);
      const t = readU32(tfdt.data, 4);
      if (tid === 1) videoTfdts.push(t);
      if (tid === 2) audioTfdts.push(t);
    }
    expect(videoTfdts).toEqual([0, 180000]);
    expect(audioTfdts).toEqual([0, 96000]);
  });

  it('muxes audio MPEG-TS whose PMT declares both video and audio PIDs (remux: false)', async () => {
    const makeTsPkt = (pid: number, payload: Uint8Array, pusi: boolean, afLen = 0): Uint8Array => {
      const pkt = new Uint8Array(188);
      pkt.fill(0xff);
      pkt[0] = 0x47;
      pkt[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
      pkt[2] = pid & 0xff;
      pkt[3] = afLen > 0 ? 0x30 : 0x10;
      let off = 4;
      if (afLen > 0) {
        pkt[off++] = afLen - 1;
        if (afLen > 1) pkt[off++] = 0x00;
        off = 4 + afLen;
      }
      pkt.set(payload, off);
      return pkt;
    };

    const pat = new Uint8Array([
      0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xe1, 0x00, 0, 0, 0, 0,
    ]);
    const pmtBoth = new Uint8Array([
      0x00, 0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x01, 0xf0, 0x00,
      0x1b, 0xe1, 0x01, 0xf0, 0x00,
      0x0f, 0xe1, 0x02, 0xf0, 0x00,
      0, 0, 0, 0,
    ]);
    const adts = [0xff, 0xf1, 0x50, 0x80, 0x01, 0x7f, 0xfc, 0x21, 0x10, 0x04, 0x60];
    const pes = new Uint8Array([
      0x00, 0x00, 0x01, 0xc0, 0x00, 8 + adts.length, 0x80, 0x80, 0x05, 0x21, 0x00, 0x05, 0x7e, 0x41,
      ...adts,
    ]);
    const audioTs = concat([
      makeTsPkt(0x0000, pat, true),
      makeTsPkt(0x0100, pmtBoth, true),
      makeTsPkt(0x0102, pes, true, 184 - pes.length),
    ]);

    const vInit = makeSyntheticInit(1, 90000);
    const vFrag = makeSyntheticFragment(1, 1, 90000, 0xaa);

    const res = buildMuxedVideoAudioBlob({
      videoSegments: [vInit, vFrag],
      videoIsFmp4: true,
      audioSegments: [audioTs],
      audioIsFmp4: false,
      outputFormat: 'mp4',
    });

    expect(res.extension).toBe('mp4');
    expect(res.warningMessage).toBeUndefined();
    const bytes = new Uint8Array(await res.blob.arrayBuffer());
    const top = parseTopBoxes(bytes);
    const traks = parseTopBoxes(top[1].data).filter((b) => b.type === 'trak');
    expect(traks).toHaveLength(2);
  });
});
