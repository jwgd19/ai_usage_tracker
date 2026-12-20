import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { shortHash, sha256Hex } from '../src/scanners/common.mjs';
import { collectGeminiPages, injectedChatGptExtractor, injectedGeminiActivityScraper, reconcileHistory, syncDue, runFullSync } from '../extension/background.js';
import { renderReportHtml } from '../src/report.mjs';

import { openDatabase } from '../src/db.mjs';
import { scanCodexSessions } from '../src/scanners/codex.mjs';
import { scanAntigravityLogs } from '../src/scanners/antigravity.mjs';
import { aggregateBuckets, extractHourlyDataset } from '../src/aggregate.mjs';
import { generateReportFile } from '../src/report.mjs';
import { createBridgeServer, validateSyncPayload } from '../src/bridge.mjs';
import {
  classifyGeminiActivityText,
  parseActivityDateHeader,
  parseActivityTime,
  parseGeminiActivityCards,
} from '../extension/gemini_parser.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ai-usage-tracker-${prefix}-`));
}

test('Antigravity migrates copied V2 history once and keeps separate branch work', () => {
  const root = makeTempDir('branch');
  const db = openDatabase(':memory:');
  try {
    const at = 1797730000000;
    const input = { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, created_at: at, text: 'sample' };
    const reply = { type: 'PLANNER_RESPONSE', step_index: 2, created_at: at, input_tokens: 40, output_tokens: 10 };
    for (const branch of ['a', 'b']) {
      const rel = branch + '/.system_generated/logs/transcript.jsonl';
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, [input, { ...reply, extra: branch }].map(v => JSON.stringify(v)).join('\n') + '\n');
      const h = sha256Hex('file:gemini_antigravity:' + rel);
      const legacy = key => shortHash('gemini_antigravity:' + h + ':' + key, 32);
      db.prepare("INSERT INTO turns VALUES(?,?,'gemini','gemini_antigravity',NULL,NULL)").run(legacy('turn:step:1'), at);
      db.prepare("INSERT INTO token_usage VALUES(?,?,'gemini','gemini_antigravity',NULL,40,0,10,NULL)").run(legacy('tok:step:2'), at);
      const stat = fs.statSync(file);
      db.prepare("INSERT INTO cursors VALUES(?,'gemini_antigravity',?,?,?,?)").run(h, stat.size, Math.trunc(stat.mtimeMs), stat.size, '{"lineCount":2}');
    }
    db.prepare("INSERT INTO turns VALUES('keep',?,'gemini','gemini_web',NULL,NULL)").run(at);
    scanAntigravityLogs(db, root);
    assert.equal(db.prepare('SELECT count(*) n FROM turns').get().n, 2);
    assert.equal(db.prepare('SELECT count(*) n FROM token_usage').get().n, 1);
    assert.equal(scanAntigravityLogs(db, root).filesScanned, 0);
    for (const branch of ['a', 'b']) {
      fs.appendFileSync(path.join(root, branch, '.system_generated/logs/transcript.jsonl'),
        [{ ...input, step_index: 3, text: branch }, { ...reply, step_index: 4 }].map(v => JSON.stringify(v)).join('\n') + '\n');
    }
    const added = scanAntigravityLogs(db, root);
    assert.equal(added.turnsAdded, 2);
    assert.equal(added.tokenRowsAdded, 2);
    assert.equal(db.prepare("SELECT source FROM turns WHERE id='keep'").get().source, 'gemini_web');
  } finally { db.close(); cleanupTempDir(root); }
});

