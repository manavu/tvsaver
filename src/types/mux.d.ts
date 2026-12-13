declare module 'mux.js' {
  interface TransmuxerSegment {
    type?: 'video' | 'audio' | 'combined';
    initSegment: Uint8Array;
    data: Uint8Array;
  }

  interface TransmuxerTrackInfo {
    hasAudio: boolean;
    hasVideo: boolean;
  }

  class Transmuxer {
    constructor(options?: {
      remux?: boolean;
      keepOriginalTimestamps?: boolean;
      baseMediaDecodeTime?: number;
    });
    on(event: 'data', handler: (segment: TransmuxerSegment) => void): void;
    on(event: 'trackinfo', handler: (info: TransmuxerTrackInfo) => void): void;
    on(event: 'done', handler: () => void): void;
    push(data: Uint8Array): void;
    flush(): void;
  }

  interface AdtsPacket {
    type: 'audio';
    data: Uint8Array;
    pts: number;
    dts: number;
  }

  interface AudioTrackDescriptor {
    type: 'audio';
    id: number;
    timelineStartInfo: { baseMediaDecodeTime: number };
    samplerate?: number;
    channelcount?: number;
    audioobjecttype?: number;
  }

  class AdtsStream {
    constructor(handlePartial?: boolean);
    pipe<T>(dest: T): T;
    push(packet: AdtsPacket): void;
    flush(): void;
  }

  class AudioSegmentStream {
    constructor(
      track: AudioTrackDescriptor,
      options?: { keepOriginalTimestamps?: boolean }
    );
    on(
      event: 'data',
      handler: (segment: { track: AudioTrackDescriptor; boxes: Uint8Array }) => void
    ): void;
    flush(): void;
  }

  const muxjs: {
    codecs: {
      Adts: typeof AdtsStream;
    };
    mp4: {
      Transmuxer: typeof Transmuxer;
      AudioSegmentStream: typeof AudioSegmentStream;
      generator: {
        initSegment(tracks: AudioTrackDescriptor[]): Uint8Array;
      };
    };
  };

  export default muxjs;
}
