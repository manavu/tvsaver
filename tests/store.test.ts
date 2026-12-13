import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getTabMedia,
  getTasks,
  handleTabUrlChange,
  patchTask,
  setMediaVariants,
  setTabTitle,
  upsertDetectedMedia,
  upsertTask,
} from '../src/background/store';
import type { DownloadTask } from '../src/shared/types';

const sessionStore: Record<string, unknown> = {};

beforeEach(() => {
  for (const key of Object.keys(sessionStore)) {
    delete sessionStore[key];
  }

  vi.stubGlobal('chrome', {
    storage: {
      session: {
        get: vi.fn(async (key: string) => ({ [key]: sessionStore[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(sessionStore, items);
        }),
      },
    },
    action: {
      setBadgeText: vi.fn(async () => undefined),
      setBadgeBackgroundColor: vi.fn(async () => undefined),
    },
    runtime: {
      lastError: undefined,
      sendMessage: vi.fn((_msg: unknown, cb?: () => void) => {
        cb?.();
      }),
    },
  });
});

describe('background store', () => {
  it('backfills tab titles and deduplicates child variant playlists under master playlist', async () => {
    await upsertDetectedMedia({
      id: 'm_master',
      tabId: 1,
      url: 'https://cdn.example.com/master.m3u8',
      type: 'hls',
      title: 'Untitled Video',
      headers: { referer: 'https://site.example.com/watch/1' },
      detectedAt: 1000,
    });

    await upsertDetectedMedia({
      id: 'm_720p',
      tabId: 1,
      url: 'https://cdn.example.com/720p/index.m3u8',
      type: 'hls',
      title: 'Untitled Video',
      headers: {},
      detectedAt: 1005,
    });

    await setTabTitle(1, 'Episode 01');

    await setMediaVariants(1, 'm_master', [
      {
        url: 'https://cdn.example.com/720p/index.m3u8',
        resolution: '1280x720',
        label: '720p',
      },
    ]);

    const list = await getTabMedia(1);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('m_master');
    expect(list[0].title).toBe('Episode 01');

    // Subsequent fetches of the child variant playlist should not re-add duplicate card
    await upsertDetectedMedia({
      id: 'm_720p',
      tabId: 1,
      url: 'https://cdn.example.com/720p/index.m3u8',
      type: 'hls',
      title: 'Episode 01',
      headers: {},
      detectedAt: 2000,
    });
    expect(await getTabMedia(1)).toHaveLength(1);
  });

  it('preserves detected media on #hash-only URL changes and clears on real navigation', async () => {
    await handleTabUrlChange(2, 'https://site.example.com/video/100');
    await upsertDetectedMedia({
      id: 'm_vid',
      tabId: 2,
      url: 'https://cdn.example.com/movie.mp4',
      type: 'mp4',
      title: 'Movie',
      headers: {},
      detectedAt: 1000,
    });

    const clearedOnHash = await handleTabUrlChange(2, 'https://site.example.com/video/100#player');
    expect(clearedOnHash).toBe(false);
    expect(await getTabMedia(2)).toHaveLength(1);

    const clearedOnNav = await handleTabUrlChange(2, 'https://site.example.com/video/101');
    expect(clearedOnNav).toBe(true);
    expect(await getTabMedia(2)).toHaveLength(0);
  });

  it('guards cancelled tasks against late progress patches and preserves active tasks during pruning', async () => {
    const makeTask = (id: string, status: DownloadTask['status']): DownloadTask => ({
      taskId: id,
      mediaId: 'm_1',
      tabId: 1,
      url: 'https://cdn.example.com/master.m3u8',
      type: 'hls',
      filename: `${id}.mp4`,
      status,
      progress: 10,
      downloadedBytes: 1024,
      createdAt: Date.now(),
    });

    await upsertTask(makeTask('active_old', 'downloading'));
    for (let i = 0; i < 32; i++) {
      await upsertTask(makeTask(`done_${i}`, 'completed'));
    }

    const tasks = await getTasks();
    expect(tasks.some((t) => t.taskId === 'active_old')).toBe(true);

    // Cancel active_old, then simulate late OFFSCREEN_PROGRESS arriving
    await patchTask('active_old', { status: 'cancelled' });
    const lateResult = await patchTask(
      'active_old',
      { status: 'downloading', progress: 55 },
      { onlyIfActive: true }
    );
    expect(lateResult).toBeUndefined();

    const afterCancel = (await getTasks()).find((t) => t.taskId === 'active_old');
    expect(afterCancel?.status).toBe('cancelled');
  });
});
