import type { RuntimeMessage } from './types';

export function isExtensionContextValid(): boolean {
  try {
    return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

export function sendRuntimeMessage<TResponse = unknown>(
  message: RuntimeMessage
): Promise<TResponse> {
  if (!isExtensionContextValid()) {
    return Promise.reject(new Error('Extension context invalidated'));
  }

  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response: TResponse) => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message));
          return;
        }
        resolve(response);
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export function safeNotify(message: RuntimeMessage): void {
  if (!isExtensionContextValid()) return;
  try {
    chrome.runtime.sendMessage(message, () => {
      // Ignore "Receiving end does not exist" when popup is closed
      void chrome.runtime.lastError;
    });
  } catch {
    // Ignore invalidated context errors
  }
}