test('Generated HTML and backend agree at exact rolling cutoffs for all granularities', () => {
  const db = openDatabase(':memory:');
  try {
    const nowMs = new Date(2026, 11, 19, 22, 54, 14).getTime();
    const timestamps = [nowMs, nowMs + 1];
    for (const days of [7, 30, 90]) {
      const cut = nowMs - days * 86400000;
      timestamps.push(cut - 1, cut, cut + 1);
    }
    for (const at of timestamps) {
      db.prepare("INSERT INTO turns VALUES(?,?,'gpt','gpt_web',NULL,NULL)").run(String(at), at);
      db.prepare("INSERT INTO token_usage VALUES(?,?,'gemini','gemini_antigravity',NULL,1,2,3,NULL)").run(String(at), at);
    }
    const data = extractHourlyDataset(db, { nowMs });
    const script = renderReportHtml(data).split('<script>')[1].split('</script>')[0];
    new Function(script);
    const calculate = new Function('DATA', 'state', 'const DAY_MS=86400000;' +
      script.slice(script.indexOf('const HOUR_MS'), script.indexOf('function getSeriesConfig')) + 'return aggregate();');
    for (const [range, count] of [['7d',3], ['30d',6], ['90d',9], ['all',10]]) {
      for (const bucket of ['1h', '6h', '1d', '1w']) {
        const { totals, buckets } = calculate(data, { range, bucket });
        assert.equal(totals.gpt_total_turns, count);
        assert.equal(totals.gem_tokens_total, count * 6);
        assert.equal(buckets.reduce((n, b) => n + b.gpt_web_turns, 0), count);
        assert.equal(aggregateBuckets(data, { rangeKey: range, bucketKey: bucket }).summary.turns.all_total, count);
      }
    }
  } finally { db.close(); }
});

test('Gemini scroll uses local dates, preserves same-minute prompts and identifies incomplete pages', async () => {
  const now = new Date(2026, 11, 19, 22);
  const cutoff = +now - 7 * 86400000;
  assert.deepEqual(parseActivityDateHeader('14 Dec 2026', now), { year: 2026, month: 11, day: 14 });
  assert.equal(parseActivityDateHeader('Feb 30', now), null);
  const card = { dateHeader: 'Dec 14', timeText: '5:30 PM', cardText: 'Prompted sample' };
  const collect = (reader, steps = 8) => collectGeminiPages(async i => ({ status: 'ok', cards: reader(i) }), cutoff, +now, steps);
  const result = await collect(i => i ? [{ ...card, dateHeader: 'Dec 10' }] : [card, card]);
  assert.equal(result.status, 'ok');
  assert.equal(result.turns.length, 2);
  assert.equal((await collect(() => [])).errorCode, 'partial_empty_page');
  assert.equal((await collect(() => [card])).errorCode, 'partial_scroll_stalled');
  assert.equal((await collect(() => [card], 1)).errorCode, 'partial_scroll_limit');
  assert.equal((await collect(() => [{ ...card, timeText: '' }, { ...card, dateHeader: 'Dec 10' }])).errorCode, 'partial_invalid_time');
});

test('Gemini distinguishes a hidden pager from an explicit end and HTTP throttling', async () => {
  const now = Date.now();
  const read = extra => collectGeminiPages(async () => ({
    status: 'ok', more: false, cards: [{ dateHeader: 'Yesterday', timeText: '12:10', cardText: 'Prompted sample' }],
    ...extra,
  }), now - 90 * 86400000, now, 12);
  assert.equal((await read({})).errorCode, 'partial_history_unverified');
  assert.equal((await read({ endLabel: true })).status, 'ok');
  const limited = await read({ httpError: 429 });
  assert.equal(limited.errorCode, 'partial_activity_http_429');
  assert.equal(limited.turns.length, 1);
});

test('Gemini accepts stable hidden pagination only after actual list growth with complete counts', async () => {
  const now = Date.now();
  const card = { dateHeader: 'Yesterday', timeText: '12:10', cardText: 'Prompted sample' };
  const run = (extra = {}, grow = true) => collectGeminiPages(async i => i === 0 ? {
    status: 'ok', action: 'load_more', more: true, cards: [card],
  } : {
    status: 'ok', buttonState: 'hidden', more: false, busy: false, httpError: 0,
    retryButton: false, cards: grow ? [card, card] : [card], details: grow ? 2 : 1, ...extra,
  }, now - 90 * 86400000, now, 14);
  const complete = await run();
  assert.equal(complete.status, 'ok');
  assert.equal(complete.historyEnd, true);
  assert.equal((await run({}, false)).status, 'error');
  for (const failure of [{ details: 1 }, { busy: true }, { retryButton: true }, { httpError: 500 },
    { buttonState: 'disabled' }, { buttonState: 'absent' }]) {
    assert.equal((await run(failure)).status, 'error');
  }
});

