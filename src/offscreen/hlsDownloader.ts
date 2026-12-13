import { safeNotify, sendRuntimeMessage } from '../shared/messaging';
import type { HlsVariant, OutputFormat } from '../shared/types';
import {
  type HlsByteRange,
  type HlsKeyInfo,
  type ParsedMediaPlaylist,
  parseM3u8,
  sequenceToIv,
} from './m3u8Parser';
import { buildMuxedVideoAudioBlob, buildVideoBlob } from './muxer';

const MAX_CONCURRENCY = 5;
const MAX_RETRIES = 3;
const FETCH_TIMEOUT_MS = 25_000;

const activeControllers = new Map<string, AbortController>();

class FatalHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'FatalHttpError';
    this.status = status;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchWithRetry(
  url: string,
  signal: AbortSignal,
  byteRange?: HlsByteRange
): Promise<Uint8Array> {
  let lastError: unknown;
  const headers: Record<string, string> | undefined = byteRange
    ? { Range: `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}` }
    : undefined;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    try {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
      const res = await fetch(url, {
        signal: requestSignal,
        credentials: 'include',
        headers,
      });

      if (res.ok) {
        const ab = await res.arrayBuffer();
        if (byteRange && res.status === 200 && ab.byteLength >= byteRange.offset + byteRange.length) {
          return new Uint8Array(ab, byteRange.offset, byteRange.length);
        }
        return new Uint8Array(ab);
      }

      if (res.status === 401 || res.status === 403 || res.status === 410) {
        throw new FatalHttpError(
          res.status,
          `サーバーがアクセスを拒否しました (HTTP ${res.status})。URL の有効期限切れの可能性があります。ページを再読み込みして動画を再生してください。`
        );
      }
      lastError = new Error(`HTTP ${res.status} (${url})`);
    } catch (err) {
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (err instanceof FatalHttpError) {
        throw err;
      }
      if (err instanceof DOMException && err.name === 'TimeoutError') {
        lastError = new Error(`通信がタイムアウトしました (${url})`);
      } else {
        lastError = err;
      }
    }

    if (attempt < MAX_RETRIES - 1) {
      await sleep(500 * Math.pow(2, attempt), signal);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('通信に失敗しました');
}

async function fetchTextWithRetry(
  url: string,
  signal: AbortSignal
): Promise<{ text: string; finalUrl: string }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    try {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
      const res = await fetch(url, {
        signal: requestSignal,
        credentials: 'include',
      });
      if (res.ok) {
        const text = await res.text();
        return { text, finalUrl: res.url || url };
      }
      if (res.status === 401 || res.status === 403 || res.status === 410) {
        throw new FatalHttpError(
          res.status,
          `サーバーがアクセスを拒否しました (HTTP ${res.status})。URL の有効期限切れの可能性があります。ページを再読み込みして動画を再生してください。`
        );
      }
      lastError = new Error(`HTTP ${res.status} (${url})`);
    } catch (err) {
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (err instanceof FatalHttpError) {
        throw err;
      }
      lastError = err;
    }
    if (attempt < MAX_RETRIES - 1) {
      await sleep(500 * Math.pow(2, attempt), signal);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('プレイリストの取得に失敗しました');
}

export async function resolveHlsVariants(url: string): Promise<HlsVariant[]> {
  const controller = new AbortController();
  const { text, finalUrl } = await fetchTextWithRetry(url, controller.signal);
  const parsed = parseM3u8(text, finalUrl);
  if (parsed.kind === 'master') {
    return parsed.variants;
  }
  return [];
}

function getCryptoKey(
  keyInfo: HlsKeyInfo,
  cache: Map<string, Promise<CryptoKey>>,
  signal: AbortSignal
): Promise<CryptoKey> {
  if (!keyInfo.uri) {
    return Promise.reject(new Error('AES-128 復号鍵の URI が見つかりません'));
  }
  const uri = keyInfo.uri;
  const existing = cache.get(uri);
  if (existing) return existing;

  const promise = (async () => {
    const rawKey = await fetchWithRetry(uri, signal);
    if (rawKey.byteLength !== 16) {
      throw new Error(
        `AES-128 復号鍵のサイズが不正です (${rawKey.byteLength} bytes, 期待値: 16 bytes)`
      );
    }
    const keyCopy = new Uint8Array(16);
    keyCopy.set(rawKey);
    return crypto.subtle.importKey('raw', keyCopy, { name: 'AES-CBC' }, false, ['decrypt']);
  })().catch((err) => {
    cache.delete(uri);
    throw err;
  });

  cache.set(uri, promise);
  return promise;
}

async function decryptIfNeeded(
  raw: Uint8Array,
  keyInfo: HlsKeyInfo | undefined,
  sequence: number,
  keyCache: Map<string, Promise<CryptoKey>>,
  signal: AbortSignal
): Promise<Uint8Array> {
  if (!keyInfo || keyInfo.method !== 'AES-128') {
    return raw;
  }
  const cryptoKey = await getCryptoKey(keyInfo, keyCache, signal);
  const iv = keyInfo.iv ?? sequenceToIv(sequence);
  const ivCopy = new Uint8Array(16);
  ivCopy.set(iv);
  const cipherCopy = new Uint8Array(raw.byteLength);
  cipherCopy.set(raw);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: ivCopy },
    cryptoKey,
    cipherCopy
  );
  return new Uint8Array(decrypted);
}

