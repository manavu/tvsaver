import type { RequestHeadersMeta } from '../shared/types';
import {
  createMediaId,
  detectMediaType,
  normalizeMediaUrl,
  parseTotalBytesFromHeaders,
} from '../shared/url';
import { getTabTitle, setTabTitle, upsertDetectedMedia } from './store';

// 512 KB minimum for direct MP4/WebM streams to exclude tiny UI loops/previews
const MIN_DIRECT_VIDEO_BYTES = 512 * 1024;
const MAX_HEADER_CACHE_ENTRIES = 1000;

const requestHeaderCache = new Map<string, RequestHeadersMeta>();

function extractHeader(
  headers: chrome.webRequest.HttpHeader[] | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  const found = headers.find((h) => h.name.toLowerCase() === lower);
  return found?.value;
}

function cacheRequestHeaders(requestId: string, meta: RequestHeadersMeta): void {
  if (requestHeaderCache.size >= MAX_HEADER_CACHE_ENTRIES && !requestHeaderCache.has(requestId)) {
    const oldestKey = requestHeaderCache.keys().next().value;
    if (oldestKey !== undefined) {
      requestHeaderCache.delete(oldestKey);
    }
  }
  requestHeaderCache.set(requestId, meta);
}

async function ensureTabTitleCached(tabId: number): Promise<void> {
  const existing = await getTabTitle(tabId);
  if (existing) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.title?.trim()) {
      await setTabTitle(tabId, tab.title);
    }
  } catch {
    // Tab may no longer exist
  }
}

export function registerNetworkDetector(): void {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      if (details.tabId < 0) return;
      const referer = extractHeader(details.requestHeaders, 'referer');
      const origin = extractHeader(details.requestHeaders, 'origin');
      if (referer || origin) {
        cacheRequestHeaders(details.requestId, { referer, origin });
      }
    },
    { urls: ['http://*/*', 'https://*/*'] },
    ['requestHeaders', 'extraHeaders']
  );

  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.tabId < 0) return;
      if (details.statusCode >= 400) {
        requestHeaderCache.delete(details.requestId);
        return;
      }

      const contentType = extractHeader(details.responseHeaders, 'content-type');
      const mediaType = detectMediaType(details.url, contentType, {
        resourceType: details.type,
      });
      if (!mediaType) return;

      const contentLengthRaw = extractHeader(details.responseHeaders, 'content-length');
      const contentRangeRaw = extractHeader(details.responseHeaders, 'content-range');
      const totalBytes = parseTotalBytesFromHeaders(contentLengthRaw, contentRangeRaw);

      if (
        mediaType !== 'hls' &&
        totalBytes !== undefined &&
        totalBytes < MIN_DIRECT_VIDEO_BYTES
      ) {
        return;
      }

      const headers = requestHeaderCache.get(details.requestId) ?? {};
      const normalizedUrl = normalizeMediaUrl(details.url);

      void (async () => {
        await ensureTabTitleCached(details.tabId);
        await upsertDetectedMedia({
          id: createMediaId(normalizedUrl),
          tabId: details.tabId,
          url: normalizedUrl,
          type: mediaType,
          title: 'Untitled Video',
          contentLength: totalBytes,
          headers,
          detectedAt: Date.now(),
        });
      })();
    },
    { urls: ['http://*/*', 'https://*/*'] },
    ['responseHeaders']
  );

  const cleanup = (details: { requestId: string }) => {
    requestHeaderCache.delete(details.requestId);
  };
  chrome.webRequest.onCompleted.addListener(cleanup, { urls: ['http://*/*', 'https://*/*'] });
  chrome.webRequest.onErrorOccurred.addListener(cleanup, { urls: ['http://*/*', 'https://*/*'] });
}
