export type MediaType = 'mp4' | 'webm' | 'hls';

export interface RequestHeadersMeta {
  referer?: string;
  origin?: string;
}

export interface HlsVariant {
  url: string;
  bandwidth?: number;
  resolution?: string;
  label: string;
  audioUrl?: string;
  hasSeparateAudio?: boolean;
}

export interface DetectedMedia {
  id: string;
  tabId: number;
  url: string;
  type: MediaType;
  title: string;
  contentLength?: number;
  variants?: HlsVariant[];
  headers: RequestHeadersMeta;
  detectedAt: number;
}

export type DownloadStatus =
  | 'queued'
  | 'fetching_playlist'
  | 'downloading'
  | 'muxing'
  | 'saving'
  | 'completed'
  | 'cancelled'
  | 'error';

export type OutputFormat = 'mp4' | 'ts';

export interface DownloadTask {
  taskId: string;
  mediaId: string;
  tabId: number;
  url: string;
  audioUrl?: string;
  hasSeparateAudio?: boolean;
  type: MediaType;
  filename: string;
  outputFormat?: OutputFormat;
  headers?: RequestHeadersMeta;
  dnrRuleId?: number;
  blobUrl?: string;
  status: DownloadStatus;
  progress: number;
  completedSegments?: number;
  totalSegments?: number;
  downloadedBytes: number;
  chromeDownloadId?: number;
  errorMessage?: string;
  warningMessage?: string;
  createdAt: number;
}

export interface TabPopupState {
  tabId: number;
  media: DetectedMedia[];
  tasks: DownloadTask[];
}

export type RuntimeMessage =
  | {
      type: 'CONTENT_PAGE_TITLE';
      title: string;
    }
  | {
      type: 'CONTENT_MEDIA_FOUND';
      url: string;
      mediaType: MediaType;
      title?: string;
    }
  | {
      type: 'CONTENT_RESCAN';
    }
  | {
      type: 'POPUP_GET_STATE';
      tabId: number;
    }
  | {
      type: 'POPUP_RESCAN';
      tabId: number;
    }
  | {
      type: 'POPUP_CLEAR_MEDIA';
      tabId: number;
    }
  | {
      type: 'POPUP_RESOLVE_HLS';
      tabId: number;
      mediaId: string;
    }
  | {
      type: 'POPUP_START_DOWNLOAD';
      tabId: number;
      mediaId: string;
      variantUrl?: string;
      filename?: string;
      outputFormat?: OutputFormat;
    }
  | {
      type: 'POPUP_RETRY_DOWNLOAD';
      taskId: string;
    }
  | {
      type: 'POPUP_CANCEL_DOWNLOAD';
      taskId: string;
    }
  | {
      type: 'POPUP_CLEAR_FINISHED_TASKS';
    }
  | {
      type: 'OFFSCREEN_RESOLVE_HLS';
      url: string;
    }
  | {
      type: 'OFFSCREEN_START_HLS';
      taskId: string;
      url: string;
      audioUrl?: string;
      outputFormat: OutputFormat;
    }
  | {
      type: 'OFFSCREEN_ADD_DNR_DOMAINS';
      taskId: string;
      urls: string[];
    }
  | {
      type: 'OFFSCREEN_CANCEL_HLS';
      taskId: string;
    }
  | {
      type: 'OFFSCREEN_REVOKE_BLOB';
      blobUrl: string;
    }
  | {
      type: 'OFFSCREEN_PROGRESS';
      taskId: string;
      status: DownloadStatus;
      progress: number;
      completedSegments?: number;
      totalSegments?: number;
      downloadedBytes: number;
      warningMessage?: string;
    }
  | {
      type: 'OFFSCREEN_COMPLETE';
      taskId: string;
      blobUrl: string;
      actualExtension: 'mp4' | 'ts';
      downloadedBytes: number;
      warningMessage?: string;
    }
  | {
      type: 'OFFSCREEN_ERROR';
      taskId: string;
      errorMessage: string;
      cancelled?: boolean;
    }
  | {
      type: 'STATE_UPDATED';
      tabId?: number;
    };
