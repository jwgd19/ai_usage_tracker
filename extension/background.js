import { parseGeminiActivityCards } from './gemini_parser.js';

const DEFAULT_SETTINGS = {
  port: 47831,
  token: '',
  googleAccountIndex: 0,
  autoSyncEnabled: true,
  autoSyncIntervalDays: 7,
};

const ALARM_NAME = 'ai_usage_weekly_sync_check';
const DAY_MS = 86_400_000;
const MAX_CHATGPT_CONVERSATIONS_PER_SYNC = 500;

let syncInFlight = false;

async function getStorage(keys) {
  return chrome.storage.local.get(keys);
}

async function setStorage(obj) {
  return chrome.storage.local.set(obj);
}

async function loadSettings() {
  const data = await getStorage(['settings']);
  return { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
}

// A hidden control alone can be a loading transition. Require completed
// pagination and matching counts from both independent DOM selectors.
function hiddenHistoryEnd(d, skipped) {
  return d?.buttonState === 'hidden' && d.more === false && d.loads > 0 &&
    d.busy === false && d.retryButton === false && d.httpError === 0 &&
    d.invalid === 0 && d.seen > 0 && d.oldest > 0 &&
    d.cards === d.details && d.cards === d.seen + skipped;
}

export function reconcileHistory(lastSync, d, server) {
  const m = lastSync?.gemini_web;
  if (m?.error !== 'partial_history_unverified' || d?.error !== m.error ||
      !d.finishedAt || d.finishedAt !== server?.lastSyncAt || !server.verified ||
      server.lastStatus !== 'ok' || m.seen !== d.seen || !hiddenHistoryEnd(d, m.skipped)) return null;
  return {
    lastSync: { ...lastSync, gemini_web: { ...m, at: d.finishedAt, checked: true,
      retryFull: false, status: 'ok', error: null } },
    geminiDiagnostic: { ...d, stage: 'done', historyEnd: true, error: null },
  };
}

async function loadLastSync() {
  const { lastSync, geminiDiagnostic: d } = await getStorage(['lastSync', 'geminiDiagnostic']);
  // Only reconcile a previous ambiguous run if the local database confirms
  // the very same attempt. No page is opened and no activity is uploaded.
  if (lastSync?.gemini_web?.error === 'partial_history_unverified' && d?.finishedAt) {
    const settings = await loadSettings();
    if (settings.token) {
      try {
        const response = await fetch('http://127.0.0.1:' + settings.port + '/health', {
          headers: { Authorization: 'Bearer ' + settings.token },
        });
        const server = response.ok && (await response.json()).web_sync?.gemini_web;
        const repaired = reconcileHistory(lastSync, d, server);
        if (repaired) {
          await setStorage(repaired);
          setBadge('', '#0d9488');
          return repaired.lastSync;
        }
      } catch { /* Keep the original status until the bridge is reachable. */ }
    }
  }
  return lastSync || {
    gpt_web: { at: null, status: null, added: 0, seen: 0, error: null },
    gemini_web: { at: null, status: null, added: 0, seen: 0, skipped: 0, error: null },
  };
}

async function sha256Hex(str) {
  const bytes = new TextEncoder().encode(String(str));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomHex(byteLength = 16) {
  const arr = new Uint8Array(byteLength);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) {
    chrome.action.setBadgeBackgroundColor({ color });
  }
}

async function enqueuePendingBatch(payload) {
  const data = await getStorage(['pendingQueue']);
  const queue = Array.isArray(data.pendingQueue) ? data.pendingQueue : [];
  queue.push({ ...payload, refresh_report: true });
  await setStorage({ pendingQueue: queue });
}

async function sendBatchToBridge(settings, payload) {
  const url = `http://127.0.0.1:${settings.port}/sync/turns`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.token}`,
    },
    body: JSON.stringify(payload),
  });

  if (res.status === 503) {
    const err = new Error('bridge_busy_503');
    err.retryable = true;
    throw err;
  }
  if (!res.ok) {
    let errCode = `http_${res.status}`;
    try {
      const json = await res.json();
      if (json?.error) errCode = json.error;
    } catch {}
    const err = new Error(errCode);
    err.retryable = res.status === 401 || res.status >= 500;
    throw err;
  }
  return res.json();
}

async function flushPendingQueue(settings) {
  if (!settings.token) return { flushed: 0, remaining: 0 };
  const data = await getStorage(['pendingQueue']);
  const queue = Array.isArray(data.pendingQueue) ? data.pendingQueue : [];
  if (queue.length === 0) return { flushed: 0, remaining: 0 };

  const remaining = [];
  let flushed = 0;

  for (let i = 0; i < queue.length; i += 1) {
    try {
      const saved = await sendBatchToBridge(settings, { ...queue[i], refresh_report: true });
      if (!saved.report_refreshed) {
        remaining.push(...queue.slice(i));
        break;
      }
      flushed += 1;
    } catch (err) {
      if (err?.retryable || err instanceof TypeError) {
        remaining.push(...queue.slice(i));
        break;
      }
      // Drop permanently rejected payloads (e.g., 400)
    }
  }

  await setStorage({ pendingQueue: remaining });
  return { flushed, remaining: remaining.length };
}

function waitForTabComplete(tabId, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error('tab_load_timeout'));
    }, timeoutMs);

    function onUpdated(updatedId, info) {
      if (updatedId === tabId && info.status === 'complete') {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) return;
      if (tab?.status === 'complete' && !settled) {
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    });
  });
}

async function openOrReuseTab(matchPattern, targetUrl) {
  const existing = await chrome.tabs.query({ url: matchPattern });
  const reusable = existing.find((t) => t.id != null && !t.discarded);
  if (reusable) {
    return { tabId: reusable.id, created: false };
  }
  const tab = await chrome.tabs.create({ url: targetUrl, active: false });
  await waitForTabComplete(tab.id);
  return { tabId: tab.id, created: true };
}

/**
 * Injected into chatgpt.com tab: reads session + incremental conversation timestamps
 * and hashes IDs strictly in-memory inside the page. Never returns prompt text or titles.
 */
export async function injectedChatGptExtractor(cutoffSec, maxConversations) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function hashHex(str) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  const sessionRes = await fetch('/api/auth/session', { credentials: 'include' });
  if (sessionRes.status === 401 || sessionRes.status === 403) {
    return { status: 'auth_required', errorCode: `session_http_${sessionRes.status}`, turns: [] };
  }
  if (!sessionRes.ok) {
    return { status: 'error', errorCode: `session_http_${sessionRes.status}`, turns: [] };
  }
  const session = await sessionRes.json();
  const accessToken = session?.accessToken;
  if (!accessToken) {
    return { status: 'auth_required', errorCode: 'no_access_token', turns: [] };
  }

  const headers = { Authorization: `Bearer ${accessToken}` };
  const convIds = [];
  const listed = new Set();
  let offset = 0;
  const limit = 50;
  let reachedCutoff = false;
  let incomplete = null;

  while (!reachedCutoff && convIds.length < maxConversations) {
    const listRes = await fetch(
      `/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`,
      { credentials: 'include', headers },
    );
    if (listRes.status === 401 || listRes.status === 403) {
      return { status: 'auth_required', errorCode: `list_http_${listRes.status}`, turns: [] };
    }
    if (!listRes.ok) {
      return { status: 'error', errorCode: `list_http_${listRes.status}`, turns: [] };
    }

    const listData = await listRes.json();
    if (!Array.isArray(listData?.items)) {
      incomplete = 'partial_invalid_list';
      break;
    }
    const items = listData.items;
    if (items.length === 0) {
      if (offset === 0 && listData.total !== 0) incomplete = 'partial_empty_list';
      if (listData.total > offset) incomplete = 'partial_short_list';
      break;
    }

    const before = convIds.length;
    for (const item of items) {
      const updatedSec =
        typeof item.update_time === 'number'
          ? item.update_time
          : typeof item.update_time === 'string'
            ? Date.parse(item.update_time) / 1000
            : 0;
      if (!updatedSec || !item.id) incomplete = 'partial_list_item';
      if (updatedSec && updatedSec < cutoffSec) {
        reachedCutoff = true;
        break;
      }
      if (item.id && !listed.has(item.id)) {
        listed.add(item.id);
        convIds.push(item.id);
        if (convIds.length >= maxConversations) {
          if (item !== items.at(-1)) incomplete = 'partial_conversation_limit';
          break;
        }
      }
    }

    offset += items.length;
    if (reachedCutoff || (Number.isInteger(listData.total) && offset >= listData.total)) break;
    if (before === convIds.length) { incomplete = 'partial_invalid_list'; break; }
    // Without a reliable total, continue until an empty page or the cutoff.
    if (convIds.length >= maxConversations) {
      incomplete = 'partial_conversation_limit';
      break;
    }
    await sleep(250);
  }

  const turns = [];
  for (const convId of convIds) {
    let detailRes, detail;
    try {
      detailRes = await fetch(`/backend-api/conversation/${encodeURIComponent(convId)}`, {
        credentials: 'include',
        headers,
      });
      if (detailRes.ok) detail = await detailRes.json();
    } catch {
      incomplete = 'partial_detail_unreadable';
      await sleep(300);
      continue;
    }
    if (detailRes.status === 429) {
      return { status: 'error', errorCode: 'rate_limited_429', turns };
    }
    if (detailRes.status === 401 || detailRes.status === 403) {
      return { status: 'auth_required', errorCode: `detail_http_${detailRes.status}`, turns };
    }
    if (!detailRes.ok) {
      incomplete = 'partial_detail_http_' + detailRes.status;
      await sleep(300);
      continue;
    }

    const mapping = detail?.mapping && typeof detail.mapping === 'object' ? detail.mapping : {};
    if (!Object.keys(mapping).length) incomplete = 'partial_mapping';
    const defaultModel =
      typeof detail?.default_model_slug === 'string' ? detail.default_model_slug : null;
    const sessionHash = (await hashHex(`session:gpt_web:${convId}`)).slice(0, 24);

    for (const node of Object.values(mapping)) {
      const msg = node?.message;
      if (!msg || msg.author?.role !== 'user') continue;
      if (msg.metadata?.is_visually_hidden_from_conversation === true) continue;
      if (typeof msg.create_time !== 'number' || !Number.isFinite(msg.create_time)) { incomplete = 'partial_message_time'; continue; }

      const atMs = Math.round(msg.create_time * 1000);
      if (atMs < cutoffSec * 1000) continue;

      const msgId = String(msg.id || node.id || atMs);
      const turnHash = (await hashHex(`gpt_web:${convId}:${msgId}`)).slice(0, 32);
      const modelSlug =
        typeof msg.metadata?.model_slug === 'string' && /^[a-zA-Z0-9._:/-]{1,64}$/.test(msg.metadata.model_slug)
          ? msg.metadata.model_slug
          : defaultModel && /^[a-zA-Z0-9._:/-]{1,64}$/.test(defaultModel)
            ? defaultModel
            : null;

      turns.push({
        id: turnHash,
        at: atMs,
        session_hash: sessionHash,
        model: modelSlug,
      });
    }

    await sleep(300);
  }

  return { status: incomplete ? 'error' : 'ok', errorCode: incomplete, turns, conversationsScanned: convIds.length };
}

/**
 * Injected into myactivity.google.com/u/N/product/gemini:
 * Gently scrolls to load recent activity up to cutoffMs, extracts raw card metadata
 * (dateHeader, timeText, short head text for in-extension allowlist classification & hashing).
 */
export function injectedGeminiActivityScraper(previousCount, retry) {

  const href = location.href;
  if (href.includes('accounts.google.com')) {
    return { status: 'auth_required', errorCode: 'google_signin_required', cards: [] };
  }

  const dateLineRe =
    /^(?:Today|Yesterday|今天|昨天|(?:[A-Za-z]+,\s*)?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:,\s*\d{4})?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*(?:\s+\d{4})?|\d{4}[-/]\d{1,2}[-/]\d{1,2})$/i;
  const timeLineRe = /\b(?:\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)|(?:[01]?\d|2[0-3]):[0-5]\d)\b/i;

  function extractVisibleCards() {
    const results = [];
    // Google My Activity organizes items under day groups or cards containing [data-date] / c-wiz / listitem
    const dayContainers = document.querySelectorAll('[data-date]');
    if (dayContainers.length > 0) {
      for (const dayEl of dayContainers) {
        const rawDateAttr = dayEl.getAttribute('data-date') || '';
        let dateHeader = '';
        if (/^\d{8}$/.test(rawDateAttr)) {
          dateHeader = `${rawDateAttr.slice(0, 4)}-${rawDateAttr.slice(4, 6)}-${rawDateAttr.slice(6, 8)}`;
        } else {
          const h = dayEl.querySelector('h2, h3, [role="heading"]');
          dateHeader = h ? h.textContent.trim() : rawDateAttr;
        }

        const itemNodes = dayEl.querySelectorAll('[data-token], [role="listitem"], .xDtZAf, .QTGV3c');
        const seenEl = new Set();
        for (const item of itemNodes) {
          if (seenEl.has(item)) continue;
          // Skip nested descendants if parent already captured
          if (item.parentElement && item.parentElement.closest('[data-token], [role="listitem"], .xDtZAf, .QTGV3c')) continue;
          seenEl.add(item);

          const lines = (item.innerText || '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          if (lines.length === 0) continue;

          const cardText = lines.find((l) => !dateLineRe.test(l) && !/^Details$/i.test(l) && !/^Gemini Apps$/i.test(l)) || lines[0];
          const timeText = lines.find((l) => l !== cardText && timeLineRe.test(l)) || '';
          results.push({ dateHeader, cardText: cardText.slice(0, 140), timeText });
        }
      }
      if (results.length > 0) return results;
    }

    // Fallback: scan main text blocks linearly by headings & cards
    const main = document.querySelector('main') || document.body;
    const blocks = main.querySelectorAll('h2, h3, [role="heading"], [role="listitem"], [data-token], article');
    let currentDate = '';
    for (const el of blocks) {
      if (el.parentElement?.closest('[role="listitem"], [data-token], article')) continue;
      const txt = (el.innerText || '').trim();
      if (!txt) continue;
      const lines = txt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length === 1 && dateLineRe.test(lines[0])) {
        currentDate = lines[0];
        continue;
      }
      if (el.matches('h2, h3, [role="heading"]')) {
        if (dateLineRe.test(lines[0])) currentDate = lines[0];
        continue;
      }
      const cardText = lines.find((l) => !dateLineRe.test(l) && !/^Details$/i.test(l) && !/^Gemini Apps$/i.test(l)) || lines[0];
      const timeText = lines.find((l) => l !== cardText && timeLineRe.test(l)) || '';
      if (cardText) {
        results.push({ dateHeader: currentDate, cardText: cardText.slice(0, 140), timeText });
      }
    }
    return results;
  }

  const cards = extractVisibleCards();
  if (document.querySelector('form#captcha-form') || /unusual traffic|异常流量/i.test(document.title)
      || (!cards.length && document.querySelector('iframe[src*="recaptcha"]'))) {
    return { status: 'error', errorCode: 'google_challenge' };
  }
  // Count only same-origin fetch failures; do not collect resource names.
  const statuses = performance.getEntriesByType('resource')
    .filter(r => ['fetch', 'xmlhttprequest'].includes(r.initiatorType) && r.name.startsWith(location.origin + '/'))
    .map(r => r.responseStatus).filter(code => code >= 400);
  const httpError = statuses.find(code => code === 429 || code === 403) || statuses.at(-1) || 0;
  const height = document.documentElement.scrollHeight;
  // My Activity uses an inner scrolling surface and an accessible pagination
  // button. window.scrollTo alone can leave the first 100 cards unchanged.
  const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
    if (el.closest('[data-token], article')) return false;
    const label = (el.getAttribute('aria-label') || el.textContent || '').trim();
    return /^(?:load more|加载更多|載入更多)$/i.test(label);
  });
  const visible = el => !el.closest('[hidden], [aria-hidden="true"]') &&
    (!el.checkVisibility || el.checkVisibility({ visibilityProperty: true }));
  const enabled = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const more = buttons.filter(el => visible(el) && enabled(el)).at(-1) || buttons.at(-1);
  const buttonState = !more ? 'absent' : !enabled(more) ? 'disabled' : !visible(more) ? 'hidden' : 'enabled';
  const busy = [...document.querySelectorAll('[aria-busy="true"], [role="progressbar"]')].some(visible);
  const retryButton = [...document.querySelectorAll('button, [role="button"]')].some(el =>
    /^(try again|retry|重试)$/i.test((el.getAttribute('aria-label') || el.textContent || '').trim()));
  const details = document.querySelectorAll('[aria-label^="Open details of activity"]').length;
  const endLabel = [...document.querySelectorAll('[role="status"], [aria-live], footer')].some(el =>
    /^(?:no more (?:items|results|activity)|end of (?:results|activity)|you(?:'|’)ve reached the end|没有更多活动)[.!。]?$/i.test(el.textContent.trim()));
  let action = 'wait';
  if (![403, 429].includes(httpError) && (cards.length !== previousCount || retry)) {
    const items = document.querySelectorAll('[data-token], [role="listitem"], article');
    const end = more || items[items.length - 1];
    end?.scrollIntoView({ block: 'end', behavior: 'instant' });
    for (let parent = end?.parentElement; parent; parent = parent.parentElement) {
      if (parent.scrollHeight > parent.clientHeight && /auto|scroll/.test(getComputedStyle(parent).overflowY)) {
        parent.scrollTop = parent.scrollHeight;
      }
    }
    window.scrollTo(0, height);
    action = 'scroll';
    if (buttonState === 'enabled' && !busy) {
      more.click();
      action = 'load_more';
    }
  }
  return { status: 'ok', cards, height, action, more: buttonState === 'enabled', buttonState, busy, retryButton, details, endLabel, httpError };
}

// Parse each snapshot in the worker with the same calendar rules as ingestion.
// Retain events from earlier snapshots even when the page virtualizes its list.
export async function collectGeminiPages(readPage, cutoffMs, nowMs, maxSteps, checkpoint = async () => {}) {
  const events = new Map();
  let previous, stagnant = 0, skipped = 0, invalid = false;
  let errorCode = 'partial_scroll_limit';
  let historyEnd = false, requestedAt = null, loads = 0, grew = false, hadFailure = false;
  for (let step = 0; step < maxSteps; step++) {
    const page = await readPage(step);
    if (!page || page.status !== 'ok') {
      return { status: page?.status || 'error', errorCode: page?.errorCode || 'empty_script_result',
        turns: [...events.values()], skipped };
    }
    if (requestedAt !== null && page.cards.length > requestedAt) grew = true;
    if (page.action === 'load_more') {
      requestedAt = page.cards.length;
      loads++;
    }
    hadFailure ||= Boolean(page.retryButton || page.httpError);
    const parsed = parseGeminiActivityCards(page.cards, { cutoffMs, nowMs });
    const fresh = [];
    for (const t of parsed.turns) {
      if (!events.has(t.fingerprint)) fresh.push(t);
      events.set(t.fingerprint, t);
    }
    await checkpoint(fresh, parsed, page.cards.length);
    skipped = Math.max(skipped, parsed.skippedNonTurns);
    invalid ||= parsed.invalid > 0;
    if ([403, 429].includes(page.httpError)) {
      errorCode = 'partial_activity_http_' + page.httpError;
      break;
    }
    if (parsed.oldestMsSeen !== null && parsed.oldestMsSeen < cutoffMs) {
      errorCode = invalid ? 'partial_invalid_time' : events.size ? null : 'partial_no_prompts';
      break;
    }
    const marker = [page.height, page.cards.length, parsed.oldestMsSeen, events.size, page.details, page.more, page.buttonState, page.busy, page.retryButton, page.endLabel].join('/');
    stagnant = previous === marker ? stagnant + 1 : 0;
    previous = marker;
    if (stagnant >= (page.busy || page.more ? 10 : 5)) {
      if (page.httpError) errorCode = 'partial_activity_http_' + page.httpError;
      else if (page.retryButton) errorCode = 'partial_page_error';
      else if (!page.cards.length) errorCode = 'partial_empty_page';
      else if (page.details > page.cards.length) errorCode = 'partial_layout_mismatch';
      else if (page.busy) errorCode = 'partial_page_loading';
      else if (page.more === false) {
        const hiddenEnd = grew && hiddenHistoryEnd({
          ...page, loads, cards: page.cards.length, invalid: parsed.invalid,
          seen: events.size, oldest: parsed.oldestMsSeen,
        }, parsed.skippedNonTurns);
        historyEnd = Boolean((page.endLabel || hiddenEnd) && events.size && !invalid && !hadFailure);
        errorCode = historyEnd ? null : 'partial_history_unverified';
      } else errorCode = 'partial_scroll_stalled';
      break;
    }
  }
  return { status: errorCode ? 'error' : 'ok', errorCode, historyEnd, turns: [...events.values()], skipped };
}

async function syncChatGpt(settings, lookbackDays) {
  const startedAt = Date.now();
  const cutoffSec = Math.floor((startedAt - lookbackDays * DAY_MS) / 1000);
  const { tabId, created } = await openOrReuseTab('https://chatgpt.com/*', 'https://chatgpt.com/');

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: injectedChatGptExtractor,
      args: [cutoffSec, MAX_CHATGPT_CONVERSATIONS_PER_SYNC],
    });

    const finishedAt = Date.now();
    const res = result || { status: 'error', errorCode: 'empty_script_result', turns: [] };

    return {
      sync_id: randomHex(16),
      source: 'gpt_web',
      status: res.status,
      started_at: startedAt,
      finished_at: finishedAt,
      lookback_days: lookbackDays,
      skipped_non_turns: 0,
      error_code: res.errorCode || null,
      refresh_report: false,
      turns: Array.isArray(res.turns) ? res.turns : [],
    };
  } finally {
    if (created) {
      chrome.tabs.remove(tabId).catch(() => {});
    }
  }
}

// Never store raw Chrome exceptions: they can contain an account URL or page text.
export function diagnosticCode(stage, error) {
  const message = String(error?.message || '');
  const kind = /no tab|tab.*closed/i.test(message) ? 'tab_closed'
    : /frame.*removed|frame.*not found|navigation/i.test(message) ? 'navigated'
    : /cannot access|permission/i.test(message) ? 'access_denied'
    : /timeout|timed out/i.test(message) ? 'timeout'
    : /quota|storage.*full/i.test(message) ? 'quota'
    : /too large|message length/i.test(message) ? 'size_limit'
    : error instanceof TypeError ? 'type_error'
    : error instanceof ReferenceError ? 'reference_error'
    : error instanceof RangeError ? 'range_error'
    : 'failed';
  return stage === 'tab' && kind === 'tab_closed' ? kind : stage + '_' + kind;
}

async function syncGemini(settings, lookbackDays, foreground = false) {
  const startedAt = Date.now();
  const idx = Math.max(0, Math.trunc(Number(settings.googleAccountIndex) || 0));
  const targetUrl = 'https://myactivity.google.com/u/' + idx + '/product/gemini';
  const payload = {
    sync_id: randomHex(), source: 'gemini_web', status: 'error',
    started_at: startedAt, finished_at: startedAt, lookback_days: lookbackDays,
    skipped_non_turns: 0, error_code: null, refresh_report: false, turns: [],
  };
  const stats = { stage: 'open', page: 0, cards: 0, invalid: 0, oldest: null, seen: 0, startedAt };
  let tab, lastCount = -1, unchanged = 0;
  try {
    await setStorage({ geminiDiagnostic: stats });
    tab = await chrome.tabs.create({ url: targetUrl, active: foreground });
    stats.stage = 'load';
    await waitForTabComplete(tab.id, 30_000);
    const res = await collectGeminiPages(async step => {
      stats.page = step + 1;
      await new Promise(resolve => setTimeout(resolve, step ? 900 : 1500));
      stats.stage = 'tab';
      const current = await chrome.tabs.get(tab.id);
      if (current.discarded) return { status: 'error', errorCode: 'tab_discarded' };
      if (current.url?.startsWith('https://accounts.google.com/')) {
        return { status: 'auth_required', errorCode: 'google_signin_required' };
      }
      if (current.url && new URL(current.url).pathname.startsWith('/sorry/')) {
        return { status: 'error', errorCode: 'google_challenge' };
      }
      if (current.url && !current.url.startsWith('https://myactivity.google.com/')) {
        return { status: 'error', errorCode: 'unexpected_redirect' };
      }
      stats.stage = 'inject';
      const [response] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: injectedGeminiActivityScraper,
        args: [lastCount, unchanged === 3],
      });
      const page = response?.result;
      if (page?.action === 'load_more') stats.loads = (stats.loads || 0) + 1;
      if (page?.status === 'ok') {
        stats.more = page.more;
        stats.buttonState = page.buttonState;
        stats.httpError = page.httpError;
        stats.details = page.details;
        stats.busy = page.busy;
        stats.endLabel = page.endLabel;
        stats.retryButton = page.retryButton;
      }
      stats.stage = 'parse';
      return response?.result;
    }, startedAt - lookbackDays * DAY_MS, startedAt, lookbackDays > 30 ? 120 : 40,
    async (fresh, parsed, count) => {
      unchanged = lastCount === count ? unchanged + 1 : 0;
      lastCount = count;
      stats.cards = count;
      stats.invalid = Math.max(stats.invalid, parsed.invalid);
      if (parsed.oldestMsSeen != null) stats.oldest = Math.min(stats.oldest ?? Infinity, parsed.oldestMsSeen);
      payload.skipped_non_turns = Math.max(payload.skipped_non_turns, parsed.skippedNonTurns);
      stats.stage = 'hash';
      for (const item of fresh) {
        const id = (await sha256Hex(item.fingerprint)).slice(0, 32);
        payload.turns.push({ id, at: item.at, session_hash: null, model: null });
      }
      stats.seen = payload.turns.length;
      stats.stage = 'checkpoint';
      // A worker restart can interrupt a long scroll. Only hashed rows are persisted.
      if (fresh.length) await setStorage({ geminiCheckpoint: {
        ...payload, finished_at: Date.now(), error_code: 'partial_interrupted',
      } });
      stats.stage = 'scroll';
      await setStorage({ geminiDiagnostic: stats });
    });
    stats.historyEnd = res.historyEnd === true;
    payload.status = res.status;
    payload.error_code = res.errorCode;
  } catch (error) {
    payload.error_code = (payload.turns.length ? 'partial_' : '') + diagnosticCode(stats.stage, error);
  } finally {
    if (tab?.id != null) await chrome.tabs.remove(tab.id).catch(() => {});
  }
  payload.finished_at = Date.now();
  await setStorage({ geminiDiagnostic: { ...stats, stage: payload.status === 'ok' ? 'done' : stats.stage,
    error: payload.error_code, finishedAt: payload.finished_at } }).catch(() => {});
  return payload;
}

export async function runFullSync({ forceLookbackDays = null, reason = 'manual', geminiOnly = false } = {}) {
  if (syncInFlight) return { ok: false, error: 'sync_already_running' };
  syncInFlight = true;
  try {
    const settings = await loadSettings();
    if (!settings.token) {
      setBadge('!', '#f59e0b');
      return { ok: false, error: 'missing_token' };
    }
    setBadge('...', '#6366f1');
    const lastSync = await loadLastSync();
    const now = Date.now();
    const pending = geminiOnly ? { remaining: 0 } : await flushPendingQueue(settings);
    const { geminiCheckpoint } = await getStorage(['geminiCheckpoint']);
    if (geminiCheckpoint?.turns?.length) {
      try {
        await sendBatchToBridge(settings, { ...geminiCheckpoint, refresh_report: true });
        await setStorage({ geminiCheckpoint: null });
      } catch {
        setBadge('!', '#f59e0b');
        return { ok: false, error: 'checkpoint_restore_failed' };
      }
    }
    let saved = false;
    let ok = !pending.remaining;
    for (const [source, collect] of [['gpt_web', syncChatGpt], ['gemini_web', syncGemini]]) {
      if (geminiOnly && source !== 'gemini_web') continue;
      if (reason === 'weekly_alarm' && !syncDue(lastSync[source], now, settings.autoSyncIntervalDays)) continue;
      const startedAt = Date.now();
      const prev = lastSync[source] || {};
      // V2 did not verify coverage. Revisit the full window on upgrade.
      const elapsed = prev.checked && prev.at && !prev.retryFull ? Math.ceil((now - prev.at) / DAY_MS) + 2 : 90;
      const days = forceLookbackDays || Math.max(7, Math.min(90, elapsed));
      let payload;
      try {
        payload = await collect(settings, days, geminiOnly);
      } catch (error) {
        payload = {
          source, sync_id: randomHex(), status: 'error', error_code: diagnosticCode('collect', error),
          started_at: startedAt, finished_at: Date.now(), lookback_days: days,
          refresh_report: false, turns: [],
        };
      }
      const complete = payload.status === 'ok';
      payload.coverage_checked = complete;
      try {
        const resp = await sendBatchToBridge(settings, payload);
        saved = true;
        if (source === 'gemini_web') await setStorage({ geminiCheckpoint: null });
        lastSync[source] = {
          at: complete ? now : prev.at, checked: complete || Boolean(prev.checked),
          retryFull: !complete && days === 90,
          status: payload.status, added: resp.turns_added ?? 0, seen: payload.turns.length,
          skipped: payload.skipped_non_turns || 0, error: payload.error_code,
        };
        if (!complete) ok = false;
      } catch (err) {
        ok = false;
        if (err.retryable || err instanceof TypeError) {
          await enqueuePendingBatch(payload);
          if (source === 'gemini_web') await setStorage({ geminiCheckpoint: null });
        }
        lastSync[source] = { ...prev, retryFull: days === 90, status: 'bridge_error', error: err.message };
      }
    }
    await setStorage(geminiOnly ? { lastSync } : { lastSync, lastAttempt: now });
    let refreshed = false;
    if (saved) {
      try {
        const response = await fetch(`http://127.0.0.1:${settings.port}/report/refresh`, {
          method: 'POST', headers: { Authorization: 'Bearer ' + settings.token },
        });
        refreshed = response.ok && (await response.json()).report_refreshed === true;
      } catch { /* Report failure is separate from an accepted batch. */ }
    }
    ok = ok && refreshed;
    setBadge(ok ? 'OK' : '!', ok ? '#0d9488' : '#f59e0b');
    if (ok) setTimeout(() => setBadge('', '#0d9488'), 8000);
    return { ok, reason, outcomes: lastSync, refreshed,
      error: saved && !refreshed ? 'report_refresh_failed' : null };
  } finally {
    syncInFlight = false;
  }
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 360 }); // check every 6 hours
  }
}

