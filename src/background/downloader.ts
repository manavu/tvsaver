import { buildDownloadFilename } from '../shared/filename';
import { sendRuntimeMessage } from '../shared/messaging';
import type {
  DownloadTask,
  HlsVariant,
  MediaType,
  OutputFormat,
  RequestHeadersMeta,
} from '../shared/types';
import {
  addTempHeaderRule,
  expandHeaderRuleDomains,
  removeTempHeaderRule,
  sweepOrphanDnrRules,
} from './dnr';
import {
  getTabMedia,
  getTaskById,
  getTasks,
  isTerminalTaskStatus,
  patchTask,
  removeTask,
  setMediaVariants,
  upsertTask,
} from './store';

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
const OFFSCREEN_IDLE_CLOSE_MS = 30_000;

let creatingOffscreen: Promise<void> | null = null;
let activeResolveCount = 0;
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;

function clearOffscreenIdleTimer(): void {
  if (idleCloseTimer !== null) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }
}

export async function ensureOffscreenDocument(): Promise<void> {
  clearOffscreenIdleTimer();
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [offscreenUrl],
  });
  if (contexts.length > 0) return;

  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: [chrome.offscreen.Reason.BLOBS],
        justification: 'Download, decrypt, and mux HLS video segments into a local Blob',
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function canCloseOffscreenDocument(): Promise<boolean> {
  if (activeResolveCount > 0 || creatingOffscreen !== null) {
    return false;
  }
  const tasks = await getTasks();
  const hasBusyHls = tasks.some(
    (t) =>
      t.type === 'hls' &&
      (!isTerminalTaskStatus(t.status) || Boolean(t.blobUrl))
  );
  return !hasBusyHls;
}

function scheduleOffscreenCloseIfIdle(): void {
  clearOffscreenIdleTimer();
  idleCloseTimer = setTimeout(() => {
    idleCloseTimer = null;
    void (async () => {
      if (!(await canCloseOffscreenDocument())) return;
      try {
        const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
        const contexts = await chrome.runtime.getContexts({
          contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
          documentUrls: [offscreenUrl],
        });
        if (contexts.length > 0) {
          await chrome.offscreen.closeDocument();
        }
      } catch {
        // Ignore if already closed
      }
    })();
  }, OFFSCREEN_IDLE_CLOSE_MS);
}

export async function resolveHlsForMedia(
  tabId: number,
  mediaId: string
): Promise<HlsVariant[]> {
  const list = await getTabMedia(tabId);
  const media = list.find((m) => m.id === mediaId);
  if (!media || media.type !== 'hls') return [];
  if (media.variants !== undefined) return media.variants;

  activeResolveCount++;
  await ensureOffscreenDocument();
  const ruleId = await addTempHeaderRule(media.url, media.headers, 'extension_fetch');
  try {
    const res = await sendRuntimeMessage<{ variants: HlsVariant[]; error?: string }>({
      type: 'OFFSCREEN_RESOLVE_HLS',
      url: media.url,
    });
    if (res?.error) {
      throw new Error(res.error);
    }
    const variants = res?.variants ?? [];
    // Always store variants (even [] for single Media Playlists) to distinguish from unresolved (undefined)
    await setMediaVariants(tabId, mediaId, variants);
    return variants;
  } finally {
    await removeTempHeaderRule(ruleId);
    activeResolveCount = Math.max(0, activeResolveCount - 1);
    scheduleOffscreenCloseIfIdle();
  }
}

export async function expandTaskDnrDomains(taskId: string, urls: string[]): Promise<void> {
  const task = await getTaskById(taskId);
  if (!task || isTerminalTaskStatus(task.status)) return;
  await expandHeaderRuleDomains(task.dnrRuleId, task.headers, urls);
}

