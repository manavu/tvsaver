import { formatBytes } from '../shared/filename';
import { sendRuntimeMessage } from '../shared/messaging';
import type {
  DetectedMedia,
  DownloadTask,
  HlsVariant,
  OutputFormat,
  RuntimeMessage,
  TabPopupState,
} from '../shared/types';

const mediaCountEl = document.getElementById('media-count') as HTMLSpanElement;
const mediaListEl = document.getElementById('media-list') as HTMLDivElement;
const clearMediaBtn = document.getElementById('clear-media-btn') as HTMLButtonElement;
const popupAlertEl = document.getElementById('popup-alert') as HTMLDivElement;
const tasksSectionEl = document.getElementById('tasks-section') as HTMLElement;
const tasksListEl = document.getElementById('tasks-list') as HTMLDivElement;
const rescanBtn = document.getElementById('rescan-btn') as HTMLButtonElement;
const clearTasksBtn = document.getElementById('clear-tasks-btn') as HTMLButtonElement;

let currentTabId: number | null = null;
let currentState: TabPopupState | null = null;
let lastMediaSignature: string | null = null;

// Preserve user edits per mediaId across re-renders
const editedFilenames = new Map<string, string>();
const selectedVariants = new Map<string, string>();
const selectedFormats = new Map<string, OutputFormat>();
const resolvingMediaIds = new Set<string>();
const failedResolveMediaIds = new Set<string>();

function showAlert(message: string | null): void {
  if (!message) {
    popupAlertEl.textContent = '';
    popupAlertEl.classList.add('hidden');
    return;
  }
  popupAlertEl.textContent = message;
  popupAlertEl.classList.remove('hidden');
}

function statusLabel(task: DownloadTask): string {
  switch (task.status) {
    case 'queued':
      return '待機中...';
    case 'fetching_playlist':
      return 'プレイリスト解析中...';
    case 'downloading':
      if (task.totalSegments) {
        const segLabel =
          task.hasSeparateAudio && task.outputFormat !== 'ts'
            ? `映像+音声 ${task.completedSegments ?? 0}/${task.totalSegments}`
            : `${task.completedSegments ?? 0}/${task.totalSegments}`;
        return `ダウンロード中 ${task.progress}% (${segLabel})`;
      }
      return 'ダウンロード中...';
    case 'muxing':
      return task.hasSeparateAudio && task.outputFormat !== 'ts'
        ? '映像と音声を MP4 に合成中...'
        : '動画ファイルを結合・変換中...';
    case 'saving':
      return 'ローカルへ保存中...';
    case 'completed':
      return '保存完了';
    case 'cancelled':
      return 'キャンセル済み';
    case 'error':
      return 'エラー';
  }
}

function isActiveTask(task: DownloadTask): boolean {
  return (
    task.status === 'queued' ||
    task.status === 'fetching_playlist' ||
    task.status === 'downloading' ||
    task.status === 'muxing' ||
    task.status === 'saving'
  );
}

function shortenUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const tail = u.pathname.split('/').pop() || u.pathname;
    return `${u.hostname}/${tail}`;
  } catch {
    return rawUrl;
  }
}

function computeMediaSignature(mediaItems: DetectedMedia[]): string {
  return JSON.stringify(
    mediaItems.map((m) => ({
      id: m.id,
      url: m.url,
      title: m.title,
      len: m.contentLength,
      variants: m.variants ? m.variants.map((v) => v.url) : null,
      resolving: resolvingMediaIds.has(m.id),
      failed: failedResolveMediaIds.has(m.id),
    }))
  );
}

async function resolveHlsIfNeeded(media: DetectedMedia): Promise<void> {
  if (
    media.type !== 'hls' ||
    media.variants !== undefined ||
    resolvingMediaIds.has(media.id) ||
    failedResolveMediaIds.has(media.id) ||
    currentTabId === null
  ) {
    return;
  }

  resolvingMediaIds.add(media.id);
  try {
    const res = await sendRuntimeMessage<{ variants: HlsVariant[]; error?: string }>({
      type: 'POPUP_RESOLVE_HLS',
      tabId: currentTabId,
      mediaId: media.id,
    });
    if (res?.error) {
      failedResolveMediaIds.add(media.id);
      return;
    }
    if (res?.variants && res.variants.length > 0 && !selectedVariants.has(media.id)) {
      selectedVariants.set(media.id, res.variants[0].url);
    }
  } catch {
    failedResolveMediaIds.add(media.id);
  } finally {
    resolvingMediaIds.delete(media.id);
    await refreshState(true);
  }
}