test('Only a matching verified local run clears the previous Gemini full retry', () => {
  const error = 'partial_history_unverified';
  const finishedAt = Date.now();
  const last = { gpt_web: { at: 8 }, gemini_web: { error, seen: 3, skipped: 1, retryFull: true } };
  const diag = { error, finishedAt, cards: 4, details: 4, seen: 3, loads: 1, oldest: 1,
    buttonState: 'hidden', more: false, invalid: 0, busy: false, retryButton: false, httpError: 0 };
  const server = { lastStatus: 'ok', lastSyncAt: finishedAt, verified: true };
  assert.equal(reconcileHistory(last, diag, { ...server, lastSyncAt: finishedAt - 1 }), null);
  assert.equal(reconcileHistory(last, { ...diag, invalid: 1 }, server), null);
  const fixed = reconcileHistory(last, diag, server);
  assert.equal(fixed.lastSync.gpt_web, last.gpt_web);
  assert.equal(fixed.geminiDiagnostic.historyEnd, true);
  assert.equal(fixed.lastSync.gemini_web.retryFull, false);
  assert.equal(syncDue(fixed.lastSync.gemini_web, finishedAt + 86400000, 7), false);
  assert.equal(syncDue(fixed.lastSync.gemini_web, finishedAt + 7 * 86400000, 7), true);
  assert.equal(reconcileHistory(fixed.lastSync, diag, server), null);
});

test('Gemini paginates the inner list, avoids repeated clicks while waiting and ignores activity controls', () => {
  const container = { scrollTop: 0, scrollHeight: 500, clientHeight: 100 };
  let clicks = 0;
  const more = {
    parentElement: container, textContent: 'Load more', closest: () => null,
    getAttribute: () => null, scrollIntoView() {}, click() { clicks++; },
  };
  const doc = {
    documentElement: { scrollHeight: 100 },
    querySelector: () => null,
    querySelectorAll: selector => selector.startsWith('button,') ? [
      { ...more, closest: () => true, click() { assert.fail('clicked an activity control'); } }, more,
    ] : [],
  };
  doc.body = doc;
  const simulate = new Function('document', 'window', 'getComputedStyle', 'location',
    'return (' + injectedGeminiActivityScraper.toString() + ')');
  const read = simulate(doc, { scrollTo() {} }, () => ({ overflowY: 'auto' }), { href: 'https://myactivity.google.com/' });
  assert.equal(read(-1, false).action, 'load_more');
  assert.equal(container.scrollTop, 500);
  assert.equal(read(0, false).action, 'wait');
  more.checkVisibility = () => false;
  assert.equal(read(0, true).buttonState, 'hidden');
  assert.equal(clicks, 1);
});

test('GPT flags truncated listings and failed conversation details', async t => {
  let status = 200;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('session')) return Response.json({ accessToken: 'sample' });
    if (url.includes('conversations?')) return Response.json({ items: ['a','b'].map(id => ({ id, update_time: 100 })), total: 2 });
    return Response.json({ mapping: { a: {} } }, { status });
  });
  assert.equal((await injectedChatGptExtractor(0, 1)).errorCode, 'partial_conversation_limit');
  status = 500;
  assert.equal((await injectedChatGptExtractor(0, 2)).errorCode, 'partial_detail_http_500');
});

test('Gemini alone checkpoints hashed events and reports the failing stage without leaking exceptions', async t => {
  const storage = { settings: { token: 'sample' }, lastSync: { gpt_web: { at: 42 }, gemini_web: { at: 15 } } };
  const sent = [], checkpoints = [];
  let page = 0;
  globalThis.chrome = {
    storage: { local: { get: async () => storage, set: async data => {
      if (data.geminiCheckpoint) checkpoints.push(structuredClone(data.geminiCheckpoint));
      Object.assign(storage, structuredClone(data));
    } } },
    runtime: {}, action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabs: {
      create: async () => ({ id: 1 }), remove: async () => {},
      onUpdated: { addListener() {}, removeListener() {} },
      get: async (id, cb) => cb ? cb({ status: 'complete' }) : {},
    },
    scripting: { executeScript: async () => {
      if (page++) throw Error('Cannot access contents of private-url');
      return [{ result: { status: 'ok', cards: [
        { dateHeader: 'Yesterday', timeText: '5:30 PM', cardText: 'Prompted private-text' },
      ] } }];
    } },
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.body) sent.push(JSON.parse(options.body));
    return Response.json({ report_refreshed: true });
  });
  const result = await runFullSync({ geminiOnly: true, forceLookbackDays: 90 });
  assert.equal(result.ok, false);
  assert.equal(result.refreshed, true);
  assert.deepEqual(sent.map(s => s.source), ['gemini_web']);
  assert.equal(sent[0].lookback_days, 90);
  assert.equal(sent[0].error_code, 'partial_inject_access_denied');
  assert.equal(sent[0].turns.length, 1);
  assert.equal(storage.geminiDiagnostic.page, 2);
  assert.equal(storage.lastSync.gpt_web.at, 42);
  assert.equal(storage.lastSync.gemini_web.at, 15);
  assert.deepEqual(checkpoints[0].turns, sent[0].turns);
  assert.equal(storage.geminiCheckpoint, null);
  assert.doesNotMatch(JSON.stringify([storage, checkpoints, sent]), /private-/);
});

