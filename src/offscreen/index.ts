import type { RuntimeMessage } from '../shared/types';
import {
  cancelHlsDownload,
  resolveHlsVariants,
  startHlsDownload,
} from './hlsDownloader';

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) {
    return false;
  }

  switch (message.type) {
    case 'OFFSCREEN_RESOLVE_HLS': {
      void (async () => {
        try {
          const variants = await resolveHlsVariants(message.url);
          sendResponse({ variants });
        } catch (err) {
          sendResponse({
            variants: [],
            error: err instanceof Error ? err.message : 'Failed to parse M3U8',
          });
        }
      })();
      return true;
    }

    case 'OFFSCREEN_START_HLS': {
      void startHlsDownload(
        message.taskId,
        message.url,
        message.outputFormat,
        message.audioUrl
      );
      sendResponse({ ok: true });
      return false;
    }

    case 'OFFSCREEN_CANCEL_HLS': {
      cancelHlsDownload(message.taskId);
      sendResponse({ ok: true });
      return false;
    }

    case 'OFFSCREEN_REVOKE_BLOB': {
      URL.revokeObjectURL(message.blobUrl);
      sendResponse({ ok: true });
      return false;
    }

    default:
      return false;
  }
});