export function syncDue(previous, now, days) {
  return Boolean(previous?.retryFull) || !previous?.at ||
    now - previous.at >= Math.max(1, Number(days) || 7) * DAY_MS;
}

async function checkWeeklyAutoSync() {
  const settings = await loadSettings();
  if (!settings.token) return;

  await flushPendingQueue(settings);

  if (!settings.autoSyncEnabled) return;

  const lastSync = await loadLastSync();
  const now = Date.now();

  // Only auto-run once the user has done at least one initial sync (so account index is confirmed)
  const gptAt = lastSync.gpt_web?.at;
  const gemAt = lastSync.gemini_web?.at;
  if (!gptAt && !gemAt && !lastSync.gpt_web?.status && !lastSync.gemini_web?.status) return;

  const { lastAttempt } = await getStorage(['lastAttempt']);
  if (lastAttempt && now - lastAttempt < DAY_MS) return;
  if (['gpt_web', 'gemini_web'].some(source => syncDue(lastSync[source], now, settings.autoSyncIntervalDays))) {
    await runFullSync({ reason: 'weekly_alarm' });
  }
}

if (typeof chrome !== 'undefined') registerListeners();

function registerListeners() {
  chrome.runtime.onInstalled.addListener(() => {
    ensureAlarm();
    loadLastSync();
  });

  chrome.runtime.onStartup.addListener(() => {
    ensureAlarm();
    checkWeeklyAutoSync();
  });

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) {
      checkWeeklyAutoSync();
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      if (msg?.type === 'GET_STATE') {
        const settings = await loadSettings();
        const lastSync = await loadLastSync();
        const { pendingQueue = [] } = await getStorage(['pendingQueue']);
        let bridgeHealth = { reachable: false };
        if (settings.token) {
          try {
            const res = await fetch(`http://127.0.0.1:${settings.port}/health`, {
              headers: { Authorization: `Bearer ${settings.token}` },
            });
            if (res.ok) {
              bridgeHealth = { reachable: true, ...(await res.json()) };
            } else {
              bridgeHealth = { reachable: false, error: `http_${res.status}` };
            }
          } catch {
            bridgeHealth = { reachable: false, error: 'offline' };
          }
        }
        sendResponse({
          settings,
          lastSync,
          geminiDiagnostic: (await getStorage(['geminiDiagnostic'])).geminiDiagnostic,
          pendingCount: pendingQueue.length,
          syncInFlight,
          bridgeHealth,
        });
        return;
      }

      if (msg?.type === 'SAVE_SETTINGS') {
        const prev = await loadSettings();
        const next = {
          ...DEFAULT_SETTINGS,
          port: Math.max(1024, Math.min(65535, Math.trunc(Number(msg.settings?.port) || 47831))),
          token: String(msg.settings?.token || '').trim(),
          googleAccountIndex: Math.max(0, Math.min(20, Math.trunc(Number(msg.settings?.googleAccountIndex) || 0))),
          autoSyncEnabled: Boolean(msg.settings?.autoSyncEnabled),
          autoSyncIntervalDays: Math.max(1, Math.min(30, Math.trunc(Number(msg.settings?.autoSyncIntervalDays) || 7))),
        };

        const configChanged = prev.port !== next.port;
        await setStorage({
          settings: next,
          ...(prev.googleAccountIndex !== next.googleAccountIndex || configChanged ? { lastSync: null } : {}),
          ...(configChanged ? { pendingQueue: [], geminiCheckpoint: null } : {}),
        });
        await ensureAlarm();
        sendResponse({ ok: true, clearedQueue: configChanged });
        return;
      }

      if (msg?.type === 'SYNC_NOW') {
        const res = await runFullSync({
          forceLookbackDays: msg.lookbackDays || null,
          reason: 'manual_popup',
          geminiOnly: msg.source === 'gemini_web',
        });
        sendResponse(res);
        return;
      }

      sendResponse({ ok: false, error: 'unknown_message' });
    })().catch((err) => {
      sendResponse({ ok: false, error: err?.message || 'internal_error' });
    });

    return true;
  });
}