function renderMediaList(mediaItems: DetectedMedia[], force = false): void {
  // Trigger resolution for newly seen unresolved HLS items before signature check
  for (const item of mediaItems) {
    if (
      item.type === 'hls' &&
      item.variants === undefined &&
      !resolvingMediaIds.has(item.id) &&
      !failedResolveMediaIds.has(item.id)
    ) {
      void resolveHlsIfNeeded(item);
    }
  }

  // Hide standalone audio playlists that are already referenced by a master playlist in this tab
  const referencedAudioUrls = new Set<string>();
  for (const item of mediaItems) {
    if (!item.variants) continue;
    for (const v of item.variants) {
      if (v.audioUrl) referencedAudioUrls.add(v.audioUrl);
    }
  }
  const visibleMedia = mediaItems.filter(
    (item) => !(item.type === 'hls' && referencedAudioUrls.has(item.url))
  );

  mediaCountEl.textContent = String(visibleMedia.length);
  if (visibleMedia.length > 0) {
    clearMediaBtn.classList.remove('hidden');
  } else {
    clearMediaBtn.classList.add('hidden');
  }

  const nextSig = computeMediaSignature(visibleMedia);
  if (!force && nextSig === lastMediaSignature) {
    return;
  }
  lastMediaSignature = nextSig;
  mediaListEl.innerHTML = '';

  if (visibleMedia.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent =
      '動画を検出できませんでした。ページ上で動画を再生してから再度開くか、「再スキャン」を押してください。';
    mediaListEl.appendChild(empty);
    return;
  }

  for (const item of visibleMedia) {
    const card = document.createElement('div');
    card.className = 'card';

    // Meta row
    const meta = document.createElement('div');
    meta.className = 'card-meta';

    const badge = document.createElement('span');
    badge.className = `badge badge-${item.type}`;
    badge.textContent = item.type.toUpperCase();
    meta.appendChild(badge);

    const hasAnySeparateAudio = Boolean(
      item.variants?.some((v) => v.hasSeparateAudio)
    );
    const muxBadge = document.createElement('span');
    muxBadge.className = 'badge badge-mux';
    muxBadge.textContent = '音声合成';
    if (!hasAnySeparateAudio) {
      muxBadge.classList.add('hidden');
    }
    meta.appendChild(muxBadge);

    if (item.contentLength) {
      const sizeSpan = document.createElement('span');
      sizeSpan.textContent = formatBytes(item.contentLength);
      meta.appendChild(sizeSpan);
    }

    const urlPreview = document.createElement('span');
    urlPreview.className = 'url-preview';
    urlPreview.title = item.url;
    urlPreview.textContent = shortenUrl(item.url);
    meta.appendChild(urlPreview);

    card.appendChild(meta);

    // Editable filename
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'filename-input';
    titleInput.placeholder = '保存ファイル名';
    titleInput.value = editedFilenames.get(item.id) ?? item.title;
    titleInput.addEventListener('input', () => {
      editedFilenames.set(item.id, titleInput.value);
    });
    card.appendChild(titleInput);

    // Controls row
    const controls = document.createElement('div');
    controls.className = 'controls-row';

    const formatHint = document.createElement('div');
    formatHint.className = 'format-hint hidden';
    formatHint.textContent =
      '※ TS 形式では映像のみ保存されます（音声付きで保存する場合は MP4 を選択してください）';

    const syncSeparateAudioUi = () => {
      const selectedUrl = selectedVariants.get(item.id);
      const selectedVar = item.variants?.find((v) => v.url === selectedUrl);
      const isSeparate = Boolean(selectedVar?.hasSeparateAudio);
      const fmt = selectedFormats.get(item.id) ?? 'mp4';
      muxBadge.classList.toggle('hidden', !isSeparate);
      formatHint.classList.toggle('hidden', !(isSeparate && fmt === 'ts'));
    };

    if (item.type === 'hls') {
      const variantSelect = document.createElement('select');
      variantSelect.className = 'select';

      if (resolvingMediaIds.has(item.id)) {
        const opt = document.createElement('option');
        opt.value = item.url;
        opt.textContent = '画質を解析中...';
        variantSelect.appendChild(opt);
        variantSelect.disabled = true;
      } else if (item.variants && item.variants.length > 0) {
        const currentVal = selectedVariants.get(item.id) ?? item.variants[0].url;
        selectedVariants.set(item.id, currentVal);
        for (const variant of item.variants) {
          const opt = document.createElement('option');
          opt.value = variant.url;
          opt.textContent = variant.label;
          if (variant.url === currentVal) opt.selected = true;
          variantSelect.appendChild(opt);
        }
        variantSelect.addEventListener('change', () => {
          selectedVariants.set(item.id, variantSelect.value);
          syncSeparateAudioUi();
        });
      } else if (failedResolveMediaIds.has(item.id)) {
        const opt = document.createElement('option');
        opt.value = item.url;
        opt.textContent = '標準画質 (自動選択)';
        variantSelect.appendChild(opt);
      } else {
        const opt = document.createElement('option');
        opt.value = item.url;
        opt.textContent = '標準画質 (単一)';
        variantSelect.appendChild(opt);
      }

      controls.appendChild(variantSelect);

      const formatSelect = document.createElement('select');
      formatSelect.className = 'select select-format';
      const currentFormat = selectedFormats.get(item.id) ?? 'mp4';
      for (const [val, label] of [
        ['mp4', 'MP4'],
        ['ts', 'TS (高速)'],
      ] as const) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        if (val === currentFormat) opt.selected = true;
        formatSelect.appendChild(opt);
      }
      formatSelect.addEventListener('change', () => {
        selectedFormats.set(item.id, formatSelect.value as OutputFormat);
        syncSeparateAudioUi();
      });
      controls.appendChild(formatSelect);
      syncSeparateAudioUi();
    }

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'btn btn-primary';
    dlBtn.textContent = 'ダウンロード';
    dlBtn.addEventListener('click', async () => {
      if (currentTabId === null) return;
      showAlert(null);
      dlBtn.disabled = true;
      try {
        const res = await sendRuntimeMessage<{ ok: boolean; error?: string }>({
          type: 'POPUP_START_DOWNLOAD',
          tabId: currentTabId,
          mediaId: item.id,
          variantUrl: selectedVariants.get(item.id),
          filename: editedFilenames.get(item.id) ?? item.title,
          outputFormat: selectedFormats.get(item.id) ?? 'mp4',
        });
        if (!res?.ok) {
          showAlert(res?.error ?? 'ダウンロードを開始できませんでした');
        }
        await refreshState();
      } catch (err) {
        showAlert(err instanceof Error ? err.message : 'ダウンロードを開始できませんでした');
      } finally {
        dlBtn.disabled = false;
      }
    });
    controls.appendChild(dlBtn);

    card.appendChild(controls);
    card.appendChild(formatHint);
    mediaListEl.appendChild(card);
  }
}

