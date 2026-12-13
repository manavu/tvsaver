import { isExtensionContextValid, sendRuntimeMessage } from '../shared/messaging';
import { detectMediaType, isHttpUrl } from '../shared/url';

const reportedUrls = new Set<string>();
let scanTimer: number | null = null;
let observer: MutationObserver | null = null;

function teardownIfInvalid(): boolean {
  if (isExtensionContextValid()) {
    return false;
  }
  if (scanTimer !== null) {
    window.clearTimeout(scanTimer);
    scanTimer = null;
  }
  if (observer) {
    observer.disconnect();
    observer = null;
  }
  return true;
}

function extractBestTitle(): string {
  const ogTitle = document
    .querySelector<HTMLMetaElement>('meta[property="og:title"]')
    ?.content?.trim();
  const h1Text = document.querySelector('h1')?.textContent?.trim();
  const docTitle = document.title?.trim();

  // Prefer og:title over <h1> to avoid picking site-wide logo headers
  return ogTitle || h1Text || docTitle || '';
}

async function reportPageTitle(): Promise<void> {
  if (window !== window.top || teardownIfInvalid()) return;
  const title = extractBestTitle();
  if (title) {
    try {
      await sendRuntimeMessage({ type: 'CONTENT_PAGE_TITLE', title });
    } catch {
      teardownIfInvalid();
    }
  }
}

async function reportVideoUrl(rawUrl: string | null | undefined): Promise<void> {
  if (!rawUrl || !isHttpUrl(rawUrl) || teardownIfInvalid()) return;
  if (reportedUrls.has(rawUrl)) return;

  const mediaType = detectMediaType(rawUrl);
  if (!mediaType) return;

  reportedUrls.add(rawUrl);
  try {
    await sendRuntimeMessage({
      type: 'CONTENT_MEDIA_FOUND',
      url: rawUrl,
      mediaType,
      title: window === window.top ? extractBestTitle() : undefined,
    });
  } catch {
    teardownIfInvalid();
  }
}

async function scanDomForVideos(): Promise<void> {
  if (teardownIfInvalid()) return;

  const tasks: Promise<void>[] = [reportPageTitle()];

  const videos = document.querySelectorAll('video');
  videos.forEach((video) => {
    tasks.push(reportVideoUrl(video.currentSrc || video.src));
    video.querySelectorAll('source').forEach((source) => {
      tasks.push(reportVideoUrl(source.src));
    });
  });

  await Promise.all(tasks);
}

function scheduleScan(): void {
  if (teardownIfInvalid()) return;
  if (scanTimer !== null) return;
  scanTimer = window.setTimeout(() => {
    scanTimer = null;
    void scanDomForVideos();
  }, 400);
}

void scanDomForVideos();

observer = new MutationObserver(() => {
  scheduleScan();
});

if (document.documentElement) {
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src'],
  });
}

if (isExtensionContextValid()) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (teardownIfInvalid()) return false;
    if (message && message.type === 'CONTENT_RESCAN') {
      reportedUrls.clear();
      void scanDomForVideos().then(() => {
        if (!isExtensionContextValid()) return;
        try {
          sendResponse({ ok: true });
        } catch {
          // Ignore if channel closed
        }
      });
      return true;
    }
    return false;
  });
}
