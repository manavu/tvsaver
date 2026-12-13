import type { MediaType, RuntimeMessage, TabPopupState } from '../shared/types';
import { createMediaId, detectMediaType, isHttpUrl, normalizeMediaUrl } from '../shared/url';
import { registerNetworkDetector } from './detector';
import {
  cancelDownload,
  expandTaskDnrDomains,
  handleOffscreenComplete,
  handleOffscreenError,
  registerDownloadListeners,
  resolveHlsForMedia,
  retryDownload,
  startDownload,
} from './downloader';
import {
  clearFinishedTasks,
  clearTabData,
  clearTabMediaOnly,
  getTabMedia,
  getTasks,
  handleTabUrlChange,
  patchTask,
  setTabTitle,
  upsertDetectedMedia,
} from './store';

const POPUP_URL_PREFIX = chrome.runtime.getURL('src/popup/popup.html');
const OFFSCREEN_URL_PREFIX = chrome.runtime.getURL('src/offscreen/offscreen.html');

function isPopupSender(sender: chrome.runtime.MessageSender): boolean {
  return (
    sender.id === chrome.runtime.id &&
    !sender.tab &&
    Boolean(sender.url?.startsWith(POPUP_URL_PREFIX))
  );
}

function isOffscreenSender(sender: chrome.runtime.MessageSender): boolean {
  return (
    sender.id === chrome.runtime.id &&
    !sender.tab &&
    Boolean(sender.url?.startsWith(OFFSCREEN_URL_PREFIX))
  );
}

function isContentSender(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id && typeof sender.tab?.id === 'number';
}

async function runOnDemandFrameScan(tabId: number): Promise<void> {
  if (!chrome.scripting?.executeScript) return;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const urls: string[] = [];
        document.querySelectorAll('video').forEach((v) => {
          if (v.currentSrc) urls.push(v.currentSrc);
          if (v.src) urls.push(v.src);
          v.querySelectorAll('source').forEach((s) => {
            if (s.src) urls.push(s.src);
          });
        });
        let topTitle = '';
        if (window === window.top) {
          const og = document
            .querySelector<HTMLMetaElement>('meta[property="og:title"]')
            ?.content?.trim();
          const h1 = document.querySelector('h1')?.textContent?.trim();
          const docTitle = document.title?.trim();
          topTitle = og || h1 || docTitle || '';
        }
        return {
          frameUrl: location.href,
          topTitle,
          urls,
        };
      },
    });

    for (const frame of results) {
      const res = frame.result;
      if (!res) continue;
      if (res.topTitle) {
        await setTabTitle(tabId, res.topTitle);
      }
      let origin: string | undefined;
      try {
        if (res.frameUrl && isHttpUrl(res.frameUrl)) {
          origin = new URL(res.frameUrl).origin;
        }
      } catch {
        origin = undefined;
      }

      for (const rawUrl of res.urls) {
        if (!isHttpUrl(rawUrl)) continue;
        const mediaType = detectMediaType(rawUrl);
        if (!mediaType) continue;
        const normalizedUrl = normalizeMediaUrl(rawUrl);
        await upsertDetectedMedia({
          id: createMediaId(normalizedUrl),
          tabId,
          url: normalizedUrl,
          type: mediaType,
          title: res.topTitle || 'Untitled Video',
          headers: {
            referer: isHttpUrl(res.frameUrl) ? res.frameUrl : undefined,
            origin,
          },
          detectedAt: Date.now(),
        });
      }
    }
  } catch {
    // Restricted pages (e.g. chrome://) cannot be scripted
  }
}

registerNetworkDetector();
registerDownloadListeners();