function renderTasks(tasks: DownloadTask[]): void {
  if (tasks.length === 0) {
    tasksSectionEl.classList.add('hidden');
    tasksListEl.innerHTML = '';
    return;
  }

  tasksSectionEl.classList.remove('hidden');
  tasksListEl.innerHTML = '';

  for (const task of tasks) {
    const card = document.createElement('div');
    card.className = 'card';

    const header = document.createElement('div');
    header.className = 'task-header';

    const name = document.createElement('div');
    name.className = 'task-name';
    name.title = task.filename;
    name.textContent = task.filename;
    header.appendChild(name);

    const actions = document.createElement('div');
    actions.className = 'task-actions';

    if (isActiveTask(task)) {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-danger';
      cancelBtn.textContent = '中止';
      cancelBtn.addEventListener('click', async () => {
        cancelBtn.disabled = true;
        await sendRuntimeMessage({
          type: 'POPUP_CANCEL_DOWNLOAD',
          taskId: task.taskId,
        });
        await refreshState();
      });
      actions.appendChild(cancelBtn);
    } else if (task.status === 'error' || task.status === 'cancelled') {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-ghost';
      retryBtn.textContent = '再試行';
      retryBtn.addEventListener('click', async () => {
        showAlert(null);
        retryBtn.disabled = true;
        try {
          const res = await sendRuntimeMessage<{ ok: boolean; error?: string }>({
            type: 'POPUP_RETRY_DOWNLOAD',
            taskId: task.taskId,
          });
          if (!res?.ok) {
            showAlert(res?.error ?? '再試行に失敗しました');
          }
          await refreshState();
        } catch (err) {
          showAlert(err instanceof Error ? err.message : '再試行に失敗しました');
        } finally {
          retryBtn.disabled = false;
        }
      });
      actions.appendChild(retryBtn);
    }

    header.appendChild(actions);
    card.appendChild(header);

    const statusRow = document.createElement('div');
    statusRow.className = 'task-status-row';

    const statusSpan = document.createElement('span');
    statusSpan.textContent = statusLabel(task);
    statusRow.appendChild(statusSpan);

    if (task.downloadedBytes > 0) {
      const bytesSpan = document.createElement('span');
      bytesSpan.textContent = formatBytes(task.downloadedBytes);
      statusRow.appendChild(bytesSpan);
    }
    card.appendChild(statusRow);

    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    if (task.status === 'completed') fill.classList.add('completed');
    if (task.status === 'error') fill.classList.add('error');
    fill.style.width = `${Math.max(0, Math.min(100, task.progress))}%`;
    track.appendChild(fill);
    card.appendChild(track);

    if (task.warningMessage) {
      const warn = document.createElement('div');
      warn.className = 'warning-text';
      warn.textContent = task.warningMessage;
      card.appendChild(warn);
    }

    if (task.errorMessage) {
      const err = document.createElement('div');
      err.className = 'error-text';
      err.textContent = task.errorMessage;
      card.appendChild(err);
    }

    tasksListEl.appendChild(card);
  }
}