async function launchDownloadTask(params: {
  tabId: number;
  mediaId: string;
  targetUrl: string;
  audioUrl?: string;
  type: MediaType;
  filename: string;
  outputFormat: OutputFormat;
  headers: RequestHeadersMeta;
}): Promise<DownloadTask> {
  const taskId = `dl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const dnrMode = params.type === 'hls' ? 'extension_fetch' : 'browser_download';
  const ruleId = await addTempHeaderRule(params.targetUrl, params.headers, dnrMode);

  const task: DownloadTask = {
    taskId,
    mediaId: params.mediaId,
    tabId: params.tabId,
    url: params.targetUrl,
    audioUrl: params.audioUrl,
    hasSeparateAudio: params.audioUrl ? true : undefined,
    type: params.type,
    filename: params.filename,
    outputFormat: params.outputFormat,
    headers: params.headers,
    dnrRuleId: ruleId ?? undefined,
    status: params.type === 'hls' ? 'fetching_playlist' : 'saving',
    progress: 0,
    downloadedBytes: 0,
    createdAt: Date.now(),
  };

  await upsertTask(task);

  if (params.type === 'hls') {
    try {
      if (params.audioUrl && task.dnrRuleId) {
        await expandHeaderRuleDomains(task.dnrRuleId, params.headers, [
          params.targetUrl,
          params.audioUrl,
        ]);
      }
      await ensureOffscreenDocument();
      await sendRuntimeMessage({
        type: 'OFFSCREEN_START_HLS',
        taskId,
        url: params.targetUrl,
        audioUrl: params.audioUrl,
        outputFormat: params.outputFormat,
      });
    } catch (err) {
      await cleanupTaskResources(taskId);
      await patchTask(taskId, {
        status: 'error',
        errorMessage: err instanceof Error ? err.message : 'HLS ダウンロードの開始に失敗しました',
      });
      scheduleOffscreenCloseIfIdle();
    }
    return task;
  }

  // Direct MP4 / WebM download
  try {
    const downloadId = await chrome.downloads.download({
      url: params.targetUrl,
      filename: params.filename,
      saveAs: false,
      conflictAction: 'uniquify',
    });
    const latest = await getTaskById(taskId);
    if (!latest || latest.status === 'cancelled') {
      try {
        await chrome.downloads.cancel(downloadId);
      } catch {
        // Ignore
      }
      await cleanupTaskResources(taskId);
      return latest ?? task;
    }
    await patchTask(taskId, {
      chromeDownloadId: downloadId,
      status: 'downloading',
    });
  } catch (err) {
    await cleanupTaskResources(taskId);
    await patchTask(taskId, {
      status: 'error',
      errorMessage: err instanceof Error ? err.message : 'ダウンロードを開始できませんでした',
    });
  }

  return task;
}

export async function startDownload(params: {
  tabId: number;
  mediaId: string;
  variantUrl?: string;
  customFilename?: string;
  outputFormat?: OutputFormat;
}): Promise<DownloadTask> {
  const list = await getTabMedia(params.tabId);
  const media = list.find((m) => m.id === params.mediaId);
  if (!media) {
    throw new Error('対象の動画が見つかりません。ページを再読み込みしてください。');
  }

  const targetUrl = params.variantUrl || media.url;
  const selectedVariant = media.variants?.find((v) => v.url === targetUrl);
  const outputFormat: OutputFormat = params.outputFormat ?? 'mp4';

  const filename = buildDownloadFilename(
    params.customFilename?.trim() || media.title,
    media.type,
    {
      resolution: selectedVariant?.resolution,
      outputFormat,
    }
  );

  // Include both master URL and chosen variant URL domains in initial DNR rule
  const headers = media.headers;
  const audioUrl = selectedVariant?.audioUrl;
  const task = await launchDownloadTask({
    tabId: params.tabId,
    mediaId: media.id,
    targetUrl,
    audioUrl,
    type: media.type,
    filename,
    outputFormat,
    headers,
  });

  if (media.type === 'hls' && task.dnrRuleId) {
    const extraUrls = [media.url, targetUrl];
    if (audioUrl) extraUrls.push(audioUrl);
    if (extraUrls.length > 1) {
      await expandHeaderRuleDomains(task.dnrRuleId, headers, extraUrls);
    }
  }

  return task;
}

export async function retryDownload(taskId: string): Promise<DownloadTask> {
  const oldTask = await getTaskById(taskId);
  if (!oldTask) {
    throw new Error('再試行対象のタスクが見つかりません');
  }
  if (!isTerminalTaskStatus(oldTask.status)) {
    return oldTask;
  }

  await cleanupTaskResources(taskId);
  await removeTask(taskId);

  return launchDownloadTask({
    tabId: oldTask.tabId,
    mediaId: oldTask.mediaId,
    targetUrl: oldTask.url,
    audioUrl: oldTask.audioUrl,
    type: oldTask.type,
    filename: oldTask.filename,
    outputFormat: oldTask.outputFormat ?? 'mp4',
    headers: oldTask.headers ?? {},
  });
}

export async function handleOffscreenComplete(params: {
  taskId: string;
  blobUrl: string;
  actualExtension: 'mp4' | 'ts';
  downloadedBytes: number;
  warningMessage?: string;
}): Promise<void> {
  const expectedPrefix = `blob:${chrome.runtime.getURL('')}`;
  if (!params.blobUrl.startsWith(expectedPrefix)) {
    await cleanupTaskResources(params.taskId);
    await patchTask(params.taskId, {
      status: 'error',
      errorMessage: '不正な Blob URL が返されました',
    });
    scheduleOffscreenCloseIfIdle();
    return;
  }

  const task = await getTaskById(params.taskId);
  if (!task || isTerminalTaskStatus(task.status)) {
    await revokeOffscreenBlob(params.blobUrl);
    await cleanupTaskResources(params.taskId);
    scheduleOffscreenCloseIfIdle();
    return;
  }

  // All network fetches for HLS segments are finished; DNR rule can be released now
  if (task.dnrRuleId) {
    await removeTempHeaderRule(task.dnrRuleId);
  }

  const finalFilename = task.filename.replace(/\.(mp4|ts)$/i, `.${params.actualExtension}`);
  await patchTask(params.taskId, {
    filename: finalFilename,
    blobUrl: params.blobUrl,
    dnrRuleId: undefined,
    status: 'saving',
    progress: 100,
    downloadedBytes: params.downloadedBytes,
    warningMessage: params.warningMessage ?? task.warningMessage,
  });

  try {
    const downloadId = await chrome.downloads.download({
      url: params.blobUrl,
      filename: finalFilename,
      saveAs: false,
      conflictAction: 'uniquify',
    });

    const latest = await getTaskById(params.taskId);
    if (!latest || latest.status === 'cancelled') {
      try {
        await chrome.downloads.cancel(downloadId);
      } catch {
        // Ignore
      }
      await cleanupTaskResources(params.taskId, params.blobUrl);
      scheduleOffscreenCloseIfIdle();
      return;
    }

    await patchTask(params.taskId, { chromeDownloadId: downloadId });
  } catch (err) {
    await cleanupTaskResources(params.taskId, params.blobUrl);
    await patchTask(params.taskId, {
      status: 'error',
      errorMessage: err instanceof Error ? err.message : 'ファイル保存に失敗しました',
    });
    scheduleOffscreenCloseIfIdle();
  }
}

export async function handleOffscreenError(params: {
  taskId: string;
  errorMessage: string;
  cancelled?: boolean;
}): Promise<void> {
  const task = await getTaskById(params.taskId);
  await cleanupTaskResources(params.taskId);
  if (task && task.status !== 'cancelled') {
    await patchTask(params.taskId, {
      status: params.cancelled ? 'cancelled' : 'error',
      errorMessage: params.cancelled ? undefined : params.errorMessage,
    });
  }
  scheduleOffscreenCloseIfIdle();
}

export async function cancelDownload(taskId: string): Promise<void> {
  const task = await getTaskById(taskId);
  if (!task) return;

  await patchTask(taskId, { status: 'cancelled', errorMessage: undefined });

  if (task.type === 'hls') {
    try {
      await sendRuntimeMessage({
        type: 'OFFSCREEN_CANCEL_HLS',
        taskId,
      });
    } catch {
      // Offscreen may already be closed
    }
  }

  if (task.chromeDownloadId !== undefined) {
    try {
      await chrome.downloads.cancel(task.chromeDownloadId);
    } catch {
      // Download may already be finished
    }
  }

  await cleanupTaskResources(taskId, task.blobUrl);
  scheduleOffscreenCloseIfIdle();
}

async function revokeOffscreenBlob(blobUrl: string): Promise<void> {
  try {
    await sendRuntimeMessage({
      type: 'OFFSCREEN_REVOKE_BLOB',
      blobUrl,
    });
  } catch {
    // Ignore if offscreen closed
  }
}

async function cleanupTaskResources(taskId: string, explicitBlobUrl?: string): Promise<void> {
  const task = await getTaskById(taskId);
  const ruleId = task?.dnrRuleId;
  const blobUrl = explicitBlobUrl ?? task?.blobUrl;

  if (ruleId) {
    await removeTempHeaderRule(ruleId);
  }
  if (blobUrl) {
    await revokeOffscreenBlob(blobUrl);
  }
  if (task && (task.dnrRuleId !== undefined || task.blobUrl !== undefined)) {
    await patchTask(taskId, {
      dnrRuleId: undefined,
      blobUrl: undefined,
    });
  }
}

async function reconcileStartupTasks(): Promise<void> {
  const tasks = await getTasks();
  const activeRuleIds = new Set<number>();
  for (const task of tasks) {
    if (!isTerminalTaskStatus(task.status) && task.dnrRuleId) {
      activeRuleIds.add(task.dnrRuleId);
    }
  }
  await sweepOrphanDnrRules(activeRuleIds);
}

export function registerDownloadListeners(): void {
  void reconcileStartupTasks();

  chrome.downloads.onChanged.addListener((delta) => {
    if (!delta.state?.current) return;
    const newState = delta.state.current;
    if (newState !== 'complete' && newState !== 'interrupted') return;

    void (async () => {
      const tasks = await getTasks();
      const task = tasks.find((t) => t.chromeDownloadId === delta.id);
      if (!task) return;

      await cleanupTaskResources(task.taskId);

      if (newState === 'complete') {
        await patchTask(task.taskId, {
          status: 'completed',
          progress: 100,
        });
      } else {
        const reason = delta.error?.current;
        const isCancelled = reason === 'USER_CANCELED' || task.status === 'cancelled';
        await patchTask(task.taskId, {
          status: isCancelled ? 'cancelled' : 'error',
          errorMessage: isCancelled
            ? undefined
            : `ダウンロードが中断されました (${reason ?? '不明'})`,
        });
      }
      scheduleOffscreenCloseIfIdle();
    })();
  });
}
