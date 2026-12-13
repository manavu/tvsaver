import { safeNotify } from '../shared/messaging';
import type { DetectedMedia, DownloadStatus, DownloadTask, HlsVariant } from '../shared/types';
import { normalizeMediaUrl, stripUrlHash } from '../shared/url';

const MEDIA_KEY = 'tvsaver_media_by_tab';
const TITLE_KEY = 'tvsaver_title_by_tab';
const URL_KEY = 'tvsaver_url_by_tab';
const TASKS_KEY = 'tvsaver_tasks';
const MAX_TASKS_HISTORY = 30;

type MediaByTab = Record<string, DetectedMedia[]>;
type TitleByTab = Record<string, string>;
type UrlByTab = Record<string, string>;

const TERMINAL_STATUSES = new Set<DownloadStatus>(['completed', 'cancelled', 'error']);

export function isTerminalTaskStatus(status: DownloadStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

let writeQueue: Promise<unknown> = Promise.resolve();

function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function getMediaByTab(): Promise<MediaByTab> {
  const data = await chrome.storage.session.get(MEDIA_KEY);
  return (data[MEDIA_KEY] as MediaByTab | undefined) ?? {};
}

async function getTitleByTab(): Promise<TitleByTab> {
  const data = await chrome.storage.session.get(TITLE_KEY);
  return (data[TITLE_KEY] as TitleByTab | undefined) ?? {};
}

async function getUrlByTab(): Promise<UrlByTab> {
  const data = await chrome.storage.session.get(URL_KEY);
  return (data[URL_KEY] as UrlByTab | undefined) ?? {};
}

export async function getTasks(): Promise<DownloadTask[]> {
  const data = await chrome.storage.session.get(TASKS_KEY);
  return (data[TASKS_KEY] as DownloadTask[] | undefined) ?? [];
}

export async function getTaskById(taskId: string): Promise<DownloadTask | undefined> {
  const tasks = await getTasks();
  return tasks.find((t) => t.taskId === taskId);
}

export async function getTabMedia(tabId: number): Promise<DetectedMedia[]> {
  const map = await getMediaByTab();
  return map[String(tabId)] ?? [];
}

export async function getTabTitle(tabId: number): Promise<string | undefined> {
  const map = await getTitleByTab();
  return map[String(tabId)];
}

export async function updateBadge(tabId: number, count: number): Promise<void> {
  try {
    await chrome.action.setBadgeText({
      tabId,
      text: count > 0 ? String(count) : '',
    });
    if (count > 0) {
      await chrome.action.setBadgeBackgroundColor({
        tabId,
        color: '#4338ca',
      });
    }
  } catch {
    // Tab may have been closed
  }
}

export function setTabTitle(tabId: number, title: string): Promise<void> {
  const cleaned = title.trim();
  if (!cleaned) return Promise.resolve();

  return serialized(async () => {
    const titles = await getTitleByTab();
    titles[String(tabId)] = cleaned;
    await chrome.storage.session.set({ [TITLE_KEY]: titles });

    // Backfill generic titles on already-detected items for this tab
    const mediaMap = await getMediaByTab();
    const list = mediaMap[String(tabId)];
    if (list && list.length > 0) {
      let changed = false;
      for (const item of list) {
        if (!item.title || item.title === 'Untitled Video') {
          item.title = cleaned;
          changed = true;
        }
      }
      if (changed) {
        await chrome.storage.session.set({ [MEDIA_KEY]: mediaMap });
        safeNotify({ type: 'STATE_UPDATED', tabId });
      }
    }
  });
}

export function handleTabUrlChange(tabId: number, newUrl: string): Promise<boolean> {
  const normalizedNew = stripUrlHash(newUrl);
  return serialized(async () => {
    const urls = await getUrlByTab();
    const key = String(tabId);
    const prev = urls[key];
    urls[key] = normalizedNew;
    await chrome.storage.session.set({ [URL_KEY]: urls });

    if (prev !== undefined && prev === normalizedNew) {
      // Hash-only navigation on the same page; preserve detected media
      return false;
    }

    const mediaMap = await getMediaByTab();
    const titles = await getTitleByTab();
    delete mediaMap[key];
    delete titles[key];
    await chrome.storage.session.set({
      [MEDIA_KEY]: mediaMap,
      [TITLE_KEY]: titles,
    });
    await updateBadge(tabId, 0);
    safeNotify({ type: 'STATE_UPDATED', tabId });
    return true;
  });
}

export function upsertDetectedMedia(item: DetectedMedia): Promise<DetectedMedia[]> {
  return serialized(async () => {
    const mediaMap = await getMediaByTab();
    const titles = await getTitleByTab();
    const key = String(item.tabId);
    const list = mediaMap[key] ?? [];

    // Skip inserting a child variant Media Playlist if its parent Master Playlist is already present
    if (item.type === 'hls') {
      const normalizedItemUrl = normalizeMediaUrl(item.url);
      const coveredByMaster = list.some(
        (m) =>
          m.id !== item.id &&
          m.variants?.some((v) => normalizeMediaUrl(v.url) === normalizedItemUrl)
      );
      if (coveredByMaster) {
        return list;
      }
    }

    const resolvedTitle =
      item.title && item.title !== 'Untitled Video'
        ? item.title
        : (titles[key] ?? 'Untitled Video');

    const existingIdx = list.findIndex((m) => m.id === item.id);
    if (existingIdx >= 0) {
      const existing = list[existingIdx];
      list[existingIdx] = {
        ...existing,
        title: existing.title !== 'Untitled Video' ? existing.title : resolvedTitle,
        contentLength: item.contentLength ?? existing.contentLength,
        headers: {
          referer: item.headers.referer ?? existing.headers.referer,
          origin: item.headers.origin ?? existing.headers.origin,
        },
        variants: existing.variants ?? item.variants,
      };
    } else {
      list.unshift({
        ...item,
        title: resolvedTitle,
      });
    }

    mediaMap[key] = list.slice(0, 50);
    await chrome.storage.session.set({ [MEDIA_KEY]: mediaMap });
    await updateBadge(item.tabId, mediaMap[key].length);
    safeNotify({ type: 'STATE_UPDATED', tabId: item.tabId });
    return mediaMap[key];
  });
}

export function setMediaVariants(
  tabId: number,
  mediaId: string,
  variants: HlsVariant[]
): Promise<void> {
  return serialized(async () => {
    const mediaMap = await getMediaByTab();
    const key = String(tabId);
    const list = mediaMap[key];
    if (!list) return;
    const target = list.find((m) => m.id === mediaId);
    if (!target) return;

    target.variants = variants;

    // Deduplicate child Media Playlists that belong to this Master Playlist
    if (variants.length > 0) {
      const variantUrlSet = new Set(variants.map((v) => normalizeMediaUrl(v.url)));
      mediaMap[key] = list.filter(
        (m) => m.id === mediaId || !variantUrlSet.has(normalizeMediaUrl(m.url))
      );
    }

    await chrome.storage.session.set({ [MEDIA_KEY]: mediaMap });
    await updateBadge(tabId, mediaMap[key].length);
    safeNotify({ type: 'STATE_UPDATED', tabId });
  });
}

export function clearTabMediaOnly(tabId: number): Promise<void> {
  return serialized(async () => {
    const mediaMap = await getMediaByTab();
    delete mediaMap[String(tabId)];
    await chrome.storage.session.set({ [MEDIA_KEY]: mediaMap });
    await updateBadge(tabId, 0);
    safeNotify({ type: 'STATE_UPDATED', tabId });
  });
}

export function clearTabData(tabId: number): Promise<void> {
  return serialized(async () => {
    const mediaMap = await getMediaByTab();
    const titles = await getTitleByTab();
    const urls = await getUrlByTab();
    const key = String(tabId);
    delete mediaMap[key];
    delete titles[key];
    delete urls[key];
    await chrome.storage.session.set({
      [MEDIA_KEY]: mediaMap,
      [TITLE_KEY]: titles,
      [URL_KEY]: urls,
    });
    await updateBadge(tabId, 0);
    safeNotify({ type: 'STATE_UPDATED', tabId });
  });
}

function pruneTasksPreservingActive(tasks: DownloadTask[]): DownloadTask[] {
  if (tasks.length <= MAX_TASKS_HISTORY) return tasks;
  const result: DownloadTask[] = [];
  const terminal: DownloadTask[] = [];

  for (const task of tasks) {
    if (!isTerminalTaskStatus(task.status)) {
      result.push(task);
    } else {
      terminal.push(task);
    }
  }

  const remainingSlots = Math.max(0, MAX_TASKS_HISTORY - result.length);
  const keptTerminal = new Set(terminal.slice(0, remainingSlots).map((t) => t.taskId));
  return tasks.filter((t) => !isTerminalTaskStatus(t.status) || keptTerminal.has(t.taskId));
}

export function upsertTask(task: DownloadTask): Promise<void> {
  return serialized(async () => {
    const tasks = await getTasks();
    const idx = tasks.findIndex((t) => t.taskId === task.taskId);
    if (idx >= 0) {
      tasks[idx] = task;
    } else {
      tasks.unshift(task);
    }
    await chrome.storage.session.set({
      [TASKS_KEY]: pruneTasksPreservingActive(tasks),
    });
    safeNotify({ type: 'STATE_UPDATED' });
  });
}

export function patchTask(
  taskId: string,
  patch: Partial<DownloadTask>,
  options?: { onlyIfActive?: boolean }
): Promise<DownloadTask | undefined> {
  return serialized(async () => {
    const tasks = await getTasks();
    const idx = tasks.findIndex((t) => t.taskId === taskId);
    if (idx < 0) return undefined;
    const current = tasks[idx];
    if (options?.onlyIfActive && isTerminalTaskStatus(current.status)) {
      return undefined;
    }
    const updated: DownloadTask = { ...current, ...patch };
    tasks[idx] = updated;
    await chrome.storage.session.set({ [TASKS_KEY]: tasks });
    safeNotify({ type: 'STATE_UPDATED' });
    return updated;
  });
}

export function removeTask(taskId: string): Promise<void> {
  return serialized(async () => {
    const tasks = await getTasks();
    const filtered = tasks.filter((t) => t.taskId !== taskId);
    await chrome.storage.session.set({ [TASKS_KEY]: filtered });
    safeNotify({ type: 'STATE_UPDATED' });
  });
}

export function clearFinishedTasks(): Promise<void> {
  return serialized(async () => {
    const tasks = await getTasks();
    const active = tasks.filter((t) => !isTerminalTaskStatus(t.status));
    await chrome.storage.session.set({ [TASKS_KEY]: active });
    safeNotify({ type: 'STATE_UPDATED' });
  });
}
