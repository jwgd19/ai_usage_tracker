import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { openDatabase } from '../src/db.mjs';
import { scanCodexSessions } from '../src/scanners/codex.mjs';
import { scanAntigravityLogs } from '../src/scanners/antigravity.mjs';
import { aggregateBuckets, extractHourlyDataset } from '../src/aggregate.mjs';
import { generateReportFile } from '../src/report.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ai-usage-tracker-${prefix}-`));
}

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

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});