async function refreshState(forceMediaRender = false): Promise<void> {
  if (currentTabId === null) return;
  const state = await sendRuntimeMessage<TabPopupState>({
    type: 'POPUP_GET_STATE',
    tabId: currentTabId,
  });
  currentState = state;
  renderMediaList(state.media, forceMediaRender);
  renderTasks(state.tasks);
}

async function init(): Promise<void> {
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.id === undefined) {
    renderMediaList([], true);
    renderTasks([]);
    return;
  }
  currentTabId = activeTab.id;
  await refreshState(true);
}

rescanBtn.addEventListener('click', async () => {
  if (currentTabId === null) return;
  showAlert(null);
  failedResolveMediaIds.clear();
  rescanBtn.disabled = true;
  try {
    const state = await sendRuntimeMessage<TabPopupState>({
      type: 'POPUP_RESCAN',
      tabId: currentTabId,
    });
    currentState = state;
    renderMediaList(state.media, true);
    renderTasks(state.tasks);
  } finally {
    rescanBtn.disabled = false;
  }
});

clearMediaBtn.addEventListener('click', async () => {
  if (currentTabId === null) return;
  showAlert(null);
  editedFilenames.clear();
  selectedVariants.clear();
  failedResolveMediaIds.clear();
  await sendRuntimeMessage({ type: 'POPUP_CLEAR_MEDIA', tabId: currentTabId });
  await refreshState(true);
});

clearTasksBtn.addEventListener('click', async () => {
  showAlert(null);
  await sendRuntimeMessage({ type: 'POPUP_CLEAR_FINISHED_TASKS' });
  await refreshState();
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
  if (message.type === 'STATE_UPDATED') {
    if (message.tabId === undefined || message.tabId === currentTabId) {
      void refreshState();
    }
  }
});

void init();
export { currentState };