chrome.tabs.onRemoved.addListener((tabId) => {
  void clearTabData(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    void handleTabUrlChange(tabId, changeInfo.url);
  }
  if (changeInfo.title) {
    void setTabTitle(tabId, changeInfo.title);
  }
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || !('type' in message)) {
    return false;
  }

  switch (message.type) {
    case 'CONTENT_PAGE_TITLE': {
      if (!isContentSender(sender)) return false;
      const tabId = sender.tab!.id!;
      void setTabTitle(tabId, message.title).then(() => sendResponse({ ok: true }));
      return true;
    }

    case 'CONTENT_MEDIA_FOUND': {
      if (!isContentSender(sender)) return false;
      const tabId = sender.tab!.id!;
      if (!isHttpUrl(message.url)) {
        sendResponse({ ok: false });
        return false;
      }
      const detectedType: MediaType | null = detectMediaType(message.url);
      if (!detectedType) {
        sendResponse({ ok: false });
        return false;
      }

      const normalizedUrl = normalizeMediaUrl(message.url);
      const referer = sender.url ?? sender.tab?.url;
      let origin: string | undefined;
      try {
        if (referer && isHttpUrl(referer)) origin = new URL(referer).origin;
      } catch {
        origin = undefined;
      }
      void upsertDetectedMedia({
        id: createMediaId(normalizedUrl),
        tabId,
        url: normalizedUrl,
        type: detectedType,
        title: message.title || sender.tab?.title || 'Untitled Video',
        headers: { referer: referer && isHttpUrl(referer) ? referer : undefined, origin },
        detectedAt: Date.now(),
      }).then(() => sendResponse({ ok: true }));
      return true;
    }

    case 'POPUP_GET_STATE': {
      if (!isPopupSender(sender)) return false;
      void (async () => {
        const [media, tasks] = await Promise.all([
          getTabMedia(message.tabId),
          getTasks(),
        ]);
        const state: TabPopupState = {
          tabId: message.tabId,
          media,
          tasks,
        };
        sendResponse(state);
      })();
      return true;
    }

    case 'POPUP_RESCAN': {
      if (!isPopupSender(sender)) return false;
      void (async () => {
        try {
          await chrome.tabs.sendMessage(message.tabId, { type: 'CONTENT_RESCAN' });
        } catch {
          // Content script may not be injected on non-matching domains
        }
        await runOnDemandFrameScan(message.tabId);
        const [media, tasks] = await Promise.all([
          getTabMedia(message.tabId),
          getTasks(),
        ]);
        sendResponse({ tabId: message.tabId, media, tasks } satisfies TabPopupState);
      })();
      return true;
    }

    case 'POPUP_CLEAR_MEDIA': {
      if (!isPopupSender(sender)) return false;
      void clearTabMediaOnly(message.tabId).then(() => sendResponse({ ok: true }));
      return true;
    }

    case 'POPUP_RESOLVE_HLS': {
      if (!isPopupSender(sender)) return false;
      void (async () => {
        try {
          const variants = await resolveHlsForMedia(message.tabId, message.mediaId);
          sendResponse({ variants });
        } catch (err) {
          sendResponse({
            variants: [],
            error: err instanceof Error ? err.message : 'プレイリストの解析に失敗しました',
          });
        }
      })();
      return true;
    }

    case 'POPUP_START_DOWNLOAD': {
      if (!isPopupSender(sender)) return false;
      void (async () => {
        try {
          const task = await startDownload({
            tabId: message.tabId,
            mediaId: message.mediaId,
            variantUrl: message.variantUrl,
            customFilename: message.filename,
            outputFormat: message.outputFormat,
          });
          sendResponse({ ok: true, task });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : 'ダウンロードを開始できませんでした',
          });
        }
      })();
      return true;
    }

    case 'POPUP_RETRY_DOWNLOAD': {
      if (!isPopupSender(sender)) return false;
      void (async () => {
        try {
          const task = await retryDownload(message.taskId);
          sendResponse({ ok: true, task });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : '再試行に失敗しました',
          });
        }
      })();
      return true;
    }

    case 'POPUP_CANCEL_DOWNLOAD': {
      if (!isPopupSender(sender)) return false;
      void cancelDownload(message.taskId).then(() => sendResponse({ ok: true }));
      return true;
    }

    case 'POPUP_CLEAR_FINISHED_TASKS': {
      if (!isPopupSender(sender)) return false;
      void clearFinishedTasks().then(() => sendResponse({ ok: true }));
      return true;
    }

    case 'OFFSCREEN_ADD_DNR_DOMAINS': {
      if (!isOffscreenSender(sender)) return false;
      void expandTaskDnrDomains(message.taskId, message.urls).then(() =>
        sendResponse({ ok: true })
      );
      return true;
    }

    case 'OFFSCREEN_PROGRESS': {
      if (!isOffscreenSender(sender)) return false;
      void patchTask(
        message.taskId,
        {
          status: message.status,
          progress: message.progress,
          completedSegments: message.completedSegments,
          totalSegments: message.totalSegments,
          downloadedBytes: message.downloadedBytes,
          ...(message.warningMessage ? { warningMessage: message.warningMessage } : {}),
        },
        { onlyIfActive: true }
      );
      sendResponse({ ok: true });
      return false;
    }

    case 'OFFSCREEN_COMPLETE': {
      if (!isOffscreenSender(sender)) return false;
      void handleOffscreenComplete(message);
      sendResponse({ ok: true });
      return false;
    }

    case 'OFFSCREEN_ERROR': {
      if (!isOffscreenSender(sender)) return false;
      void handleOffscreenError(message);
      sendResponse({ ok: true });
      return false;
    }

    default:
      return false;
  }
});