async function registerCrossDomainUrls(taskId: string, urls: string[]): Promise<void> {
  if (urls.length === 0) return;
  try {
    await sendRuntimeMessage({
      type: 'OFFSCREEN_ADD_DNR_DOMAINS',
      taskId,
      urls,
    });
  } catch {
    // Best effort header rule expansion
  }
}

export function cancelHlsDownload(taskId: string): void {
  const controller = activeControllers.get(taskId);
  if (controller) {
    controller.abort();
    activeControllers.delete(taskId);
  }
}

export async function startHlsDownload(
  taskId: string,
  playlistUrl: string,
  outputFormat: OutputFormat,
  explicitAudioUrl?: string
): Promise<void> {
  const controller = new AbortController();
  activeControllers.set(taskId, controller);
  const { signal } = controller;

  try {
    safeNotify({
      type: 'OFFSCREEN_PROGRESS',
      taskId,
      status: 'fetching_playlist',
      progress: 0,
      downloadedBytes: 0,
    });

    let separateAudioWarning: string | undefined;
    let audioPlaylistUrl = explicitAudioUrl;

    // 1. Fetch playlist (if master, automatically pick top variant)
    let { text, finalUrl } = await fetchTextWithRetry(playlistUrl, signal);
    let parsed = parseM3u8(text, finalUrl);

    if (parsed.kind === 'master') {
      if (parsed.variants.length === 0) {
        throw new Error('マスタープレイリストに再生可能な画質が含まれていません');
      }
      const best = parsed.variants[0];
      if (!audioPlaylistUrl && best.audioUrl) {
        audioPlaylistUrl = best.audioUrl;
      }
      await registerCrossDomainUrls(
        taskId,
        audioPlaylistUrl ? [best.url, audioPlaylistUrl] : [best.url]
      );
      const variantRes = await fetchTextWithRetry(best.url, signal);
      text = variantRes.text;
      finalUrl = variantRes.finalUrl;
      parsed = parseM3u8(text, finalUrl);
    }

    if (parsed.kind !== 'media') {
      throw new Error('メディアプレイリストの解析に失敗しました');
    }
    if (parsed.unsupportedDrmMethod) {
      throw new Error(
        `DRM 保護されたストリーム (${parsed.unsupportedDrmMethod}) のためダウンロード非対応です`
      );
    }
    if (parsed.segments.length === 0) {
      throw new Error('プレイリスト内に動画セグメントが見つかりませんでした');
    }

    // 1b. Fetch optional separate audio playlist when MP4 output is requested
    let audioPlaylist: ParsedMediaPlaylist | null = null;
    if (audioPlaylistUrl) {
      if (outputFormat === 'ts') {
        separateAudioWarning =
          'TS 形式では分離音声の合成に非対応のため、映像トラックのみ保存しました。音声付きで保存する場合は MP4 を選択してください。';
      } else {
        try {
          await registerCrossDomainUrls(taskId, [audioPlaylistUrl]);
          const audioRes = await fetchTextWithRetry(audioPlaylistUrl, signal);
          const parsedAudio = parseM3u8(audioRes.text, audioRes.finalUrl);
          if (parsedAudio.kind === 'media') {
            if (parsedAudio.unsupportedDrmMethod) {
              separateAudioWarning = `音声トラックが DRM (${parsedAudio.unsupportedDrmMethod}) で保護されているため、映像トラックのみ保存します。`;
            } else if (parsedAudio.segments.length > 0) {
              audioPlaylist = parsedAudio;
            }
          }
        } catch (audioErr) {
          if (signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          separateAudioWarning = `音声プレイリストの取得に失敗したため、映像トラックのみ保存します (${audioErr instanceof Error ? audioErr.message : '取得エラー'})。`;
        }
      }
    }

    // Expand DNR header rules across all discovered segment/init/key CDN hostnames
    const discoveredUrls: string[] = [];
    if (parsed.initSegment?.url) discoveredUrls.push(parsed.initSegment.url);
    for (const seg of parsed.segments) {
      discoveredUrls.push(seg.url);
      if (seg.key?.uri) discoveredUrls.push(seg.key.uri);
    }
    if (audioPlaylist) {
      if (audioPlaylist.initSegment?.url) discoveredUrls.push(audioPlaylist.initSegment.url);
      for (const seg of audioPlaylist.segments) {
        discoveredUrls.push(seg.url);
        if (seg.key?.uri) discoveredUrls.push(seg.key.uri);
      }
    }
    await registerCrossDomainUrls(taskId, discoveredUrls);

    // 2. Fetch optional init segments (fMP4)
    const videoSegmentCount = parsed.segments.length;
    const audioSegmentCount = audioPlaylist ? audioPlaylist.segments.length : 0;
    const totalSegments = videoSegmentCount + audioSegmentCount;
    const videoBuffers = new Array<Uint8Array>(videoSegmentCount);
    const audioBuffers = new Array<Uint8Array>(audioSegmentCount);
    const keyCache = new Map<string, Promise<CryptoKey>>();
    let videoInitBuffer: Uint8Array | null = null;
    let audioInitBuffer: Uint8Array | null = null;
    let completed = 0;
    let downloadedBytes = 0;
    let lastProgressAt = 0;

    if (parsed.initSegment) {
      const rawInit = await fetchWithRetry(
        parsed.initSegment.url,
        signal,
        parsed.initSegment.byteRange
      );
      videoInitBuffer = await decryptIfNeeded(
        rawInit,
        parsed.initSegment.key,
        parsed.initSegment.sequence,
        keyCache,
        signal
      );
      downloadedBytes += videoInitBuffer.byteLength;
    }

    if (audioPlaylist?.initSegment) {
      const rawAudioInit = await fetchWithRetry(
        audioPlaylist.initSegment.url,
        signal,
        audioPlaylist.initSegment.byteRange
      );
      audioInitBuffer = await decryptIfNeeded(
        rawAudioInit,
        audioPlaylist.initSegment.key,
        audioPlaylist.initSegment.sequence,
        keyCache,
        signal
      );
      downloadedBytes += audioInitBuffer.byteLength;
    }

    const emitProgress = (force = false) => {
      if (signal.aborted) return;
      const now = Date.now();
      if (!force && now - lastProgressAt < 200) return;
      lastProgressAt = now;
      const pct = Math.min(98, Math.round((completed / totalSegments) * 95));
      safeNotify({
        type: 'OFFSCREEN_PROGRESS',
        taskId,
        status: 'downloading',
        progress: pct,
        completedSegments: completed,
        totalSegments,
        downloadedBytes,
        warningMessage: separateAudioWarning,
      });
    };

    emitProgress(true);

    // 3. Download video (and optional separate audio) segments with bounded concurrency
    const mediaPlaylist = parsed;
    interface SegmentJob {
      kind: 'video' | 'audio';
      index: number;
      segment: (typeof mediaPlaylist.segments)[number];
    }
    const jobs: SegmentJob[] = [];
    for (let i = 0; i < videoSegmentCount; i++) {
      jobs.push({ kind: 'video', index: i, segment: mediaPlaylist.segments[i] });
    }
    if (audioPlaylist) {
      for (let i = 0; i < audioSegmentCount; i++) {
        jobs.push({ kind: 'audio', index: i, segment: audioPlaylist.segments[i] });
      }
    }

    let nextJobIndex = 0;
    const worker = async () => {
      while (true) {
        if (signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const jobIdx = nextJobIndex++;
        if (jobIdx >= jobs.length) return;

        const job = jobs[jobIdx];
        const seg = job.segment;
        const fetched = await fetchWithRetry(seg.url, signal, seg.byteRange);
        const raw = await decryptIfNeeded(fetched, seg.key, seg.sequence, keyCache, signal);

        if (job.kind === 'video') {
          videoBuffers[job.index] = raw;
        } else {
          audioBuffers[job.index] = raw;
        }
        completed++;
        downloadedBytes += raw.byteLength;
        emitProgress();
      }
    };

    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENCY, jobs.length) },
      () => worker()
    );
    await Promise.all(workers);

    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    // 4. Mux / concatenate segments
    safeNotify({
      type: 'OFFSCREEN_PROGRESS',
      taskId,
      status: 'muxing',
      progress: 98,
      completedSegments: totalSegments,
      totalSegments,
      downloadedBytes,
    });

    const orderedVideoSegments = videoInitBuffer
      ? [videoInitBuffer, ...videoBuffers]
      : videoBuffers;

    const { blob, extension, warningMessage } = audioPlaylist
      ? buildMuxedVideoAudioBlob({
          videoSegments: orderedVideoSegments,
          videoIsFmp4: mediaPlaylist.isFmp4,
          videoHasDiscontinuity: mediaPlaylist.hasDiscontinuity,
          audioSegments: audioInitBuffer
            ? [audioInitBuffer, ...audioBuffers]
            : audioBuffers,
          audioIsFmp4: audioPlaylist.isFmp4,
          audioHasDiscontinuity: audioPlaylist.hasDiscontinuity,
          outputFormat,
        })
      : buildVideoBlob(orderedVideoSegments, {
          isFmp4: mediaPlaylist.isFmp4,
          outputFormat,
          hasDiscontinuity: mediaPlaylist.hasDiscontinuity,
        });

    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const blobUrl = URL.createObjectURL(blob);
    const combinedWarning = [separateAudioWarning, warningMessage].filter(Boolean).join(' / ');
    safeNotify({
      type: 'OFFSCREEN_COMPLETE',
      taskId,
      blobUrl,
      actualExtension: extension,
      downloadedBytes: blob.size,
      warningMessage: combinedWarning || undefined,
    });
  } catch (err) {
    const isAborted = err instanceof DOMException && err.name === 'AbortError';
    safeNotify({
      type: 'OFFSCREEN_ERROR',
      taskId,
      cancelled: isAborted,
      errorMessage: isAborted
        ? 'キャンセルされました'
        : err instanceof Error
          ? err.message
          : 'HLS ダウンロード中にエラーが発生しました',
    });
  } finally {
    activeControllers.delete(taskId);
  }
}
