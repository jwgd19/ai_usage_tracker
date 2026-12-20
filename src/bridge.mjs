import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { openDatabase, createStatements, runInTransaction } from './db.mjs';
import { scanAllLocalLogs } from './scanners/index.mjs';
import { extractHourlyDataset } from './aggregate.mjs';
import { generateReportFile } from './report.mjs';

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_TURNS_PER_BATCH = 50_000;
const MIN_VALID_TS_MS = Date.parse('2020-01-01T00:00:00Z');
const HEX_ID_RE = /^[a-f0-9]{16,64}$/;
const MODEL_SLUG_RE = /^[a-zA-Z0-9._:/-]{1,64}$/;
const ERROR_CODE_RE = /^[a-zA-Z0-9_.-]{1,64}$/;

const ALLOWED_SYNC_KEYS = new Set([
  'sync_id',
  'source',
  'status',
  'started_at',
  'finished_at',
  'lookback_days',
  'skipped_non_turns',
  'error_code',
  'coverage_checked',
  'refresh_report',
  'turns',
]);

const ALLOWED_TURN_KEYS = new Set(['id', 'at', 'session_hash', 'model']);

export function ensureBridgeToken(tokenPath) {
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (/^[a-f0-9]{64}$/.test(existing)) {
      return existing;
    }
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath, token + '\n', { encoding: 'utf8', mode: 0o600 });
  return token;
}

function timingSafeEqualsStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAllowedOrigin(origin) {
  if (!origin) return true;
  return typeof origin === 'string' && origin.startsWith('chrome-extension://');
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && origin.startsWith('chrome-extension://')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('payload_too_large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('invalid_json');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => reject(err));
  });
}

export function validateSyncPayload(body, nowMs = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'body_must_be_object' };
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_SYNC_KEYS.has(key)) {
      return { ok: false, error: `disallowed_field:${key}` };
    }
  }

  const source = body.source;
  if (source !== 'gpt_web' && source !== 'gemini_web') {
    return { ok: false, error: 'invalid_source' };
  }

  if ('coverage_checked' in body && typeof body.coverage_checked !== 'boolean') {
    return { ok: false, error: 'invalid_coverage' };
  }
  const status = body.status ?? 'ok';
  if (status !== 'ok' && status !== 'auth_required' && status !== 'error') {
    return { ok: false, error: 'invalid_status' };
  }

  const syncId =
    typeof body.sync_id === 'string' && HEX_ID_RE.test(body.sync_id)
      ? body.sync_id
      : crypto.randomBytes(16).toString('hex');

  const maxAllowedTs = nowMs + 2 * 86_400_000;
  const startedAt =
    typeof body.started_at === 'number' && Number.isFinite(body.started_at)
      ? Math.trunc(body.started_at)
      : nowMs;
  const finishedAt =
    typeof body.finished_at === 'number' && Number.isFinite(body.finished_at)
      ? Math.trunc(body.finished_at)
      : nowMs;

  if (startedAt < MIN_VALID_TS_MS || startedAt > maxAllowedTs || finishedAt < MIN_VALID_TS_MS || finishedAt > maxAllowedTs) {
    return { ok: false, error: 'invalid_sync_timestamps' };
  }

  const lookbackDays =
    typeof body.lookback_days === 'number' && Number.isFinite(body.lookback_days) && body.lookback_days >= 0 && body.lookback_days <= 3650
      ? Math.trunc(body.lookback_days)
      : 0;

  const skippedNonTurns =
    typeof body.skipped_non_turns === 'number' && Number.isFinite(body.skipped_non_turns) && body.skipped_non_turns >= 0
      ? Math.trunc(body.skipped_non_turns)
      : 0;

  let errorCode = null;
  if (body.error_code != null) {
    if (typeof body.error_code !== 'string' || !ERROR_CODE_RE.test(body.error_code)) {
      return { ok: false, error: 'invalid_error_code' };
    }
    errorCode = body.error_code;
  }

  const turnsInput = body.turns ?? [];
  if (!Array.isArray(turnsInput)) {
    return { ok: false, error: 'turns_must_be_array' };
  }
  if (turnsInput.length > MAX_TURNS_PER_BATCH) {
    return { ok: false, error: 'too_many_turns' };
  }

  const turns = [];
  for (let i = 0; i < turnsInput.length; i += 1) {
    const item = turnsInput[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `invalid_turn_at_${i}` };
    }
    for (const k of Object.keys(item)) {
      if (!ALLOWED_TURN_KEYS.has(k)) {
        return { ok: false, error: `disallowed_turn_field:${k}` };
      }
    }
    if (typeof item.id !== 'string' || !HEX_ID_RE.test(item.id)) {
      return { ok: false, error: `invalid_turn_id_at_${i}` };
    }
    if (
      typeof item.at !== 'number' ||
      !Number.isFinite(item.at) ||
      item.at < MIN_VALID_TS_MS ||
      item.at > maxAllowedTs
    ) {
      return { ok: false, error: `invalid_turn_at_ts_${i}` };
    }

    let sessionHash = null;
    if (item.session_hash != null) {
      if (typeof item.session_hash !== 'string' || !HEX_ID_RE.test(item.session_hash)) {
        return { ok: false, error: `invalid_session_hash_at_${i}` };
      }
      sessionHash = item.session_hash;
    }

    let model = null;
    if (item.model != null && item.model !== '') {
      if (typeof item.model !== 'string' || !MODEL_SLUG_RE.test(item.model)) {
        return { ok: false, error: `invalid_model_at_${i}` };
      }
      model = item.model;
    }

    turns.push({
      id: item.id,
      at: Math.trunc(item.at),
      session_hash: sessionHash,
      model,
    });
  }

  return {
    ok: true,
    value: {
      syncId,
      source,
      provider: source === 'gpt_web' ? 'gpt' : 'gemini',
      status,
      startedAt,
      finishedAt,
      lookbackDays,
      skippedNonTurns,
      errorCode,
      checked: status === 'ok' && body.coverage_checked === true,
      refreshReport: body.refresh_report !== false,
      turns,
    },
  };
}