test('A failed Gemini tab still saves GPT and refreshes once, without advancing Gemini', async t => {
  const storage = { settings: { token: 'sample' }, lastSync: { gemini_web: { at: 123 } } };
  const requests = [];
  globalThis.chrome = {
    storage: { local: { get: async () => storage, set: async obj => Object.assign(storage, obj) } },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabs: { query: async () => [{ id: 1 }], create: async () => { throw Error('tab unavailable'); } },
    scripting: { executeScript: async () => [{ result: { status: 'ok', turns: [] } }] },
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(options.body ? JSON.parse(options.body) : new URL(url).pathname);
    return Response.json({ report_refreshed: true });
  });
  const result = await runFullSync();
  assert.equal(result.ok, false);
  assert.equal(result.refreshed, true);
  assert.equal(requests[0].coverage_checked, true);
  assert.equal(requests[1].status, 'error');
  assert.equal(storage.lastSync.gemini_web.at, 123);
  assert.equal(requests[2], '/report/refresh');
  assert.equal(requests.length, 3);
});

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') {
      throw err;
    }
  }
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = lines.map((obj) => JSON.stringify(obj)).join('\n') + '\n';
  fs.writeFileSync(filePath, content, 'utf8');
}

test('Codex scanner parses .jsonl and .jsonl.zst, excludes subagent turns, computes accurate token deltas', () => {
  const tmp = makeTempDir('codex');
  try {
    const db = openDatabase(path.join(tmp, 'test.sqlite'));
    const sessionsDir = path.join(tmp, 'sessions');

    const SECRET_PROMPT = 'SUPER_SECRET_PROMPT_DO_NOT_STORE_12345';
    const SECRET_SESSION_ID = 'raw-secret-session-uuid-9999';

    // 1. Human session (.jsonl) with 2 UserMessage turns + 1 legacy user_message + token deltas + duplicate snapshot + compaction reset
    const humanFile = path.join(sessionsDir, '2026', '12', '18', 'human.jsonl');
    writeJsonl(humanFile, [
      {
        timestamp: '2026-12-18T10:00:00.000Z',
        ordinal: 1,
        type: 'session_meta',
        payload: { session_id: SECRET_SESSION_ID, thread_source: 'user', source: 'vscode', cwd: 'C:\\secret\\path' },
      },
      {
        timestamp: '2026-12-18T10:00:01.000Z',
        ordinal: 2,
        type: 'turn_context',
        payload: { model: 'gpt-sample-model' },
      },
      {
        // Injected response_item user message should NOT be counted
        timestamp: '2026-12-18T10:00:02.000Z',
        ordinal: 3,
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: SECRET_PROMPT }] },
      },
      {
        timestamp: '2026-12-18T10:00:03.000Z',
        ordinal: 4,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'UserMessage', id: 'u1', content: [{ text: SECRET_PROMPT }] },
          started_at_ms: Date.parse('2026-12-18T10:00:03.000Z'),
        },
      },
      {
        // First token snapshot: input=1000 (cached=400 -> uncached=600), output=200 (reasoning=50)
        timestamp: '2026-12-18T10:00:10.000Z',
        ordinal: 5,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, reasoning_output_tokens: 50 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, reasoning_output_tokens: 50 },
          },
        },
      },
      {
        // Duplicate zero-delta snapshot: must be skipped
        timestamp: '2026-12-18T10:00:11.000Z',
        ordinal: 6,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, reasoning_output_tokens: 50 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, reasoning_output_tokens: 50 },
          },
        },
      },
      {
        // Second token snapshot: delta input=500 (cached=300 -> uncached=200), output=100 (reasoning=20)
        timestamp: '2026-12-18T10:01:00.000Z',
        ordinal: 7,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1500, cached_input_tokens: 700, output_tokens: 300, reasoning_output_tokens: 70 },
            last_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 100, reasoning_output_tokens: 20 },
          },
        },
      },
      {
        // Second turn
        timestamp: '2026-12-18T10:05:00.000Z',
        ordinal: 8,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'UserMessage', id: 'u2', content: [{ text: 'follow up' }] },
          started_at_ms: Date.parse('2026-12-18T10:05:00.000Z'),
        },
      },
    ]);

    // 2. Subagent session (.jsonl.zst): 0 user turns, but tokens MUST be counted
    const subLines = [
      {
        timestamp: '2026-12-18T11:00:00.000Z',
        ordinal: 1,
        type: 'session_meta',
        payload: {
          session_id: 'subagent-session-id',
          thread_source: 'subagent',
          source: { subagent: { thread_spawn: { depth: 1 } } },
        },
      },
      {
        timestamp: '2026-12-18T11:00:01.000Z',
        ordinal: 2,
        type: 'turn_context',
        payload: { model: 'gpt-sample-model' },
      },
      {
        // Even if a user_message appears in subagent, it must NOT count as human turn
        timestamp: '2026-12-18T11:00:02.000Z',
        ordinal: 3,
        type: 'event_msg',
        payload: { type: 'user_message' },
      },
      {
        timestamp: '2026-12-18T11:00:05.000Z',
        ordinal: 4,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 800, cached_input_tokens: 200, output_tokens: 150, reasoning_output_tokens: 30 },
            last_token_usage: { input_tokens: 800, cached_input_tokens: 200, output_tokens: 150, reasoning_output_tokens: 30 },
          },
        },
      },
    ];
    const zstPath = path.join(sessionsDir, '2026', '12', '18', 'subagent.jsonl.zst');
    fs.mkdirSync(path.dirname(zstPath), { recursive: true });
    const compressed = zlib.zstdCompressSync(Buffer.from(subLines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8'));
    fs.writeFileSync(zstPath, compressed);

    const res1 = scanCodexSessions(db, sessionsDir);
    assert.equal(res1.filesFound, 2);
    assert.equal(res1.filesScanned, 2);
    assert.equal(res1.turnsAdded, 2);
    assert.equal(res1.tokenRowsAdded, 3);

    // Rescan without changes: must skip both files and add 0 rows
    const res2 = scanCodexSessions(db, sessionsDir);
    assert.equal(res2.filesScanned, 0);
    assert.equal(res2.filesSkipped, 2);
    assert.equal(res2.turnsAdded, 0);
    assert.equal(res2.tokenRowsAdded, 0);

    // Verify totals: uncached = 600 + 200 + 600 = 1400, cached = 400 + 300 + 200 = 900, output = 200 + 100 + 150 = 450, reasoning = 50 + 20 + 30 = 100
    const sum = db
      .prepare('SELECT SUM(input_uncached) u, SUM(input_cached) c, SUM(output) o, SUM(reasoning) r FROM token_usage')
      .get();
    assert.deepEqual({ ...sum }, { u: 1400, c: 900, o: 450, r: 100 });

    // Privacy check: neither secret prompt nor raw session ID nor file path may appear in SQLite tables
    const allTurns = JSON.stringify(db.prepare('SELECT * FROM turns').all());
    const allTokens = JSON.stringify(db.prepare('SELECT * FROM token_usage').all());
    const allCursors = JSON.stringify(db.prepare('SELECT * FROM cursors').all());
    const dump = allTurns + allTokens + allCursors;
    assert.equal(dump.includes(SECRET_PROMPT), false);
    assert.equal(dump.includes(SECRET_SESSION_ID), false);
    assert.equal(dump.includes('human.jsonl'), false);
    assert.equal(dump.includes('C:\\secret\\path'), false);

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('Incremental JSONL scanner handles partial trailing lines and later completion without duplication', () => {
  const tmp = makeTempDir('inc');
  try {
    const db = openDatabase(path.join(tmp, 'test.sqlite'));
    const brainDir = path.join(tmp, 'brain');
    const transcript = path.join(brainDir, 'conv-secret-id-abc', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });

    const line1 = JSON.stringify({
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-18T12:00:00Z',
      content: 'PRIVATE_USER_TEXT_ABC',
    });
    const line2 = JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T12:00:05Z',
      model: 'gemini-sample-model',
      input_tokens: 1200,
      cache_read_tokens: 5000,
      output_tokens: 300,
      thinking: 'PRIVATE_THINKING_TEXT_XYZ',
    });
    const line3Full = JSON.stringify({
      step_index: 3,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-18T12:05:00Z',
      content: 'SECOND_PROMPT',
    });

    // Write line1 + line2 + half of line3 (simulating active write)
    fs.writeFileSync(transcript, `${line1}\n${line2}\n${line3Full.slice(0, 25)}`, 'utf8');

    const r1 = scanAntigravityLogs(db, brainDir);
    assert.equal(r1.turnsAdded, 1);
    assert.equal(r1.tokenRowsAdded, 1);

    // Finish writing line3 + a non-explicit system event that must be ignored
    const sysLine = JSON.stringify({
      step_index: 4,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-18T12:05:01Z',
      content: 'system notice',
    });
    fs.appendFileSync(transcript, `${line3Full.slice(25)}\n${sysLine}\n`, 'utf8');

    const r2 = scanAntigravityLogs(db, brainDir);
    assert.equal(r2.turnsAdded, 1);
    assert.equal(r2.tokenRowsAdded, 0);

    // Rescan again -> 0 added
    const r3 = scanAntigravityLogs(db, brainDir);
    assert.equal(r3.turnsAdded, 0);
    assert.equal(r3.tokenRowsAdded, 0);

    // Verify Antigravity tokens stay disjoint (uncached=1200, cached=5000, output=300)
    const tok = db.prepare('SELECT input_uncached, input_cached, output, model FROM token_usage').get();
    assert.deepEqual(
      { ...tok },
      {
        input_uncached: 1200,
        input_cached: 5000,
        output: 300,
        model: 'gemini-sample-model',
      },
    );

    // Privacy check
    const dump =
      JSON.stringify(db.prepare('SELECT * FROM turns').all()) +
      JSON.stringify(db.prepare('SELECT * FROM token_usage').all()) +
      JSON.stringify(db.prepare('SELECT * FROM cursors').all());
    assert.equal(dump.includes('PRIVATE_USER_TEXT_ABC'), false);
    assert.equal(dump.includes('PRIVATE_THINKING_TEXT_XYZ'), false);
    assert.equal(dump.includes('conv-secret-id-abc'), false);

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('Aggregation and offline HTML report generation obey CSP, theme, palette, and coverage rules', () => {
  const tmp = makeTempDir('report');
  try {
    const db = openDatabase(path.join(tmp, 'test.sqlite'));
    const nowMs = Date.parse('2026-12-19T18:00:00Z');
    const t1 = Date.parse('2026-12-18T14:15:00Z');
    const t2 = Date.parse('2026-12-19T10:30:00Z');

    const insTurn = db.prepare('INSERT INTO turns (id, at, provider, source, session_hash, model) VALUES (?, ?, ?, ?, ?, ?)');
    insTurn.run('t1', t1, 'gpt', 'gpt_codex', 'h1', 'gpt-sample-model');
    insTurn.run('t2', t2, 'gpt', 'gpt_codex', 'h1', 'gpt-sample-model');
    insTurn.run('t3', t2, 'gemini', 'gemini_antigravity', 'h2', null);

    const insTok = db.prepare(
      'INSERT INTO token_usage (id, at, provider, source, model, input_uncached, input_cached, output, reasoning) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insTok.run('k1', t1, 'gpt', 'gpt_codex', 'gpt-sample-model', 1000, 4000, 500, 100);
    insTok.run('k2', t2, 'gemini', 'gemini_antigravity', 'gemini-sample-model', 2000, 8000, 600, null);

    // Add one heartbeat for gpt_web to test covered vs unknown buckets
    db.prepare('INSERT INTO web_heartbeats (event_id, at, client_at, site, active_tabs, ext_version) VALUES (?, ?, ?, ?, ?, ?)').run(
      'hb1',
      t2,
      t2,
      'gpt_web',
      1,
      '0.1.0',
    );

    const dataset = extractHourlyDataset(db, { nowMs });
    assert.equal(dataset.webConnected.gpt_web, true);
    assert.equal(dataset.webConnected.gemini_web, false);

    // Test every granularity
    for (const bucketKey of ['1h', '6h', '1d', '1w']) {
      const agg = aggregateBuckets(dataset, { rangeKey: '7d', bucketKey, nowMs });
      assert.equal(agg.summary.turns.gpt_codex, 2);
      assert.equal(agg.summary.turns.gemini_antigravity, 1);
      assert.equal(agg.summary.tokens.gpt_codex.total, 5500);
      assert.equal(agg.summary.tokens.gpt_codex.noCache, 1500);
      assert.equal(agg.summary.tokens.gemini_antigravity.total, 10600);
      assert.equal(agg.summary.tokens.gemini_antigravity.noCache, 2600);
      assert.ok(agg.buckets.some((b) => b.coverage.gpt_web === 'covered'));
      assert.ok(agg.buckets.some((b) => b.coverage.gpt_web === 'unknown'));
    }

    // Generate HTML report
    const exportsDir = path.join(tmp, 'exports');
    const { reportPath } = generateReportFile(db, exportsDir, { nowMs });
    assert.ok(fs.existsSync(reportPath));
    const html = fs.readFileSync(reportPath, 'utf8');

    // Verify strict offline CSP, light theme default, teal + blue-violet palette, and zero external URLs
    assert.ok(html.includes('default-src \'none\''));
    assert.ok(html.includes('data-theme="light"'));
    assert.ok(html.includes('--gpt-main: #0d9488'));
    assert.ok(html.includes('--gem-main: #6366f1'));
    const htmlWithoutSvgNs = html.replaceAll('http://www.w3.org/2000/svg', '');
    assert.equal(/https?:\/\//i.test(htmlWithoutSvgNs), false);

    // Also verify latest/report.html is written
    assert.ok(fs.existsSync(path.join(exportsDir, 'latest', 'report.html')));

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('Gemini My Activity parser accurately filters non-turn feedback events and resolves dates', () => {
  assert.equal(classifyGeminiActivityText('Prompted Explain quantum entanglement'), 'turn');
  assert.equal(classifyGeminiActivityText('Talked with Gemini Live'), 'turn');
  assert.equal(classifyGeminiActivityText('Cleared previous feedback'), 'skip');
  assert.equal(classifyGeminiActivityText('Gave positive feedback'), 'skip');
  assert.equal(classifyGeminiActivityText('Deleted Gemini Apps activity'), 'skip');
  assert.equal(classifyGeminiActivityText('Created a Gem'), 'skip');

  // Year rollover test: reading "Dec 28" in early January
  const janNow = new Date(2027, 0, 3, 10, 0, 0);
  assert.deepEqual(parseActivityDateHeader('Dec 28', janNow), { year: 2026, month: 11, day: 28 });
  assert.deepEqual(parseActivityDateHeader('Today', janNow), { year: 2027, month: 0, day: 3 });
  assert.deepEqual(parseActivityDateHeader('Yesterday', janNow), { year: 2027, month: 0, day: 2 });
  assert.deepEqual(parseActivityTime('9:42 PM'), { hours: 21, minutes: 42, seconds: 0 });
  assert.deepEqual(parseActivityTime('12:05 AM'), { hours: 0, minutes: 5, seconds: 0 });

  const nowMs = new Date(2026, 11, 19, 22, 0, 0).getTime();
  const cutoffMs = nowMs - 7 * 86_400_000;
  const parsed = parseGeminiActivityCards(
    [
      { dateHeader: 'Today', cardText: 'Prompted first question', timeText: '8:15 PM' },
      { dateHeader: 'Today', cardText: 'Cleared previous feedback', timeText: '8:10 PM' },
      { dateHeader: 'Yesterday', cardText: 'Prompted second question', timeText: '11:30 AM' },
      { dateHeader: '2026-10-01', cardText: 'Prompted old outside cutoff', timeText: '9:00 AM' },
    ],
    { cutoffMs, nowMs },
  );

  assert.equal(parsed.turns.length, 2);
  assert.equal(parsed.skippedNonTurns, 1);
  assert.ok(parsed.turns[0].at > parsed.turns[1].at);
});

test('Bridge payload validator rejects disallowed text/URL fields and non-hex IDs', () => {
  const now = Date.now();
  assert.equal(
    validateSyncPayload({ source: 'gpt_web', prompt: 'leaked text', turns: [] }, now).ok,
    false,
  );
  assert.equal(
    validateSyncPayload(
      {
        source: 'gpt_web',
        turns: [{ id: 'a'.repeat(32), at: now, text: 'leaked' }],
      },
      now,
    ).ok,
    false,
  );
  assert.equal(
    validateSyncPayload(
      {
        source: 'gpt_web',
        turns: [{ id: 'not-a-hex-hash-could-be-text', at: now }],
      },
      now,
    ).ok,
    false,
  );
  assert.equal(
    validateSyncPayload(
      {
        source: 'gemini_web',
        turns: [{ id: '0123456789abcdef0123456789abcdef', at: now }],
      },
      now,
    ).ok,
    true,
  );
});

test('Bridge HTTP server enforces auth, origin, query ban, whitelist, idempotent sync, and report refresh', async () => {
  const tmp = makeTempDir('bridge');
  const config = {
    dbPath: path.join(tmp, 'test.sqlite'),
    exportsDir: path.join(tmp, 'exports'),
    tokenPath: path.join(tmp, 'bridge.token'),
    pidPath: path.join(tmp, 'bridge.pid'),
    codexSessionsDir: path.join(tmp, 'codex_none'),
    antigravityBrainDir: path.join(tmp, 'agy_none'),
    bridgeHost: '127.0.0.1',
    bridgePort: 0,
  };

  const { server, token } = createBridgeServer(config, { scanLocalOnRefresh: false });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthorized without token
    const rUnauth = await fetch(`${baseUrl}/health`);
    assert.equal(rUnauth.status, 401);

    // 2. Reject token in URL query string
    const rQuery = await fetch(`${baseUrl}/health?token=${token}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(rQuery.status, 400);

    // 3. Reject non-extension Origin
    const rBadOrigin = await fetch(`${baseUrl}/health`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example',
      },
    });
    assert.equal(rBadOrigin.status, 403);

    // 4. Reject sensitive fields in sync payload
    const rBadField = await fetch(`${baseUrl}/sync/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'chrome-extension://abcdefghijklmnop',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        source: 'gpt_web',
        turns: [{ id: 'a'.repeat(32), at: Date.now(), url: 'https://chatgpt.com/c/secret' }],
      }),
    });
    assert.equal(rBadField.status, 400);

    // 5. Valid sync payload -> inserts turns, records sync_runs, refreshes latest report
    const now = Date.now() - 60_000;
    const validBody = {
      sync_id: 'f'.repeat(32),
      source: 'gemini_web',
      status: 'ok',
      started_at: now,
      finished_at: now + 1000,
      lookback_days: 90,
      skipped_non_turns: 3,
      refresh_report: true,
      turns: [
        { id: '1'.repeat(32), at: now - 3600_000, session_hash: null, model: null },
        { id: '2'.repeat(32), at: now - 1800_000, session_hash: null, model: null },
      ],
    };

    const rOk1 = await fetch(`${baseUrl}/sync/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'chrome-extension://abcdefghijklmnop',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(validBody),
    });
    assert.equal(rOk1.status, 200);
    const j1 = await rOk1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.turns_added, 2);
    assert.equal(j1.skipped_non_turns, 3);
    assert.equal(j1.report_refreshed, true);
    assert.ok(fs.existsSync(path.join(config.exportsDir, 'latest', 'report.html')));

    // 6. Duplicate resend is 100% idempotent (turns_added === 0)
    const rOk2 = await fetch(`${baseUrl}/sync/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'chrome-extension://abcdefghijklmnop',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ...validBody, sync_id: 'e'.repeat(32), refresh_report: false }),
    });
    assert.equal(rOk2.status, 200);
    const j2 = await rOk2.json();
    assert.equal(j2.turns_added, 0);

    // 7. Health endpoint reflects synced gemini_web status
    const rHealth = await fetch(`${baseUrl}/health`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'chrome-extension://abcdefghijklmnop',
      },
    });
    assert.equal(rHealth.status, 200);
    const health = await rHealth.json();
    assert.equal(health.ok, true);
    assert.equal(health.source_counts.gemini_web.turns, 2);
    assert.ok(health.web_sync.gemini_web.lastSyncAt > 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cleanupTempDir(tmp);
  }
});
