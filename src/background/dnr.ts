import type { RequestHeadersMeta } from '../shared/types';

const MIN_RULE_ID = 10000;
const MAX_RULE_ID = 900000;

export type DnrRuleMode = 'extension_fetch' | 'browser_download';

let dnrQueue: Promise<unknown> = Promise.resolve();

function serializedDnr<T>(fn: () => Promise<T>): Promise<T> {
  const next = dnrQueue.then(fn, fn);
  dnrQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function extractDomains(urls: string[]): string[] {
  const domains = new Set<string>();
  for (const raw of urls) {
    try {
      const host = new URL(raw).hostname.toLowerCase();
      if (host) domains.add(host);
    } catch {
      // Ignore malformed URLs
    }
  }
  return Array.from(domains);
}

function buildHeaderModifications(
  headers: RequestHeadersMeta
): chrome.declarativeNetRequest.ModifyHeaderInfo[] {
  const requestHeaders: chrome.declarativeNetRequest.ModifyHeaderInfo[] = [];
  if (headers.referer) {
    requestHeaders.push({
      header: 'Referer',
      operation: chrome.declarativeNetRequest.HeaderOperation.SET,
      value: headers.referer,
    });
  }
  if (headers.origin) {
    requestHeaders.push({
      header: 'Origin',
      operation: chrome.declarativeNetRequest.HeaderOperation.SET,
      value: headers.origin,
    });
  } else if (headers.referer) {
    // Prevent chrome-extension://<id> Origin from leaking to hotlink-protected CDNs
    requestHeaders.push({
      header: 'Origin',
      operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE,
    });
  }
  return requestHeaders;
}

function buildRuleCondition(
  domains: string[],
  mode: DnrRuleMode
): chrome.declarativeNetRequest.RuleCondition {
  if (mode === 'browser_download') {
    // chrome.downloads.download runs outside any tab (tabId = -1) and may lack extension initiator
    return {
      requestDomains: domains,
      tabIds: [chrome.tabs.TAB_ID_NONE],
      resourceTypes: [
        chrome.declarativeNetRequest.ResourceType.OTHER,
        chrome.declarativeNetRequest.ResourceType.MEDIA,
        chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST,
      ],
    };
  }

  return {
    requestDomains: domains,
    initiatorDomains: [chrome.runtime.id],
    resourceTypes: [
      chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST,
      chrome.declarativeNetRequest.ResourceType.MEDIA,
      chrome.declarativeNetRequest.ResourceType.OTHER,
    ],
  };
}

async function allocateRuleId(): Promise<number> {
  const existing = await chrome.declarativeNetRequest.getSessionRules();
  const usedIds = new Set(existing.map((r) => r.id));
  let maxId = MIN_RULE_ID - 1;
  for (const id of usedIds) {
    if (id >= MIN_RULE_ID && id < MAX_RULE_ID && id > maxId) {
      maxId = id;
    }
  }
  let candidate = maxId + 1;
  if (candidate >= MAX_RULE_ID) {
    candidate = MIN_RULE_ID;
    while (usedIds.has(candidate) && candidate < MAX_RULE_ID) {
      candidate++;
    }
  }
  return candidate;
}

export function addTempHeaderRule(
  targetUrls: string | string[],
  headers: RequestHeadersMeta,
  mode: DnrRuleMode = 'extension_fetch'
): Promise<number | null> {
  if (!headers.referer && !headers.origin) {
    return Promise.resolve(null);
  }

  const urls = Array.isArray(targetUrls) ? targetUrls : [targetUrls];
  const domains = extractDomains(urls);
  if (domains.length === 0) {
    return Promise.resolve(null);
  }

  const requestHeaders = buildHeaderModifications(headers);
  if (requestHeaders.length === 0) {
    return Promise.resolve(null);
  }

  return serializedDnr(async () => {
    try {
      const ruleId = await allocateRuleId();
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [
          {
            id: ruleId,
            priority: 1,
            action: {
              type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
              requestHeaders,
            },
            condition: buildRuleCondition(domains, mode),
          },
        ],
      });
      return ruleId;
    } catch {
      return null;
    }
  });
}

export function expandHeaderRuleDomains(
  ruleId: number | null | undefined,
  headers: RequestHeadersMeta | undefined,
  additionalUrls: string[]
): Promise<void> {
  if (!ruleId || !headers || (!headers.referer && !headers.origin)) {
    return Promise.resolve();
  }
  const extraDomains = extractDomains(additionalUrls);
  if (extraDomains.length === 0) {
    return Promise.resolve();
  }

  return serializedDnr(async () => {
    try {
      const existingRules = await chrome.declarativeNetRequest.getSessionRules();
      const current = existingRules.find((r) => r.id === ruleId);
      const currentDomains = current?.condition?.requestDomains ?? [];
      const merged = Array.from(new Set([...currentDomains, ...extraDomains]));
      if (current && merged.length === currentDomains.length) {
        return;
      }

      const requestHeaders = buildHeaderModifications(headers);
      if (requestHeaders.length === 0) return;

      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [
          {
            id: ruleId,
            priority: 1,
            action: {
              type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
              requestHeaders,
            },
            condition: buildRuleCondition(merged, 'extension_fetch'),
          },
        ],
      });
    } catch {
      // Ignore rule update errors
    }
  });
}

export function removeTempHeaderRule(ruleId: number | null | undefined): Promise<void> {
  if (!ruleId) return Promise.resolve();
  return serializedDnr(async () => {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
      });
    } catch {
      // Ignore cleanup errors
    }
  });
}

export function sweepOrphanDnrRules(activeRuleIds: Set<number>): Promise<void> {
  return serializedDnr(async () => {
    try {
      const existing = await chrome.declarativeNetRequest.getSessionRules();
      const orphanIds = existing
        .map((r) => r.id)
        .filter((id) => id >= MIN_RULE_ID && !activeRuleIds.has(id));
      if (orphanIds.length > 0) {
        await chrome.declarativeNetRequest.updateSessionRules({
          removeRuleIds: orphanIds,
        });
      }
    } catch {
      // Ignore sweep errors
    }
  });
}