function isSqliteBusy(err) {
  const msg = String(err?.message ?? err ?? '');
  return /SQLITE_BUSY|database is locked|database table is locked/i.test(msg);
}

export function createBridgeServer(config, { token, scanLocalOnRefresh = true } = {}) {
  const authToken = token ?? ensureBridgeToken(config.tokenPath);

  // Ensure DB schema is initialized before serving requests
  const initDb = openDatabase(config.dbPath);
  initDb.close();

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(req, res);

    if (!isAllowedOrigin(req.headers.origin)) {
      sendJson(res, 403, { ok: false, error: 'forbidden_origin' });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://${config.bridgeHost}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_url' });
      return;
    }

    // Explicitly reject tokens passed via URL query parameters
    if (parsedUrl.searchParams.has('token') || parsedUrl.searchParams.has('access_token')) {
      sendJson(res, 400, { ok: false, error: 'token_in_query_forbidden' });
      return;
    }

    const authHeader = req.headers.authorization || '';
    const bearerPrefix = 'Bearer ';
    const providedToken = authHeader.startsWith(bearerPrefix)
      ? authHeader.slice(bearerPrefix.length).trim()
      : '';

    if (!timingSafeEqualsStr(providedToken, authToken)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/health') {
      try {
        const readDb = openDatabase(config.dbPath, { readonly: true });
        try {
          const dataset = extractHourlyDataset(readDb);
          sendJson(res, 200, {
            ok: true,
            port: config.bridgePort,
            web_sync: dataset.webSync,
            source_counts: dataset.sourceCounts,
          });
        } finally {
          readDb.close();
        }
      } catch (err) {
        if (isSqliteBusy(err)) {
          sendJson(res, 503, { ok: false, error: 'db_busy' }, { 'Retry-After': '3' });
        } else {
          sendJson(res, 500, { ok: false, error: 'health_check_failed' });
        }
      }
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/sync/turns') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'bad_request' });
        return;
      }

      const validated = validateSyncPayload(body);
      if (!validated.ok) {
        sendJson(res, 400, { ok: false, error: validated.error });
        return;
      }

      const payload = validated.value;
      let turnsAdded = 0;

      try {
        const db = openDatabase(config.dbPath);
        try {
          const stmts = createStatements(db);
          turnsAdded = runInTransaction(db, () => {
            let added = 0;
            for (const t of payload.turns) {
              const info = stmts.insertTurn.run(
                t.id,
                t.at,
                payload.provider,
                payload.source,
                t.session_hash,
                t.model,
              );
              added += Number(info.changes ?? 0);
            }
            stmts.insertSyncRun.run(
              payload.syncId,
              payload.startedAt,
              payload.finishedAt,
              payload.source,
              payload.status,
              added,
              payload.turns.length,
              payload.skippedNonTurns,
              payload.lookbackDays,
              payload.errorCode,
              Number(payload.checked),
            );
            return added;
          });

          if (payload.refreshReport && scanLocalOnRefresh) {
            try {
              scanAllLocalLogs(db, config);
            } catch {
              // Do not fail web sync if local logs are temporarily unreadable
            }
          }
        } finally {
          db.close();
        }
      } catch (err) {
        if (isSqliteBusy(err)) {
          sendJson(res, 503, { ok: false, error: 'db_busy' }, { 'Retry-After': '3' });
          return;
        }
        sendJson(res, 500, { ok: false, error: 'db_write_failed' });
        return;
      }

      let reportRefreshed = false;
      if (payload.refreshReport) {
        try {
          const readDb = openDatabase(config.dbPath, { readonly: true });
          try {
            generateReportFile(readDb, config.exportsDir);
            reportRefreshed = true;
          } finally {
            readDb.close();
          }
        } catch {
          reportRefreshed = false;
        }
      }

      sendJson(res, 200, {
        ok: true,
        source: payload.source,
        turns_seen: payload.turns.length,
        turns_added: turnsAdded,
        skipped_non_turns: payload.skippedNonTurns,
        report_refreshed: reportRefreshed,
      });
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/report/refresh') {
      try {
        if (scanLocalOnRefresh) {
          const writeDb = openDatabase(config.dbPath);
          try {
            scanAllLocalLogs(writeDb, config);
          } finally {
            writeDb.close();
          }
        }
        const readDb = openDatabase(config.dbPath, { readonly: true });
        try {
          generateReportFile(readDb, config.exportsDir);
        } finally {
          readDb.close();
        }
        sendJson(res, 200, { ok: true, report_refreshed: true });
      } catch (err) {
        if (isSqliteBusy(err)) {
          sendJson(res, 503, { ok: false, error: 'db_busy' }, { 'Retry-After': '3' });
        } else {
          sendJson(res, 500, { ok: false, error: 'report_refresh_failed' });
        }
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  return { server, token: authToken };
}

export function startBridgeDaemon(config) {
  const { server } = createBridgeServer(config);

  const cleanupPid = () => {
    try {
      if (fs.existsSync(config.pidPath)) {
        const pidText = fs.readFileSync(config.pidPath, 'utf8').trim();
        if (pidText === String(process.pid)) {
          fs.unlinkSync(config.pidPath);
        }
      }
    } catch {}
  };

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`[Bridge] 接收器已在 http://${config.bridgeHost}:${config.bridgePort} 运行中（单实例保护）。`);
      process.exit(0);
    }
    console.error('[Bridge] 启动失败:', err.message);
    process.exit(1);
  });

  server.listen({ host: config.bridgeHost, port: config.bridgePort, exclusive: true }, () => {
    try {
      fs.writeFileSync(config.pidPath, String(process.pid) + '\n', 'utf8');
    } catch {}
    console.log(`[Bridge] 本地鉴权接收器已启动：http://${config.bridgeHost}:${config.bridgePort}`);
  });

  const shutdown = () => {
    server.close(() => {
      cleanupPid();
      process.exit(0);
    });
    setTimeout(() => {
      cleanupPid();
      process.exit(0);
    }, 2000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', cleanupPid);

  return server;
}
